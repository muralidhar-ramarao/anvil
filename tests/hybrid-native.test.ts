import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnvilRuntime } from "../src/core/runtime.js";
import { computeLineHash, NativeBridge } from "../src/native/bridge.js";
import { applyHashEdits } from "../src/tools/hashline.js";
import type { ModelCallParams, ModelProvider, StreamEvent, ToolDefinition } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-hybrid-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Rust Native Core (anvil-core) Integration", () => {
  it("connects to compiled Rust anvil-core binary and runs native PTY, ANSI stripping, timeout reaping, grep, glob, hash_read, and BM25", async () => {
    const bridge = new NativeBridge();
    const status = bridge.getStatus();
    expect(status.available).toBe(true);
    expect(status.features).toEqual(
      expect.arrayContaining(["pty", "grep", "glob", "hash_read", "bm25"])
    );

    const cwd = makeTmpDir();
    fs.writeFileSync(path.join(cwd, ".gitignore"), "ignored.log\n");
    fs.writeFileSync(path.join(cwd, "ignored.log"), "NEEDLE_IN_IGNORED\n");
    fs.writeFileSync(path.join(cwd, "hello.ts"), "export const answer = 42;\nexport const greeting = 'hi';\n");

    // 1. Native PTY: real TTY allocation (`[ -t 1 ]`) + ANSI stripping
    const controller = new AbortController();
    const chunks: string[] = [];
    const ptyRes = await bridge.ptyExec({
      command: `if [ -t 1 ]; then printf '\\033[32mIS_REAL_PTY\\033[0m\\n'; fi`,
      cwd,
      timeoutMs: 5000,
      signal: controller.signal,
      onProgress: (c) => chunks.push(c),
      stripAnsi: true,
    });
    expect(ptyRes).not.toBeNull();
    expect(ptyRes!.usedPty).toBe(true);
    expect(ptyRes!.exitCode).toBe(0);
    expect(ptyRes!.output).toContain("IS_REAL_PTY");
    expect(ptyRes!.output).not.toContain("\u001b[32m");

    // 2. Native PTY timeout supervision
    const timeoutRes = await bridge.ptyExec({
      command: "sleep 10",
      cwd,
      timeoutMs: 400,
      signal: controller.signal,
    });
    expect(timeoutRes?.timedOut).toBe(true);
    expect(timeoutRes?.exitCode).toBe(124);

    // 3. Native Rust grep respecting .gitignore
    const grepRes = await bridge.grep({ pattern: "answer|NEEDLE", path: cwd });
    expect(grepRes?.hits).toHaveLength(1);
    expect(grepRes?.hits[0].path).toBe("hello.ts");
    expect(grepRes?.hits[0].line).toBe(1);

    // 4. Native Rust glob respecting .gitignore
    const globRes = await bridge.glob({ pattern: "*.ts", cwd });
    expect(globRes?.files).toEqual(["hello.ts"]);

    // 5. Native Rust hash_read produces exact same FNV-1a hash as TS computeLineHash
    const hashRes = await bridge.hashRead({
      path: path.join(cwd, "hello.ts"),
      offset: 1,
      limit: 10,
    });
    expect(hashRes?.binary).toBe(false);
    expect(hashRes?.strictUtf8).toBe(true);
    expect(hashRes?.lines[0].hash).toBe(computeLineHash("export const answer = 42;"));

    // 6. Native Rust BM25 search
    const bm25Hits = await bridge.bm25Search("oauth token refresh bug", [
      { id: "d1", text: "Fixed CSS padding on navbar" },
      { id: "d2", text: "Debugged OAuth token refresh expiry race condition in auth.ts" },
      { id: "d3", text: "Updated README badges" },
    ]);
    expect(bm25Hits[0]?.id).toBe("d2");
  });
});

describe("Hashline Edits, Deferred MCP Tool Search, Post-Compaction Recall & Role Routing", () => {
  it("applies atomic multi-hunk hash_edit, preserves CRLF, and rejects stale anchors", () => {
    const crlfFile = "line one\r\nline two\r\nline three\r\n";
    const h1 = `1:${computeLineHash("line one")}`;
    const h3 = `3:${computeLineHash("line three")}`;

    const ok = applyHashEdits(crlfFile, [
      { start: h1, replacement: "LINE ONE" },
      { start: h3, mode: "insert_after", replacement: "line four" },
    ]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.content).toBe("LINE ONE\r\nline two\r\nline three\r\nline four\r\n");
    }

    // Stale hash rejected cleanly without corrupting file
    const bad = applyHashEdits(crlfFile, [
      { start: "2:000", replacement: "should fail" },
    ]);
    expect(bad.ok).toBe(false);
  });

  it("defers large MCP catalogs behind tool_search, activates session_recall after compaction, and routes roles", async () => {
    const cwd = makeTmpDir();
    const runtime = new AnvilRuntime({
      cwd,
      skipMcp: true,
      cliOverrides: {
        defaultModel: "mock/main",
        roles: {
          plan: "mock/planner",
          smol: "mock/fast-smol",
        },
        deferMcpTools: "always",
        yolo: true,
      },
    });

    let step = 0;
    const mockProvider: ModelProvider = {
      id: "mock",
      name: "Mock",
      api: "custom",
      async *stream(params: ModelCallParams): AsyncGenerator<StreamEvent> {
        step++;
        if (step === 1) {
          expect(params.tools.some((t) => t.name === "session_recall")).toBe(true);
          yield { type: "tool_call_start", id: "r1", name: "session_recall" };
          yield {
            type: "tool_call_end",
            id: "r1",
            name: "session_recall",
            input: { query: "ECONNRESET_9918 payment_gateway" },
          };
          yield { type: "done", stopReason: "tool_use" };
        } else {
          const toolMsg = params.messages[params.messages.length - 1];
          const resPart = toolMsg.content.find((p) => p.type === "tool_result");
          const recalled = resPart && resPart.type === "tool_result" ? resPart.content : "";
          yield { type: "text_delta", text: `Recalled: ${recalled.includes("ECONNRESET_9918")}` };
          yield { type: "done", stopReason: "end_turn" };
        }
      },
    };

    await runtime.initialize();
    runtime.router.registerProvider(mockProvider);

    // Simulate MCP tools under deferred mode
    const fakeMcpTools: ToolDefinition[] = [
      {
        name: "mcp__github__list_prs",
        description: "[MCP:github] List GitHub pull requests",
        parameters: { type: "object", properties: {} },
        category: "mcp",
        execute: async () => ({ output: "PR #12: Hybrid Rust core" }),
      },
      {
        name: "mcp__slack__post_message",
        description: "[MCP:slack] Post a Slack message",
        parameters: { type: "object", properties: {} },
        category: "mcp",
        execute: async () => ({ output: "posted" }),
      },
    ];
    runtime.tools.setMcpTools(fakeMcpTools);

    // Verify per-role routing
    expect(runtime.getActiveModel()).toBe("mock/main");
    runtime.setActiveAgent("plan");
    expect(runtime.getActiveModel()).toBe("mock/planner");
    runtime.setActiveAgent("build");
    expect(runtime.getModelForRole("smol")).toBe("mock/fast-smol");

    // Before compaction: session_recall hidden, tool_search visible, deferred MCP tools hidden
    const initialSchemas = runtime.tools.toSchemas(runtime.getActiveAgent(), {
      enableSessionRecall: runtime.session.hasCompaction(),
      deferMcpMode: "always",
    });
    expect(initialSchemas.some((s) => s.name === "session_recall")).toBe(false);
    expect(initialSchemas.some((s) => s.name === "tool_search")).toBe(true);
    expect(initialSchemas.some((s) => s.name === "mcp__github__list_prs")).toBe(false);

    // Search activates github tool dynamically
    const activated = runtime.tools.searchAndActivateMcpTools("github pull");
    expect(activated.map((t) => t.name)).toContain("mcp__github__list_prs");
    const afterSearchSchemas = runtime.tools.toSchemas(runtime.getActiveAgent(), {
      enableSessionRecall: false,
      deferMcpMode: "always",
    });
    expect(afterSearchSchemas.some((s) => s.name === "mcp__github__list_prs")).toBe(true);
    expect(afterSearchSchemas.some((s) => s.name === "mcp__slack__post_message")).toBe(false);

    // Add pre-compaction history, compact, then verify session_recall activates & finds exact error via Rust BM25
    runtime.session.addMessage({
      id: "m1",
      role: "user",
      content: [{ type: "text", text: "Investigate ECONNRESET_9918 in payment_gateway.ts" }],
      timestamp: Date.now(),
    });
    runtime.session.addMessage({
      id: "m2",
      role: "assistant",
      content: [{ type: "text", text: "Found retry timeout bug on line 88 of payment_gateway.ts" }],
      timestamp: Date.now(),
    });
    runtime.session.addCompaction("Summary: investigated payment gateway bug.");

    expect(runtime.session.hasCompaction()).toBe(true);

    const turn = await runtime.runTurn("What was the exact error code before compaction?");
    const reply = turn.assistantMessage?.content.find((p) => p.type === "text")?.text;
    expect(reply).toBe("Recalled: true");

    await runtime.shutdown();
  });
});
