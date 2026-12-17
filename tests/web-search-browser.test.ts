import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBuiltinTools } from "../src/tools/builtin.js";
import {
  htmlToReadableMarkdown,
  parseDuckDuckGoHtmlResults,
} from "../src/tools/web-search.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("Web Search, Readable Markdown Extraction & Embedded Browser Tool", () => {
  it("converts HTML pages into clean readable Markdown stripping nav/scripts/styles", () => {
    const html = `<!doctype html>
<html>
  <head>
    <title>Anvil Docs &amp; Guide</title>
    <style>body { color: red; }</style>
  </head>
  <body>
    <nav><a href="/home">Home</a> <a href="/pricing">Pricing</a></nav>
    <main>
      <h1>Getting Started</h1>
      <p>Install Anvil with <code>./setup.sh</code> and read the <a href="/docs/rpc">RPC Spec</a>.</p>
      <pre><code>npm run build\nnpm test</code></pre>
      <ul>
        <li>Supports Claude, Gemini, OpenAI, and Grok</li>
        <li>Native macOS SwiftUI app</li>
      </ul>
      <script>alert("xss");</script>
    </main>
    <footer>Copyright 2026</footer>
  </body>
</html>`;

    const md = htmlToReadableMarkdown(html, "https://anvil.dev/start");
    expect(md).toContain("# Anvil Docs & Guide");
    expect(md).toContain("# Getting Started");
    expect(md).toContain("`./setup.sh`");
    expect(md).toContain("[RPC Spec](https://anvil.dev/docs/rpc)");
    expect(md).toContain("```\nnpm run build\nnpm test\n```");
    expect(md).toContain("- Supports Claude, Gemini, OpenAI, and Grok");
    expect(md).not.toContain("alert(\"xss\")");
    expect(md).not.toContain("Copyright 2026");
  });

  it("parses DuckDuckGo HTML search results and unwraps uddg redirect URLs", () => {
    const sampleDdg = `
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.swift.org%2Fswift-book%2F&amp;rut=abc">The Swift Programming Language</a>
        <a class="result__snippet">Official Swift documentation &amp; reference guide.</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://modelcontextprotocol.io/introduction">Model Context Protocol</a>
        <div class="result__snippet">Open protocol for connecting AI agents to tools.</div>
      </div>
    `;

    const parsed = parseDuckDuckGoHtmlResults(sampleDdg, 5);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({
      title: "The Swift Programming Language",
      url: "https://docs.swift.org/swift-book/",
      snippet: "Official Swift documentation & reference guide.",
    });
    expect(parsed[1]?.url).toBe("https://modelcontextprotocol.io/introduction");
  });

  it("validates browser tool protocols, wraps snapshots in untrusted boundaries, and handles CLI fallback", async () => {
    const tools = createBuiltinTools();
    const browserTool = tools.find((t) => t.name === "browser")!;
    expect(browserTool).toBeDefined();

    const baseCtx = {
      cwd: process.cwd(),
      sessionId: "sess_1",
      agentName: "default",
      signal: new AbortController().signal,
      recordSnapshot: () => {},
      getTodos: () => [],
      setTodos: () => {},
    };

    // Without GUI browser handler (CLI mode), returns friendly error
    const cliRes = await browserTool.execute({ action: "open", url: "https://example.com" }, baseCtx);
    expect(cliRes.isError).toBe(true);
    expect(cliRes.output).toContain("Anvil.app");

    // Blocks file:// and javascript: protocols even when browser handler is connected
    const blockedFile = await browserTool.execute(
      { action: "open", url: "file:///etc/passwd" },
      { ...baseCtx, runBrowserAction: async () => ({ ok: true }) }
    );
    expect(blockedFile.isError).toBe(true);
    expect(blockedFile.output).toContain("Blocked browser protocol");

    // Formats snapshot elements & wraps with untrusted boundary
    const snapRes = await browserTool.execute(
      { action: "snapshot" },
      {
        ...baseCtx,
        runBrowserAction: async () => ({
          ok: true,
          url: "http://localhost:3000/login",
          title: "Local Dev App",
          text: "Welcome back! Please sign in.",
          elements: [
            { ref: "e1", tag: "input", inputType: "email", placeholder: "Email" },
            { ref: "e2", tag: "button", text: "Sign In" },
          ],
        }),
      }
    );
    expect(snapRes.isError).toBeUndefined();
    expect(snapRes.output).toContain('<browser_snapshot url="http://localhost:3000/login" untrusted="true">');
    expect(snapRes.output).toContain('[e1] email: placeholder="Email"');
    expect(snapRes.output).toContain("[e2] button: Sign In");
    expect(snapRes.output).toContain("Welcome back! Please sign in.");

    // Vision screenshots attach ImagePart for multimodal LLM inspection
    const shotRes = await browserTool.execute(
      { action: "screenshot" },
      {
        ...baseCtx,
        runBrowserAction: async () => ({
          ok: true,
          url: "http://localhost:3000/dashboard",
          title: "Dashboard",
          activeTabId: "tab-1",
          screenshotPath: "/tmp/anvil-shot.png",
          screenshotBase64: "iVBORw0KGgo=",
          screenshotMediaType: "image/jpeg",
        }),
      }
    );
    expect(shotRes.isError).toBeUndefined();
    expect(shotRes.images).toEqual([
      { type: "image", mediaType: "image/jpeg", data: "iVBORw0KGgo=" },
    ]);
    expect(shotRes.output).toContain("Visual screenshot attached");

    // Console & network logs + multi-tab listing format cleanly
    const consoleRes = await browserTool.execute(
      { action: "console_logs", level: "error" },
      {
        ...baseCtx,
        runBrowserAction: async () => ({
          ok: true,
          url: "http://localhost:3000/dashboard",
          activeTabId: "tab-2",
          consoleLogs: [
            { level: "error", message: "TypeError: Cannot read properties of null", source: "app.js:42" },
            { level: "network", message: "GET /api/stats -> HTTP 500", source: "fetch" },
          ],
          tabs: [
            { id: "tab-1", title: "Docs", url: "https://example.com", active: false },
            { id: "tab-2", title: "Dashboard", url: "http://localhost:3000/dashboard", active: true },
          ],
        }),
      }
    );
    expect(consoleRes.output).toContain("[ERROR] (app.js:42) TypeError: Cannot read properties of null");
    expect(consoleRes.output).toContain("[NETWORK] (fetch) GET /api/stats -> HTTP 500");
    expect(consoleRes.output).toContain("* [tab-2] Dashboard");

    // Blocks unsafe protocols on new_tab too
    const blockedTab = await browserTool.execute(
      { action: "new_tab", url: "javascript:alert(1)" },
      { ...baseCtx, runBrowserAction: async () => ({ ok: true }) }
    );
    expect(blockedTab.isError).toBe(true);
    expect(blockedTab.output).toContain("Blocked browser protocol");
  });

  it("advertises web_search + browser capabilities and accepts browser_result over RPC v1", async () => {
    const cwd = makeTmpDir("anvil-rpc-brw-cwd-");
    const cfgDir = makeTmpDir("anvil-rpc-brw-cfg-");
    const dataDir = makeTmpDir("anvil-rpc-brw-data-");
    const cliPath = path.resolve(process.cwd(), "dist/cli.js");

    const proc = spawn(process.execPath, [cliPath, "rpc", "--cwd", cwd, "--no-mcp"], {
      env: {
        ...process.env,
        ANVIL_CONFIG_DIR: cfgDir,
        ANVIL_DATA_DIR: dataDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const frames: Array<Record<string, unknown>> = [];
    let buf = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const waitFor = async (pred: (f: Record<string, unknown>) => boolean, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = frames.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("Timed out waiting for RPC frame");
    };

    try {
      const ready = await waitFor((f) => f.type === "event" && f.event === "ready");
      const readyData = ready.data as { capabilities: string[]; builtinTools: string[] };
      expect(readyData.capabilities).toEqual(expect.arrayContaining(["web_search", "browser"]));
      expect(readyData.builtinTools).toEqual(expect.arrayContaining(["web_search", "browser"]));

      proc.stdin.write(
        `${JSON.stringify({
          id: "b1",
          method: "browser_result",
          params: { requestId: "nonexistent", ok: true, url: "http://localhost:3000" },
        })}\n`
      );
      const res = await waitFor((f) => f.type === "response" && f.id === "b1");
      expect(res.ok).toBe(true);

      proc.stdin.write(`${JSON.stringify({ id: "s1", method: "shutdown", params: {} })}\n`);
      await waitFor((f) => f.type === "response" && f.id === "s1");
    } finally {
      proc.kill();
    }
  });
});
