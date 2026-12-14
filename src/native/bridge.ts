import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubChildEnv } from "../security/env.js";

export interface NativeStatus {
  available: boolean;
  binaryPath?: string;
  version?: string;
  features: string[];
}

export interface PtyExecResult {
  output: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  usedPty: boolean;
}

export interface NativeGrepHit {
  path: string;
  line: number;
  text: string;
}

export interface NativeHashLine {
  line: number;
  hash: string;
  text: string;
}

export interface NativeHashReadResult {
  binary: boolean;
  sizeBytes?: number;
  strictUtf8?: boolean;
  crlf?: boolean;
  totalLines?: number;
  lines: NativeHashLine[];
}

export interface Bm25Doc {
  id: string;
  text: string;
}

export interface Bm25Hit {
  id: string;
  score: number;
  snippet: string;
}

/**
 * Deterministic 3-hex-char FNV-1a line hash matching Rust `anvil-core::line_hash`.
 */
export function computeLineHash(line: string): string {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  const bytes = Buffer.from(clean, "utf8");
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash & 0xfff).toString(16).padStart(3, "0");
}

function getPackageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Works from both src/native/ and dist/native/
  return path.resolve(here, "..", "..");
}

function findNativeBinary(): string | undefined {
  if (process.env.ANVIL_DISABLE_NATIVE === "1") return undefined;
  const ext = process.platform === "win32" ? ".exe" : "";
  const root = getPackageRoot();

  const dataDir = process.env.ANVIL_DATA_DIR || path.join(os.homedir(), ".local", "share", "anvil");
  const candidates = [
    process.env.ANVIL_NATIVE_BIN,
    path.join(root, "bin", `anvil-core${ext}`),
    path.join(root, "native", "anvil-core", "target", "release", `anvil-core${ext}`),
    path.join(root, "native", "anvil-core", "target", "debug", `anvil-core${ext}`),
    path.join(dataDir, "runtime", "bin", `anvil-core${ext}`),
    path.join(dataDir, "bin", `anvil-core${ext}`),
  ].filter((p): p is string => Boolean(p));

  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

export class NativeBridge {
  private readonly binaryPath?: string;
  private cachedStatus?: NativeStatus;

  constructor(explicitBinaryPath?: string) {
    this.binaryPath = explicitBinaryPath ?? findNativeBinary();
  }

  getStatus(): NativeStatus {
    if (this.cachedStatus) return this.cachedStatus;
    if (!this.binaryPath) {
      this.cachedStatus = { available: false, features: [] };
      return this.cachedStatus;
    }

    try {
      const res = spawnSync(this.binaryPath, ["--req", JSON.stringify({ op: "ping" })], {
        encoding: "utf8",
        timeout: 2000,
      });
      if (res.status === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout.trim()) as {
          ok?: boolean;
          version?: string;
          features?: string[];
        };
        if (parsed.ok) {
          this.cachedStatus = {
            available: true,
            binaryPath: this.binaryPath,
            version: parsed.version,
            features: parsed.features ?? [],
          };
          return this.cachedStatus;
        }
      }
    } catch {
      // fall through
    }
    this.cachedStatus = { available: false, features: [] };
    return this.cachedStatus;
  }

  isAvailable(): boolean {
    return this.getStatus().available;
  }

  private runOneShot<T>(payload: Record<string, unknown>, timeoutMs = 20_000): Promise<T | null> {
    if (!this.isAvailable() || !this.binaryPath) return Promise.resolve(null);
    return new Promise((resolve) => {
      const child = spawn(this.binaryPath!, [], {
        stdio: ["pipe", "pipe", "ignore"],
      });
      let stdout = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(null);
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve(null);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0 || !stdout.trim()) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim()) as T);
        } catch {
          resolve(null);
        }
      });

      child.stdin.write(`${JSON.stringify(payload)}\n`);
      child.stdin.end();
    });
  }

  /**
   * Executes a shell command in a real Rust PTY with process-group reaping & ANSI cleaning.
   * Returns null if native binary is unavailable so caller can fall back to child_process.
   */
  ptyExec(opts: {
    command: string;
    cwd: string;
    timeoutMs: number;
    signal: AbortSignal;
    onProgress?: (chunk: string) => void;
    stripAnsi?: boolean;
  }): Promise<PtyExecResult | null> {
    if (!this.isAvailable() || !this.binaryPath) return Promise.resolve(null);

    return new Promise((resolve) => {
      const child = spawn(this.binaryPath!, [], {
        stdio: ["pipe", "pipe", "ignore"],
        env: scrubChildEnv(process.env),
      });

      let lineBuf = "";
      let accumOutput = "";
      let resolved = false;

      const finish = (res: PtyExecResult | null) => {
        if (resolved) return;
        resolved = true;
        opts.signal.removeEventListener("abort", onAbort);
        resolve(res);
      };

      const onAbort = () => {
        try {
          child.stdin.write("abort\n");
        } catch {
          child.kill("SIGTERM");
        }
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (buf: Buffer) => {
        lineBuf += buf.toString("utf8");
        const lines = lineBuf.split("\n");
        lineBuf = lines.pop() ?? "";
        for (const raw of lines) {
          if (!raw.trim()) continue;
          try {
            const ev = JSON.parse(raw) as Record<string, unknown>;
            if (ev.type === "chunk" && typeof ev.data === "string") {
              accumOutput += ev.data;
              opts.onProgress?.(ev.data);
            } else if (ev.type === "done") {
              finish({
                output: typeof ev.output === "string" ? ev.output : accumOutput,
                exitCode: Number(ev.exitCode ?? 0),
                timedOut: Boolean(ev.timedOut),
                aborted: Boolean(ev.aborted),
                usedPty: true,
              });
            } else if (ev.type === "error") {
              finish(null);
            }
          } catch {
            // ignore non-json line
          }
        }
      });

      child.on("error", () => finish(null));
      child.on("close", () => {
        if (!resolved) {
          finish({
            output: accumOutput,
            exitCode: 0,
            timedOut: false,
            aborted: opts.signal.aborted,
            usedPty: true,
          });
        }
      });

      const req = {
        op: "pty_exec",
        command: opts.command,
        cwd: opts.cwd,
        timeout_ms: opts.timeoutMs,
        strip_ansi: opts.stripAnsi ?? true,
      };
      child.stdin.write(`${JSON.stringify(req)}\n`);
    });
  }

  async grep(opts: {
    pattern: string;
    path: string;
    glob?: string;
    ignoreCase?: boolean;
    maxResults?: number;
  }): Promise<{ hits: NativeGrepHit[]; truncated: boolean } | null> {
    const res = await this.runOneShot<{
      ok: boolean;
      hits?: NativeGrepHit[];
      truncated?: boolean;
    }>({
      op: "grep",
      pattern: opts.pattern,
      path: opts.path,
      glob: opts.glob,
      ignore_case: Boolean(opts.ignoreCase),
      max_results: opts.maxResults ?? 200,
    });
    if (!res?.ok || !res.hits) return null;
    return { hits: res.hits, truncated: Boolean(res.truncated) };
  }

  async glob(opts: {
    pattern: string;
    cwd: string;
    limit?: number;
  }): Promise<{ files: string[]; total: number } | null> {
    const res = await this.runOneShot<{
      ok: boolean;
      files?: string[];
      total?: number;
    }>({
      op: "glob",
      pattern: opts.pattern,
      cwd: opts.cwd,
      limit: opts.limit ?? 200,
    });
    if (!res?.ok || !res.files) return null;
    return { files: res.files, total: res.total ?? res.files.length };
  }

  async hashRead(opts: {
    path: string;
    offset: number;
    limit: number;
  }): Promise<NativeHashReadResult | null> {
    const res = await this.runOneShot<NativeHashReadResult & { ok: boolean }>({
      op: "hash_read",
      path: opts.path,
      offset: opts.offset,
      limit: opts.limit,
    });
    if (!res?.ok) return null;
    return res;
  }

  async bm25Search(query: string, docs: Bm25Doc[], topK = 8): Promise<Bm25Hit[]> {
    const nativeRes = await this.runOneShot<{ ok: boolean; hits?: Bm25Hit[] }>({
      op: "bm25_search",
      query,
      docs,
      top_k: topK,
    });
    if (nativeRes?.ok && nativeRes.hits) {
      return nativeRes.hits;
    }
    return fallbackBm25Search(query, docs, topK);
  }
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((s) => s.length >= 2);
}

/**
 * Pure-TS BM25 fallback matching the Rust implementation.
 */
export function fallbackBm25Search(
  query: string,
  docs: Bm25Doc[],
  topK = 8
): Bm25Hit[] {
  const qTerms = tokenize(query);
  if (qTerms.length === 0 || docs.length === 0) return [];

  const n = docs.length;
  const tokenized = docs.map((d) => tokenize(d.text));
  const avgDl = tokenized.reduce((sum, t) => sum + t.length, 0) / Math.max(1, n);

  const df = new Map<string, number>();
  for (const toks of tokenized) {
    for (const term of new Set(toks)) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }

  const k1 = 1.5;
  const b = 0.75;
  const scored: Array<{ idx: number; score: number }> = [];

  for (let i = 0; i < docs.length; i++) {
    const toks = tokenized[i];
    if (toks.length === 0) continue;
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);

    let score = 0;
    for (const term of qTerms) {
      const f = tf.get(term) ?? 0;
      if (f === 0) continue;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log((n - docFreq + 0.5) / (docFreq + 0.5) + 1);
      score += (idf * (f * (k1 + 1))) / (f + k1 * (1 - b + b * (toks.length / Math.max(1, avgDl))));
    }
    if (score > 0) scored.push({ idx: i, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK).map(({ idx, score }) => {
    const text = docs[idx].text;
    const lower = text.toLowerCase();
    let bestPos = 0;
    for (const t of qTerms) {
      const pos = lower.indexOf(t);
      if (pos !== -1) {
        bestPos = pos;
        break;
      }
    }
    const start = Math.max(0, bestPos - 80);
    const snippet = (start > 0 ? "..." : "") + text.slice(start, start + 420);
    return {
      id: docs[idx].id,
      score: Math.round(score * 1000) / 1000,
      snippet,
    };
  });
}

let sharedBridge: NativeBridge | undefined;
export function getNativeBridge(): NativeBridge {
  if (!sharedBridge) sharedBridge = new NativeBridge();
  return sharedBridge;
}
