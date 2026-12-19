import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { executeSlashCommand, extractFencedCodeBlocks } from "../src/core/commands.js";
import { formatDoctorReport, runDoctorChecks } from "../src/core/doctor.js";
import { AnvilRuntime } from "../src/core/runtime.js";
import { SessionStore } from "../src/session/store.js";

describe("CLI Quick Wins — Lazy Sessions, /copy code, /rewind, and anvil doctor", () => {
  it("defers writing a lazy SessionStore to disk until the first message is added", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-lazy-sess-"));
    const sessDir = path.join(tmp, "sessions");
    try {
      const store = new SessionStore(tmp, "lazy-1", sessDir, {
        model: "openai/gpt-4.1",
        agent: "default",
        lazy: true,
      });

      // Not persisted to disk yet
      expect(fs.existsSync(store.filePath)).toBe(false);
      expect(SessionStore.listSessions(tmp, sessDir)).toHaveLength(0);

      // Switching models before sending a prompt still does not write an empty file
      store.recordModelChange("anthropic/claude-sonnet-4-5");
      expect(fs.existsSync(store.filePath)).toBe(false);

      // Adding the first real user message materializes the session with derived title
      store.addMessage({
        id: "usr-1",
        role: "user",
        content: [{ type: "text", text: "Explain the event loop" }],
        timestamp: Date.now(),
      });

      expect(fs.existsSync(store.filePath)).toBe(true);
      const listed = SessionStore.listSessions(tmp, sessDir);
      expect(listed).toHaveLength(1);
      expect(listed[0]?.title).toBe("Explain the event loop");
      expect(listed[0]?.model).toBe("anthropic/claude-sonnet-4-5");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("extracts fenced code blocks including nested fences for /copy code", () => {
    const md = [
      "Here is a snippet:",
      "```ts",
      "const x = 1;",
      "```",
      "And markdown:",
      "````markdown",
      "# Heading",
      "```bash",
      "echo hi",
      "```",
      "````",
    ].join("\n");

    const blocks = extractFencedCodeBlocks(md);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ language: "ts", code: "const x = 1;" });
    expect(blocks[1]).toEqual({
      language: "markdown",
      code: "# Heading\n```bash\necho hi\n```",
    });
  });

  it("supports /rewind listing and non-destructive checkpoint rewind in CLI", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-cli-rewind-"));
    try {
      const runtime = new AnvilRuntime({ cwd: tmp, skipMcp: true, lazySession: true });
      await runtime.initialize();
      try {
        runtime.session.addMessage({
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "First question" }],
          timestamp: Date.now(),
        });
        runtime.session.addMessage({
          id: "a1",
          role: "assistant",
          content: [{ type: "text", text: "First answer" }],
          timestamp: Date.now() + 1,
        });
        runtime.session.addMessage({
          id: "u2",
          role: "user",
          content: [{ type: "text", text: "Second question" }],
          timestamp: Date.now() + 2,
        });
        runtime.session.addMessage({
          id: "a2",
          role: "assistant",
          content: [{ type: "text", text: "Second answer" }],
          timestamp: Date.now() + 3,
        });

        const listRes = await executeSlashCommand("/rewind", runtime, () => {});
        expect(listRes.output).toContain("#1 [u1] First question");
        expect(listRes.output).toContain("#2 [u2] Second question");

        const rewindRes = await executeSlashCommand("/rewind 2", runtime, () => {});
        expect(rewindRes.action).toBe("hydrate_session");
        expect(rewindRes.output).toContain("Rewound session");
        const remaining = runtime.session.getAllActiveMessages();
        expect(remaining.map((m) => m.id)).toEqual(["u1", "a1"]);
      } finally {
        await runtime.shutdown();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runs anvil doctor checks and formats a readable report", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-doctor-"));
    try {
      const report = await runDoctorChecks(tmp, { skipOllamaProbe: true });
      expect(report.ok).toBe(true);
      expect(report.checks.map((c) => c.name)).toEqual(
        expect.arrayContaining([
          "Node.js",
          "Rust Core",
          "Workspace",
          "Auth Vault",
          "Providers",
          "Default Model",
          "MCP Servers",
          "Storage",
        ])
      );
      const formatted = formatDoctorReport(report);
      expect(formatted).toContain("Anvil Doctor");
      expect(formatted).toContain("Node.js");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
