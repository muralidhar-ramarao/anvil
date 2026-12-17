import type { ProviderConfig } from "../types.js";
import { isLocalProvider, resolveProviderCredential } from "./auth-store.js";
import { refreshGoogleAccessTokenIfNeeded } from "./oauth.js";

export async function testProviderConnection(
  config: ProviderConfig
): Promise<{ ok: boolean; latencyMs: number; modelCount?: number; error?: string }> {
  const started = Date.now();
  const cred = resolveProviderCredential(config);
  const local = isLocalProvider(config);

  if (cred.source === "none" && !local) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: "Not logged in. Authorize in Safari or provide an API key.",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);

  try {
    if (config.api === "anthropic") {
      const baseUrl = (config.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
      const resp = await fetch(`${baseUrl}/v1/models`, {
        headers: {
          "x-api-key": cred.apiKey ?? "",
          "anthropic-version": "2023-06-01",
          ...(config.headers ?? {}),
        },
        signal: controller.signal,
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        return {
          ok: false,
          latencyMs: Date.now() - started,
          error: `HTTP ${resp.status}: ${text.slice(0, 180)}`,
        };
      }
      const data = (await resp.json()) as { data?: unknown[] };
      return {
        ok: true,
        latencyMs: Date.now() - started,
        modelCount: Array.isArray(data.data) ? data.data.length : undefined,
      };
    }

    if (config.api === "gemini") {
      const baseUrl = (
        config.baseUrl || "https://generativelanguage.googleapis.com/v1beta"
      ).replace(/\/+$/, "");
      const headers: Record<string, string> = { ...(config.headers ?? {}) };
      if (cred.accessToken) {
        const token = (await refreshGoogleAccessTokenIfNeeded()) || cred.accessToken;
        headers.Authorization = `Bearer ${token}`;
      } else if (cred.apiKey) {
        headers["x-goog-api-key"] = cred.apiKey;
      }
      const resp = await fetch(`${baseUrl}/models`, {
        headers,
        signal: controller.signal,
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        return {
          ok: false,
          latencyMs: Date.now() - started,
          error: `HTTP ${resp.status}: ${text.slice(0, 180)}`,
        };
      }
      const data = (await resp.json()) as { models?: unknown[] };
      return {
        ok: true,
        latencyMs: Date.now() - started,
        modelCount: Array.isArray(data.models) ? data.models.length : undefined,
      };
    }

    // OpenAI-compatible (OpenAI, OpenRouter, xAI, DeepSeek, Groq, Together, GitHub Models, Ollama, LM Studio, vLLM)
    const baseUrl = (config.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    const headers: Record<string, string> = { ...(config.headers ?? {}) };
    const token = cred.accessToken ?? cred.apiKey;
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const resp = await fetch(`${baseUrl}/models`, {
      headers,
      signal: controller.signal,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: `HTTP ${resp.status}: ${text.slice(0, 180)}`,
      };
    }
    const data = (await resp.json()) as { data?: unknown[] } | unknown[];
    const count = Array.isArray(data)
      ? data.length
      : Array.isArray((data as { data?: unknown[] }).data)
      ? (data as { data: unknown[] }).data.length
      : undefined;
    return {
      ok: true,
      latencyMs: Date.now() - started,
      modelCount: count,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface ModelRateLimitInfo {
  requestsLimit?: string;
  requestsRemaining?: string;
  tokensLimit?: string;
  tokensRemaining?: string;
  resetRequests?: string;
  resetTokens?: string;
  retryAfter?: string;
  inferredTier?: "free" | "paid" | "local";
}

export interface ModelHealthResult {
  ok: boolean;
  status: "ready" | "unauthenticated" | "unreachable" | "not_found" | "tier_locked" | "error";
  provider: string;
  model: string;
  latencyMs: number;
  message: string;
  warmedUp?: boolean;
  tierLocked?: boolean;
  rateLimits?: ModelRateLimitInfo;
  chatSummary?: string;
}

function cleanHeader(headers: Headers, ...names: string[]): string | undefined {
  for (const name of names) {
    const val = headers.get(name)?.trim();
    if (val) return val;
  }
  return undefined;
}

/**
 * Extracts normalized rate-limit telemetry from provider HTTP response headers
 * (Anthropic `anthropic-ratelimit-*`, OpenAI/Groq/xAI/DeepSeek/OpenRouter `x-ratelimit-*`,
 * and standard `retry-after`).
 */
export function extractRateLimitInfo(headers: Headers): ModelRateLimitInfo | undefined {
  const requestsLimit = cleanHeader(
    headers,
    "anthropic-ratelimit-requests-limit",
    "x-ratelimit-limit-requests",
    "x-ratelimit-limit"
  );
  const requestsRemaining = cleanHeader(
    headers,
    "anthropic-ratelimit-requests-remaining",
    "x-ratelimit-remaining-requests",
    "x-ratelimit-remaining"
  );
  const resetRequests = cleanHeader(
    headers,
    "anthropic-ratelimit-requests-reset",
    "x-ratelimit-reset-requests",
    "x-ratelimit-reset"
  );
  const tokensLimit = cleanHeader(
    headers,
    "anthropic-ratelimit-tokens-limit",
    "anthropic-ratelimit-input-tokens-limit",
    "x-ratelimit-limit-tokens"
  );
  const tokensRemaining = cleanHeader(
    headers,
    "anthropic-ratelimit-tokens-remaining",
    "anthropic-ratelimit-input-tokens-remaining",
    "x-ratelimit-remaining-tokens"
  );
  const resetTokens = cleanHeader(
    headers,
    "anthropic-ratelimit-tokens-reset",
    "anthropic-ratelimit-input-tokens-reset",
    "x-ratelimit-reset-tokens"
  );
  const retryAfter = cleanHeader(headers, "retry-after");

  if (
    !requestsLimit &&
    !requestsRemaining &&
    !resetRequests &&
    !tokensLimit &&
    !tokensRemaining &&
    !resetTokens &&
    !retryAfter
  ) {
    return undefined;
  }

  return {
    ...(requestsLimit ? { requestsLimit } : {}),
    ...(requestsRemaining ? { requestsRemaining } : {}),
    ...(resetRequests ? { resetRequests } : {}),
    ...(tokensLimit ? { tokensLimit } : {}),
    ...(tokensRemaining ? { tokensRemaining } : {}),
    ...(resetTokens ? { resetTokens } : {}),
    ...(retryAfter ? { retryAfter } : {}),
  };
}

function formatNumericHeader(raw: string): string {
  const n = Number(raw);
  if (Number.isFinite(n) && /^\d+$/.test(raw.trim())) {
    return n.toLocaleString("en-US");
  }
  return raw;
}

/**
 * Formats extracted rate-limit headers into a concise, human-readable summary string.
 */
export function formatRateLimitSummary(info?: ModelRateLimitInfo): string | undefined {
  if (!info) return undefined;
  const parts: string[] = [];

  if (info.requestsRemaining && info.requestsLimit) {
    parts.push(
      `${formatNumericHeader(info.requestsRemaining)}/${formatNumericHeader(info.requestsLimit)} req remaining`
    );
  } else if (info.requestsLimit) {
    parts.push(`${formatNumericHeader(info.requestsLimit)} req limit`);
  } else if (info.requestsRemaining) {
    parts.push(`${formatNumericHeader(info.requestsRemaining)} req remaining`);
  }

  if (info.tokensRemaining && info.tokensLimit) {
    parts.push(
      `${formatNumericHeader(info.tokensRemaining)}/${formatNumericHeader(info.tokensLimit)} tok remaining`
    );
  } else if (info.tokensLimit) {
    parts.push(`${formatNumericHeader(info.tokensLimit)} tok limit`);
  } else if (info.tokensRemaining) {
    parts.push(`${formatNumericHeader(info.tokensRemaining)} tok remaining`);
  }

  if (info.retryAfter) {
    parts.push(`retry after ${info.retryAfter}`);
  }

  return parts.length > 0 ? parts.join(" • ") : undefined;
}

function isGeminiFreeTierZeroQuota(status: number, bodyText: string): boolean {
  return (
    status === 429 &&
    /free_tier|free tier/i.test(bodyText) &&
    /\blimit:\s*0\b/i.test(bodyText)
  );
}

function isBillingOrTierLocked(status: number, bodyText: string): boolean {
  if (status === 402) return true;
  if (status === 400 && /credit balance is too low/i.test(bodyText)) return true;
  return (
    (status === 403 || status === 429) &&
    /(insufficient_quota|credit balance is too low|billing|paid tier|requires a paid|upgrade|subscription|not enabled)/i.test(
      bodyText
    )
  );
}

/**
 * Performs a zero-token preflight check verifying provider auth, endpoint reachability,
 * and model availability. When `warmUp: true`, runs a minimal warm-up probe (local Ollama
 * model preload or 1-token cloud probe) to capture live rate-limit headers and detect
 * billing/free-tier locks before starting a turn.
 */
export async function checkModelHealth(
  providerConfig: ProviderConfig,
  modelId: string,
  options: { warmUp?: boolean } = {}
): Promise<ModelHealthResult> {
  const started = Date.now();
  const provider = providerConfig.id;
  const spec = `${provider}/${modelId}`;
  const cred = resolveProviderCredential(providerConfig);
  const local = isLocalProvider(providerConfig);

  if (cred.source === "none" && !local) {
    return {
      ok: false,
      status: "unauthenticated",
      provider,
      model: spec,
      latencyMs: Date.now() - started,
      message: `Not logged in to ${providerConfig.name || provider}. Open Settings (⌘,) → Providers to sign in.`,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.warmUp ? 25_000 : 8_000);

  try {
    // 1. Local Ollama: check /api/tags and optionally preload weights into RAM/GPU (0 tokens)
    if (provider === "ollama") {
      const rootUrl = (providerConfig.baseUrl || "http://127.0.0.1:11434/v1")
        .replace(/\/+$/, "")
        .replace(/\/v1$/, "");
      const tagsRes = await fetch(`${rootUrl}/api/tags`, { signal: controller.signal });
      if (!tagsRes.ok) {
        return {
          ok: false,
          status: "unreachable",
          provider,
          model: spec,
          latencyMs: Date.now() - started,
          message: `Ollama returned HTTP ${tagsRes.status} at ${rootUrl}`,
        };
      }
      const tagsJson = (await tagsRes.json()) as { models?: Array<{ name: string }> };
      const installed = (tagsJson.models ?? []).map((m) => m.name);
      const found = installed.some(
        (n) => n === modelId || n === `${modelId}:latest` || n.split(":")[0] === modelId
      );
      if (installed.length > 0 && !found) {
        return {
          ok: false,
          status: "not_found",
          provider,
          model: spec,
          latencyMs: Date.now() - started,
          message: `Model "${modelId}" is not installed in Ollama. Run \`ollama pull ${modelId}\`.`,
        };
      }

      if (options.warmUp) {
        const warmRes = await fetch(`${rootUrl}/api/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: modelId, prompt: "", keep_alive: "10m" }),
          signal: controller.signal,
        });
        const latencyMs = Date.now() - started;
        if (!warmRes.ok) {
          return {
            ok: false,
            status: "error",
            provider,
            model: spec,
            latencyMs,
            message: `Ollama warm-up failed (HTTP ${warmRes.status})`,
          };
        }
        return {
          ok: true,
          status: "ready",
          provider,
          model: spec,
          latencyMs,
          warmedUp: true,
          rateLimits: { inferredTier: "local" },
          message: `Ollama model warmed & loaded in memory (${latencyMs}ms)`,
          chatSummary: `Warm-up succeeded for ${spec} (${latencyMs}ms) — local Ollama model loaded in memory (no cloud rate limits).`,
        };
      }

      const latencyMs = Date.now() - started;
      return {
        ok: true,
        status: "ready",
        provider,
        model: spec,
        latencyMs,
        message: `Ollama ready (${latencyMs}ms)`,
      };
    }

    // 2. Google Gemini: GET /v1beta/models/<id> (0 tokens) + optional 1-token warm-up probe
    if (providerConfig.api === "gemini") {
      const baseUrl = (
        providerConfig.baseUrl || "https://generativelanguage.googleapis.com/v1beta"
      ).replace(/\/+$/, "");
      const modelPath = modelId.startsWith("models/") ? modelId : `models/${modelId}`;
      const headers: Record<string, string> = { ...(providerConfig.headers ?? {}) };
      if (cred.accessToken) {
        const token = (await refreshGoogleAccessTokenIfNeeded()) || cred.accessToken;
        headers.Authorization = `Bearer ${token}`;
      } else if (cred.apiKey) {
        headers["x-goog-api-key"] = cred.apiKey;
      }
      const res = await fetch(`${baseUrl}/${modelPath}`, { headers, signal: controller.signal });
      const latencyMs = Date.now() - started;
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          status: "unauthenticated",
          provider,
          model: spec,
          latencyMs,
          message: `Gemini rejected credentials (HTTP ${res.status}). Re-authorize in Settings.`,
        };
      }
      if (res.status === 404) {
        return {
          ok: false,
          status: "not_found",
          provider,
          model: spec,
          latencyMs,
          message: `Gemini model "${modelId}" was not found (404). Pick an active model from the dropdown.`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          status: "error",
          provider,
          model: spec,
          latencyMs,
          message: `Gemini health check failed (HTTP ${res.status}).`,
        };
      }

      if (options.warmUp) {
        const warmRes = await fetch(`${baseUrl}/${modelPath}:generateContent`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "ok" }] }],
            generationConfig: { maxOutputTokens: 1 },
          }),
          signal: controller.signal,
        });
        const warmLatencyMs = Date.now() - started;
        const rateLimits = extractRateLimitInfo(warmRes.headers);
        const rlSummary = formatRateLimitSummary(rateLimits);

        if (!warmRes.ok) {
          const errText = await warmRes.text().catch(() => "");
          if (isGeminiFreeTierZeroQuota(warmRes.status, errText)) {
            const msg = `Gemini model "${modelId}" requires a Paid Tier API key (Free Tier quota is 0).`;
            return {
              ok: false,
              status: "tier_locked",
              tierLocked: true,
              provider,
              model: spec,
              latencyMs: warmLatencyMs,
              rateLimits: { ...(rateLimits ?? {}), inferredTier: "free" },
              message: msg,
              chatSummary: `Warm-up blocked for ${spec} (${warmLatencyMs}ms): Free Tier quota limit is 0 for this model. Add a Paid Tier API key in Settings (⌘,) → Providers → Google Gemini, or switch to a Free-Tier Flash model.`,
            };
          }
          if (isBillingOrTierLocked(warmRes.status, errText)) {
            const msg = `Gemini model "${modelId}" is not available on your current plan (HTTP ${warmRes.status}).`;
            return {
              ok: false,
              status: "tier_locked",
              tierLocked: true,
              provider,
              model: spec,
              latencyMs: warmLatencyMs,
              rateLimits,
              message: msg,
              chatSummary: `Warm-up blocked for ${spec} (${warmLatencyMs}ms): HTTP ${warmRes.status} billing/tier restriction.${rlSummary ? ` Rate limits: ${rlSummary}.` : ""} Check Settings (⌘,) → Providers → Google Gemini.`,
            };
          }
          if (warmRes.status === 429) {
            const retryMatch = errText.match(/Please retry in ([^.\n"]+)/i);
            const retryNote = retryMatch ? ` Retry in ${retryMatch[1].trim()}.` : "";
            return {
              ok: false,
              status: "error",
              provider,
              model: spec,
              latencyMs: warmLatencyMs,
              rateLimits,
              message: `Gemini rate limited (429).${retryNote}`,
              chatSummary: `Warm-up hit rate limit for ${spec} (${warmLatencyMs}ms): HTTP 429.${rlSummary ? ` Rate limits: ${rlSummary}.` : ""}${retryNote}`,
            };
          }
          return {
            ok: false,
            status: warmRes.status === 401 || warmRes.status === 403 ? "unauthenticated" : "error",
            provider,
            model: spec,
            latencyMs: warmLatencyMs,
            rateLimits,
            message: `Gemini warm-up failed (HTTP ${warmRes.status}).`,
            chatSummary: `Warm-up failed for ${spec} (${warmLatencyMs}ms): HTTP ${warmRes.status}.${rlSummary ? ` Rate limits: ${rlSummary}.` : ""}`,
          };
        }

        return {
          ok: true,
          status: "ready",
          provider,
          model: spec,
          latencyMs: warmLatencyMs,
          warmedUp: true,
          rateLimits,
          message: rlSummary
            ? `Gemini warmed (${warmLatencyMs}ms) • ${rlSummary}`
            : `Gemini warmed & verified (${warmLatencyMs}ms)`,
          chatSummary: rlSummary
            ? `Warm-up succeeded for ${spec} (${warmLatencyMs}ms) — Rate limits: ${rlSummary}.`
            : `Warm-up succeeded for ${spec} (${warmLatencyMs}ms) — Verified active on your current API key (Google Gemini does not return rate-limit headers on successful responses).`,
        };
      }

      return {
        ok: true,
        status: "ready",
        provider,
        model: spec,
        latencyMs,
        message: `Gemini ready (${latencyMs}ms)`,
      };
    }

    // 3. Anthropic: GET /v1/models/<id> (0 tokens) + optional 1-token warm-up probe
    if (providerConfig.api === "anthropic") {
      const baseUrl = (providerConfig.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
      const anthropicHeaders: Record<string, string> = {
        "x-api-key": cred.apiKey ?? "",
        "anthropic-version": "2023-06-01",
        ...(providerConfig.headers ?? {}),
      };
      const res = await fetch(`${baseUrl}/v1/models/${encodeURIComponent(modelId)}`, {
        headers: anthropicHeaders,
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          status: "unauthenticated",
          provider,
          model: spec,
          latencyMs,
          message: `Anthropic rejected API key (HTTP ${res.status}).`,
        };
      }
      if (res.status === 404) {
        return {
          ok: false,
          status: "not_found",
          provider,
          model: spec,
          latencyMs,
          message: `Anthropic model "${modelId}" not found (404).`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          status: "error",
          provider,
          model: spec,
          latencyMs,
          message: `Anthropic health check failed (HTTP ${res.status}).`,
        };
      }

      if (options.warmUp) {
        const warmRes = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { ...anthropicHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: modelId,
            max_tokens: 1,
            messages: [{ role: "user", content: "ok" }],
          }),
          signal: controller.signal,
        });
        const warmLatencyMs = Date.now() - started;
        const rateLimits = extractRateLimitInfo(warmRes.headers);
        const rlSummary = formatRateLimitSummary(rateLimits);

        if (!warmRes.ok) {
          const errText = await warmRes.text().catch(() => "");
          if (isBillingOrTierLocked(warmRes.status, errText)) {
            const msg = `Anthropic billing/credit limit prevented running "${modelId}" (HTTP ${warmRes.status}).`;
            return {
              ok: false,
              status: "tier_locked",
              tierLocked: true,
              provider,
              model: spec,
              latencyMs: warmLatencyMs,
              rateLimits,
              message: msg,
              chatSummary: `Warm-up blocked for ${spec} (${warmLatencyMs}ms): Billing or credit balance restriction (HTTP ${warmRes.status}).${rlSummary ? ` Rate limits: ${rlSummary}.` : ""} Check Settings (⌘,) → Providers → Anthropic.`,
            };
          }
          return {
            ok: false,
            status: warmRes.status === 401 || warmRes.status === 403 ? "unauthenticated" : "error",
            provider,
            model: spec,
            latencyMs: warmLatencyMs,
            rateLimits,
            message: `Anthropic warm-up failed (HTTP ${warmRes.status}).`,
            chatSummary: `Warm-up failed for ${spec} (${warmLatencyMs}ms): HTTP ${warmRes.status}.${rlSummary ? ` Rate limits: ${rlSummary}.` : ""}`,
          };
        }

        return {
          ok: true,
          status: "ready",
          provider,
          model: spec,
          latencyMs: warmLatencyMs,
          warmedUp: true,
          rateLimits: rateLimits ? { ...rateLimits, inferredTier: "paid" } : { inferredTier: "paid" },
          message: rlSummary
            ? `Anthropic warmed (${warmLatencyMs}ms) • ${rlSummary}`
            : `Anthropic warmed & verified (${warmLatencyMs}ms)`,
          chatSummary: rlSummary
            ? `Warm-up succeeded for ${spec} (${warmLatencyMs}ms) — Rate limits: ${rlSummary}.`
            : `Warm-up succeeded for ${spec} (${warmLatencyMs}ms) — Verified active on your Anthropic API key.`,
        };
      }

      return {
        ok: true,
        status: "ready",
        provider,
        model: spec,
        latencyMs,
        message: `Anthropic ready (${latencyMs}ms)`,
      };
    }

    // 4. OpenAI-compatible (OpenAI, xAI, OpenRouter, DeepSeek, Groq, Together, LM Studio, vLLM)
    const baseUrl = (providerConfig.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    const headers: Record<string, string> = { ...(providerConfig.headers ?? {}) };
    const token = cred.accessToken ?? cred.apiKey;
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`${baseUrl}/models`, { headers, signal: controller.signal });
    const latencyMs = Date.now() - started;
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: "unauthenticated",
        provider,
        model: spec,
        latencyMs,
        message: `${providerConfig.name || provider} rejected credentials (HTTP ${res.status}).`,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: "error",
        provider,
        model: spec,
        latencyMs,
        message: `${providerConfig.name || provider} returned HTTP ${res.status}.`,
      };
    }

    if (options.warmUp) {
      if (local) {
        return {
          ok: true,
          status: "ready",
          provider,
          model: spec,
          latencyMs,
          warmedUp: true,
          rateLimits: { inferredTier: "local" },
          message: `${providerConfig.name || provider} warmed (${latencyMs}ms)`,
          chatSummary: `Warm-up succeeded for ${spec} (${latencyMs}ms) — local endpoint reachable (no cloud rate limits).`,
        };
      }

      const useMaxCompletionTokens = provider === "openai" && /^(o\d|gpt-5)/i.test(modelId);
      const warmBody: Record<string, unknown> = {
        model: modelId,
        messages: [{ role: "user", content: "ok" }],
        ...(useMaxCompletionTokens ? { max_completion_tokens: 16 } : { max_tokens: 1 }),
      };

      const warmRes = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(warmBody),
        signal: controller.signal,
      });
      const warmLatencyMs = Date.now() - started;
      const rateLimits = extractRateLimitInfo(warmRes.headers);
      const rlSummary = formatRateLimitSummary(rateLimits);
      const providerLabel = providerConfig.name || provider;

      if (!warmRes.ok) {
        const errText = await warmRes.text().catch(() => "");
        if (isBillingOrTierLocked(warmRes.status, errText)) {
          const msg = `${providerLabel} requires billing/plan access for "${modelId}" (HTTP ${warmRes.status}).`;
          return {
            ok: false,
            status: "tier_locked",
            tierLocked: true,
            provider,
            model: spec,
            latencyMs: warmLatencyMs,
            rateLimits,
            message: msg,
            chatSummary: `Warm-up blocked for ${spec} (${warmLatencyMs}ms): Billing or quota restriction (HTTP ${warmRes.status}).${rlSummary ? ` Rate limits: ${rlSummary}.` : ""} Check Settings (⌘,) → Providers → ${providerLabel}.`,
          };
        }
        return {
          ok: false,
          status: warmRes.status === 401 || warmRes.status === 403 ? "unauthenticated" : "error",
          provider,
          model: spec,
          latencyMs: warmLatencyMs,
          rateLimits,
          message: `${providerLabel} warm-up failed (HTTP ${warmRes.status}).`,
          chatSummary: `Warm-up failed for ${spec} (${warmLatencyMs}ms): HTTP ${warmRes.status}.${rlSummary ? ` Rate limits: ${rlSummary}.` : ""}`,
        };
      }

      return {
        ok: true,
        status: "ready",
        provider,
        model: spec,
        latencyMs: warmLatencyMs,
        warmedUp: true,
        rateLimits,
        message: rlSummary
          ? `${providerLabel} warmed (${warmLatencyMs}ms) • ${rlSummary}`
          : `${providerLabel} warmed & verified (${warmLatencyMs}ms)`,
        chatSummary: rlSummary
          ? `Warm-up succeeded for ${spec} (${warmLatencyMs}ms) — Rate limits: ${rlSummary}.`
          : `Warm-up succeeded for ${spec} (${warmLatencyMs}ms) — Verified active on your ${providerLabel} API key (provider did not return rate-limit headers).`,
      };
    }

    return {
      ok: true,
      status: "ready",
      provider,
      model: spec,
      latencyMs,
      message: `${providerConfig.name || provider} ready (${latencyMs}ms)`,
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: "unreachable",
      provider,
      model: spec,
      latencyMs,
      message: local
        ? `Local server "${providerConfig.name || provider}" is not reachable (${msg}).`
        : `Could not reach ${providerConfig.name || provider}: ${msg}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
