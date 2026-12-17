import type {
  Message,
  ModelCallParams,
  ModelInfo,
  ModelProvider,
  ProviderConfig,
  StreamEvent,
  TokenUsage,
} from "../types.js";
import { resolveProviderCredential } from "./auth-store.js";
import { refreshGoogleAccessTokenIfNeeded } from "./oauth.js";
import { isRetryableStatus, parseSSEStream } from "./sse.js";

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
    const hasAnyRealThoughtSig = msg.content.some(
      (p) => p.type === "tool_use" && Boolean(p.thoughtSignature)
    );
    let sawFirstFunctionCall = false;

    for (const part of msg.content) {
      if (part.type === "text" && part.text) {
        parts.push({ text: part.text });
      } else if (part.type === "tool_use") {
        const fcPart: Record<string, unknown> = {
          functionCall: {
            name: part.name,
            args: part.input ?? {},
          },
        };
        if (part.thoughtSignature) {
          fcPart.thoughtSignature = part.thoughtSignature;
        } else if (!hasAnyRealThoughtSig && !sawFirstFunctionCall) {
          // Cross-provider / legacy tool history fallback (official Gemini 3+ sentinel)
          fcPart.thoughtSignature = "skip_thought_signature_validator";
        }
        sawFirstFunctionCall = true;
        parts.push(fcPart);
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
      const prev = out[out.length - 1];
      if (prev && prev.role === role && Array.isArray(prev.parts)) {
        (prev.parts as Array<Record<string, unknown>>).push(...parts);
      } else {
        out.push({ role, parts });
      }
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
    const cred = resolveProviderCredential(config);
    const authHeaders: Record<string, string> = {};
    if (cred.accessToken) {
      const token = (await refreshGoogleAccessTokenIfNeeded()) || cred.accessToken;
      authHeaders.Authorization = `Bearer ${token}`;
    } else if (cred.apiKey) {
      authHeaders["x-goog-api-key"] = cred.apiKey;
    } else {
      yield {
        type: "error",
        error: new Error(
          `Not logged in to "${config.id}". Authorize Google Gemini in Settings or set GEMINI_API_KEY / GOOGLE_API_KEY.`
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

    const isGemini3Plus = /gemini-(3|4)/i.test(params.model);
    const isGemini25 = /gemini-2\.5/i.test(params.model);
    const isFlashVariant = /flash/i.test(params.model);

    if (isGemini3Plus) {
      const effort = params.effort ?? "medium";
      if (effort === "off") {
        generationConfig.thinkingConfig = {
          thinkingLevel: isFlashVariant ? "minimal" : "low",
          includeThoughts: false,
        };
      } else {
        generationConfig.thinkingConfig = {
          thinkingLevel: effort, // "low" | "medium" | "high"
          includeThoughts: true,
        };
      }
    } else if (isGemini25) {
      if (params.effort === "off") {
        generationConfig.thinkingConfig = {
          thinkingBudget: 0,
          includeThoughts: false,
        };
      } else if (params.thinkingBudget !== undefined && params.thinkingBudget > 0) {
        generationConfig.thinkingConfig = {
          thinkingBudget: params.thinkingBudget,
          includeThoughts: true,
        };
      }
    } else if (params.thinkingBudget !== undefined && params.thinkingBudget > 0) {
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

    const fetchStartedAt = Date.now();
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authHeaders,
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

    const httpHeadersMs = Date.now() - fetchStartedAt;

    if (!response.ok || !response.body) {
      const errText = await response.text().catch(() => response.statusText);
      const isFreeTierZeroQuota =
        response.status === 429 &&
        /free_tier/i.test(errText) &&
        /\blimit:\s*0\b/i.test(errText);
      const message = isFreeTierZeroQuota
        ? `Gemini model "${params.model}" requires a Paid Tier API key (Free Tier quota limit is 0). Switch to a Free-Tier Flash model or enable billing at https://aistudio.google.com/apikey.`
        : `Gemini API error (${response.status}): ${errText}`;
      yield {
        type: "error",
        error: new Error(message),
        // Do not burn retry backoff on hard Free Tier limit: 0 blocks — fail fast / trigger fallback immediately
        retryable: isFreeTierZeroQuota ? false : isRetryableStatus(response.status),
        statusCode: response.status,
      };
      return;
    }

    yield { type: "http_connected", httpHeadersMs };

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
          const thoughtSignature =
            typeof part.thoughtSignature === "string"
              ? part.thoughtSignature
              : typeof part.thought_signature === "string"
              ? part.thought_signature
              : undefined;
          const id = `gemini_call_${++callCounter}_${Date.now()}`;
          yield { type: "tool_call_start", id, name: fc.name };
          yield {
            type: "tool_call_end",
            id,
            name: fc.name,
            input: fc.args ?? {},
            ...(thoughtSignature ? { thoughtSignature } : {}),
          };
        }
      }
    }

    if (usage) yield { type: "usage", usage };
    yield { type: "done", stopReason: finishReason };
  }

  async listModels(config: ProviderConfig): Promise<ModelInfo[]> {
    const cred = resolveProviderCredential(config);
    const authHeaders: Record<string, string> = {};
    if (cred.accessToken) {
      const token = (await refreshGoogleAccessTokenIfNeeded()) || cred.accessToken;
      authHeaders.Authorization = `Bearer ${token}`;
    } else if (cred.apiKey) {
      authHeaders["x-goog-api-key"] = cred.apiKey;
    } else {
      return [];
    }
    const baseUrl = (
      config.baseUrl || "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");
    try {
      const res = await fetch(`${baseUrl}/models?pageSize=200`, {
        headers: {
          ...authHeaders,
          ...(config.headers ?? {}),
        },
        signal: AbortSignal.timeout(5000),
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
      const candidates = (json.models ?? []).filter((m) => {
        if (!m.supportedGenerationMethods?.includes("generateContent")) return false;
        const id = m.name.replace(/^models\//, "").toLowerCase();
        // Exclude non-chat specialized and EOL 1.x/2.0 model families from the coding picker
        if (
          id.includes("embedding") ||
          id.includes("imagen") ||
          id.includes("veo") ||
          id.includes("tts") ||
          id.includes("transcribe") ||
          id.includes("translate") ||
          id.includes("aqa") ||
          id.includes("bisociat") ||
          id.startsWith("gemini-1.") ||
          id.startsWith("gemini-2.0")
        ) {
          return false;
        }
        return true;
      });
      const hasNewerGen = candidates.some((m) =>
        /^models\/gemini-(3|4)/i.test(m.name)
      );
      return candidates
        .filter((m) => !(hasNewerGen && /^models\/gemini-2\.5/i.test(m.name)))
        .map((m) => {
          const id = m.name.replace(/^models\//, "");
          return {
            id,
            provider: config.id,
            name: m.displayName ?? id,
            contextWindow: m.inputTokenLimit ?? 1_048_576,
            maxOutputTokens: m.outputTokenLimit ?? 65_536,
            supportsTools: true,
            supportsThinking: /gemini-(2\.5|3|4)/i.test(id),
            supportsVision: true,
          };
        })
        .sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
    } catch {
      return [];
    }
  }
}
