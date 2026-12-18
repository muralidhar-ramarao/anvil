import type {
  Message,
  ModelCallParams,
  ModelInfo,
  ModelProvider,
  ProviderConfig,
  StreamEvent,
  TokenUsage,
} from "../types.js";
import { isRetryableStatus, parseSSEStream, resolveApiKey } from "./sse.js";

function toAnthropicMessages(messages: Message[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const idMap = new Map<string, string>();
  let idSeq = 1;
  const sanitizeToolId = (rawId: string): string => {
    if (/^[a-zA-Z0-9_-]{1,64}$/.test(rawId)) return rawId;
    const existing = idMap.get(rawId);
    if (existing) return existing;
    const cleaned = rawId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
    const mapped = `toolu_${cleaned || "call"}_${idSeq++}`;
    idMap.set(rawId, mapped);
    return mapped;
  };

  for (const msg of messages) {
    if (msg.role === "system") continue;

    if (msg.role === "tool") {
      const blocks = msg.content
        .filter((p) => p.type === "tool_result")
        .map((p) => ({
          type: "tool_result",
          tool_use_id: sanitizeToolId(p.toolUseId),
          content: p.content,
          is_error: p.isError ?? false,
        }));
      if (blocks.length === 0) continue;
      // Merge consecutive user/tool_result turns
      const prev = out[out.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        (prev.content as unknown[]).push(...blocks);
      } else {
        out.push({ role: "user", content: blocks });
      }
      continue;
    }

    const blocks: Array<Record<string, unknown>> = [];
    for (const part of msg.content) {
      if (part.type === "text") {
        if (part.text.length > 0) blocks.push({ type: "text", text: part.text });
      } else if (part.type === "thinking") {
        if (part.signature) {
          blocks.push({
            type: "thinking",
            thinking: part.thinking,
            signature: part.signature,
          });
        }
      } else if (part.type === "tool_use") {
        blocks.push({
          type: "tool_use",
          id: sanitizeToolId(part.id),
          name: part.name,
          input: part.input,
        });
      } else if (part.type === "tool_result") {
        blocks.push({
          type: "tool_result",
          tool_use_id: sanitizeToolId(part.toolUseId),
          content: part.content,
          is_error: part.isError ?? false,
        });
      } else if (part.type === "image") {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: part.mediaType,
            data: part.data,
          },
        });
      }
    }

    if (blocks.length === 0) continue;
    const role = msg.role === "assistant" ? "assistant" : "user";
    const prev = out[out.length - 1];
    if (prev && prev.role === role && Array.isArray(prev.content)) {
      (prev.content as unknown[]).push(...blocks);
    } else {
      out.push({ role, content: blocks });
    }
  }

  return out;
}

export class AnthropicProvider implements ModelProvider {
  readonly id = "anthropic";
  readonly name = "Anthropic";
  readonly api = "anthropic" as const;

  async *stream(
    params: ModelCallParams,
    config: ProviderConfig
  ): AsyncGenerator<StreamEvent> {
    const apiKey = resolveApiKey(config);
    if (!apiKey) {
      yield {
        type: "error",
        error: new Error(
          `Missing API key for provider "${config.id}". Set ${config.apiKeyEnv ?? "ANTHROPIC_API_KEY"} or configure providers.${config.id}.apiKey.`
        ),
        retryable: false,
      };
      return;
    }

    const baseUrl = (config.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
    const url = `${baseUrl}/v1/messages`;

    const maxTokens = params.maxTokens ?? (params.thinkingBudget ? Math.max(params.thinkingBudget + 4096, 16384) : 8192);

    const body: Record<string, unknown> = {
      model: params.model,
      max_tokens: maxTokens,
      stream: true,
      system: [
        {
          type: "text",
          text: params.systemPrompt,
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: toAnthropicMessages(params.messages),
      ...(config.extraBody ?? {}),
      ...(params.extraBody ?? {}),
    };

    if (params.tools.length > 0) {
      body.tools = params.tools.map((t, idx) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
        ...(idx === params.tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
      }));
    }

    if (params.thinkingBudget && params.thinkingBudget >= 1024) {
      body.thinking = {
        type: "enabled",
        budget_tokens: params.thinkingBudget,
      };
    } else if (params.temperature !== undefined) {
      body.temperature = params.temperature;
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "prompt-caching-2024-07-31",
      ...(config.headers ?? {}),
      ...(params.headers ?? {}),
    };

    const fetchStartedAt = Date.now();
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: params.signal,
      });
    } catch (err) {
      yield {
        type: "error",
        error: err instanceof Error ? err : new Error(String(err)),
        retryable: !params.signal?.aborted,
      };
      return;
    }

    const httpHeadersMs = Date.now() - fetchStartedAt;

    if (!response.ok || !response.body) {
      const errText = await response.text().catch(() => response.statusText);
      yield {
        type: "error",
        error: new Error(`Anthropic API error (${response.status}): ${errText}`),
        retryable: isRetryableStatus(response.status),
        statusCode: response.status,
      };
      return;
    }

    yield { type: "http_connected", httpHeadersMs };

    const activeBlocks = new Map<
      number,
      { type: string; id?: string; name?: string; argsBuffer: string; signature?: string }
    >();
    const usage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    let stopReason: string | undefined;

    for await (const ev of parseSSEStream(response.body, params.signal)) {
      if (!ev.data || ev.data === "[DONE]") continue;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const eventType = (data.type as string) || ev.event;

      if (eventType === "message_start") {
        const msg = data.message as Record<string, unknown> | undefined;
        const u = msg?.usage as Record<string, number> | undefined;
        if (u) {
          usage.inputTokens = u.input_tokens ?? 0;
          usage.cacheReadTokens = u.cache_read_input_tokens ?? 0;
          usage.cacheWriteTokens = u.cache_creation_input_tokens ?? 0;
        }
      } else if (eventType === "content_block_start") {
        const index = Number(data.index ?? 0);
        const block = data.content_block as Record<string, unknown> | undefined;
        if (!block) continue;
        const bType = String(block.type ?? "");
        activeBlocks.set(index, {
          type: bType,
          id: block.id ? String(block.id) : undefined,
          name: block.name ? String(block.name) : undefined,
          argsBuffer: "",
        });
        if (bType === "tool_use" && block.id && block.name) {
          yield {
            type: "tool_call_start",
            id: String(block.id),
            name: String(block.name),
          };
        }
      } else if (eventType === "content_block_delta") {
        const index = Number(data.index ?? 0);
        const delta = data.delta as Record<string, unknown> | undefined;
        if (!delta) continue;
        const dType = String(delta.type ?? "");
        const block = activeBlocks.get(index);

        if (dType === "text_delta" && typeof delta.text === "string") {
          yield { type: "text_delta", text: delta.text };
        } else if (dType === "thinking_delta" && typeof delta.thinking === "string") {
          yield { type: "thinking_delta", thinking: delta.thinking };
        } else if (dType === "signature_delta" && typeof delta.signature === "string") {
          yield { type: "thinking_delta", thinking: "", signature: delta.signature };
        } else if (
          dType === "input_json_delta" &&
          typeof delta.partial_json === "string" &&
          block
        ) {
          block.argsBuffer += delta.partial_json;
          if (block.id) {
            yield {
              type: "tool_call_delta",
              id: block.id,
              argsDelta: delta.partial_json,
            };
          }
        }
      } else if (eventType === "content_block_stop") {
        const index = Number(data.index ?? 0);
        const block = activeBlocks.get(index);
        if (block && block.type === "tool_use" && block.id && block.name) {
          let parsedInput: Record<string, unknown> = {};
          if (block.argsBuffer.trim()) {
            try {
              parsedInput = JSON.parse(block.argsBuffer) as Record<string, unknown>;
            } catch {
              parsedInput = { _raw: block.argsBuffer };
            }
          }
          yield {
            type: "tool_call_end",
            id: block.id,
            name: block.name,
            input: parsedInput,
          };
        }
        activeBlocks.delete(index);
      } else if (eventType === "message_delta") {
        const delta = data.delta as Record<string, unknown> | undefined;
        if (delta?.stop_reason) stopReason = String(delta.stop_reason);
        const u = data.usage as Record<string, number> | undefined;
        if (u?.output_tokens !== undefined) {
          usage.outputTokens = u.output_tokens;
        }
      } else if (eventType === "error") {
        const errObj = data.error as Record<string, unknown> | undefined;
        yield {
          type: "error",
          error: new Error(String(errObj?.message ?? "Anthropic stream error")),
          retryable: errObj?.type === "overloaded_error" || errObj?.type === "rate_limit_error",
        };
        return;
      }
    }

    yield { type: "usage", usage };
    yield { type: "done", stopReason };
  }

  async listModels(config: ProviderConfig): Promise<ModelInfo[]> {
    const apiKey = resolveApiKey(config);
    if (!apiKey) return [];
    const baseUrl = (config.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
    try {
      const res = await fetch(`${baseUrl}/v1/models?limit=100`, {
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          ...(config.headers ?? {}),
        },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as { data?: Array<{ id: string; display_name?: string }> };
      return (json.data ?? []).map((m) => ({
        id: m.id,
        provider: config.id,
        name: m.display_name ?? m.id,
        contextWindow: 200_000,
        maxOutputTokens: 16_384,
        supportsTools: true,
        supportsThinking: m.id.includes("3-7") || m.id.includes("4-"),
        pricingTier: "paid" as const,
      }));
    } catch {
      return [];
    }
  }
}
