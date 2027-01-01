import type {
  Message,
  ModelCallParams,
  ModelInfo,
  ModelProvider,
  ProviderConfig,
  StreamEvent,
  TokenUsage,
} from "../types.js";
import { isLocalProvider } from "./auth-store.js";
import { isRetryableStatus, parseSSEStream, resolveApiKey } from "./sse.js";

function toOpenAIMessages(
  systemPrompt: string,
  messages: Message[]
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (systemPrompt.trim()) {
    out.push({ role: "system", content: systemPrompt });
  }

  for (const msg of messages) {
    if (msg.role === "system") continue;

    if (msg.role === "tool") {
      for (const part of msg.content) {
        if (part.type === "tool_result") {
          out.push({
            role: "tool",
            tool_call_id: part.toolUseId,
            name: part.toolName,
            content: part.content,
          });
        }
      }
      continue;
    }

    if (msg.role === "assistant") {
      const text = msg.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
      const toolCalls = msg.content
        .filter((p) => p.type === "tool_use")
        .map((p) => ({
          id: p.id,
          type: "function",
          function: {
            name: p.name,
            arguments: JSON.stringify(p.input ?? {}),
          },
        }));

      const entry: Record<string, unknown> = {
        role: "assistant",
        content: text || (toolCalls.length > 0 ? null : ""),
      };
      if (toolCalls.length > 0) {
        entry.tool_calls = toolCalls;
      }
      out.push(entry);
      continue;
    }

    // User message (supports text + images)
    const hasImages = msg.content.some((p) => p.type === "image");
    if (!hasImages) {
      const text = msg.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n");
      out.push({ role: "user", content: text });
    } else {
      const content = msg.content
        .map((p) => {
          if (p.type === "text") return { type: "text", text: p.text };
          if (p.type === "image") {
            return {
              type: "image_url",
              image_url: { url: `data:${p.mediaType};base64,${p.data}` },
            };
          }
          return null;
        })
        .filter(Boolean);
      out.push({ role: "user", content });
    }
  }

  return out;
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly id = "openai-compatible";
  readonly name = "OpenAI-Compatible";
  readonly api = "openai-compatible" as const;

  async *stream(
    params: ModelCallParams,
    config: ProviderConfig
  ): AsyncGenerator<StreamEvent> {
    const apiKey = resolveApiKey(config);
    const isLocal =
      config.baseUrl?.includes("localhost") ||
      config.baseUrl?.includes("127.0.0.1") ||
      config.baseUrl?.includes("0.0.0.0") ||
      config.id === "ollama" ||
      config.id === "lmstudio" ||
      config.id === "vllm";

    if (!apiKey && !isLocal) {
      yield {
        type: "error",
        error: new Error(
          `Missing API key for provider "${config.id}". Set ${config.apiKeyEnv ?? "API key"} or configure providers.${config.id}.apiKey.`
        ),
        retryable: false,
      };
      return;
    }

    const baseUrl = (config.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    const url = `${baseUrl}/chat/completions`;

    const body: Record<string, unknown> = {
      model: params.model,
      messages: toOpenAIMessages(params.systemPrompt, params.messages),
      stream: true,
      ...(config.extraBody ?? {}),
      ...(params.extraBody ?? {}),
    };

    if (!isLocal) {
      body.stream_options = { include_usage: true };
    }
    const isOpenAIReasoning = /^(o1|o3|o4|gpt-5)/i.test(params.model);
    const isGenericReasoning = /reasoner|deepseek-r1|qwq/i.test(params.model);
    const isOpenRouterReasoning =
      config.id === "openrouter" &&
      /o1|o3|o4|gpt-5|claude-3\.7|claude-sonnet-4|claude-opus-4|gemini-(2\.5|3|4)|deepseek-r1|qwq|qwen3|reasoner|grok-3-mini|grok-4/i.test(
        params.model
      );
    const isOllamaThinking =
      config.id === "ollama" && /qwen3|deepseek-r1|qwq|gpt-oss|nemotron/i.test(params.model);

    if (params.temperature !== undefined && !isOpenAIReasoning) {
      body.temperature = params.temperature;
    }
    if (params.maxTokens !== undefined) {
      if (isOpenAIReasoning) {
        body.max_completion_tokens = params.maxTokens;
      } else {
        body.max_tokens = params.maxTokens;
      }
    }
    if (params.effort && params.effort !== "off") {
      if (isOpenAIReasoning || isGenericReasoning) {
        body.reasoning_effort = params.effort;
      } else if (isOpenRouterReasoning) {
        body.reasoning = { effort: params.effort };
      } else if (isOllamaThinking) {
        body.think = true;
      }
    } else if (params.effort === "off" && isOllamaThinking) {
      body.think = false;
    }
    if (params.tools.length > 0) {
      body.tools = params.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      body.tool_choice = "auto";
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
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
        error: new Error(`${config.name ?? config.id} API error (${response.status}): ${errText}`),
        retryable: isRetryableStatus(response.status),
        statusCode: response.status,
      };
      return;
    }

    yield { type: "http_connected", httpHeadersMs };

    const toolCalls = new Map<
      number,
      { id: string; name: string; argsBuffer: string; started: boolean }
    >();
    let usage: TokenUsage | undefined;
    let finishReason: string | undefined;

    for await (const ev of parseSSEStream(response.body, params.signal)) {
      if (!ev.data) continue;
      if (ev.data === "[DONE]") break;

      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (chunk.error) {
        const errObj = chunk.error as Record<string, unknown>;
        yield {
          type: "error",
          error: new Error(String(errObj.message ?? JSON.stringify(chunk.error))),
          retryable: false,
        };
        return;
      }

      if (chunk.usage && typeof chunk.usage === "object") {
        const u = chunk.usage as Record<string, number>;
        const details = (u as unknown as Record<string, Record<string, number>>).prompt_tokens_details;
        const compDetails = (u as unknown as Record<string, Record<string, number>>).completion_tokens_details;
        usage = {
          inputTokens: u.prompt_tokens ?? 0,
          outputTokens: u.completion_tokens ?? 0,
          cacheReadTokens: details?.cached_tokens,
          reasoningTokens: compDetails?.reasoning_tokens,
        };
      }

      const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
      const choice = choices?.[0];
      if (!choice) continue;

      if (choice.finish_reason) {
        finishReason = String(choice.finish_reason);
      }

      const delta = choice.delta as Record<string, unknown> | undefined;
      if (!delta) continue;

      // Support DeepSeek/OpenRouter/vLLM reasoning deltas
      const reasoning =
        typeof delta.reasoning_content === "string"
          ? delta.reasoning_content
          : typeof delta.reasoning === "string"
          ? delta.reasoning
          : undefined;
      if (reasoning) {
        yield { type: "thinking_delta", thinking: reasoning };
      }

      if (typeof delta.content === "string" && delta.content.length > 0) {
        yield { type: "text_delta", text: delta.content };
      }

      const tcDeltas = delta.tool_calls as Array<Record<string, unknown>> | undefined;
      if (Array.isArray(tcDeltas)) {
        for (const tc of tcDeltas) {
          const idx = Number(tc.index ?? 0);
          let entry = toolCalls.get(idx);
          const fn = tc.function as Record<string, unknown> | undefined;
          if (!entry) {
            entry = {
              id: typeof tc.id === "string" && tc.id ? tc.id : `call_${idx}_${Date.now()}`,
              name: typeof fn?.name === "string" ? fn.name : "",
              argsBuffer: "",
              started: false,
            };
            toolCalls.set(idx, entry);
          }
          if (typeof tc.id === "string" && tc.id) entry.id = tc.id;
          if (typeof fn?.name === "string" && fn.name) entry.name = fn.name;

          if (!entry.started && entry.name) {
            entry.started = true;
            yield { type: "tool_call_start", id: entry.id, name: entry.name };
          }
          if (typeof fn?.arguments === "string" && fn.arguments.length > 0) {
            entry.argsBuffer += fn.arguments;
            yield {
              type: "tool_call_delta",
              id: entry.id,
              argsDelta: fn.arguments,
            };
          }
        }
      }
    }

    // Finalize all accumulated tool calls
    for (const entry of toolCalls.values()) {
      if (!entry.name) continue;
      if (!entry.started) {
        yield { type: "tool_call_start", id: entry.id, name: entry.name };
      }
      let parsed: Record<string, unknown> = {};
      if (entry.argsBuffer.trim()) {
        try {
          parsed = JSON.parse(entry.argsBuffer) as Record<string, unknown>;
        } catch {
          parsed = { _raw: entry.argsBuffer };
        }
      }
      yield {
        type: "tool_call_end",
        id: entry.id,
        name: entry.name,
        input: parsed,
      };
    }

    if (usage) {
      yield { type: "usage", usage };
    }
    yield { type: "done", stopReason: finishReason };
  }

  async listModels(config: ProviderConfig): Promise<ModelInfo[]> {
    const apiKey = resolveApiKey(config);
    const baseUrl = (config.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");

    // Try Ollama native /api/tags first if provider is ollama
    if (config.id === "ollama") {
      try {
        const rootUrl = baseUrl.replace(/\/v1$/, "");
        const res = await fetch(`${rootUrl}/api/tags`, {
          signal: AbortSignal.timeout(2500),
        });
        if (res.ok) {
          const json = (await res.json()) as {
            models?: Array<{ name: string; details?: { parameter_size?: string } }>;
          };
          return (json.models ?? []).map((m) => ({
            id: m.name,
            provider: config.id,
            name: m.details?.parameter_size ? `${m.name} (${m.details.parameter_size})` : m.name,
            contextWindow: 32_768,
            maxOutputTokens: 8_192,
            supportsTools: true,
            inputCostPerMillion: 0,
            outputCostPerMillion: 0,
            pricingTier: "local",
          }));
        }
      } catch {
        return [];
      }
    }

    // Do not query unauthenticated cloud endpoints (e.g. OpenRouter's public catalog when not signed in)
    const local = isLocalProvider(config);
    if (!local && !apiKey) {
      return [];
    }

    try {
      const res = await fetch(`${baseUrl}/models`, {
        headers: {
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          ...(config.headers ?? {}),
        },
        signal: AbortSignal.timeout(local ? 1800 : 4500),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as {
        data?: Array<{
          id: string;
          context_length?: number;
          name?: string;
          pricing?: { prompt?: string | number; completion?: string | number };
        }>;
      };
      const filtered = (json.data ?? []).filter((m) => {
        const lower = m.id.toLowerCase();
        if (config.id === "openai") {
          if (
            lower.includes("embedding") ||
            lower.includes("whisper") ||
            lower.includes("tts") ||
            lower.includes("dall-e") ||
            lower.includes("moderation") ||
            lower.includes("babbage") ||
            lower.includes("davinci") ||
            lower.includes("realtime") ||
            lower.includes("transcribe") ||
            lower.includes("sora") ||
            lower.includes("image") ||
            lower.includes("audio")
          ) {
            return false;
          }
        }
        return true;
      });
      return filtered
        .sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }))
        .slice(0, 80)
        .map((m) => {
          const promptPrice =
            m.pricing?.prompt !== undefined ? Number(m.pricing.prompt) : undefined;
          const compPrice =
            m.pricing?.completion !== undefined ? Number(m.pricing.completion) : undefined;
          const hasNumericPricing =
            promptPrice !== undefined &&
            !Number.isNaN(promptPrice) &&
            compPrice !== undefined &&
            !Number.isNaN(compPrice);
          const isExplicitFree =
            m.id.toLowerCase().endsWith(":free") ||
            (hasNumericPricing && promptPrice === 0 && compPrice === 0);
          const isExplicitPaid =
            (hasNumericPricing && (promptPrice > 0 || compPrice > 0)) ||
            (!local && !isExplicitFree && config.id !== "openrouter");
          return {
            id: m.id,
            provider: config.id,
            name: m.name ?? m.id,
            contextWindow: m.context_length ?? 128_000,
            maxOutputTokens: 16_384,
            supportsTools: true,
            supportsThinking: /\b(o1|o3|o4|reasoner|r1|thinking)\b/i.test(m.id),
            ...(local
              ? { pricingTier: "local" as const, inputCostPerMillion: 0, outputCostPerMillion: 0 }
              : isExplicitFree
                ? { pricingTier: "free" as const, inputCostPerMillion: 0, outputCostPerMillion: 0 }
                : isExplicitPaid
                  ? {
                      pricingTier: "paid" as const,
                      ...(hasNumericPricing
                        ? {
                            inputCostPerMillion: Number((promptPrice * 1_000_000).toFixed(4)),
                            outputCostPerMillion: Number((compPrice * 1_000_000).toFixed(4)),
                          }
                        : {}),
                    }
                  : {}),
          };
        });
    } catch {
      return [];
    }
  }
}
