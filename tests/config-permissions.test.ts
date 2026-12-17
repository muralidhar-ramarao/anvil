import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry } from "../src/agents/registry.js";
import { interpolateEnv, loadConfig } from "../src/config/loader.js";
import { PermissionEngine } from "../src/permissions/engine.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-test-cfg-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Config Loader & Env Interpolation", () => {
  it("interpolates ${VAR} and ${VAR:-default} recursively", () => {
    const res = interpolateEnv(
      {
        token: "${MY_TOKEN}",
        host: "${MISSING_HOST:-http://127.0.0.1:11434}",
        nested: ["Bearer ${MY_TOKEN}"],
      },
      { MY_TOKEN: "secret-123" }
    );
    expect(res).toEqual({
      token: "secret-123",
      host: "http://127.0.0.1:11434",
      nested: ["Bearer secret-123"],
    });
  });

  it("merges anvil.jsonc, .mcp.json, and ANVIL.md project instructions", () => {
    const dir = makeTmpDir();
    fs.writeFileSync(
      path.join(dir, "anvil.jsonc"),
      `{
        // Project config with comments
        "defaultModel": "ollama/qwen2.5-coder:14b",
        "fallbacks": ["openai/gpt-4.1"],
        "providers": {
          "custom-llm": {
            "api": "openai-compatible",
            "baseUrl": "http://localhost:9999/v1",
            "headers": { "X-Key": "\${CUSTOM_KEY}" }
          }
        }
      }`
    );
    fs.writeFileSync(
      path.join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          demo: { command: "node", args: ["server.js"] },
        },
      })
    );
    fs.writeFileSync(path.join(dir, "ANVIL.md"), "Always write unit tests.");

    const loaded = loadConfig({
      cwd: dir,
      env: { CUSTOM_KEY: "abc-999" },
      trustWorkspace: true,
    });

    expect(loaded.config.defaultModel).toBe("ollama/qwen2.5-coder:14b");
    expect(loaded.config.fallbacks).toEqual(["openai/gpt-4.1"]);
    expect(loaded.config.providers["custom-llm"].headers?.["X-Key"]).toBe("abc-999");
    expect(loaded.config.mcpServers.demo.command).toBe("node");
    expect(loaded.projectInstructions).toContain("Always write unit tests.");
  });
});

describe("PermissionEngine & Plan/Build Agent Rules", () => {
  it("evaluates granular allow/ask/deny rules and MCP patterns", async () => {
    const dir = makeTmpDir();
    const { config } = loadConfig({ cwd: dir, env: {} });
    const agents = new AgentRegistry(dir, config);
    const engine = new PermissionEngine(
      [
        { tool: "mcp:github:*", action: "allow" },
        { tool: "bash", pattern: "git push --force*", action: "deny", reason: "No force push" },
        ...config.permissions,
      ],
      false
    );

    const buildAgent = agents.get("build");
    const planAgent = agents.get("plan");

    expect(engine.evaluate("read", "src/index.ts", buildAgent).action).toBe("allow");
    expect(engine.evaluate("edit", "src/index.ts", buildAgent).action).toBe("ask");
    expect(engine.evaluate("bash", "git push --force origin main", buildAgent).action).toBe("deny");
    expect(engine.evaluate("mcp__github__list_issues", "github:list_issues", buildAgent).action).toBe(
      "allow"
    );

    // PLAN mode blocks write/edit even when YOLO is enabled!
    engine.setYolo(true);
    expect(engine.evaluate("edit", "src/index.ts", buildAgent).action).toBe("allow");
    expect(engine.evaluate("edit", "src/index.ts", planAgent).action).toBe("deny");
    expect(engine.evaluate("bash", "rm -rf /", buildAgent).action).toBe("deny");
  });

  it("persists session-scoped approvals from interactive prompter", async () => {
    const engine = new PermissionEngine([{ tool: "edit", action: "ask" }], false);

    let promptCalls = 0;
    const prompter = async () => {
      promptCalls++;
      return { allowed: true, scope: "session" as const };
    };

    const first = await engine.check(
      { tool: "edit", target: "a.ts", input: {}, description: "edit a.ts" },
      undefined,
      prompter
    );
    const second = await engine.check(
      { tool: "edit", target: "b.ts", input: {}, description: "edit b.ts" },
      undefined,
      prompter
    );

    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(true);
    expect(promptCalls).toBe(1);
  });

  it("persists always-scoped approvals across session resets via persist handler", async () => {
    const engine = new PermissionEngine([{ tool: "bash", action: "ask" }], false);
    const persisted: Array<{ tool: string; action: string }> = [];
    engine.setPersistAllowHandler((rule) => {
      persisted.push({ tool: rule.tool, action: rule.action });
    });

    let promptCalls = 0;
    const prompter = async () => {
      promptCalls++;
      return { allowed: true, scope: "always" as const };
    };

    const first = await engine.check(
      { tool: "bash", target: "npm test", input: {}, description: "bash npm test" },
      undefined,
      prompter
    );
    expect(first.allowed).toBe(true);
    expect(persisted).toEqual([{ tool: "bash", action: "allow" }]);

    // Even after session rules are cleared, the permanent rule remains active
    engine.clearSessionRules();
    const second = await engine.check(
      { tool: "bash", target: "npm run build", input: {}, description: "bash npm run build" },
      undefined,
      prompter
    );
    expect(second.allowed).toBe(true);
    expect(promptCalls).toBe(1);
  });
});
