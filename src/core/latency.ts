import type { EffortLevel, LatencySummary, TurnLatencyMetrics } from "../types.js";

const MAX_RECORDED_TURNS = 50;

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return Math.round(sorted[idx]);
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return Math.round(values.reduce((acc, v) => acc + v, 0) / values.length);
}

export function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

/**
 * Tracks per-turn API & agentic loop latency across a session so users and benchmarks
 * can evaluate preflight, HTTP/TLS, TTFT, thinking wait, streaming, and tool execution.
 */
export class LatencyTracker {
  private readonly history: TurnLatencyMetrics[] = [];

  record(metrics: TurnLatencyMetrics): void {
    this.history.push(metrics);
    if (this.history.length > MAX_RECORDED_TURNS) {
      this.history.splice(0, this.history.length - MAX_RECORDED_TURNS);
    }
  }

  clear(): void {
    this.history.length = 0;
  }

  getSummary(): LatencySummary {
    const count = this.history.length;
    if (count === 0) {
      return {
        count: 0,
        avgTtftMs: 0,
        p50TtftMs: 0,
        p95TtftMs: 0,
        avgHttpHeadersMs: 0,
        avgPreflightMs: 0,
        avgTotalMs: 0,
        p95TotalMs: 0,
        recent: [],
      };
    }

    const ttfts = this.history
      .map((m) => m.ttftMs)
      .filter((v): v is number => typeof v === "number" && v >= 0);
    const headers = this.history
      .map((m) => m.httpHeadersMs)
      .filter((v): v is number => typeof v === "number" && v >= 0);
    const preflights = this.history.map((m) => m.preflightMs);
    const totals = this.history.map((m) => m.totalMs);

    return {
      count,
      last: this.history[count - 1],
      avgTtftMs: average(ttfts),
      p50TtftMs: percentile(ttfts, 50),
      p95TtftMs: percentile(ttfts, 95),
      avgHttpHeadersMs: average(headers),
      avgPreflightMs: average(preflights),
      avgTotalMs: average(totals),
      p95TotalMs: percentile(totals, 95),
      recent: this.history.slice(-10),
    };
  }

  formatReport(activeModel: string, activeEffort: EffortLevel): string {
    const summary = this.getSummary();
    if (summary.count === 0 || !summary.last) {
      return [
        "Latency Evaluation (no completed turns yet)",
        `Active model : ${activeModel} (effort: ${activeEffort})`,
        "Send a prompt to record Preflight, HTTP/TLS, TTFT, Thinking, Stream, and Total latency.",
      ].join("\n");
    }

    const last = summary.last;
    const thinkingWaitMs =
      last.firstTextMs !== undefined && last.ttftMs !== undefined
        ? Math.max(0, last.firstTextMs - last.ttftMs)
        : last.thinkingMs;

    const lines: string[] = [
      `Latency Evaluation (${summary.count} turn${summary.count === 1 ? "" : "s"} recorded)`,
      `Last Turn (${last.model} • effort: ${last.effort} • ${last.steps} step${last.steps === 1 ? "" : "s"}):`,
      `  Preflight (local prep)   : ${formatDurationMs(last.preflightMs)}`,
      `  HTTP Headers (DNS/TLS/Q) : ${formatDurationMs(last.httpHeadersMs)}`,
      `  TTFT (first token)       : ${formatDurationMs(last.ttftMs)}`,
      `  First Visible Text       : ${formatDurationMs(last.firstTextMs)}${thinkingWaitMs > 250 ? ` (${formatDurationMs(thinkingWaitMs)} spent thinking)` : ""}`,
      `  LLM Stream Duration      : ${formatDurationMs(last.streamMs)} (${last.outputTokens} tok @ ~${last.tokensPerSec} tok/s)`,
      `  Local Tool Execution     : ${formatDurationMs(last.toolMs)}`,
      `  Total Wall-Clock Turn    : ${formatDurationMs(last.totalMs)}`,
      "",
      "Session Aggregates:",
      `  TTFT   : avg ${formatDurationMs(summary.avgTtftMs)}  |  p50 ${formatDurationMs(summary.p50TtftMs)}  |  p95 ${formatDurationMs(summary.p95TtftMs)}`,
      `  HTTP   : avg ${formatDurationMs(summary.avgHttpHeadersMs)}  |  Preflight avg ${formatDurationMs(summary.avgPreflightMs)}`,
      `  Total  : avg ${formatDurationMs(summary.avgTotalMs)}  |  p95 ${formatDurationMs(summary.p95TotalMs)}`,
    ];

    const diagnostics = diagnoseLatency(last);
    if (diagnostics.length > 0) {
      lines.push("", "Diagnostics:");
      for (const note of diagnostics) {
        lines.push(`  • ${note}`);
      }
    }

    if (summary.recent.length > 1) {
      lines.push("", "Recent Turns (newest last):");
      for (const item of summary.recent.slice(-5)) {
        lines.push(
          `  ${item.model.padEnd(32)} effort=${item.effort.padEnd(6)} http=${formatDurationMs(item.httpHeadersMs).padEnd(7)} ttft=${formatDurationMs(item.ttftMs).padEnd(7)} total=${formatDurationMs(item.totalMs).padEnd(7)} ${item.tokensPerSec} tok/s`
        );
      }
    }

    return lines.join("\n");
  }
}

export function diagnoseLatency(metrics: TurnLatencyMetrics): string[] {
  const notes: string[] = [];
  const thinkingWait =
    metrics.firstTextMs !== undefined && metrics.ttftMs !== undefined
      ? Math.max(0, metrics.firstTextMs - metrics.ttftMs)
      : metrics.thinkingMs;

  if (thinkingWait >= 3000) {
    notes.push(
      `Reasoning phase took ${formatDurationMs(thinkingWait)} before visible text (effort=${metrics.effort}). Lower Effort to "low" or "off" for faster responses.`
    );
  }
  if ((metrics.httpHeadersMs ?? 0) >= 2500) {
    notes.push(
      `High HTTP/TLS/server-queue latency (${formatDurationMs(metrics.httpHeadersMs)}). This wait is upstream at the provider endpoint or network path, not local Anvil overhead.`
    );
  } else if ((metrics.ttftMs ?? 0) - (metrics.httpHeadersMs ?? 0) >= 3000) {
    notes.push(
      `Provider held the stream open for ${formatDurationMs((metrics.ttftMs ?? 0) - (metrics.httpHeadersMs ?? 0))} after HTTP headers before emitting the first token (prefill/prompt processing or silent reasoning).`
    );
  }
  if (metrics.preflightMs >= 250) {
    notes.push(
      `Local Anvil preflight took ${formatDurationMs(metrics.preflightMs)} (hooks, @file attachments, or tool schemas).`
    );
  }
  if (metrics.tokensPerSec > 0 && metrics.tokensPerSec < 20 && metrics.outputTokens > 50) {
    notes.push(
      `Low generation throughput (~${metrics.tokensPerSec} tok/s). Consider a faster Flash/Haiku/Mini model or local quantization.`
    );
  }
  return notes;
}
