import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry, parseFrontmatterMarkdown, serializeAgentMarkdown } from "../src/agents/registry.js";
import { loadConfig } from "../src/config/loader.js";
import { updateSettingsFile } from "../src/config/settings-store.js";
import {
  deleteMcpServerFromFile,
  detectLiteralSecrets,
  parseMcpJsonInput,
  saveMcpServersToFile,
} from "../src/mcp/config-store.js";
import { McpManager } from "../src/mcp/manager.js";
import { trustWorkspace } from "../src/security/trust.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { ToolDefinition } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-v04-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.4.0 Agents Manager, Shared settings.json & MCP Config Store", () => {
  it("round-trips agent frontmatter with permissions, allowedMcpServers, effort, and enabled", () => {
    const md = serializeAgentMarkdown({
      name: "reviewer",
      badge: "REVIEW",
      color: "magenta",
      description: "Strict code reviewer",
      systemPrompt: "Inspect diffs carefully.",
      model: "anthropic/claude-sonnet-4-5",
      effort: "high",
      readOnly: true,
      enabled: true,
      deniedTools: ["write", "edit"],
      allowedMcpServers: ["github"],
      permissions: [{ tool: "bash", pattern: "git diff*", action: "allow" }],
    });

    const parsed = parseFrontmatterMarkdown(md);
    expect(parsed.meta.name).toBe("reviewer");
    expect(parsed.meta.effort).toBe("high");
    expect(parsed.meta.allowedMcpServers).toEqual(["github"]);
    expect(parsed.meta.permissions).toEqual([
      { tool: "bash", pattern: "git diff*", action: "allow" },
    ]);
    expect(parsed.body).toBe("Inspect diffs carefully.");
  });

  it("saves, toggles, and deletes custom agents while protecting built-in default and execution modes", async () => {
    const { composeEffectiveProfile } = await import("../src/agents/registry.js");
    const cwd = makeTmpDir();
    const cfgDir = makeTmpDir();
    const prevCfg = process.env.ANVIL_CONFIG_DIR;
    process.env.ANVIL_CONFIG_DIR = cfgDir;
    try {
      const loaded = loadConfig({ cwd, trustWorkspace: true });
      const registry = new AgentRegistry(cwd, loaded.config);

      // Default ReAct agent is present, modes are separated into listModes()
      expect(registry.list().some((a) => a.name === "default")).toBe(true);
      expect(registry.list().some((a) => a.name === "build" || a.name === "plan" || a.name === "explore")).toBe(false);
      expect(registry.listModes().map((m) => m.name)).toEqual(["build", "plan", "explore"]);
      expect(registry.get("default").systemPrompt).toContain("ReAct");

      // Built-in default cannot be disabled or deleted; execution mode names are reserved
      expect(() => registry.setAgentEnabled("default", false)).toThrow(/cannot be disabled/i);
      expect(() => registry.deleteAgentProfile("default")).toThrow(/cannot be deleted/i);
      expect(() => registry.deleteAgentProfile("build")).toThrow(/cannot be deleted/i);
      expect(() =>
        registry.saveAgentProfile({ name: "plan", description: "conflict" }, "project")
      ).toThrow(/reserved name/i);

      // Save custom agent in project scope
      const saved = registry.saveAgentProfile(
        {
          name: "qa-bot",
          badge: "QA",
          description: "Runs tests",
          systemPrompt: "Write and run unit tests.",
          allowedMcpServers: ["github"],
          permissions: [{ tool: "bash", pattern: "npm test*", action: "allow" }],
        },
        "project"
      );
      expect(saved.source).toBe("project");
      expect(fs.existsSync(path.join(cwd, ".anvil", "agents", "qa-bot.md"))).toBe(true);
      expect(registry.list().some((a) => a.name === "qa-bot")).toBe(true);

      // Composing a full-access custom agent with PLAN mode enforces read-only guards while keeping custom prompt
      const composedPlan = composeEffectiveProfile(saved, "plan");
      expect(composedPlan.readOnly).toBe(true);
      expect(composedPlan.deniedTools).toContain("write");
      expect(composedPlan.deniedTools).toContain("edit");
      expect(composedPlan.systemPrompt).toContain("Write and run unit tests.");
      expect(composedPlan.systemPrompt).toContain("PLAN mode");

      // Disable custom agent and verify it is hidden from list() but present in listAll()
      registry.setAgentEnabled("qa-bot", false, "project");
      expect(registry.list().some((a) => a.name === "qa-bot")).toBe(false);
      expect(registry.listAll().some((a) => a.name === "qa-bot" && a.enabled === false)).toBe(true);

      // Delete custom agent
      expect(registry.deleteAgentProfile("qa-bot")).toBe(true);
      expect(fs.existsSync(path.join(cwd, ".anvil", "agents", "qa-bot.md"))).toBe(false);
    } finally {
      if (prevCfg === undefined) delete process.env.ANVIL_CONFIG_DIR;
      else process.env.ANVIL_CONFIG_DIR = prevCfg;
    }
  });

  it("enforces per-agent allowedMcpServers filtering in ToolRegistry", () => {
    const dummyTool = (name: string): ToolDefinition => ({
      name,
      description: name,
      parameters: { type: "object", properties: {} },
      category: name.startsWith("mcp__") ? "mcp" : "read",
      execute: async () => ({ output: "ok" }),
    });

    const reg = new ToolRegistry([dummyTool("read"), dummyTool("bash")]);
    reg.setMcpTools([
      dummyTool("mcp__github__list_issues"),
      dummyTool("mcp__linear__create_ticket"),
    ]);

    const onlyGithub = reg.toSchemas({
      name: "gh",
      description: "",
      systemPrompt: "",
      allowedMcpServers: ["github"],
    });
    expect(onlyGithub.map((t) => t.name)).toContain("mcp__github__list_issues");
    expect(onlyGithub.map((t) => t.name)).not.toContain("mcp__linear__create_ticket");

    const noMcp = reg.toSchemas({
      name: "none",
      description: "",
      systemPrompt: "",
      allowedMcpServers: [],
    });
    expect(noMcp.some((t) => t.name.startsWith("mcp__"))).toBe(false);
  });

  it("parses multi-server & single-server MCP JSON and detects literal secrets", () => {
    const multi = parseMcpJsonInput(
      JSON.stringify({
        mcpServers: {
          github: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            env: { GITHUB_TOKEN: "ghp_1234567890abcdef" },
          },
          docs: {
            transport: "http",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
          },
        },
      })
    );
    expect(Object.keys(multi.servers).sort()).toEqual(["docs", "github"]);
    expect(multi.secretWarnings.length).toBe(1);
    expect(multi.secretWarnings[0]).toContain("github.env.GITHUB_TOKEN");

    const single = parseMcpJsonInput(
      JSON.stringify({ command: "node", args: ["server.js"] }),
      "my-server"
    );
    expect(Object.keys(single.servers)).toEqual(["my-server"]);
    expect(detectLiteralSecrets(single.servers)).toEqual([]);
  });

  it("merges shared .anvil/settings.json for MCP enabled, disabledTools, agents, and permissions", () => {
    const cwd = makeTmpDir();
    const cfgDir = makeTmpDir();
    const prevCfg = process.env.ANVIL_CONFIG_DIR;
    process.env.ANVIL_CONFIG_DIR = cfgDir;
    try {
      saveMcpServersToFile(
        { demo: { command: "node", args: ["demo.js"] } },
        "global",
        cwd
      );
      trustWorkspace(cwd);
      updateSettingsFile("project", cwd, () => ({
        permissions: [{ tool: "bash", pattern: "pnpm test*", action: "allow" }],
        mcpServers: {
          demo: { enabled: true, disabledTools: ["dangerous_tool"] },
        },
        agents: {
          explore: { enabled: false },
        },
      }));

      const loaded = loadConfig({ cwd });
      expect(loaded.config.mcpServers.demo.disabledTools).toEqual(["dangerous_tool"]);
      expect(loaded.config.agents.explore?.enabled).toBe(false);
      expect(loaded.config.permissions.some((p) => p.pattern === "pnpm test*")).toBe(true);

      // Verify delete cleans up
      expect(deleteMcpServerFromFile("demo", cwd, "global")).toBe(true);
    } finally {
      if (prevCfg === undefined) delete process.env.ANVIL_CONFIG_DIR;
      else process.env.ANVIL_CONFIG_DIR = prevCfg;
    }
  });

  it("dry-run tests a real MCP server config and filters disabledTools via RPC", async () => {
    const cwd = makeTmpDir();
    const cfgDir = makeTmpDir();
    const fixtureServer = path.resolve(process.cwd(), "tests/fixtures/test-mcp-server.mjs");

    // Direct McpManager dry-run test
    const mgr = new McpManager(cwd);
    const outcome = await mgr.testServerConfig("fixture", {
      transport: "stdio",
      command: process.execPath,
      args: [fixtureServer],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.tools.length).toBeGreaterThan(0);

    // End-to-end RPC test: save_agent, set_agent_enabled, test_mcp, save_mcp, set_mcp_tool_enabled
    const cliJs = path.resolve(process.cwd(), "dist/cli.js");
    const child = spawn(process.execPath, [cliJs, "rpc", "--cwd", cwd], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ANVIL_CONFIG_DIR: cfgDir },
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
      timeoutMs = 10_000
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

    const call = async (id: string, method: string, params: Record<string, unknown> = {}) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      return waitFor((m) => m.type === "response" && m.id === id);
    };

    await waitFor((m) => m.type === "event" && m.event === "ready");

    // 1. Save custom agent via RPC
    const saveAg = await call("a1", "save_agent", {
      scope: "global",
      profile: {
        name: "auditor",
        badge: "AUDIT",
        description: "Security auditor",
        systemPrompt: "Audit code for vulnerabilities.",
        readOnly: true,
        deniedTools: ["write", "edit"],
      },
    });
    expect(saveAg.ok).toBe(true);

    // 2. Test MCP JSON dry-run via RPC
    const mcpJson = JSON.stringify({
      mcpServers: {
        fixture: {
          transport: "stdio",
          command: process.execPath,
          args: [fixtureServer],
        },
      },
    });
    const testRes = await call("m1", "test_mcp", { json: mcpJson });
    expect(testRes.ok).toBe(true);
    const outcomes = ((testRes.result as Record<string, unknown>).outcomes ?? []) as Array<{
      name: string;
      ok: boolean;
      tools: Array<{ name: string }>;
    }>;
    expect(outcomes[0]?.ok).toBe(true);
    const discoveredToolName = outcomes[0].tools[0].name;

    // 3. Project save on untrusted workspace must return WORKSPACE_UNTRUSTED first
    const untrustedSave = await call("m2", "save_mcp", {
      json: mcpJson,
      scope: "project",
      trustWorkspace: false,
    });
    expect(untrustedSave.ok).toBe(false);
    expect(untrustedSave.error).toBe("WORKSPACE_UNTRUSTED");

    // 4. Confirm trust & save project-scoped MCP server
    const trustedSave = await call("m3", "save_mcp", {
      json: mcpJson,
      scope: "project",
      trustWorkspace: true,
    });
    expect(trustedSave.ok).toBe(true);

    // 5. Disable an individual MCP tool & verify it persists into .anvil/settings.json
    const toolOff = await call("m4", "set_mcp_tool_enabled", {
      server: "fixture",
      tool: discoveredToolName,
      enabled: false,
    });
    expect(toolOff.ok).toBe(true);
    const projectSettings = JSON.parse(
      fs.readFileSync(path.join(cwd, ".anvil", "settings.json"), "utf8")
    );
    expect(projectSettings.mcpServers.fixture.disabledTools).toContain(discoveredToolName);

    // 6. Shutdown cleanly
    await call("end", "shutdown");
    await new Promise<void>((resolve) => {
      child.on("close", () => resolve());
      setTimeout(() => {
        child.kill();
        resolve();
      }, 2000);
    });
  });
});
