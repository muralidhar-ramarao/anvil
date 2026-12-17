import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionStore } from "../src/session/store.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SessionStore.rewindToMessage", () => {
  it("rewinds to an assistant reply or user prompt, persists across reload, and optionally restores files", () => {
    const cwd = makeTmpDir("anvil-rwd-cwd-");
    const sessDir = makeTmpDir("anvil-rwd-store-");
    const targetFile = path.join(cwd, "notes.txt");
    fs.writeFileSync(targetFile, "original content", "utf8");

    const store = new SessionStore(cwd, "rwd-test-1", sessDir);
    store.addMessage({
      id: "u1",
      role: "user",
      content: [{ type: "text", text: "First question" }],
      timestamp: 1000,
    });
    store.addMessage({
      id: "a1",
      role: "assistant",
      content: [{ type: "text", text: "First answer" }],
      timestamp: 1001,
    });
    store.addMessage({
      id: "u2",
      role: "user",
      content: [{ type: "text", text: "Edit notes.txt please" }],
      timestamp: 1002,
    });
    // Simulate file edit + checkpoint on turn 2
    fs.writeFileSync(targetFile, "modified content", "utf8");
    store.recordCheckpoint([{ path: targetFile, existed: true, content: "original content" }]);
    store.addMessage({
      id: "a2",
      role: "assistant",
      content: [{ type: "text", text: "Updated notes.txt" }],
      timestamp: 1003,
    });

    expect(store.getAllActiveMessages().map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2"]);

    // Rewind to u2 (before u2) with restoreFiles: true
    const res = store.rewindToMessage("u2", { includeMessage: false, restoreFiles: true });
    expect(res.ok).toBe(true);
    expect(res.removedMessages).toBe(2);
    expect(res.restoredPrompt).toBe("Edit notes.txt please");
    expect(res.restoredFiles).toEqual([targetFile]);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("original content");
    expect(store.getAllActiveMessages().map((m) => m.id)).toEqual(["u1", "a1"]);

    // Reload from disk and verify the rewind persisted!
    const reloaded = new SessionStore(cwd, "rwd-test-1", sessDir);
    expect(reloaded.getAllActiveMessages().map((m) => m.id)).toEqual(["u1", "a1"]);

    // Rewind to assistant message a1 (inclusive) leaves [u1, a1]
    const keepA1 = reloaded.rewindToMessage("a1", { includeMessage: true });
    expect(keepA1.ok).toBe(true);
    expect(reloaded.getAllActiveMessages().map((m) => m.id)).toEqual(["u1", "a1"]);

    // Unknown message ID returns ok: false
    expect(reloaded.rewindToMessage("missing-id").ok).toBe(false);
  });
});
