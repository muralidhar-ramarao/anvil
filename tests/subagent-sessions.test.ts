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

  it("persists subagent runs under parent session and emits live runningSessionIds", async () => {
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

      const mockProvider: ModelProvider = {
        id: "mock-sub",
        name: "Mock Subagent Provider",
        api: "custom",
        async *stream(_params: ModelCallParams, _config: ProviderConfig): AsyncGenerator<StreamEvent> {
          await new Promise((r) => setTimeout(r, 25));
          yield { type: "text_delta", text: "Subagent finished inspecting the module." };
          yield { type: "done", stopReason: "end_turn" };
        },
      };
      runtime.router.registerProvider(mockProvider);

      const snapshotsSeen: string[][] = [];
      runtime.on("sessions_updated", (ev: { runningSessionIds: string[] }) => {
        snapshotsSeen.push([...ev.runningSessionIds]);
      });

      const [res1, res2] = await Promise.all([
        runtime.runSubagent({ prompt: "Inspect auth module", agent: "explore" }),
        runtime.runSubagent({ prompt: "Inspect rpc handlers", agent: "explore" }),
      ]);

      expect(res1).toContain("Subagent finished");
      expect(res2).toContain("Subagent finished");

      // Both sub-sessions were tracked concurrently in runningSessionIds at some point
      expect(snapshotsSeen.some((ids) => ids.length >= 2)).toBe(true);
      // After completion, runningSessionIds is empty again
      expect(runtime.getRunningSessionIds()).toEqual([]);

      const allSessions = SessionStore.listSessions(cwd);
      const children = allSessions.filter((s) => s.parentSessionId === runtime.session.id);
      expect(children).toHaveLength(2);
      expect(children.every((c) => c.isSubagent === true && c.messageCount >= 2)).toBe(true);
      expect(children.map((c) => c.title).join(" | ")).toContain("Inspect auth module");
      expect(children.map((c) => c.title).join(" | ")).toContain("Inspect rpc handlers");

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
});
