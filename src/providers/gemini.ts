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

function sanitizeSchemaForGemini(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeSchemaForGemini);
  const obj = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (key === "$schema" || key === "additionalProperties" || key === "$defs" || key === "definitions") {
      continue;
    }
    out[key] = sanitizeSchemaForGemini(val);
  }
  return out;
}

function toGeminiContents(messages: Message[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    if (msg.role === "system") continue;

    if (msg.role === "tool") {
      const parts = msg.content
        .filter((p) => p.type === "tool_result")
        .map((p) => ({
          functionResponse: {
            name: p.toolName,
            response: {
              output: p.content,
              isError: p.isError ?? false,
            },
          },
        }));
      if (parts.length > 0) {
        out.push({ role: "user", parts });
      }
      continue;
    }

    const role = msg.role === "assistant" ? "model" : "user";
    const parts: Array<Record<string, unknown>> = [];

    for (const part of msg.content) {
      if (part.type === "text" && part.text) {
        parts.push({ text: part.text });
      } else if (part.type === "tool_use") {
        parts.push({
          functionCall: {
            name: part.name,
            args: part.input ?? {},
          },
        });
      } else if (part.type === "image") {
        parts.push({
          inlineData: {
            mimeType: part.mediaType,
            data: part.data,
          },
        });
      }
    }

    if (parts.length > 0) {
      out.push({ role, parts });
    }
  }

  return out;
}

export class GeminiProvider implements ModelProvider {
  readonly id = "gemini";
  readonly name = "Google Gemini";
  readonly api = "gemini" as const;

  async *stream(
    params: ModelCallParams,
    config: ProviderConfig
  ): AsyncGenerator<StreamEvent> {
    const apiKey = resolveApiKey(config) || process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      yield {
        type: "error",
        error: new Error(
          `Missing API key for provider "${config.id}". Set GEMINI_API_KEY or GOOGLE_API_KEY.`
        ),
        retryable: false,
      };
      return;
    }

    const baseUrl = (
      config.baseUrl || "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");
    const modelPath = params.model.startsWith("models/")
      ? params.model
      : `models/${params.model}`;
    const url = `${baseUrl}/${modelPath}:streamGenerateContent?alt=sse`;

    const generationConfig: Record<string, unknown> = {};
    if (params.temperature !== undefined) generationConfig.temperature = params.temperature;
    if (params.maxTokens !== undefined) generationConfig.maxOutputTokens = params.maxTokens;
    if (params.thinkingBudget !== undefined && params.thinkingBudget > 0) {
      generationConfig.thinkingConfig = {
        thinkingBudget: params.thinkingBudget,
        includeThoughts: true,
      };
    }

    const body: Record<string, unknown> = {
      contents: toGeminiContents(params.messages),
      generationConfig,
      ...(config.extraBody ?? {}),
      ...(params.extraBody ?? {}),
    };

    if (params.systemPrompt.trim()) {
      body.systemInstruction = {
        parts: [{ text: params.systemPrompt }],
      };
    }

    if (params.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: params.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: sanitizeSchemaForGemini(t.parameters),
          })),
        },
      ];
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
          ...(config.headers ?? {}),
          ...(params.headers ?? {}),
        },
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

    if (!response.ok || !response.body) {
      const errText = await response.text().catch(() => response.statusText);
      yield {
        type: "error",
        error: new Error(`Gemini API error (${response.status}): ${errText}`),
        retryable: isRetryableStatus(response.status),
        statusCode: response.status,
      };
      return;
    }

    let usage: TokenUsage | undefined;
    let callCounter = 0;
    let finishReason: string | undefined;

    for await (const ev of parseSSEStream(response.body, params.signal)) {
      if (!ev.data || ev.data === "[DONE]") continue;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const usageMeta = chunk.usageMetadata as Record<string, number> | undefined;
      if (usageMeta) {
        usage = {
          inputTokens: usageMeta.promptTokenCount ?? 0,
          outputTokens: usageMeta.candidatesTokenCount ?? 0,
          cacheReadTokens: usageMeta.cachedContentTokenCount,
          reasoningTokens: usageMeta.thoughtsTokenCount,
        };
      }

      const candidates = chunk.candidates as Array<Record<string, unknown>> | undefined;
      const cand = candidates?.[0];
      if (!cand) continue;

      if (cand.finishReason) finishReason = String(cand.finishReason);

      const content = cand.content as { parts?: Array<Record<string, unknown>> } | undefined;
      for (const part of content?.parts ?? []) {
        if (typeof part.text === "string") {
          if (part.thought) {
            yield { type: "thinking_delta", thinking: part.text };
          } else {
            yield { type: "text_delta", text: part.text };
          }
        } else if (part.functionCall && typeof part.functionCall === "object") {
          const fc = part.functionCall as { name: string; args?: Record<string, unknown> };
          const id = `gemini_call_${++callCounter}_${Date.now()}`;
          yield { type: "tool_call_start", id, name: fc.name };
          yield {
            type: "tool_call_end",
            id,
            name: fc.name,
            input: fc.args ?? {},
          };
        }
      }
    }

    if (usage) yield { type: "usage", usage };
    yield { type: "done", stopReason: finishReason };
  }

  async listModels(config: ProviderConfig): Promise<ModelInfo[]> {
    const apiKey = resolveApiKey(config) || process.env.GOOGLE_API_KEY;
    if (!apiKey) return [];
    const baseUrl = (
      config.baseUrl || "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");
    try {
      const res = await fetch(`${baseUrl}/models`, {
        headers: {
          "x-goog-api-key": apiKey,
          ...(config.headers ?? {}),
        },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as {
        models?: Array<{
          name: string;
          displayName?: string;
          inputTokenLimit?: number;
          outputTokenLimit?: number;
          supportedGenerationMethods?: string[];
        }>;
      };
      return (json.models ?? [])
        .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
        .map((m) => ({
          id: m.name.replace(/^models\//, ""),
          provider: config.id,
          name: m.displayName ?? m.name.replace(/^models\//, ""),
          contextWindow: m.inputTokenLimit ?? 1_048_576,
          maxOutputTokens: m.outputTokenLimit ?? 8_192,
          supportsTools: true,
        }));
    } catch {
      return [];
    }
  }
}
