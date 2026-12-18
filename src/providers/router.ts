import crypto from "node:crypto";
import { BUILTIN_MODEL_CATALOG } from "../config/defaults.js";
import type {
  AnvilConfig,
  ModelCallParams,
  ModelInfo,
  ModelPricingTier,
  ModelProvider,
  ProviderConfig,
  StreamEvent,
  TokenUsage,
} from "../types.js";
import { AnthropicProvider } from "./anthropic.js";
import {
  isLocalProvider,
  PROVIDER_AUTH_METADATA,
  resolveProviderCredential,
} from "./auth-store.js";
import { GeminiProvider } from "./gemini.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";

export interface ResolvedModel {
  providerId: string;
  modelId: string;
  spec: string;
  providerConfig: ProviderConfig;
  adapter: ModelProvider;
  info: ModelInfo;
}

export interface FallbackNotice {
  from: string;
  to: string;
  reason: string;
}

interface ObservedTierLock {
  credFingerprint: string;
  reason: string;
}

function detectTierLockReason(message: string, statusCode?: number): string | null {
  if (
    (/free_tier/i.test(message) && /\blimit:\s*0\b/i.test(message)) ||
    /requires a paid tier api key/i.test(message) ||
    /free tier quota limit is 0/i.test(message)
  ) {
    return "Requires Paid Tier API key (Free Tier quota is 0)";
  }
  if (
    statusCode === 403 &&
    /(billing|paid|tier|quota|upgrade|not enabled|access|subscription)/i.test(message)
  ) {
    return "Requires upgraded billing or model access on this provider";
  }
  return null;
}

export class ModelRouter {
  private readonly adapters = new Map<string, ModelProvider>();
  private readonly customProviders = new Map<string, ModelProvider>();
  private readonly tierLocks = new Map<string, ObservedTierLock>();

  constructor(private config: AnvilConfig) {
    const anthropic = new AnthropicProvider();
    const openaiCompat = new OpenAICompatibleProvider();
    const gemini = new GeminiProvider();

    this.adapters.set("anthropic", anthropic);
    this.adapters.set("openai-compatible", openaiCompat);
    this.adapters.set("gemini", gemini);
  }

  private getCredentialFingerprint(providerConfig: ProviderConfig): string {
    const cred = resolveProviderCredential(providerConfig);
    const raw = `${cred.source}:${cred.apiKey ?? cred.accessToken ?? ""}`;
    return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  }

  private getActiveTierLock(spec: string, providerConfig: ProviderConfig): string | null {
    const entry = this.tierLocks.get(spec);
    if (!entry) return null;
    if (entry.credFingerprint !== this.getCredentialFingerprint(providerConfig)) {
      this.tierLocks.delete(spec);
      return null;
    }
    return entry.reason;
  }

  markModelTierLocked(spec: string, reason: string): void {
    const resolved = this.resolveSpec(spec);
    this.tierLocks.set(resolved.spec, {
      credFingerprint: this.getCredentialFingerprint(resolved.providerConfig),
      reason,
    });
  }

  clearTierLock(spec: string): void {
    const resolved = this.resolveSpec(spec);
    this.tierLocks.delete(resolved.spec);
  }

  clearTierLocksForProvider(providerId: string): void {
    const prefix = `${providerId}/`;
    for (const key of Array.from(this.tierLocks.keys())) {
      if (key.startsWith(prefix)) {
        this.tierLocks.delete(key);
      }
    }
  }

  updateConfig(config: AnvilConfig): void {
    this.config = config;
  }

  registerProvider(provider: ModelProvider, providerConfig?: Partial<ProviderConfig>): void {
    this.customProviders.set(provider.id, provider);
    if (!this.config.providers[provider.id]) {
      this.config.providers[provider.id] = {
        id: provider.id,
        name: provider.name,
        api: "custom",
        ...providerConfig,
      };
    }
  }

  /**
   * Resolves aliases (e.g. "fast") or "provider/model" specs (including OpenRouter nested paths like "openrouter/anthropic/claude-sonnet-4.5").
   */
  resolveSpec(specInput: string): ResolvedModel {
    const aliased = this.config.aliases[specInput] ?? specInput;
    let providerId: string;
    let modelId: string;

    const firstSlash = aliased.indexOf("/");
    if (firstSlash !== -1) {
      const candidateProvider = aliased.slice(0, firstSlash);
      if (
        this.config.providers[candidateProvider] ||
        this.customProviders.has(candidateProvider)
      ) {
        providerId = candidateProvider;
        modelId = aliased.slice(firstSlash + 1);
      } else {
        // Default to openrouter if it looks like "vendor/model" without a known provider prefix,
        // otherwise fall back to default provider
        const defaultProvider = this.config.defaultModel.split("/")[0] || "openai";
        providerId = this.config.providers.openrouter ? "openrouter" : defaultProvider;
        modelId = aliased;
      }
    } else {
      // Bare model name: check catalog first, otherwise use default provider
      const catalogHit = BUILTIN_MODEL_CATALOG.find((m) => m.id === aliased);
      providerId =
        catalogHit?.provider ??
        (this.config.defaultModel.includes("/")
          ? this.config.defaultModel.split("/")[0]
          : "anthropic");
      modelId = aliased;
    }

    const providerConfig: ProviderConfig = this.config.providers[providerId] ?? {
      id: providerId,
      name: providerId,
      api: this.customProviders.has(providerId) ? "custom" : "openai-compatible",
    };

    const adapter =
      this.customProviders.get(providerId) ??
      this.adapters.get(providerConfig.api) ??
      this.adapters.get("openai-compatible")!;

    const info = this.getModelInfo(providerId, modelId, providerConfig);

    return {
      providerId,
      modelId,
      spec: `${providerId}/${modelId}`,
      providerConfig,
      adapter,
      info,
    };
  }

  getModelInfo(
    providerId: string,
    modelId: string,
    providerConfig?: ProviderConfig
  ): ModelInfo {
    const base = BUILTIN_MODEL_CATALOG.find(
      (m) => m.provider === providerId && m.id === modelId
    ) ??
      BUILTIN_MODEL_CATALOG.find((m) => m.id === modelId) ?? {
        id: modelId,
        provider: providerId,
        name: modelId,
        contextWindow: 128_000,
        maxOutputTokens: 16_384,
        supportsTools: true,
      };

    const customMeta = providerConfig?.models?.[modelId];
    return {
      ...base,
      ...(customMeta ?? {}),
      id: modelId,
      provider: providerId,
    };
  }

  estimateCost(modelInfo: ModelInfo, usage: TokenUsage): number {
    if (
      modelInfo.inputCostPerMillion === undefined ||
      modelInfo.outputCostPerMillion === undefined
    ) {
      return 0;
    }
    const inputCost = (usage.inputTokens / 1_000_000) * modelInfo.inputCostPerMillion;
    const outputCost = (usage.outputTokens / 1_000_000) * modelInfo.outputCostPerMillion;
    const cacheReadCost =
      ((usage.cacheReadTokens ?? 0) / 1_000_000) * modelInfo.inputCostPerMillion * 0.1;
    return Number((inputCost + outputCost + cacheReadCost).toFixed(6));
  }

  /**
   * Streams a completion with automatic retry (for transient errors) and fallback chain failover.
   */
  async *streamWithFallback(
    primarySpec: string,
    params: Omit<ModelCallParams, "model" | "provider">,
    options?: {
      fallbacks?: string[];
      maxRetriesPerModel?: number;
      onFallback?: (notice: FallbackNotice) => void;
    }
  ): AsyncGenerator<StreamEvent & { resolvedSpec?: string }> {
    const chain = [primarySpec, ...(options?.fallbacks ?? this.config.fallbacks)];
    const uniqueChain = [...new Set(chain)];
    const maxRetries = options?.maxRetriesPerModel ?? 2;

    let lastError: Error | undefined;

    for (let cIdx = 0; cIdx < uniqueChain.length; cIdx++) {
      const spec = uniqueChain[cIdx];
      const resolved = this.resolveSpec(spec);

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (params.signal?.aborted) {
          yield {
            type: "error",
            error: new Error("Request aborted"),
            retryable: false,
          };
          return;
        }

        let yieldedAnyContent = false;
        let retryableError: Error | undefined;
        let fatalError: Error | undefined;

        const callParams: ModelCallParams = {
          ...params,
          model: resolved.modelId,
          provider: resolved.providerId,
        };

        for await (const ev of resolved.adapter.stream(callParams, resolved.providerConfig)) {
          if (
            ev.type === "text_delta" ||
            ev.type === "thinking_delta" ||
            ev.type === "tool_call_start"
          ) {
            yieldedAnyContent = true;
          }

          if (ev.type === "usage") {
            const costUsd = this.estimateCost(resolved.info, ev.usage);
            yield {
              type: "usage",
              usage: { ...ev.usage, costUsd },
              resolvedSpec: resolved.spec,
            };
            continue;
          }

          if (ev.type === "error") {
            const lockReason = detectTierLockReason(ev.error.message, ev.statusCode);
            if (lockReason) {
              this.tierLocks.set(resolved.spec, {
                credFingerprint: this.getCredentialFingerprint(resolved.providerConfig),
                reason: lockReason,
              });
            }
            if (!yieldedAnyContent && ev.retryable) {
              retryableError = ev.error;
              break;
            } else {
              fatalError = ev.error;
              break;
            }
          }

          if (yieldedAnyContent && this.tierLocks.has(resolved.spec)) {
            this.tierLocks.delete(resolved.spec);
          }

          yield { ...ev, resolvedSpec: resolved.spec };
          if (ev.type === "done") return;
        }

        if (retryableError) {
          lastError = retryableError;
          if (attempt < maxRetries) {
            const delayMs = Math.min(800 * Math.pow(2, attempt), 5000);
            await sleep(delayMs, params.signal);
            continue;
          }
          // Exhausted retries for this model -> move to fallback if available
          break;
        }

        if (fatalError) {
          lastError = fatalError;
          // If no content was emitted and we have another model in fallback chain, try it!
          if (!yieldedAnyContent && cIdx < uniqueChain.length - 1) {
            break;
          }
          yield { type: "error", error: fatalError, retryable: false };
          return;
        }

        // Stream ended cleanly
        return;
      }

      if (cIdx < uniqueChain.length - 1 && options?.onFallback) {
        options.onFallback({
          from: spec,
          to: uniqueChain[cIdx + 1],
          reason: lastError?.message ?? "Unknown error",
        });
      }
    }

    yield {
      type: "error",
      error: lastError ?? new Error("All models in provider chain failed"),
      retryable: false,
    };
  }

  /**
   * Lists available models by pinging live API endpoints for connected cloud providers
   * and reachable local servers (Ollama, LM Studio, vLLM).
   * Static catalog metadata is only used to enrich pricing/capabilities — never to advertise
   * models from providers that are not logged in or reachable.
   */
  async discoverModels(includeLive = true): Promise<ModelInfo[]> {
    const models = new Map<string, ModelInfo>();
    const catalogMeta = new Map<string, ModelInfo>();
    for (const m of BUILTIN_MODEL_CATALOG) {
      catalogMeta.set(`${m.provider}/${m.id}`, m);
    }

    if (!includeLive) {
      for (const m of BUILTIN_MODEL_CATALOG) {
        models.set(`${m.provider}/${m.id}`, m);
      }
      for (const [providerId, pConf] of Object.entries(this.config.providers)) {
        if (pConf.enabled === false) continue;
        for (const [mId, meta] of Object.entries(pConf.models ?? {})) {
          models.set(`${providerId}/${mId}`, {
            id: mId,
            provider: providerId,
            name: meta.name ?? mId,
            contextWindow: meta.contextWindow ?? 128_000,
            maxOutputTokens: meta.maxOutputTokens ?? 16_384,
            supportsTools: meta.supportsTools ?? true,
            supportsThinking: meta.supportsThinking,
            supportsVision: meta.supportsVision,
            inputCostPerMillion: meta.inputCostPerMillion,
            outputCostPerMillion: meta.outputCostPerMillion,
          });
        }
      }
      return Array.from(models.values());
    }

    // Live discovery: ping only enabled providers that have valid auth OR run locally
    const checks = Object.values(this.config.providers)
      .filter((p) => p.enabled !== false)
      .map(async (pConf) => {
        const local = isLocalProvider(pConf);
        const cred = resolveProviderCredential(pConf);
        const isAvailable = local || cred.source !== "none";
        if (!isAvailable) return;

        // Always include explicitly user-registered custom models for available providers
        for (const [mId, meta] of Object.entries(pConf.models ?? {})) {
          models.set(`${pConf.id}/${mId}`, {
            id: mId,
            provider: pConf.id,
            name: meta.name ?? mId,
            contextWindow: meta.contextWindow ?? 128_000,
            maxOutputTokens: meta.maxOutputTokens ?? 16_384,
            supportsTools: meta.supportsTools ?? true,
            supportsThinking: meta.supportsThinking,
            supportsVision: meta.supportsVision,
            inputCostPerMillion: meta.inputCostPerMillion,
            outputCostPerMillion: meta.outputCostPerMillion,
          });
        }

        const adapter =
          this.customProviders.get(pConf.id) ?? this.adapters.get(pConf.api);
        const discovered = adapter?.listModels
          ? await adapter.listModels(pConf).catch(() => [])
          : [];

        for (const m of discovered) {
          const key = `${m.provider}/${m.id}`;
          const meta = catalogMeta.get(key);
          const lockReason = this.getActiveTierLock(key, pConf);
          const inferredTier: ModelPricingTier | undefined =
            m.pricingTier ??
            (local
              ? "local"
              : m.id.toLowerCase().endsWith(":free")
                ? "free"
                : lockReason
                  ? "paid"
                  : (m.inputCostPerMillion ?? meta?.inputCostPerMillion ?? 0) > 0
                    ? "paid"
                    : undefined);
          const upgradeUrl = PROVIDER_AUTH_METADATA[pConf.id]?.consoleUrl;
          models.set(key, {
            ...(meta ?? {}),
            ...m,
            contextWindow: m.contextWindow || meta?.contextWindow || 128_000,
            maxOutputTokens: m.maxOutputTokens || meta?.maxOutputTokens || 16_384,
            supportsThinking: m.supportsThinking ?? meta?.supportsThinking,
            supportsVision: m.supportsVision ?? meta?.supportsVision,
            inputCostPerMillion: m.inputCostPerMillion ?? meta?.inputCostPerMillion,
            outputCostPerMillion: m.outputCostPerMillion ?? meta?.outputCostPerMillion,
            ...(inferredTier ? { pricingTier: inferredTier } : {}),
            ...(lockReason ? { tierLocked: true, tierLockReason: lockReason } : {}),
            ...(upgradeUrl ? { upgradeUrl } : {}),
          });
        }

        // If a connected cloud provider didn't implement /models or timed out, expose its configured defaultModel
        if (!local && discovered.length === 0 && pConf.defaultModel) {
          const key = `${pConf.id}/${pConf.defaultModel}`;
          if (!models.has(key)) {
            const meta = catalogMeta.get(key);
            const lockReason = this.getActiveTierLock(key, pConf);
            const upgradeUrl = PROVIDER_AUTH_METADATA[pConf.id]?.consoleUrl;
            models.set(key, {
              ...(meta ?? {
                id: pConf.defaultModel,
                provider: pConf.id,
                name: pConf.defaultModel,
                contextWindow: 128_000,
                maxOutputTokens: 16_384,
                supportsTools: true,
              }),
              ...(lockReason ? { pricingTier: "paid", tierLocked: true, tierLockReason: lockReason } : {}),
              ...(upgradeUrl ? { upgradeUrl } : {}),
            });
          }
        }
      });

    await Promise.allSettled(checks);
    return Array.from(models.values());
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}
