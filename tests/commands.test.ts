import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeSlashCommand } from "../src/core/commands.js";
import { AnvilRuntime } from "../src/core/runtime.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-cmds-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Slash Commands (/context, /statusline, /status, /tools, /clear, /export)", () => {
  it("reports accurate /context breakdown, /statusline modes, /status, /tools, /export, and /clear", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(path.join(cwd, "ANVIL.md"), "Follow strict TypeScript rules.");

    const runtime = new AnvilRuntime({
      cwd,
      skipMcp: true,
      cliOverrides: { defaultModel: "anthropic/claude-sonnet-4-5" },
    });
    await runtime.initialize();

    runtime.session.addMessage({
      id: "u1",
      role: "user",
      content: [{ type: "text", text: "Inspect the codebase and summarize architecture." }],
      timestamp: Date.now(),
    });
    runtime.session.addMessage({
      id: "a1",
      role: "assistant",
      content: [{ type: "text", text: "Here is the architecture summary." }],
      timestamp: Date.now(),
      model: "claude-sonnet-4-5",
      usage: { inputTokens: 1500, outputTokens: 320, costUsd: 0.0093 },
    });

    // /context
    const ctxRes = await executeSlashCommand("/context", runtime, () => {});
    expect(ctxRes.output).toContain("Context Window");
    expect(ctxRes.output).toContain("System prompt");
    expect(ctxRes.output).toContain("Tool schemas");
    expect(ctxRes.output).toContain("User messages");

    // /statusline snapshot and mode switch
    const slSnap = await executeSlashCommand("/statusline", runtime, () => {});
    expect(slSnap.output).toContain("cwd:");
    expect(slSnap.output).toContain("tokens:");
    expect(slSnap.output).toContain("cost:");

    const slCompact = await executeSlashCommand("/statusline compact", runtime, () => {});
    expect(slCompact.action).toBe("set_statusline");
    expect(slCompact.statuslineMode).toBe("compact");

    // /status
    const stRes = await executeSlashCommand("/status", runtime, () => {});
    expect(stRes.output).toContain("Session Status");
    expect(stRes.output).toContain("Native Core:");

    // /tools
    const toolsRes = await executeSlashCommand("/tools", runtime, () => {});
    expect(toolsRes.output).toContain("hash_edit");
    expect(toolsRes.output).toContain("read");

    // /export
    const exportPath = path.join(cwd, "transcript.md");
    const expRes = await executeSlashCommand(`/export ${exportPath}`, runtime, () => {});
    expect(expRes.output).toContain("Exported 2 message(s)");
    expect(fs.readFileSync(exportPath, "utf8")).toContain("Here is the architecture summary.");

    // /clear screen (display only) vs /clear (wipes current session context in-place)
    const prevId = runtime.session.id;
    const clearScreen = await executeSlashCommand("/clear screen", runtime, () => {});
    expect(clearScreen.action).toBe("clear");
    expect(runtime.session.id).toBe(prevId);
    expect(runtime.session.getContextMessages().length).toBe(2);

    const clearCtx = await executeSlashCommand("/clear", runtime, () => {});
    expect(clearCtx.action).toBe("clear");
    expect(runtime.session.id).toBe(prevId);
    expect(runtime.session.getContextMessages()).toHaveLength(0);
    expect(runtime.session.getAllActiveMessages()).toHaveLength(0);
    expect(runtime.session.getTotalUsage().inputTokens).toBe(0);

    await runtime.shutdown();
  });
});
