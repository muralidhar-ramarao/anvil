import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Headless NDJSON RPC Daemon (`anvil rpc` — macOS GUI backend)", () => {
  it("streams ready snapshot and handles init, command, set_agent, get_context, and shutdown over stdio", async () => {
    const cwd = makeTmpDir();
    const cliJs = path.resolve(process.cwd(), "dist/cli.js");
    expect(fs.existsSync(cliJs)).toBe(true);

    const child = spawn(process.execPath, [cliJs, "rpc", "--no-mcp", "--cwd", cwd], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const received: Array<Record<string, unknown>> = [];
    let buffer = "";
    const waiters: Array<() => void> = [];

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        received.push(JSON.parse(line) as Record<string, unknown>);
        while (waiters.length > 0) waiters.shift()!();
      }
    });

    const waitFor = async (
      predicate: (msg: Record<string, unknown>) => boolean,
      timeoutMs = 5000
    ): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = received.find(predicate);
        if (hit) return hit;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 100);
          waiters.push(() => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      throw new Error(`Timed out waiting for RPC message. Received: ${JSON.stringify(received)}`);
    };

    // 1. Wait for initial `ready` event
    const ready = await waitFor((m) => m.type === "event" && m.event === "ready");
    const readyData = ready.data as Record<string, unknown>;
    expect(readyData.version).toBe("0.3.1");
    expect(readyData.cwd).toBe(cwd);

    // 2. Run `/context` slash command via RPC
    child.stdin.write(
      `${JSON.stringify({ id: "r1", method: "command", params: { input: "/context" } })}\n`
    );
    const cmdResp = await waitFor((m) => m.type === "response" && m.id === "r1");
    expect(cmdResp.ok).toBe(true);
    expect(String((cmdResp.result as Record<string, unknown>).output)).toContain("Context Window");

    // 3. Switch agent to `plan`
    child.stdin.write(
      `${JSON.stringify({ id: "r2", method: "set_agent", params: { agent: "plan" } })}\n`
    );
    const agResp = await waitFor((m) => m.type === "response" && m.id === "r2");
    expect(agResp.ok).toBe(true);
    const agResult = agResp.result as Record<string, unknown>;
    expect((agResult.agent as Record<string, unknown>).name).toBe("plan");

    // 4. Fetch context breakdown directly
    child.stdin.write(`${JSON.stringify({ id: "r3", method: "get_context" })}\n`);
    const ctxResp = await waitFor((m) => m.type === "response" && m.id === "r3");
    expect(ctxResp.ok).toBe(true);
    expect((ctxResp.result as Record<string, unknown>).contextWindow).toBeGreaterThan(0);

    // 5. Graceful shutdown
    child.stdin.write(`${JSON.stringify({ id: "r4", method: "shutdown" })}\n`);
    const shutResp = await waitFor((m) => m.type === "response" && m.id === "r4");
    expect(shutResp.ok).toBe(true);

    await new Promise<void>((resolve) => {
      child.on("close", () => resolve());
      setTimeout(() => {
        child.kill();
        resolve();
      }, 2000);
    });
  });
});
