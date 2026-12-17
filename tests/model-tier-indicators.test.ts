import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import { ModelRouter } from "../src/providers/router.js";
import type { AnvilConfig, ModelCallParams, ModelProvider, ProviderConfig, StreamEvent } from "../src/types.js";

describe("Model Tier Indicators & Dynamic Paid-Tier Locking", () => {
  it("marks a model tierLocked when Free Tier limit: 0 is returned and clears lock on credential change", async () => {
    const cfg: AnvilConfig = {
      ...DEFAULT_CONFIG,
      providers: {
        ...DEFAULT_CONFIG.providers,
        gemini: {
          ...DEFAULT_CONFIG.providers.gemini,
          apiKey: "FAKE_TESTER_FREE_TIER_KEY_01",
        },
      },
    };
    const router = new ModelRouter(cfg);

    const mockGemini: ModelProvider = {
      id: "gemini",
      name: "Mock Gemini",
      api: "gemini",
      async *stream(_params: ModelCallParams, _config: ProviderConfig): AsyncGenerator<StreamEvent> {
        yield {
          type: "error",
          error: new Error(
            'Gemini model "gemini-4-neon" requires a Paid Tier API key (Free Tier quota limit is 0).'
          ),
          retryable: false,
          statusCode: 429,
        };
      },
      async listModels(): Promise<
        Array<{
          id: string;
          provider: string;
          name: string;
          contextWindow: number;
          maxOutputTokens: number;
          supportsTools: boolean;
        }>
      > {
        return [
          {
            id: "gemini-4-neon",
            provider: "gemini",
            name: "Gemini 4 Neon",
            contextWindow: 1_000_000,
            maxOutputTokens: 65_536,
            supportsTools: true,
          },
          {
            id: "gemini-3.5-flash-lite",
            provider: "gemini",
            name: "Gemini 3.5 Flash Lite",
            contextWindow: 1_000_000,
            maxOutputTokens: 65_536,
            supportsTools: true,
          },
        ];
      },
    };
    router.registerProvider(mockGemini);

    const events: StreamEvent[] = [];
    for await (const ev of router.streamWithFallback("gemini/gemini-4-neon", {
      systemPrompt: "hi",
      messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
      tools: [],
    })) {
      events.push(ev);
    }
    expect(events.some((e) => e.type === "error")).toBe(true);

    const discovered = await router.discoverModels(true);
    const neon = discovered.find((m) => m.provider === "gemini" && m.id === "gemini-4-neon");
    const flash = discovered.find((m) => m.provider === "gemini" && m.id === "gemini-3.5-flash-lite");

    expect(neon?.tierLocked).toBe(true);
    expect(neon?.pricingTier).toBe("paid");
    expect(neon?.upgradeUrl).toContain("aistudio.google.com");
    expect(flash?.tierLocked).toBeUndefined();

    // Upgrading to a new Paid Tier API key automatically clears the lock
    router.updateConfig({
      ...cfg,
      providers: {
        ...cfg.providers,
        gemini: {
          ...cfg.providers.gemini,
          apiKey: "FAKE_TESTER_PAID_TIER_KEY_02",
        },
      },
    });
    const afterUpgrade = await router.discoverModels(true);
    const neonUnlocked = afterUpgrade.find((m) => m.provider === "gemini" && m.id === "gemini-4-neon");
    expect(neonUnlocked?.tierLocked).toBeUndefined();
  });
});
