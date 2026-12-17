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

export interface ModelHealthResult {
  ok: boolean;
  status: "ready" | "unauthenticated" | "unreachable" | "not_found" | "error";
  provider: string;
  model: string;
  latencyMs: number;
  message: string;
  warmedUp?: boolean;
}

/**
 * Performs a zero-token preflight check verifying provider auth, endpoint reachability,
 * and model availability. For local Ollama models, optionally preloads weights into memory
 * (`warmUp: true`, 0 generated tokens) so the first prompt starts streaming immediately.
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
          message: `Ollama model warmed & loaded in memory (${latencyMs}ms)`,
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

    // 2. Google Gemini: GET /v1beta/models/<id> (0 tokens, verifies auth + model existence)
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
      return {
        ok: true,
        status: "ready",
        provider,
        model: spec,
        latencyMs,
        message: `Gemini ready (${latencyMs}ms)`,
      };
    }

    // 3. Anthropic: GET /v1/models/<id> (0 tokens)
    if (providerConfig.api === "anthropic") {
      const baseUrl = (providerConfig.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
      const res = await fetch(`${baseUrl}/v1/models/${encodeURIComponent(modelId)}`, {
        headers: {
          "x-api-key": cred.apiKey ?? "",
          "anthropic-version": "2023-06-01",
          ...(providerConfig.headers ?? {}),
        },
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
