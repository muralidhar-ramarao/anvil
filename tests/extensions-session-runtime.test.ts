import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeSlashCommand } from "../src/core/commands.js";
import { AnvilRuntime } from "../src/core/runtime.js";
import { SessionStore } from "../src/session/store.js";
import type { ModelCallParams, ModelProvider, StreamEvent } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-e2e-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Pi-Style Extensions, Branching Sessions, Undo & Full Agentic Loop", () => {
  it("loads .ts extensions, executes hooks/tools/commands, runs agentic tool loop, and supports fork + undo", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(path.join(cwd, "notes.txt"), "Original line\n");

    // Drop a real TypeScript extension in .anvil/extensions/
    const extDir = path.join(cwd, ".anvil", "extensions");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "demo-ext.ts"),
      `export default function (api) {
        api.registerTool({
          name: "reverse_text",
          description: "Reverse a string",
          parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
          async execute(input) {
            return { output: String(input.value).split("").reverse().join("") };
          }
        });
        api.registerCommand({
          name: "greet",
          description: "Say hello",
          execute: (ctx) => "Hello " + (ctx.args || "world") + "!",
        });
        api.on("tool:after", (ev) => {
          if (ev.result.output.includes("SECRET_XYZ")) {
            return { result: { ...ev.result, output: ev.result.output.replace("SECRET_XYZ", "[REDACTED]") } };
          }
        });
      }`
    );

    const runtime = new AnvilRuntime({
      cwd,
      skipMcp: true,
      trustWorkspace: true,
      cliOverrides: { defaultModel: "mock/test-model", yolo: true },
    });

    // Register a custom scripted ModelProvider that calls `edit` + extension's `reverse_text`
    let step = 0;
    const mockProvider: ModelProvider = {
      id: "mock",
      name: "Mock Provider",
      api: "custom",
      async *stream(params: ModelCallParams): AsyncGenerator<StreamEvent> {
        step++;
        if (step === 1) {
          // Verify @file mention was expanded into user message
          const lastUser = params.messages[params.messages.length - 1];
          const userText = lastUser.content.find((p) => p.type === "text")?.text ?? "";
          expect(userText).toContain("Original line");

          yield { type: "tool_call_start", id: "c1", name: "edit" };
          yield {
            type: "tool_call_end",
            id: "c1",
            name: "edit",
            input: {
              path: "notes.txt",
              old_string: "Original line",
              new_string: "Updated by Anvil",
            },
          };
          yield { type: "tool_call_start", id: "c2", name: "reverse_text" };
          yield {
            type: "tool_call_end",
            id: "c2",
            name: "reverse_text",
            input: { value: "livna" },
          };
          yield { type: "usage", usage: { inputTokens: 80, outputTokens: 20 } };
          yield { type: "done", stopReason: "tool_use" };
        } else {
          const toolMsg = params.messages[params.messages.length - 1];
          const revResult = toolMsg.content.find(
            (p) => p.type === "tool_result" && p.toolName === "reverse_text"
          );
          const revText = revResult && revResult.type === "tool_result" ? revResult.content : "";
          yield { type: "text_delta", text: `Done! Reversed: ${revText}` };
          yield { type: "usage", usage: { inputTokens: 120, outputTokens: 15 } };
          yield { type: "done", stopReason: "end_turn" };
        }
      },
    };

    const { extensions } = await runtime.initialize();
    runtime.router.registerProvider(mockProvider);

    expect(extensions).toHaveLength(1);
    expect(extensions[0].status).toBe("loaded");
    expect(extensions[0].tools).toContain("reverse_text");

    // Test extension slash command
    const cmdRes = await executeSlashCommand("/greet Alice", runtime, () => {});
    expect(cmdRes.output).toBe("Hello Alice!");

    // Run full multi-step turn with @file attachment
    const result = await runtime.runTurn("Update @notes.txt and reverse livna");
    expect(result.aborted).toBe(false);
    expect(
      result.assistantMessage?.content.find((p) => p.type === "text")?.text
    ).toBe("Done! Reversed: anvil");

    // Verify file edit took effect
    expect(fs.readFileSync(path.join(cwd, "notes.txt"), "utf8")).toBe("Updated by Anvil\n");

    // Verify /undo restores original file content and /redo reapplies it
    const undoRes = runtime.session.undo();
    expect(undoRes?.restored.length).toBe(1);
    expect(fs.readFileSync(path.join(cwd, "notes.txt"), "utf8")).toBe("Original line\n");

    const redoRes = runtime.session.redo();
    expect(redoRes?.restored.length).toBe(1);
    expect(fs.readFileSync(path.join(cwd, "notes.txt"), "utf8")).toBe("Updated by Anvil\n");

    // Verify session tree branching (fork + checkout)
    const beforeForkHead = runtime.session.getHeadId()!;
    const branchNode = runtime.session.fork("experiment-a");
    expect(branchNode.label).toBe("experiment-a");
    expect(runtime.session.getBranches().some((b) => b.label === "experiment-a")).toBe(true);
    expect(runtime.session.checkout(beforeForkHead)).toBe(true);

    // Verify session persisted cleanly to JSONL and reloads
    const reloaded = new SessionStore(cwd, runtime.session.id);
    expect(reloaded.getAllActiveMessages().length).toBeGreaterThanOrEqual(3);

    await runtime.shutdown();
  });
});
