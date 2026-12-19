import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import {
  checkModelHealth,
  extractRateLimitInfo,
  formatRateLimitSummary,
} from "../src/providers/health.js";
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("extracts and formats Anthropic, OpenAI, and empty rate-limit headers", () => {
    const anthropicHeaders = new Headers({
      "anthropic-ratelimit-requests-limit": "1000",
      "anthropic-ratelimit-requests-remaining": "999",
      "anthropic-ratelimit-input-tokens-limit": "80000",
      "anthropic-ratelimit-input-tokens-remaining": "79500",
    });
    const aInfo = extractRateLimitInfo(anthropicHeaders);
    expect(aInfo?.requestsLimit).toBe("1000");
    expect(aInfo?.requestsRemaining).toBe("999");
    expect(aInfo?.tokensLimit).toBe("80000");
    expect(formatRateLimitSummary(aInfo)).toBe("999/1,000 req remaining • 79,500/80,000 tok remaining");

    const openaiHeaders = new Headers({
      "x-ratelimit-limit-requests": "500",
      "x-ratelimit-remaining-requests": "498",
      "x-ratelimit-limit-tokens": "30000",
      "x-ratelimit-remaining-tokens": "29990",
    });
    const oInfo = extractRateLimitInfo(openaiHeaders);
    expect(formatRateLimitSummary(oInfo)).toBe("498/500 req remaining • 29,990/30,000 tok remaining");

    expect(extractRateLimitInfo(new Headers())).toBeUndefined();
    expect(formatRateLimitSummary(undefined)).toBeUndefined();
  });

  it("detects Gemini Free Tier limit: 0 during warm-up and formats a chat notice", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: "models/gemini-4-neon" }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message:
                "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-4-neon",
            },
          }),
          { status: 429 }
        )
      );
    vi.stubGlobal("fetch", fetchMock);

    const res = await checkModelHealth(
      {
        ...DEFAULT_CONFIG.providers.gemini,
        apiKey: "FAKE_TESTER_GEMINI_FREE_KEY",
      },
      "gemini-4-neon",
      { warmUp: true }
    );

    expect(res.ok).toBe(false);
    expect(res.status).toBe("tier_locked");
    expect(res.tierLocked).toBe(true);
    expect(res.rateLimits?.inferredTier).toBe("free");
    expect(res.chatSummary).toContain("Free Tier quota limit is 0");
    expect(res.chatSummary).toContain("Settings (⌘,) → Providers → Google Gemini");
  });

  it("returns rate-limit headers in chatSummary when warming up Anthropic and OpenAI models", async () => {
    const fetchMock = vi
      .fn()
      // Anthropic GET model + POST messages
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "claude-sonnet-4-5" }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "msg_1" }), {
          status: 200,
          headers: {
            "anthropic-ratelimit-requests-limit": "50",
            "anthropic-ratelimit-requests-remaining": "49",
            "anthropic-ratelimit-tokens-limit": "40000",
            "anthropic-ratelimit-tokens-remaining": "39990",
          },
        })
      )
      // OpenAI GET models + POST chat/completions
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "chatcmpl_1" }), {
          status: 200,
          headers: {
            "x-ratelimit-limit-requests": "5000",
            "x-ratelimit-remaining-requests": "4999",
            "x-ratelimit-limit-tokens": "450000",
            "x-ratelimit-remaining-tokens": "449980",
          },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const anthropicRes = await checkModelHealth(
      {
        ...DEFAULT_CONFIG.providers.anthropic,
        apiKey: "FAKE_TESTER_ANTHROPIC_KEY",
      },
      "claude-sonnet-4-5",
      { warmUp: true }
    );
    expect(anthropicRes.ok).toBe(true);
    expect(anthropicRes.warmedUp).toBe(true);
    expect(anthropicRes.chatSummary).toContain("49/50 req remaining • 39,990/40,000 tok remaining");

    const openaiRes = await checkModelHealth(
      {
        ...DEFAULT_CONFIG.providers.openai,
        apiKey: "FAKE_TESTER_OPENAI_KEY",
      },
      "gpt-4.1",
      { warmUp: true }
    );
    expect(openaiRes.ok).toBe(true);
    expect(openaiRes.warmedUp).toBe(true);
    expect(openaiRes.chatSummary).toContain("4,999/5,000 req remaining • 449,980/450,000 tok remaining");
  });
});
