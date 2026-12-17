import { describe, expect, it } from "vitest";
import { diagnoseLatency, formatDurationMs, LatencyTracker } from "../src/core/latency.js";
import type { TurnLatencyMetrics } from "../src/types.js";

function sampleMetric(overrides: Partial<TurnLatencyMetrics> = {}): TurnLatencyMetrics {
  return {
    model: "gemini/gemini-3.5-flash-lite",
    effort: "medium",
    preflightMs: 12,
    httpHeadersMs: 240,
    ttftMs: 420,
    firstTextMs: 520,
    thinkingMs: 100,
    streamMs: 1100,
    toolMs: 0,
    totalMs: 1120,
    steps: 1,
    outputTokens: 80,
    tokensPerSec: 72,
    timestamp: Date.now(),
    ...overrides,
  };
}

describe("LatencyTracker & Diagnostics", () => {
  it("computes rolling averages and p50/p95 percentiles across turns", () => {
    const tracker = new LatencyTracker();
    expect(tracker.getSummary().count).toBe(0);

    tracker.record(sampleMetric({ ttftMs: 200, httpHeadersMs: 100, preflightMs: 10, totalMs: 900 }));
    tracker.record(sampleMetric({ ttftMs: 400, httpHeadersMs: 200, preflightMs: 20, totalMs: 1500 }));
    tracker.record(sampleMetric({ ttftMs: 1000, httpHeadersMs: 300, preflightMs: 30, totalMs: 3000 }));

    const summary = tracker.getSummary();
    expect(summary.count).toBe(3);
    expect(summary.avgTtftMs).toBe(533);
    expect(summary.p50TtftMs).toBe(400);
    expect(summary.p95TtftMs).toBe(1000);
    expect(summary.avgHttpHeadersMs).toBe(200);
    expect(summary.avgPreflightMs).toBe(20);
    expect(summary.avgTotalMs).toBe(1800);
    expect(summary.p95TotalMs).toBe(3000);
    expect(summary.last?.ttftMs).toBe(1000);
  });

  it("diagnoses thinking wait, high HTTP/TLS queue, and preflight bottlenecks", () => {
    const slowThinking = sampleMetric({
      effort: "high",
      httpHeadersMs: 280,
      ttftMs: 400,
      firstTextMs: 6900,
      thinkingMs: 6500,
      totalMs: 8200,
    });
    const notes1 = diagnoseLatency(slowThinking);
    expect(notes1.some((n) => n.includes("Reasoning phase took"))).toBe(true);

    const slowHttp = sampleMetric({
      httpHeadersMs: 3400,
      ttftMs: 3500,
      firstTextMs: 3500,
      preflightMs: 420,
      tokensPerSec: 12,
      outputTokens: 120,
    });
    const notes2 = diagnoseLatency(slowHttp);
    expect(notes2.some((n) => n.includes("High HTTP/TLS/server-queue latency"))).toBe(true);
    expect(notes2.some((n) => n.includes("Local Anvil preflight took"))).toBe(true);
    expect(notes2.some((n) => n.includes("Low generation throughput"))).toBe(true);
  });

  it("formats durations cleanly and builds a readable /latency report", () => {
    expect(formatDurationMs(undefined)).toBe("—");
    expect(formatDurationMs(345)).toBe("345ms");
    expect(formatDurationMs(1850)).toBe("1.85s");

    const tracker = new LatencyTracker();
    expect(tracker.formatReport("gemini/gemini-3.5-flash-lite", "low")).toContain("no completed turns");

    tracker.record(sampleMetric());
    const report = tracker.formatReport("gemini/gemini-3.5-flash-lite", "medium");
    expect(report).toContain("Preflight (local prep)");
    expect(report).toContain("HTTP Headers (DNS/TLS/Q)");
    expect(report).toContain("TTFT (first token)");
    expect(report).toContain("Total Wall-Clock Turn");
  });
});
