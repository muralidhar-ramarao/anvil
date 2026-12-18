import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnvilRuntime } from "../src/core/runtime.js";
import { SessionStore } from "../src/session/store.js";
import type { ModelCallParams, ModelProvider, ProviderConfig, StreamEvent } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Subagent Child Sub-Sessions & Running Activity", () => {
  it("persists parentSessionId, agent, and isSubagent metadata and cascades delete", () => {
    const cwd = makeTmpDir("anvil-sub-cwd-");
    const sessDir = makeTmpDir("anvil-sub-store-");

    const parent = new SessionStore(cwd, "parent-1", sessDir, {
      model: "gemini/gemini-3.5-flash-lite",
      agent: "default",
      title: "Refactor auth",
    });
    const childA = new SessionStore(cwd, "sub-a", sessDir, {
      model: "gemini/gemini-3.5-flash-lite",
      agent: "explore",
      parentSessionId: parent.id,
      isSubagent: true,
      title: "[explore] Inspect OAuth flow",
    });
    const childB = new SessionStore(cwd, "sub-b", sessDir, {
      model: "gemini/gemini-3.5-flash-lite",
      agent: "plan",
      parentSessionId: parent.id,
      isSubagent: true,
      title: "[plan] Draft token migration",
    });

    const listed = SessionStore.listSessions(cwd, sessDir);
    expect(listed).toHaveLength(3);

    const aSummary = listed.find((s) => s.id === childA.id);
    const bSummary = listed.find((s) => s.id === childB.id);
    expect(aSummary?.parentSessionId).toBe(parent.id);
    expect(aSummary?.isSubagent).toBe(true);
    expect(aSummary?.agent).toBe("explore");
    expect(bSummary?.parentSessionId).toBe(parent.id);
    expect(bSummary?.isSubagent).toBe(true);

    // Second call hits the v2 .sessions-index.json cache and preserves parentSessionId
    const cachedList = SessionStore.listSessions(cwd, sessDir);
    expect(cachedList.find((s) => s.id === childA.id)?.parentSessionId).toBe(parent.id);

    // Deleting parent cascades to child sub-sessions
    expect(SessionStore.deleteSession(cwd, parent.id, sessDir)).toBe(true);
    expect(SessionStore.listSessions(cwd, sessDir)).toHaveLength(0);
  });

  it("spawns independent background subagent workers with isolated permissions and auto-wakes parent once all finish", async () => {
    const cwd = makeTmpDir("anvil-sub-rt-cwd-");
    const dataDir = makeTmpDir("anvil-sub-rt-data-");
    const cfgDir = makeTmpDir("anvil-sub-rt-cfg-");

    const prevData = process.env.ANVIL_DATA_DIR;
    const prevCfg = process.env.ANVIL_CONFIG_DIR;
    process.env.ANVIL_DATA_DIR = dataDir;
    process.env.ANVIL_CONFIG_DIR = cfgDir;

    try {
      const runtime = new AnvilRuntime({
        cwd,
        skipMcp: true,
        cliOverrides: { defaultModel: "mock-sub/fast-1" },
      });

      const parentWakePrompts: string[] = [];
      const mockProvider: ModelProvider = {
        id: "mock-sub",
        name: "Mock Subagent Provider",
        api: "custom",
        async *stream(params: ModelCallParams, _config: ProviderConfig): AsyncGenerator<StreamEvent> {
          const lastUser = [...params.messages].reverse().find((m) => m.role === "user");
          const promptText = lastUser?.content.find((p) => p.type === "text")?.text ?? "";
          if (promptText.includes("independent subagent worker")) {
            parentWakePrompts.push(promptText);
            yield { type: "text_delta", text: "Parent synthesized both worker reports." };
            yield { type: "done", stopReason: "end_turn" };
            return;
          }
          await new Promise((r) => setTimeout(r, 30));
          yield { type: "text_delta", text: `Worker summary for: ${promptText}` };
          yield { type: "done", stopReason: "end_turn" };
        },
      };
      runtime.router.registerProvider(mockProvider);

      const snapshotsSeen: string[][] = [];
      let parentSynthesizedResolve: (() => void) | null = null;
      const parentSynthesized = new Promise<void>((resolve) => {
        parentSynthesizedResolve = resolve;
      });

      runtime.on("sessions_updated", (ev: { runningSessionIds: string[] }) => {
        snapshotsSeen.push([...ev.runningSessionIds]);
      });
      runtime.on("turn_end", (ev: { sessionId?: string }) => {
        if (ev.sessionId === runtime.session.id && parentWakePrompts.length > 0) {
          parentSynthesizedResolve?.();
        }
      });

      // Spawn 2 independent workers — returns immediately without babysitting!
      const [ack1, ack2] = await Promise.all([
        runtime.runSubagent({ prompt: "Inspect auth module" }),
        runtime.runSubagent({ prompt: "Inspect rpc handlers" }),
      ]);

      expect(ack1).toContain("Spawned independent subagent worker");
      expect(ack1).toContain("agent: default");
      expect(ack2).toContain("Spawned independent subagent worker");
      // Both workers are running concurrently in the background right now
      expect(runtime.getRunningSessionIds().length).toBeGreaterThanOrEqual(2);

      // Wait for both workers to finish and auto-wake the parent with bundled summaries
      await Promise.race([
        parentSynthesized,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("Timed out waiting for parent synthesis")), 3000)
        ),
      ]);

      // Parent received ONE batched synthesis prompt containing BOTH worker summaries
      expect(parentWakePrompts).toHaveLength(1);
      expect(parentWakePrompts[0]).toContain("Inspect auth module");
      expect(parentWakePrompts[0]).toContain("Inspect rpc handlers");
      expect(snapshotsSeen.some((ids) => ids.length >= 2)).toBe(true);
      expect(runtime.getRunningSessionIds()).toEqual([]);

      const allSessions = SessionStore.listSessions(cwd);
      const children = allSessions.filter((s) => s.parentSessionId === runtime.session.id);
      expect(children).toHaveLength(2);
      expect(children.every((c) => c.isSubagent === true && c.agent === "default" && c.messageCount >= 2)).toBe(true);

      // Non-mutating readSessionMessages loads a child sub-session's full transcript
      const inspected = SessionStore.readSessionMessages(cwd, children[0].id);
      expect(inspected).not.toBeNull();
      expect(inspected?.isSubagent).toBe(true);
      expect(inspected?.parentSessionId).toBe(runtime.session.id);
      expect(inspected?.messages.length).toBeGreaterThanOrEqual(2);
      expect(SessionStore.readSessionMessages(cwd, "does-not-exist-xyz")).toBeNull();

      await runtime.shutdown();
    } finally {
      if (prevData === undefined) delete process.env.ANVIL_DATA_DIR;
      else process.env.ANVIL_DATA_DIR = prevData;
      if (prevCfg === undefined) delete process.env.ANVIL_CONFIG_DIR;
      else process.env.ANVIL_CONFIG_DIR = prevCfg;
    }
  });

  it("isolates per-subagent permissions from parent and sibling workers and exposes permissionWaitingSessionIds", async () => {
    const cwd = makeTmpDir("anvil-sub-perm-cwd-");
    const dataDir = makeTmpDir("anvil-sub-perm-data-");
    const cfgDir = makeTmpDir("anvil-sub-perm-cfg-");

    const prevData = process.env.ANVIL_DATA_DIR;
    const prevCfg = process.env.ANVIL_CONFIG_DIR;
    process.env.ANVIL_DATA_DIR = dataDir;
    process.env.ANVIL_CONFIG_DIR = cfgDir;

    try {
      const seenRequests: Array<{ sessionId?: string; tool: string }> = [];
      const waitingSnapshots: string[][] = [];

      const runtime = new AnvilRuntime({
        cwd,
        skipMcp: true,
        cliOverrides: { defaultModel: "mock-perm/fast-1" },
        prompter: async (req) => {
          seenRequests.push({ sessionId: req.sessionId, tool: req.tool });
          waitingSnapshots.push(runtime.getPermissionWaitingSessionIds());
          // Approve for session ONLY for the first subagent, deny for the second
          if (seenRequests.length === 1) {
            return { allowed: true, scope: "session" };
          }
          return { allowed: false, feedback: "Denied in second worker" };
        },
      });

      const callCountByPrompt = new Map<string, number>();
      const mockProvider: ModelProvider = {
        id: "mock-perm",
        name: "Mock Perm Provider",
        api: "custom",
        async *stream(params: ModelCallParams): AsyncGenerator<StreamEvent> {
          const firstUser = params.messages[0]?.content.find((p) => p.type === "text")?.text ?? "";
          const count = (callCountByPrompt.get(firstUser) ?? 0) + 1;
          callCountByPrompt.set(firstUser, count);
          if (count === 1) {
            yield {
              type: "tool_call_end",
              id: `w_${firstUser}`,
              name: "write",
              input: { path: `${firstUser}.txt`, content: "hello" },
            };
            yield { type: "done", stopReason: "tool_use" };
          } else {
            yield { type: "text_delta", text: "Done" };
            yield { type: "done", stopReason: "end_turn" };
          }
        },
      };
      runtime.router.registerProvider(mockProvider);

      // Worker A approves `write` for its session; Worker B must STILL be prompted (isolated PermissionEngine!)
      await runtime.runSubagent({ prompt: "workerA", background: false });
      await runtime.runSubagent({ prompt: "workerB", background: false });

      expect(seenRequests).toHaveLength(2);
      expect(seenRequests[0].sessionId).not.toBe(runtime.session.id);
      expect(seenRequests[1].sessionId).not.toBe(runtime.session.id);
      expect(seenRequests[0].sessionId).not.toBe(seenRequests[1].sessionId);
      // While waiting, each worker's own sessionId appeared in permissionWaitingSessionIds
      expect(waitingSnapshots[0]).toContain(seenRequests[0].sessionId);
      expect(waitingSnapshots[1]).toContain(seenRequests[1].sessionId);
      expect(runtime.getPermissionWaitingSessionIds()).toEqual([]);
      // Worker A wrote its file; Worker B was denied
      expect(fs.existsSync(path.join(cwd, "workerA.txt"))).toBe(true);
      expect(fs.existsSync(path.join(cwd, "workerB.txt"))).toBe(false);

      await runtime.shutdown();
    } finally {
      if (prevData === undefined) delete process.env.ANVIL_DATA_DIR;
      else process.env.ANVIL_DATA_DIR = prevData;
      if (prevCfg === undefined) delete process.env.ANVIL_CONFIG_DIR;
      else process.env.ANVIL_CONFIG_DIR = prevCfg;
    }
  });
});
