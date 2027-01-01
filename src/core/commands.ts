import { execSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXECUTION_MODES, isExecutionMode } from "../agents/registry.js";
import { checkModelHealth } from "../providers/health.js";
import { isPathInsideWorkspace, isSensitiveHostPath } from "../security/paths.js";
import { SessionStore } from "../session/store.js";
import { APP_VERSION } from "../version.js";
import { formatDurationMs } from "./latency.js";
import type { AnvilRuntime } from "./runtime.js";

export type StatuslineMode = "full" | "compact" | "minimal" | "off";

export interface CommandResult {
  output?: string;
  action?:
    | "none"
    | "clear"
    | "exit"
    | "open_model_picker"
    | "open_mcp"
    | "open_sessions"
    | "hydrate_session"
    | "toggle_thinking"
    | "set_statusline";
  statuslineMode?: StatuslineMode;
  promptToSend?: string;
}

export const BUILTIN_SLASH_COMMANDS: Array<{ name: string; usage: string; description: string }> = [
  { name: "help", usage: "/help", description: "Show all commands and keybindings" },
  { name: "context", usage: "/context", description: "Visualize context window breakdown (system, tools, messages, headroom)" },
  { name: "statusline", usage: "/statusline [full|compact|minimal|off]", description: "Inspect or customize bottom statusline (cwd, tokens, cost, speed, MCP)" },
  { name: "status", usage: "/status", description: "Show full session, model, MCP, Rust native, latency, and token status" },
  { name: "latency", usage: "/latency", description: "Evaluate API latency breakdown (Preflight, HTTP/TLS, TTFT, Thinking, Stream, Total)" },
  { name: "trust", usage: "/trust", description: "Trust current workspace to enable project MCP servers, extensions, and rules" },
  { name: "untrust", usage: "/untrust", description: "Revoke trust for current workspace" },
  { name: "compact", usage: "/compact [focus]", description: "Compact conversation context (auto-enables BM25 session_recall)" },
  { name: "clear", usage: "/clear", description: "Clear current session messages & context in place (`/clear screen` for display only)" },
  { name: "model", usage: "/model [provider/model|alias|role]", description: "Switch model or open model picker" },
  { name: "models", usage: "/models", description: "List discovered models across all providers" },
  { name: "role", usage: "/role [default|plan|smol|slow] [model]", description: "View or assign per-role models (e.g. smol for subagents/compaction)" },
  { name: "native", usage: "/native", description: "Show Rust anvil-core native status (PTY, search, BM25)" },
  { name: "mode", usage: "/mode [build|plan|explore]", description: "Switch execution mode (or press Tab for BUILD/PLAN)" },
  { name: "agent", usage: "/agent [default|<custom>]", description: "Switch active agent profile (ReAct default or custom agents)" },
  { name: "skills", usage: "/skills", description: "List available portable SKILL.md skills (invoke via @skill:<slug>)" },
  { name: "tools", usage: "/tools", description: "List active & deferred tools visible to the current agent" },
  { name: "mcp", usage: "/mcp [reload|resources|prompts|connect <name>|disconnect <name>]", description: "Inspect or hot-reload MCP servers" },
  { name: "reload", usage: "/reload", description: "Hot-reload config, extensions, hooks, and agents" },
  { name: "ext", usage: "/ext", description: "List loaded extensions, tools, commands, and hooks" },
  { name: "diff", usage: "/diff", description: "Show git status and diff stat without spending tokens" },
  { name: "copy", usage: "/copy [code [n]]", description: "Copy the last assistant response (or fenced code block) to clipboard" },
  { name: "rewind", usage: "/rewind [n|msgId] [--restore]", description: "List prompts or non-destructively rewind conversation (optionally restoring edited files)" },
  { name: "warmup", usage: "/warmup [provider/model]", description: "Verify & warm up active model endpoint and check latency/availability" },
  { name: "export", usage: "/export [file.md]", description: "Export active conversation branch as Markdown" },
  { name: "fork", usage: "/fork [label]", description: "Create a branch in the session tree" },
  { name: "tree", usage: "/tree", description: "Show branches in the current session tree" },
  { name: "checkout", usage: "/checkout <nodeId>", description: "Switch to a branch node in the session tree" },
  { name: "undo", usage: "/undo", description: "Revert file edits from the last turn checkpoint" },
  { name: "redo", usage: "/redo", description: "Reapply undone file edits" },
  { name: "sessions", usage: "/sessions", description: "Browse or resume saved sessions" },
  { name: "new", usage: "/new", description: "Start a fresh session" },
  { name: "yolo", usage: "/yolo [on|off]", description: "Toggle YOLO auto-approve mode" },
  { name: "verify", usage: "/verify [on|off]", description: "Toggle post-tool Generate -> Audit response verification" },
  { name: "thinking", usage: "/thinking", description: "Toggle thinking/reasoning visibility" },
  { name: "permissions", usage: "/permissions", description: "Show active permission rules & session approvals" },
  { name: "todos", usage: "/todos", description: "Show current session todo list" },
  { name: "cost", usage: "/cost", description: "Show session token usage and estimated cost" },
  { name: "exit", usage: "/exit", description: "Exit Anvil" },
];

function formatBar(percent: number, width = 24): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}] ${clamped}%`;
}

function fmtTok(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function shortenHome(p: string): string {
  const home = os.homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

export interface ExtractedCodeBlock {
  language: string;
  code: string;
}

/**
 * Extracts fenced Markdown code blocks (``` or ~~~) from an assistant response.
 */
export function extractFencedCodeBlocks(markdown: string): ExtractedCodeBlock[] {
  if (!markdown) return [];
  const lines = markdown.split(/\r?\n/);
  const blocks: ExtractedCodeBlock[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let lang = "text";
  let buf: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (fenceChar) {
      let count = 0;
      while (count < trimmed.length && trimmed[count] === fenceChar) count++;
      if (count >= fenceLen && trimmed.slice(count).trim() === "") {
        blocks.push({ language: lang, code: buf.join("\n") });
        fenceChar = null;
        fenceLen = 0;
        lang = "text";
        buf = [];
      } else {
        buf.push(line);
      }
      continue;
    }

    const first = trimmed[0];
    if (first === "`" || first === "~") {
      let count = 0;
      while (count < trimmed.length && trimmed[count] === first) count++;
      if (count >= 3) {
        const info = trimmed.slice(count).trim();
        if (first === "~" || !info.includes("`")) {
          fenceChar = first;
          fenceLen = count;
          const token = info.split(/\s+/)[0];
          lang = token || "text";
          buf = [];
        }
      }
    }
  }
  if (fenceChar && buf.length > 0) {
    blocks.push({ language: lang, code: buf.join("\n") });
  }
  return blocks;
}

function copyToClipboard(text: string): { ok: boolean; tool?: string; error?: string } {
  const candidates: Array<{ cmd: string; args: string[] }> =
    process.platform === "darwin"
      ? [{ cmd: "pbcopy", args: [] }]
      : process.platform === "win32"
      ? [{ cmd: "clip", args: [] }]
      : [
          { cmd: "wl-copy", args: [] },
          { cmd: "xclip", args: ["-selection", "clipboard"] },
          { cmd: "xsel", args: ["--clipboard", "--input"] },
        ];

  for (const cand of candidates) {
    const res = spawnSync(cand.cmd, cand.args, {
      input: text,
      encoding: "utf8",
      timeout: 3000,
    });
    if (!res.error && res.status === 0) {
      return { ok: true, tool: cand.cmd };
    }
  }
  return {
    ok: false,
    error: "No clipboard utility found (tried pbcopy / wl-copy / xclip / xsel / clip).",
  };
}

export async function executeSlashCommand(
  rawInput: string,
  runtime: AnvilRuntime,
  notify: (msg: string, level?: "info" | "warn" | "error") => void
): Promise<CommandResult> {
  const trimmed = rawInput.trim();
  const withoutSlash = trimmed.slice(1);
  const spaceIdx = withoutSlash.indexOf(" ");
  const cmd = (spaceIdx === -1 ? withoutSlash : withoutSlash.slice(0, spaceIdx)).toLowerCase();
  const args = spaceIdx === -1 ? "" : withoutSlash.slice(spaceIdx + 1).trim();

  // 1. Check MCP prompt commands: /mcp:<server>:<prompt> [k=v ...]
  if (cmd.startsWith("mcp:")) {
    const parts = cmd.split(":");
    if (parts.length >= 3) {
      const server = parts[1];
      const promptName = parts.slice(2).join(":");
      const argMap: Record<string, string> = {};
      for (const token of args.split(/\s+/).filter(Boolean)) {
        const eq = token.indexOf("=");
        if (eq !== -1) {
          argMap[token.slice(0, eq)] = token.slice(eq + 1);
        }
      }
      try {
        const promptText = await runtime.mcp.getPrompt(server, promptName, argMap);
        return {
          output: `Loaded MCP prompt ${server}:${promptName}`,
          promptToSend: promptText,
        };
      } catch (err) {
        return {
          output: `Failed to fetch MCP prompt ${server}:${promptName}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }

  // 2. Check extension-registered slash commands
  const extCmd = runtime.extensions.getCommands().find((c) => c.name.toLowerCase() === cmd);
  if (extCmd) {
    let promptToSend: string | undefined;
    const res = await extCmd.execute({
      args,
      cwd: runtime.cwd,
      sessionId: runtime.session.id,
      agent: runtime.getActiveAgent().name,
      model: runtime.getActiveModel(),
      notify,
      sendPrompt: async (p) => {
        promptToSend = p;
      },
      setModel: (m) => runtime.setActiveModel(m),
      setAgent: (a) => runtime.setActiveAgent(a),
    });
    return {
      output: typeof res === "string" ? res : undefined,
      promptToSend,
    };
  }

  // 3. Built-in commands
  switch (cmd) {
    case "help":
    case "?": {
      const lines = [
        "Built-in Commands:",
        ...BUILTIN_SLASH_COMMANDS.map((c) => `  ${c.usage.padEnd(40)} ${c.description}`),
      ];
      const extCmds = runtime.extensions.getCommands();
      if (extCmds.length > 0) {
        lines.push("", "Extension Commands:");
        for (const c of extCmds) {
          lines.push(`  /${(c.usage || c.name).padEnd(39)} ${c.description}`);
        }
      }
      const mcpPrompts = runtime.mcp.getAllPrompts();
      if (mcpPrompts.length > 0) {
        lines.push("", "MCP Prompt Commands:");
        for (const p of mcpPrompts) {
          lines.push(
            `  /mcp:${p.server}:${p.name.padEnd(28)} ${p.description ?? ""}`
          );
        }
      }
      lines.push(
        "",
        "Keybindings:",
        "  Tab        Switch agent mode (BUILD <-> PLAN <-> custom)",
        "  Ctrl+M     Open interactive Model Picker",
        "  Ctrl+T     Toggle Thinking/Reasoning display",
        "  Ctrl+O     Toggle Tool output expansion",
        "  Ctrl+L     Clear screen",
        "  Esc        Abort active generation or running tool",
        "  Up/Down    Navigate input history",
        "  @file      Attach file contents inline in prompt",
        "  @mcp:s:u   Attach MCP resource URI inline in prompt"
      );
      return { output: lines.join("\n") };
    }

    case "context":
    case "ctx": {
      const b = runtime.getContextBreakdown();
      const autoCompactAt = Math.round(b.contextWindow * b.autoCompactThreshold);
      const lines = [
        `Context Window — ${b.modelSpec}`,
        `  Usage:   ${formatBar(b.percentUsed)}  (~${fmtTok(b.totalEstimatedTokens)} / ${fmtTok(b.contextWindow)} tokens)`,
        `  Free:    ~${fmtTok(b.remainingTokens)} tokens remaining (auto-compact at ~${fmtTok(autoCompactAt)} / ${Math.round(b.autoCompactThreshold * 100)}%)`,
        "",
        "Breakdown:",
        `  System prompt          ~${fmtTok(b.systemPromptTokens).padStart(7)} tokens`,
        `  Project instructions   ~${fmtTok(b.projectInstructionsTokens).padStart(7)} tokens`,
        `  Tool schemas (${String(b.toolSchemasCount).padStart(2)})      ~${fmtTok(b.toolSchemasTokens).padStart(7)} tokens${b.deferredMcpCount > 0 ? ` (+${b.deferredMcpCount} deferred MCP)` : ""}`,
        `  User messages (${String(b.userMessagesCount).padStart(2)})     ~${fmtTok(b.userTokens).padStart(7)} tokens`,
        `  Assistant msgs (${String(b.assistantMessagesCount).padStart(2)})    ~${fmtTok(b.assistantTokens).padStart(7)} tokens`,
        `  Tool results (${String(b.toolResultsCount).padStart(2)})      ~${fmtTok(b.toolResultTokens).padStart(7)} tokens`,
      ];
      if (b.hasCompaction) {
        lines.push(
          "",
          `Compaction: ACTIVE (session_recall BM25 indexing ${b.preCompactionDocsCount} archived entries)`
        );
      } else {
        lines.push("", "Tip: Run `/compact [focus]` anytime to summarize older turns and free context.");
      }
      return { output: lines.join("\n") };
    }

    case "statusline": {
      const modeArg = args.toLowerCase();
      const validModes: StatuslineMode[] = ["full", "compact", "minimal", "off"];
      if (modeArg && validModes.includes(modeArg as StatuslineMode)) {
        return {
          output: `Statusline mode set to "${modeArg}".`,
          action: "set_statusline",
          statuslineMode: modeArg as StatuslineMode,
        };
      }
      if (modeArg === "on") {
        return {
          output: `Statusline enabled ("full").`,
          action: "set_statusline",
          statuslineMode: "full",
        };
      }

      const usage = runtime.session.getTotalUsage();
      const b = runtime.getContextBreakdown();
      const mcpStates = runtime.mcp.getServerStates();
      const connectedMcp = mcpStates.filter((s) => s.status === "connected").length;
      const openTodos = runtime.session
        .getTodos()
        .filter((t) => t.status !== "completed" && t.status !== "cancelled").length;
      const branch = runtime.getGitBranch();

      return {
        output: [
          `Statusline Snapshot:`,
          `  cwd:    ${shortenHome(runtime.cwd)}${branch ? ` (${branch})` : ""}`,
          `  mode:   ${runtime.getActiveMode().toUpperCase()}  |  agent: ${runtime.getActiveAgentRaw().name.toUpperCase()}  |  model: ${runtime.getActiveModel()}`,
          `  tokens: in ${fmtTok(usage.inputTokens)} / out ${fmtTok(usage.outputTokens)} / cache ${fmtTok(usage.cacheReadTokens ?? 0)}  |  ctx ~${fmtTok(b.totalEstimatedTokens)}/${fmtTok(b.contextWindow)} (${b.percentUsed}%)`,
          `  cost:   $${(usage.costUsd ?? 0).toFixed(4)}  |  core: ${runtime.native.isAvailable() ? "rust" : "js"}  |  MCP: ${connectedMcp}/${mcpStates.length}  |  todos: ${openTodos}`,
          "",
          "Customize live footer: /statusline [full | compact | minimal | off]",
        ].join("\n"),
      };
    }

    case "status": {
      const usage = runtime.session.getTotalUsage();
      const b = runtime.getContextBreakdown();
      const nativeSt = runtime.native.getStatus();
      const mcpStates = runtime.mcp.getServerStates();
      const exts = runtime.extensions.getLoadedExtensions();
      const branch = runtime.getGitBranch();

      const latencySummary = runtime.getLatencySummary();
      const latencyLine = latencySummary.last
        ? `TTFT ${formatDurationMs(latencySummary.last.ttftMs)} | HTTP ${formatDurationMs(latencySummary.last.httpHeadersMs)} | Total ${formatDurationMs(latencySummary.last.totalMs)} (avg TTFT ${formatDurationMs(latencySummary.avgTtftMs)})`
        : "No completed turns yet";

      return {
        output: [
          `Anvil v${APP_VERSION} — Session Status`,
          `  Session ID:   ${runtime.session.id}`,
          `  Workspace:    ${shortenHome(runtime.cwd)}${branch ? ` (branch: ${branch})` : ""}`,
          `  Mode / Agent: ${runtime.getActiveMode().toUpperCase()} / ${runtime.getActiveAgentRaw().name} (${runtime.getActiveAgent().readOnly ? "read-only" : "read-write"}) | YOLO: ${runtime.permissions.isYolo() ? "ON" : "OFF"}`,
          `  Active Model: ${runtime.getActiveModel()} (effort: ${runtime.getEffort()})`,
          `  Native Core:  ${nativeSt.available ? `Rust anvil-core v${nativeSt.version} (${nativeSt.features.join(", ")})` : "Node.js fallback"}`,
          `  Context:      ${formatBar(b.percentUsed, 20)} (~${fmtTok(b.totalEstimatedTokens)}/${fmtTok(b.contextWindow)})`,
          `  Tokens Used:  in ${usage.inputTokens.toLocaleString()} | out ${usage.outputTokens.toLocaleString()} | cache ${(usage.cacheReadTokens ?? 0).toLocaleString()}`,
          `  Est. Cost:    $${(usage.costUsd ?? 0).toFixed(4)}`,
          `  Latency:      ${latencyLine}`,
          `  MCP Servers:  ${mcpStates.filter((s) => s.status === "connected").length}/${mcpStates.length} connected (${runtime.mcp.getAllTools().length} tools)`,
          `  Extensions:   ${exts.filter((e) => e.status === "loaded").length} loaded`,
        ].join("\n"),
      };
    }

    case "latency": {
      return {
        output: runtime.latency.formatReport(runtime.getActiveModel(), runtime.getEffort()),
      };
    }

    case "tools": {
      const agent = runtime.getActiveAgent();
      const visible = runtime.tools.listForAgent(agent, {
        enableSessionRecall: runtime.session.hasCompaction(),
        deferMcpMode: runtime.config.deferMcpTools,
        deferThreshold: runtime.config.deferToolsThreshold,
      });
      const deferred = runtime.tools.isMcpDeferred(
        runtime.config.deferMcpTools,
        runtime.config.deferToolsThreshold
      )
        ? runtime.tools.getDeferredMcpCatalogSummary()
        : [];

      const lines = [
        `Active Tools for [${agent.name}] (${visible.length}):`,
        ...visible.map(
          (t) => `  ${t.name.padEnd(28)} [${t.category ?? "core"}] ${t.description.slice(0, 64)}`
        ),
      ];
      if (deferred.length > 0) {
        lines.push(
          "",
          `Deferred MCP Tools (${deferred.length} — loaded on demand via tool_search):`,
          `  ${deferred.slice(0, 20).join(", ")}${deferred.length > 20 ? ` ... +${deferred.length - 20} more` : ""}`
        );
      }
      return { output: lines.join("\n") };
    }

    case "diff": {
      try {
        const status = execSync("git status --short", {
          cwd: runtime.cwd,
          stdio: ["ignore", "pipe", "pipe"],
        })
          .toString("utf8")
          .trim();
        const stat = execSync("git diff --stat", {
          cwd: runtime.cwd,
          stdio: ["ignore", "pipe", "pipe"],
        })
          .toString("utf8")
          .trim();
        if (!status && !stat) {
          return { output: "Working tree is clean (no uncommitted changes)." };
        }
        return {
          output: [
            status ? `Git Status:\n${status}` : "",
            stat ? `Diff Stat:\n${stat}` : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
        };
      } catch {
        return { output: "Not inside a git repository (or git is unavailable)." };
      }
    }

    case "copy": {
      const msgs = runtime.session.getAllActiveMessages();
      const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
      const text = lastAssistant?.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (!text) {
        return { output: "No assistant response available to copy." };
      }

      const tokens = args ? args.split(/\s+/).filter(Boolean) : [];
      if (tokens[0]?.toLowerCase() === "code") {
        const blocks = extractFencedCodeBlocks(text);
        if (blocks.length === 0) {
          return { output: "No fenced code blocks found in the last assistant response." };
        }
        const requestedIdx = tokens[1] ? Number.parseInt(tokens[1], 10) : blocks.length;
        if (!Number.isFinite(requestedIdx) || requestedIdx < 1 || requestedIdx > blocks.length) {
          return {
            output: `Invalid code block index "${tokens[1]}". Last response has ${blocks.length} code block(s) (1..${blocks.length}).`,
          };
        }
        const chosen = blocks[requestedIdx - 1];
        const res = copyToClipboard(chosen.code);
        return {
          output: res.ok
            ? `Copied code block #${requestedIdx} (${chosen.language}, ${chosen.code.length} chars) to clipboard via ${res.tool}.`
            : `Clipboard unavailable: ${res.error}`,
        };
      }

      const res = copyToClipboard(text);
      return {
        output: res.ok
          ? `Copied last response (${text.length} chars) to clipboard via ${res.tool}.`
          : `Clipboard unavailable: ${res.error}`,
      };
    }

    case "rewind": {
      const msgs = runtime.session.getAllActiveMessages();
      const userMsgs = msgs.filter((m) => m.role === "user");
      if (userMsgs.length === 0) {
        return { output: "No user messages in this session to rewind to." };
      }

      const tokens = args ? args.split(/\s+/).filter(Boolean) : [];
      const restoreFiles = tokens.some((t) => t === "--restore" || t === "restore");
      const targetToken = tokens.find((t) => t !== "--restore" && t !== "restore");

      if (!targetToken) {
        const listLines = userMsgs.map((m, idx) => {
          const preview = m.content
            .filter((p) => p.type === "text")
            .map((p) => p.text)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 72);
          return `  #${idx + 1} [${m.id}] ${preview || "(attachment)"}`;
        });
        return {
          output: [
            "Rewindable Prompts (non-destructive checkpoint rewind):",
            ...listLines,
            "",
            "Usage: /rewind <#|messageId> [--restore]",
            "  Example: /rewind 2           (rewind conversation to before prompt #2)",
            "  Example: /rewind 2 --restore (also revert file edits made after prompt #2)",
          ].join("\n"),
        };
      }

      let targetMsg = userMsgs.find((m) => m.id === targetToken);
      if (!targetMsg) {
        const numeric = Number.parseInt(targetToken.replace(/^#/, ""), 10);
        if (Number.isFinite(numeric) && numeric >= 1 && numeric <= userMsgs.length) {
          targetMsg = userMsgs[numeric - 1];
        }
      }
      if (!targetMsg) {
        return {
          output: `Prompt "${targetToken}" not found. Run /rewind to list rewindable prompts (1..${userMsgs.length}).`,
        };
      }

      const outcome = runtime.rewindToMessage(targetMsg.id, {
        includeMessage: false,
        restoreFiles,
      });
      if (!outcome) {
        return { output: `Could not rewind to "${targetMsg.id}".` };
      }

      const bits = [
        `Rewound session to before "${targetMsg.id}" (removed ${outcome.removedMessages} message(s)).`,
      ];
      if (restoreFiles) {
        bits.push(
          `Restored ${outcome.restoredFiles.length} file(s), removed ${outcome.deletedFiles.length} created file(s).`
        );
      }
      if (outcome.restoredPrompt) {
        bits.push(`Previous prompt: ${outcome.restoredPrompt.slice(0, 140)}`);
      }
      return { output: bits.join("\n"), action: "hydrate_session" };
    }

    case "warmup": {
      const targetSpec = args || runtime.getActiveModel();
      const resolved = runtime.router.resolveSpec(targetSpec);
      notify(`Warming up ${resolved.spec}...`, "info");
      const health = await checkModelHealth(resolved.providerConfig, resolved.modelId, {
        warmUp: true,
      });
      const icon = health.ok ? "✓" : "✗";
      return {
        output: `${icon} ${resolved.spec} [${health.status}] (${health.latencyMs}ms): ${health.message}`,
      };
    }

    case "trust": {
      const canonical = await runtime.trustCurrentWorkspace();
      return {
        output: `Trusted workspace: ${canonical}\nProject anvil.json, .mcp.json, and .anvil/extensions are now enabled.`,
      };
    }

    case "untrust": {
      const changed = await runtime.untrustCurrentWorkspace();
      return {
        output: changed
          ? `Revoked trust for ${runtime.cwd}. Project extensions/MCP/overrides are now disabled.`
          : `Workspace ${runtime.cwd} was not in the trusted list.`,
      };
    }

    case "export": {
      const outFile = path.resolve(
        runtime.cwd,
        args || `anvil-session-${runtime.session.id}.md`
      );
      if (isSensitiveHostPath(outFile, runtime.cwd) || !isPathInsideWorkspace(runtime.cwd, outFile)) {
        return {
          output: `Export path blocked: "${outFile}" must stay inside workspace "${runtime.cwd}".`,
        };
      }
      const msgs = runtime.session.getAllActiveMessages();
      const mdLines = [
        `# Anvil Session Export — ${runtime.session.id}`,
        "",
        `- **Workspace:** \`${runtime.cwd}\``,
        `- **Model:** \`${runtime.getActiveModel()}\``,
        `- **Exported:** ${new Date().toISOString()}`,
        "",
        "---",
        "",
      ];
      for (const m of msgs) {
        if (m.role === "user") {
          const text = m.content
            .filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("\n");
          mdLines.push(`## You\n\n${text}\n`);
        } else if (m.role === "assistant") {
          const text = m.content
            .filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("\n");
          if (text) mdLines.push(`## Anvil (${m.model ?? ""})\n\n${text}\n`);
        } else if (m.role === "tool") {
          for (const p of m.content) {
            if (p.type === "tool_result") {
              mdLines.push(
                `### Tool: \`${p.toolName}\` (${p.isError ? "error" : "ok"})\n\n\`\`\`\n${p.content.slice(0, 2000)}\n\`\`\`\n`
              );
            }
          }
        }
      }
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, mdLines.join("\n"), "utf8");
      return { output: `Exported ${msgs.length} message(s) to ${outFile}` };
    }

    case "model": {
      if (!args) return { action: "open_model_picker" };
      runtime.setActiveModel(args);
      const resolved = runtime.router.resolveSpec(args);
      return {
        output: `Switched model to ${resolved.spec} (context: ${Math.round(resolved.info.contextWindow / 1000)}k)`,
      };
    }

    case "models": {
      const models = await runtime.router.discoverModels(true);
      const grouped = new Map<string, string[]>();
      for (const m of models) {
        const list = grouped.get(m.provider) ?? [];
        list.push(`${m.provider}/${m.id} (${Math.round(m.contextWindow / 1000)}k)`);
        grouped.set(m.provider, list);
      }
      const lines: string[] = ["Available Models:"];
      for (const [prov, list] of grouped) {
        lines.push(`  [${prov}]`);
        for (const item of list.slice(0, 12)) {
          lines.push(`    - ${item}`);
        }
        if (list.length > 12) lines.push(`    ... +${list.length - 12} more`);
      }
      return { output: lines.join("\n") };
    }

    case "role":
    case "roles": {
      const [roleName, ...rest] = args.split(/\s+/).filter(Boolean);
      const validRoles = ["default", "plan", "smol", "slow"] as const;
      if (!roleName) {
        const lines = [
          "Per-Role Model Routing:",
          ...validRoles.map((r) => {
            const val = runtime.config.roles[r] || "(inherits default)";
            return `  ${r.padEnd(10)} -> ${val}`;
          }),
          "",
          "Usage: /role smol ollama/qwen2.5-coder:14b",
        ];
        return { output: lines.join("\n") };
      }
      if (!validRoles.includes(roleName as (typeof validRoles)[number])) {
        return {
          output: `Invalid role "${roleName}". Valid roles: ${validRoles.join(", ")}`,
        };
      }
      if (rest.length === 0) {
        return {
          output: `Role "${roleName}" -> ${runtime.getModelForRole(roleName as (typeof validRoles)[number])}`,
        };
      }
      const spec = runtime.setRoleModel(
        roleName as (typeof validRoles)[number],
        rest.join(" ")
      );
      return { output: `Assigned role "${roleName}" -> ${spec}` };
    }

    case "native": {
      const st = runtime.native.getStatus();
      if (!st.available) {
        return {
          output:
            "Rust native core (anvil-core): NOT BUILT (running in pure-TS fallback mode).\nRun `npm run build:native` (requires Rust/Cargo) to enable native PTY, parallel search, and Rust BM25.",
        };
      }
      return {
        output: [
          `Rust native core: anvil-core v${st.version ?? "0.2.0"} (ACTIVE)`,
          `Binary: ${st.binaryPath}`,
          `Features: ${st.features.join(", ")}`,
          `Native PTY enabled: ${runtime.config.useNativePty ? "yes" : "no"}`,
        ].join("\n"),
      };
    }

    case "mode": {
      if (!args) {
        const current = runtime.getActiveMode();
        const list = runtime.agents
          .listModes()
          .map(
            (m) =>
              `  ${m.name === current ? "*" : " "} ${m.name.padEnd(10)} ${m.description}`
          );
        return { output: `Execution Modes (press Tab to toggle BUILD/PLAN):\n${list.join("\n")}` };
      }
      const normalizedMode = args.trim().toLowerCase();
      if (!isExecutionMode(normalizedMode)) {
        return { output: `Unknown mode "${args}". Available modes: build, plan, explore` };
      }
      const next = runtime.setActiveMode(normalizedMode);
      const profile = EXECUTION_MODES[next];
      return { output: `Switched execution mode to: ${profile.badge} (${profile.description})` };
    }

    case "agent": {
      if (!args) {
        const activeName = runtime.getActiveAgentRaw().name;
        const list = runtime.agents
          .list()
          .map(
            (a) =>
              `  ${a.name === activeName ? "*" : " "} ${a.name.padEnd(14)} ${a.description}`
          );
        return { output: `Agents (active mode: ${runtime.getActiveMode().toUpperCase()}):\n${list.join("\n")}` };
      }
      const normalized = args.trim().toLowerCase();
      if (isExecutionMode(normalized)) {
        const nextMode = runtime.setActiveMode(normalized);
        const profile = EXECUTION_MODES[nextMode];
        return { output: `Switched execution mode to: ${profile.badge} (${profile.description})` };
      }
      runtime.setActiveAgent(args);
      const raw = runtime.getActiveAgentRaw();
      return { output: `Switched to agent: ${raw.name} (${raw.description})` };
    }

    case "mcp": {
      if (!args) return { action: "open_mcp" };
      const [sub, ...rest] = args.split(/\s+/);
      if (sub === "reload") {
        const target = rest[0];
        const states = await runtime.mcp.reload(target);
        const summary = states
          .map((s) => `  ${s.name}: ${s.status} (${s.tools.length} tools, ${s.resources.length} res)`)
          .join("\n");
        return {
          output: `Reloaded MCP${target ? ` (${target})` : ""}:\n${summary || "  (no servers configured)"}`,
        };
      }
      if (sub === "connect" && rest[0]) {
        const st = await runtime.mcp.connectServer(rest[0]);
        return {
          output: `MCP ${st.name}: ${st.status}${st.error ? ` — ${st.error}` : ` (${st.tools.length} tools)`}`,
        };
      }
      if (sub === "disconnect" && rest[0]) {
        await runtime.mcp.disconnectServer(rest[0]);
        return { output: `Disconnected MCP server "${rest[0]}"` };
      }
      if (sub === "resources") {
        const resources = runtime.mcp.getAllResources();
        if (resources.length === 0) return { output: "No MCP resources exposed." };
        return {
          output:
            "MCP Resources (use @mcp:<server>:<uri> in prompts):\n" +
            resources.map((r) => `  ${r.server}: ${r.uri} — ${r.name}`).join("\n"),
        };
      }
      if (sub === "prompts") {
        const prompts = runtime.mcp.getAllPrompts();
        if (prompts.length === 0) return { output: "No MCP prompts exposed." };
        return {
          output:
            "MCP Prompts (invoke via /mcp:<server>:<prompt>):\n" +
            prompts.map((p) => `  /mcp:${p.server}:${p.name} — ${p.description ?? ""}`).join("\n"),
        };
      }
      if (sub === "status") {
        const states = runtime.mcp.getServerStates();
        if (states.length === 0) return { output: "No MCP servers configured in anvil.json or .mcp.json." };
        return {
          output: states
            .map(
              (s) =>
                `  ${s.name.padEnd(16)} ${s.status.padEnd(12)} tools:${s.tools.length} res:${s.resources.length} prompts:${s.prompts.length}${s.error ? ` (${s.error})` : ""}`
            )
            .join("\n"),
        };
      }
      return { action: "open_mcp" };
    }

    case "reload": {
      const info = await runtime.reloadExtensions();
      const ok = info.filter((i) => i.status === "loaded").length;
      const err = info.filter((i) => i.status === "error").length;
      return {
        output: `Hot-reloaded config, agents, and ${ok} extension(s)${err ? ` (${err} failed)` : ""}.`,
      };
    }

    case "ext":
    case "extensions": {
      const exts = runtime.extensions.getLoadedExtensions();
      if (exts.length === 0) {
        return {
          output:
            "No extensions loaded. Drop .ts/.js scripts in ./.anvil/extensions/ or ~/.config/anvil/extensions/ and run /reload.",
        };
      }
      const lines = exts.map((e) => {
        if (e.status === "error") return `  ✗ ${e.name} — ERROR: ${e.error}`;
        const bits = [
          e.tools.length ? `tools:[${e.tools.join(",")}]` : "",
          e.commands.length ? `cmds:[${e.commands.join(",")}]` : "",
          e.providers.length ? `providers:[${e.providers.join(",")}]` : "",
          e.hooks.length ? `hooks:[${e.hooks.join(",")}]` : "",
        ]
          .filter(Boolean)
          .join(" ");
        return `  ✓ ${e.name} (${e.filePath}) ${bits}`;
      });
      return { output: `Loaded Extensions:\n${lines.join("\n")}` };
    }

    case "compact": {
      const msgCount = runtime.session.getContextMessages().length;
      if (msgCount < 3) {
        return {
          output: `Nothing to compact yet (need at least 3 messages in this session; currently ${msgCount}).`,
        };
      }
      const summary = await runtime.compact(args || undefined);
      return {
        output: `Compacted ${msgCount} messages (session_recall BM25 tool is now active):\n${summary}`,
      };
    }

    case "fork": {
      const node = runtime.session.fork(args || undefined);
      return {
        output: `Created branch "${node.label}" at node ${node.id}. Continue chatting on this branch or use /tree & /checkout.`,
      };
    }

    case "tree": {
      const branches = runtime.session.getBranches();
      if (branches.length === 0) return { output: "Session tree is empty." };
      return {
        output:
          "Session Branches:\n" +
          branches
            .map(
              (b) =>
                `  ${b.isHead ? "*" : " "} ${b.nodeId} [${b.label}] — ${b.preview}`
            )
            .join("\n"),
      };
    }

    case "checkout": {
      if (!args) return { output: "Usage: /checkout <nodeId> (see /tree)" };
      const ok = runtime.session.checkout(args);
      return {
        output: ok
          ? `Checked out branch node ${args}.`
          : `Node "${args}" not found. Run /tree to list valid node IDs.`,
      };
    }

    case "undo": {
      const res = runtime.session.undo();
      if (!res) return { output: "Nothing to undo in this session." };
      return {
        output: `Undid last turn's file changes: restored ${res.restored.length} file(s), removed ${res.deleted.length} created file(s).`,
      };
    }

    case "redo": {
      const res = runtime.session.redo();
      if (!res) return { output: "Nothing to redo." };
      return {
        output: `Redid file changes: restored ${res.restored.length} file(s), removed ${res.deleted.length} file(s).`,
      };
    }

    case "sessions": {
      if (args) {
        runtime.switchSession(args);
        return { output: `Switched to session ${args}.`, action: "hydrate_session" };
      }
      return { action: "open_sessions" };
    }

    case "resume": {
      if (args) {
        runtime.switchSession(args);
        return { output: `Resumed session ${args}.`, action: "hydrate_session" };
      }
      const list = SessionStore.listSessions(runtime.cwd);
      const preferred =
        list.find((s) => s.id !== runtime.session.id && s.messageCount > 0) ??
        list.find((s) => s.messageCount > 0) ??
        list[0];
      if (!preferred) return { output: "No saved sessions for this workspace." };
      runtime.switchSession(preferred.id);
      return {
        output: `Resumed session ${preferred.id} ("${preferred.title}").`,
        action: "hydrate_session",
      };
    }

    case "new":
    case "reset": {
      const s = runtime.switchSession();
      return { output: `Started new session ${s.id}.`, action: "clear" };
    }

    case "yolo": {
      const next =
        args === "on"
          ? true
          : args === "off"
          ? false
          : !runtime.permissions.isYolo();
      runtime.setYolo(next);
      return {
        output: `YOLO auto-approve mode: ${next ? "ON (still respects explicit deny & PLAN rules)" : "OFF"}`,
      };
    }

    case "verify": {
      const next =
        args === "on"
          ? true
          : args === "off"
          ? false
          : !runtime.getVerifyToolResponses();
      runtime.setVerifyToolResponses(next);
      return {
        output: `Post-tool response verification (Generate -> Audit): ${next ? "ON (audits tool-backed answers for numeric/factual accuracy)" : "OFF"}`,
      };
    }

    case "thinking": {
      return { action: "toggle_thinking" };
    }

    case "permissions": {
      const sessionRules = runtime.permissions.getSessionRules();
      const lines = [
        `YOLO mode: ${runtime.permissions.isYolo() ? "ON" : "OFF"}`,
        `Session overrides (${sessionRules.length}):`,
        ...sessionRules.map(
          (r) => `  ${r.action.toUpperCase()} ${r.tool}${r.pattern ? ` (${r.pattern})` : ""}`
        ),
        `Configured rules (${runtime.config.permissions.length}):`,
        ...runtime.config.permissions
          .slice(0, 15)
          .map(
            (r) => `  ${r.action.toUpperCase().padEnd(5)} ${r.tool.padEnd(16)} ${r.pattern ?? "*"}`
          ),
      ];
      return { output: lines.join("\n") };
    }

    case "todos": {
      const todos = runtime.session.getTodos();
      if (todos.length === 0) return { output: "No todos in this session." };
      return {
        output: todos
          .map((t) => {
            const icon =
              t.status === "completed"
                ? "✓"
                : t.status === "in_progress"
                ? "▶"
                : t.status === "cancelled"
                ? "✗"
                : "○";
            return `  ${icon} ${t.content} [${t.status}]`;
          })
          .join("\n"),
      };
    }

    case "cost": {
      const usage = runtime.session.getTotalUsage();
      const b = runtime.getContextBreakdown();
      return {
        output: [
          `Session: ${runtime.session.id}`,
          `Active model: ${b.modelSpec} (context: ${Math.round(b.contextWindow / 1000)}k)`,
          `Estimated context used: ~${b.totalEstimatedTokens.toLocaleString()} tokens (${b.percentUsed}%)`,
          `Total input tokens: ${usage.inputTokens.toLocaleString()}`,
          `Total output tokens: ${usage.outputTokens.toLocaleString()}`,
          `Cache read tokens: ${(usage.cacheReadTokens ?? 0).toLocaleString()}`,
          `Estimated cost: $${(usage.costUsd ?? 0).toFixed(4)}`,
        ].join("\n"),
      };
    }

    case "skills": {
      const skills = runtime.skills.reload();
      if (skills.length === 0) {
        return {
          output:
            "No portable skills found. Add skills in Settings → Skills (⌘,) or save SKILL.md files in ~/.config/anvil/skills/ or .anvil/skills/.",
        };
      }
      const lines = [
        `Portable Skills (${skills.length}):`,
        ...skills.map(
          (s) =>
            `  ${s.enabled ? "●" : "○"} @skill:${s.slug.padEnd(22)} [${s.source}] ${s.description}`
        ),
        "",
        "Tip: Mention @skill:<slug> in any prompt — works across every model.",
      ];
      return { output: lines.join("\n") };
    }

    case "clear": {
      if (args.toLowerCase() === "screen") {
        return { action: "clear" };
      }
      runtime.clearCurrentSession();
      return { output: "Cleared current session messages and context.", action: "clear" };
    }

    case "exit":
    case "quit":
    case "q":
      return { action: "exit" };

    default:
      return {
        output: `Unknown command "/${cmd}". Type /help to see available commands.`,
      };
  }
}
