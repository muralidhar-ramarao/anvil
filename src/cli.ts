#!/usr/bin/env node
import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";

// Prefer IPv4 first on macOS/Linux to avoid multi-second IPv6 Happy Eyeballs stalls
// when calling cloud LLM API endpoints on networks with partial IPv6 routing.
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {
  // ignore on older Node builds
}
import chalk from "chalk";
import { Command } from "commander";
import { render } from "ink";
import React from "react";
import { formatDoctorReport, runDoctorChecks } from "./core/doctor.js";
import { startRpcServer } from "./core/rpc.js";
import { AnvilRuntime } from "./core/runtime.js";
import { listTrustedWorkspaces, trustWorkspace, untrustWorkspace } from "./security/trust.js";
import { SessionStore } from "./session/store.js";
import { AnvilApp } from "./tui/App.js";
import type { AnvilConfig } from "./types.js";
import { APP_VERSION } from "./version.js";

const program = new Command();

program
  .name("anvil")
  .description(
    "Hybrid TypeScript + Rust extensible agentic coding harness with native PTY, hashline edits, universal model routing, full MCP support, Pi-style extensions, and macOS GUI RPC"
  )
  .version(APP_VERSION)
  .argument("[prompt...]", "Optional initial prompt (runs interactively unless -p/--print is passed)")
  .option("-m, --model <spec>", "Model spec or alias (e.g. anthropic/claude-sonnet-4-5, ollama/qwen2.5-coder:14b, fast)")
  .option("-a, --agent <name>", "Initial agent profile (build, plan, explore, or custom)")
  .option("-p, --print", "Non-interactive headless mode: execute prompt and print response to stdout")
  .option("--json", "Emit structured JSONL events in headless mode")
  .option("--yolo", "Auto-approve tool execution (still respects explicit deny & PLAN rules)")
  .option("--trust", "Trust this workspace for the current run (enables project MCP servers, extensions, and rules)")
  .option("-c, --continue", "Resume the most recent session in this workspace")
  .option("-r, --resume [sessionId]", "Resume a specific session by ID, or open the interactive session picker if omitted")
  .option("--cwd <dir>", "Working directory (default: current directory)")
  .option("--config <path>", "Path to custom anvil.json / anvil.jsonc")
  .option("--mcp-config <path>", "Path to additional MCP server JSON config")
  .option("--no-mcp", "Skip connecting MCP servers on startup")
  .action(async (promptParts: string[], opts) => {
    const cwd = path.resolve(opts.cwd || process.cwd());
    const cliOverrides: Partial<AnvilConfig> = {};
    if (opts.model) cliOverrides.defaultModel = opts.model;
    if (opts.agent) cliOverrides.defaultAgent = opts.agent;
    if (opts.yolo) cliOverrides.yolo = true;

    let sessionId: string | undefined = typeof opts.resume === "string" ? opts.resume : undefined;
    const openSessionPicker = opts.resume === true;
    if (opts.continue && !sessionId) {
      const recent = SessionStore.listSessions(cwd);
      const topLevel = recent.filter((s) => !s.isSubagent && !s.parentSessionId);
      const preferred =
        topLevel.find((s) => s.messageCount > 0) ??
        topLevel[0] ??
        recent.find((s) => s.messageCount > 0) ??
        recent[0];
      if (preferred) sessionId = preferred.id;
    }

    // Read piped stdin if running in headless mode or stdin is not a TTY
    let promptText = promptParts.join(" ").trim();
    if (!process.stdin.isTTY && !promptText) {
      promptText = await readStdin();
    }

    const runtime = new AnvilRuntime({
      cwd,
      configPath: opts.config,
      mcpConfigPath: opts.mcpConfig,
      sessionId,
      cliOverrides,
      skipMcp: opts.mcp === false,
      trustWorkspace: Boolean(opts.trust),
      // Defer creating a new session file on disk in interactive CLI until the user sends a prompt
      lazySession: !sessionId && !opts.print && !opts.json,
    });

    await runtime.initialize();

    // Headless / scriptable mode (-p / --print or --json)
    if (opts.print || opts.json) {
      if (!promptText) {
        console.error(chalk.red("Error: provide a prompt argument or pipe stdin when using --print / --json."));
        await runtime.shutdown();
        process.exit(1);
      }
      await runHeadless(runtime, promptText, Boolean(opts.json));
      await runtime.shutdown();
      return;
    }

    // Interactive TUI mode
    const instance = render(
      React.createElement(AnvilApp, {
        runtime,
        initialPrompt: promptText || undefined,
        initialOverlay: openSessionPicker ? "sessions" : undefined,
      })
    );

    await instance.waitUntilExit();
    await runtime.shutdown();
  });

program
  .command("init")
  .description("Initialize a starter anvil.json and .anvil/ directory in the current workspace")
  .option("--cwd <dir>", "Target workspace directory")
  .action((opts) => {
    const cwd = path.resolve(opts.cwd || process.cwd());
    const anvilConfigPath = path.join(cwd, "anvil.json");
    const extDir = path.join(cwd, ".anvil", "extensions");
    const agentsDir = path.join(cwd, ".anvil", "agents");

    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });

    if (!fs.existsSync(anvilConfigPath)) {
      const starter = {
        defaultModel: "anthropic/claude-sonnet-4-5",
        fallbacks: ["openrouter/anthropic/claude-sonnet-4.5", "ollama/qwen2.5-coder:14b"],
        aliases: {
          fast: "anthropic/claude-3-5-haiku-latest",
          local: "ollama/qwen2.5-coder:14b",
        },
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
          },
        },
        mcpServers: {},
        permissions: [
          { tool: "bash", pattern: "npm test*", action: "allow" },
          { tool: "bash", pattern: "pnpm test*", action: "allow" },
        ],
      };
      fs.writeFileSync(anvilConfigPath, `${JSON.stringify(starter, null, 2)}\n`, "utf8");
      console.log(chalk.green(`Created ${anvilConfigPath}`));
    } else {
      console.log(chalk.yellow(`${anvilConfigPath} already exists (skipped).`));
    }

    const sampleExt = path.join(extDir, "hello.ts");
    if (!fs.existsSync(sampleExt)) {
      fs.writeFileSync(
        sampleExt,
        `import type { ExtensionAPI } from "anvil-code/sdk";

export default function (api: ExtensionAPI) {
  api.registerCommand({
    name: "ping",
    description: "Check extension host health",
    execute: () => "pong from .anvil/extensions/hello.ts!",
  });
}
`,
        "utf8"
      );
      console.log(chalk.green(`Created starter extension ${sampleExt}`));
    }

    const sampleAgent = path.join(agentsDir, "reviewer.md");
    if (!fs.existsSync(sampleAgent)) {
      fs.writeFileSync(
        sampleAgent,
        `---
name: reviewer
badge: REVIEW
color: magenta
description: Strict read-only code reviewer focusing on bugs, security, and edge cases
readOnly: true
deniedTools: [write, edit]
---

You are a thorough senior code reviewer. Inspect diffs and files carefully, flagging correctness bugs, race conditions, security issues, and missing tests with exact file paths and line numbers.
`,
        "utf8"
      );
      console.log(chalk.green(`Created starter custom agent ${sampleAgent}`));
    }
  });

program
  .command("models")
  .description("List available models across configured cloud and local providers")
  .option("--cwd <dir>", "Workspace directory")
  .action(async (opts) => {
    const runtime = new AnvilRuntime({
      cwd: path.resolve(opts.cwd || process.cwd()),
      skipMcp: true,
    });
    const models = await runtime.router.discoverModels(true);
    for (const m of models) {
      console.log(
        `${chalk.cyan(`${m.provider}/${m.id}`.padEnd(44))} ${chalk.dim(`${Math.round(m.contextWindow / 1000)}k ctx`)}${m.supportsThinking ? chalk.yellow(" [thinking]") : ""}`
      );
    }
  });

program
  .command("mcp")
  .description("Test and list all configured MCP servers, tools, resources, and prompts")
  .option("--cwd <dir>", "Workspace directory")
  .action(async (opts) => {
    const runtime = new AnvilRuntime({
      cwd: path.resolve(opts.cwd || process.cwd()),
    });
    const { mcpServers } = await runtime.initialize();
    if (mcpServers.length === 0) {
      console.log(chalk.dim("No MCP servers configured in anvil.json or .mcp.json."));
    } else {
      for (const srv of mcpServers) {
        const badge =
          srv.status === "connected" ? chalk.green("CONNECTED") : chalk.red(srv.status.toUpperCase());
        console.log(`${chalk.bold(srv.name)} [${badge}]`);
        if (srv.error) console.log(`  ${chalk.red(srv.error)}`);
        console.log(
          `  Tools: ${srv.tools.length}, Resources: ${srv.resources.length}, Prompts: ${srv.prompts.length}`
        );
        for (const t of srv.tools) {
          console.log(`    - ${chalk.cyan(t.qualifiedName)}: ${t.description.slice(0, 80)}`);
        }
      }
    }
    await runtime.shutdown();
  });

program
  .command("native")
  .description("Check Rust native core (anvil-core) status and capabilities")
  .action(() => {
    const runtime = new AnvilRuntime({ cwd: process.cwd(), skipMcp: true });
    const st = runtime.native.getStatus();
    if (st.available) {
      console.log(chalk.green(`anvil-core v${st.version} ACTIVE`));
      console.log(`  Binary:   ${st.binaryPath}`);
      console.log(`  Features: ${st.features.join(", ")}`);
    } else {
      console.log(chalk.yellow("anvil-core NOT BUILT (running in pure-TS fallback mode)"));
      console.log("  Run `npm run build:native` (requires Rust/Cargo) to enable native PTY, search, and BM25.");
    }
  });

program
  .command("trust [dir]")
  .description("Mark a workspace directory as trusted (enables project anvil.json, .mcp.json, and .anvil/extensions)")
  .option("--list", "List all trusted workspaces")
  .action((dir, opts) => {
    if (opts.list) {
      const list = listTrustedWorkspaces();
      console.log(list.length ? list.join("\n") : chalk.dim("No trusted workspaces yet."));
      return;
    }
    const target = path.resolve(dir || process.cwd());
    const canonical = trustWorkspace(target);
    console.log(chalk.green(`Trusted workspace: ${canonical}`));
  });

program
  .command("untrust [dir]")
  .description("Remove a workspace directory from the trusted list")
  .action((dir) => {
    const target = path.resolve(dir || process.cwd());
    const removed = untrustWorkspace(target);
    console.log(
      removed
        ? chalk.yellow(`Revoked trust: ${target}`)
        : chalk.dim(`Workspace was not trusted: ${target}`)
    );
  });

program
  .command("rpc")
  .description("Start headless NDJSON RPC daemon over stdio (used by the native macOS SwiftUI app and IDE clients)")
  .option("-m, --model <spec>", "Initial model spec or alias")
  .option("-a, --agent <name>", "Initial agent profile")
  .option("--yolo", "Auto-approve tool execution")
  .option("--trust", "Trust workspace for this session")
  .option("-c, --continue", "Resume the most recent non-empty session in this workspace")
  .option("-r, --resume <sessionId>", "Resume a specific session by ID")
  .option("--lazy-session", "Defer creating a new session file on disk until the first message is sent")
  .option("--cwd <dir>", "Workspace directory")
  .option("--config <path>", "Path to custom anvil.json / anvil.jsonc")
  .option("--mcp-config <path>", "Path to additional MCP server JSON config")
  .option("--no-mcp", "Skip connecting MCP servers on startup")
  .action(async (_opts, cmd) => {
    const opts = cmd.optsWithGlobals();
    const cwd = path.resolve(opts.cwd || process.cwd());
    const cliOverrides: Partial<AnvilConfig> = {};
    if (opts.model) cliOverrides.defaultModel = opts.model;
    if (opts.agent) cliOverrides.defaultAgent = opts.agent;
    if (opts.yolo) cliOverrides.yolo = true;

    let sessionId: string | undefined = typeof opts.resume === "string" ? opts.resume : undefined;
    if (opts.continue && !sessionId) {
      const recent = SessionStore.listSessions(cwd);
      const topLevel = recent.filter((s) => !s.isSubagent && !s.parentSessionId);
      const preferred =
        topLevel.find((s) => s.messageCount > 0) ??
        topLevel[0] ??
        recent.find((s) => s.messageCount > 0) ??
        recent[0];
      if (preferred) sessionId = preferred.id;
    }

    const runtime = new AnvilRuntime({
      cwd,
      configPath: opts.config,
      mcpConfigPath: opts.mcpConfig,
      sessionId,
      cliOverrides,
      skipMcp: opts.mcp === false,
      trustWorkspace: Boolean(opts.trust),
      lazySession: Boolean(opts.lazySession),
    });
    await runtime.initialize();
    await startRpcServer(runtime);
  });

program
  .command("doctor")
  .description("Run diagnostics on Node.js, Rust native core, providers, auth vault, MCP, and storage")
  .option("--cwd <dir>", "Workspace directory")
  .option("--json", "Output diagnostics report as JSON")
  .action(async (opts) => {
    const cwd = path.resolve(opts.cwd || process.cwd());
    const report = await runDoctorChecks(cwd);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      console.log(formatDoctorReport(report));
    }
    if (!report.ok) {
      process.exit(1);
    }
  });

async function runHeadless(
  runtime: AnvilRuntime,
  prompt: string,
  jsonMode: boolean
): Promise<void> {
  if (jsonMode) {
    const emit = (type: string, data: unknown) => {
      process.stdout.write(`${JSON.stringify({ type, timestamp: Date.now(), data })}\n`);
    };
    runtime.on("turn_start", (d) => emit("turn_start", d));
    runtime.on("text_delta", (d) => emit("text_delta", d));
    runtime.on("thinking_delta", (d) => emit("thinking_delta", d));
    runtime.on("tool_start", (d) => emit("tool_start", d));
    runtime.on("tool_end", (d) => emit("tool_end", d));
    runtime.on("fallback", (d) => emit("fallback", d));
    runtime.on("turn_end", (d) => emit("turn_end", d));
  } else {
    runtime.on("text_delta", (d: { text: string }) => {
      process.stdout.write(d.text);
    });
    runtime.on("tool_start", (d: { name: string; target: string }) => {
      process.stderr.write(chalk.dim(`\n[tool] ${d.name} ${d.target}\n`));
    });
    runtime.on("tool_end", (d: { name: string; result: { isError?: boolean }; durationMs: number }) => {
      process.stderr.write(
        chalk.dim(`[tool] ${d.name} ${d.result.isError ? "failed" : "ok"} (${d.durationMs}ms)\n`)
      );
    });
    runtime.on("log", (d: { message: string; level: string }) => {
      if (d.level === "warn" || d.level === "error") {
        process.stderr.write(chalk.yellow(`[${d.level}] ${d.message}\n`));
      }
    });
  }

  try {
    await runtime.runTurn(prompt);
    if (!jsonMode) process.stdout.write("\n");
  } catch (err) {
    if (jsonMode) {
      process.stdout.write(
        `${JSON.stringify({ type: "error", error: err instanceof Error ? err.message : String(err) })}\n`
      );
    } else {
      console.error(chalk.red(`\nError: ${err instanceof Error ? err.message : String(err)}`));
    }
    process.exitCode = 1;
  }
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data.trim()));
  });
}

program.parseAsync(process.argv).catch((err) => {
  console.error(chalk.red(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
