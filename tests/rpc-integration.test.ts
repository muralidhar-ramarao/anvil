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
    expect(readyData.version).toBe("0.4.0");
    expect(readyData.cwd).toBe(cwd);
    expect(readyData.effort).toBe("medium");
    expect(readyData.mode).toBe("build");
    expect((readyData.agent as Record<string, unknown>).name).toBe("default");
    expect(Array.isArray(readyData.modes)).toBe(true);
    const firstSessionId = String(readyData.sessionId);
    expect(firstSessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );

    // 2. Run `/context` slash command via RPC
    child.stdin.write(
      `${JSON.stringify({ id: "r1", method: "command", params: { input: "/context" } })}\n`
    );
    const cmdResp = await waitFor((m) => m.type === "response" && m.id === "r1");
    expect(cmdResp.ok).toBe(true);
    expect(String((cmdResp.result as Record<string, unknown>).output)).toContain("Context Window");

    // 3. Switch execution mode to `plan` via set_mode (agent remains `default`)
    child.stdin.write(
      `${JSON.stringify({ id: "r2", method: "set_mode", params: { mode: "plan" } })}\n`
    );
    const modeResp = await waitFor((m) => m.type === "response" && m.id === "r2");
    expect(modeResp.ok).toBe(true);
    const modeResult = modeResp.result as Record<string, unknown>;
    expect(modeResult.mode).toBe("plan");
    expect((modeResult.agent as Record<string, unknown>).name).toBe("default");

    // Backward-compatible: set_agent("explore") switches execution mode to `explore`
    child.stdin.write(
      `${JSON.stringify({ id: "r2a", method: "set_agent", params: { agent: "explore" } })}\n`
    );
    const agResp = await waitFor((m) => m.type === "response" && m.id === "r2a");
    expect(agResp.ok).toBe(true);
    const agResult = agResp.result as Record<string, unknown>;
    expect(agResult.mode).toBe("explore");
    expect((agResult.agent as Record<string, unknown>).name).toBe("default");

    // 4. Switch effort level to `high` and back to `off`
    child.stdin.write(
      `${JSON.stringify({ id: "r2b", method: "set_effort", params: { effort: "high" } })}\n`
    );
    const effResp = await waitFor((m) => m.type === "response" && m.id === "r2b");
    expect(effResp.ok).toBe(true);
    expect((effResp.result as Record<string, unknown>).effort).toBe("high");

    // 5. Create a second session and delete the first session
    child.stdin.write(`${JSON.stringify({ id: "r2c", method: "switch_session" })}\n`);
    const sessResp = await waitFor((m) => m.type === "response" && m.id === "r2c");
    expect(sessResp.ok).toBe(true);
    const secondSessionId = String((sessResp.result as Record<string, unknown>).sessionId);
    expect(secondSessionId).not.toBe(firstSessionId);

    child.stdin.write(
      `${JSON.stringify({ id: "r2d", method: "delete_session", params: { sessionId: firstSessionId } })}\n`
    );
    const delResp = await waitFor((m) => m.type === "response" && m.id === "r2d");
    expect(delResp.ok).toBe(true);
    const delResult = delResp.result as Record<string, unknown>;
    expect(delResult.deleted).toBe(true);
    const remainingSessions = (delResult.snapshot as Record<string, unknown>).sessions as Array<{ id: string }>;
    expect(remainingSessions.some((s) => s.id === firstSessionId)).toBe(false);
    expect(remainingSessions.some((s) => s.id === secondSessionId)).toBe(true);

    // 6. Fetch context breakdown directly
    child.stdin.write(`${JSON.stringify({ id: "r3", method: "get_context" })}\n`);
    const ctxResp = await waitFor((m) => m.type === "response" && m.id === "r3");
    expect(ctxResp.ok).toBe(true);
    expect((ctxResp.result as Record<string, unknown>).contextWindow).toBeGreaterThan(0);

    // 7. Graceful shutdown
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

  it("enforces RPC Protocol v1 contract, structured error codes, lightweight snapshots, and non-blocking dispatch", async () => {
    const {
      RPC_PROTOCOL_VERSION,
      RpcEventEnvelopeSchema,
      RpcResponseEnvelopeSchema,
      RpcStateSnapshotSchema,
    } = await import("../src/core/rpc-protocol.js");

    const cwd = makeTmpDir();
    const cliJs = path.resolve(process.cwd(), "dist/cli.js");
    const child = spawn(process.execPath, [cliJs, "rpc", "--no-mcp", "--cwd", cwd], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const received: Array<Record<string, unknown>> = [];
    const invalidStdoutLines: string[] = [];
    let buffer = "";
    const waiters: Array<() => void> = [];

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          received.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          invalidStdoutLines.push(line);
        }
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
          const t = setTimeout(resolve, 50);
          waiters.push(() => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      throw new Error(`Timed out waiting for RPC message. Received: ${JSON.stringify(received)}`);
    };

    try {
      // 1. Ready event & full snapshot schema compliance
      const ready = await waitFor((m) => m.type === "event" && m.event === "ready");
      expect(RpcEventEnvelopeSchema.parse(ready).protocolVersion).toBe(RPC_PROTOCOL_VERSION);
      const readySnap = RpcStateSnapshotSchema.parse(ready.data);
      expect(readySnap.capabilities).toContain("heartbeat");
      expect(readySnap.capabilities).toContain("lightweight_state");
      expect(Array.isArray(readySnap.messages)).toBe(true);
      expect(Array.isArray(readySnap.sessions)).toBe(true);
      const defaultAgentDetail = readySnap.agentsDetailed.find((a) => a.name === "default");
      expect(defaultAgentDetail?.enabled).toBe(true);

      // 2. Heartbeat ping
      child.stdin.write(`${JSON.stringify({ id: "p1", method: "ping" })}\n`);
      const pingResp = await waitFor((m) => m.type === "response" && m.id === "p1");
      expect(RpcResponseEnvelopeSchema.parse(pingResp).ok).toBe(true);
      const pingRes = pingResp.result as Record<string, unknown>;
      expect(pingRes.pong).toBe(true);
      expect(pingRes.protocolVersion).toBe(RPC_PROTOCOL_VERSION);
      expect(pingRes.busy).toBe(false);

      // 3. Lightweight state mutations omit messages & sessions; get_messages & get_sessions fetch on demand
      child.stdin.write(`${JSON.stringify({ id: "st1", method: "get_state" })}\n`);
      const stateResp = await waitFor((m) => m.type === "response" && m.id === "st1");
      const stateSnap = RpcStateSnapshotSchema.parse(stateResp.result);
      expect(stateSnap.messages).toBeUndefined();
      expect(stateSnap.sessions).toBeUndefined();

      child.stdin.write(`${JSON.stringify({ id: "gm1", method: "get_messages" })}\n`);
      const gmResp = await waitFor((m) => m.type === "response" && m.id === "gm1");
      expect(Array.isArray((gmResp.result as Record<string, unknown>).messages)).toBe(true);

      child.stdin.write(`${JSON.stringify({ id: "gs1", method: "get_sessions", params: { limit: 10 } })}\n`);
      const gsResp = await waitFor((m) => m.type === "response" && m.id === "gs1");
      expect(Array.isArray((gsResp.result as Record<string, unknown>).sessions)).toBe(true);

      // 4. Structured error codes: INVALID_JSON, UNKNOWN_METHOD, INVALID_PARAMS, NOT_FOUND
      child.stdin.write("{not valid json\n");
      const badJson = await waitFor(
        (m) => m.type === "response" && m.ok === false && m.errorCode === "INVALID_JSON"
      );
      expect(RpcResponseEnvelopeSchema.parse(badJson).ok).toBe(false);

      child.stdin.write(`${JSON.stringify({ id: "e1", method: "nonexistent_method" })}\n`);
      const unk = await waitFor((m) => m.type === "response" && m.id === "e1");
      expect(unk.ok).toBe(false);
      expect(unk.errorCode).toBe("UNKNOWN_METHOD");

      child.stdin.write(`${JSON.stringify({ id: "e2", method: "set_mode", params: { mode: "turbo" } })}\n`);
      const badMode = await waitFor((m) => m.type === "response" && m.id === "e2");
      expect(badMode.ok).toBe(false);
      expect(badMode.errorCode).toBe("INVALID_PARAMS");
      expect(Array.isArray(badMode.errorDetails)).toBe(true);

      child.stdin.write(
        `${JSON.stringify({ id: "e3", method: "permission_response", params: { requestId: "missing_perm" } })}\n`
      );
      const missingPerm = await waitFor((m) => m.type === "response" && m.id === "e3");
      expect(missingPerm.ok).toBe(false);
      expect(missingPerm.errorCode).toBe("NOT_FOUND");

      // 5. Non-blocking dispatch: slow test_mcp MUST NOT head-of-line block ping!
      const slowServerJson = JSON.stringify({
        mcpServers: {
          slow_dummy: {
            transport: "stdio",
            command: process.execPath,
            args: ["-e", "setTimeout(() => {}, 4000)"],
          },
        },
      });
      const pingStart = Date.now();
      child.stdin.write(
        `${JSON.stringify({ id: "slow1", method: "test_mcp", params: { json: slowServerJson } })}\n`
      );
      child.stdin.write(`${JSON.stringify({ id: "fast_ping", method: "ping" })}\n`);
      const fastPing = await waitFor((m) => m.type === "response" && m.id === "fast_ping", 2000);
      const pingElapsed = Date.now() - pingStart;
      expect(fastPing.ok).toBe(true);
      expect(pingElapsed).toBeLessThan(1500);

      // Validate EVERY frame emitted on stdout conformed to protocol v1 envelope schemas
      expect(invalidStdoutLines).toEqual([]);
      for (const frame of received) {
        if (frame.type === "response") {
          expect(RpcResponseEnvelopeSchema.safeParse(frame).success).toBe(true);
        } else {
          expect(RpcEventEnvelopeSchema.safeParse(frame).success).toBe(true);
        }
      }
    } finally {
      child.stdin.write(`${JSON.stringify({ id: "bye", method: "shutdown" })}\n`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 2500);
        child.on("close", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }, 15_000);
});
