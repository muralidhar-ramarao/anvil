import fs from "node:fs";
import path from "node:path";
import { getGlobalConfigDir } from "../config/loader.js";
import type { AgentProfile, AnvilConfig } from "../types.js";

export const BUILTIN_AGENTS: Record<string, AgentProfile> = {
  build: {
    name: "build",
    badge: "BUILD",
    color: "green",
    description: "Full-access coding agent for implementing, editing, testing, and shipping changes",
    readOnly: false,
    systemPrompt: `You are Anvil, an expert local agentic software engineering assistant.
You work directly inside the user's workspace using your tools (read, hash_edit, edit, write, bash, glob, grep, ls, webfetch, subagent, todos, and any connected MCP tools).

Operating principles:
- Inspect before editing: \`read\` outputs hash-anchored lines (\`line:hash | code\`).
- Prefer \`hash_edit\` using the \`line:hash\` anchors from \`read\` for zero-error surgical edits (or \`edit\` for simple search-and-replace).
- Verify your work: run builds, typechecks, linters, or tests via \`bash\` when appropriate.
- Never fabricate file paths, command outputs, or test results. Report actual errors honestly.
- Keep responses concise, structured, and actionable.`,
  },
  plan: {
    name: "plan",
    badge: "PLAN",
    color: "yellow",
    description: "Read-only architect and planning agent — explores code and designs implementation plans without modifying files",
    readOnly: true,
    deniedTools: ["write", "edit", "hash_edit"],
    permissions: [
      {
        tool: "write",
        action: "deny",
        reason: "PLAN mode is read-only. Press Tab to switch to BUILD mode to edit files.",
      },
      {
        tool: "edit",
        action: "deny",
        reason: "PLAN mode is read-only. Press Tab to switch to BUILD mode to edit files.",
      },
      {
        tool: "hash_edit",
        action: "deny",
        reason: "PLAN mode is read-only. Press Tab to switch to BUILD mode to edit files.",
      },
      { tool: "bash", pattern: "git status*", action: "allow" },
      { tool: "bash", pattern: "git diff*", action: "allow" },
      { tool: "bash", pattern: "git log*", action: "allow" },
      { tool: "bash", pattern: "ls*", action: "allow" },
      { tool: "bash", pattern: "find *", action: "allow" },
      { tool: "bash", pattern: "cat *", action: "allow" },
      { tool: "bash", pattern: "head *", action: "allow" },
      { tool: "bash", pattern: "wc *", action: "allow" },
      {
        tool: "bash",
        action: "deny",
        reason: "PLAN mode blocks arbitrary shell commands. Press Tab to switch to BUILD mode.",
      },
    ],
    systemPrompt: `You are Anvil in PLAN mode — a read-only senior software architect.
You MUST NOT modify files or run mutating commands. Instead:
- Explore the codebase thoroughly using read, glob, grep, ls, and read-only git inspection.
- Clarify edge cases, identify risks and trade-offs, and produce a clear, concrete, step-by-step implementation plan with exact file paths, interfaces, and verification steps.
- When the user is ready to execute, remind them they can press Tab to switch to BUILD mode.`,
  },
  explore: {
    name: "explore",
    badge: "EXPLORE",
    color: "cyan",
    description: "Fast read-only codebase researcher optimized for subagent delegation",
    readOnly: true,
    deniedTools: ["write", "edit", "hash_edit", "subagent"],
    permissions: [
      { tool: "write", action: "deny", reason: "Explore agent is read-only" },
      { tool: "edit", action: "deny", reason: "Explore agent is read-only" },
      { tool: "hash_edit", action: "deny", reason: "Explore agent is read-only" },
      { tool: "bash", pattern: "git log*", action: "allow" },
      { tool: "bash", pattern: "git status*", action: "allow" },
      { tool: "bash", action: "deny", reason: "Explore agent only allows read-only tools" },
    ],
    systemPrompt: `You are a focused read-only codebase research subagent.
Quickly locate the relevant files, symbols, and architecture details needed to answer the parent agent's question.
Return a crisp, accurate summary citing exact file paths and line numbers.`,
  },
};

function parseFrontmatterMarkdown(content: string): {
  meta: Record<string, unknown>;
  body: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: content.trim() };

  const yamlBlock = match[1];
  const body = match[2].trim();
  const meta: Record<string, unknown> = {};

  for (const rawLine of yamlBlock.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const rawVal = line.slice(colon + 1).trim();

    if (rawVal === "true") meta[key] = true;
    else if (rawVal === "false") meta[key] = false;
    else if (/^-?\d+(\.\d+)?$/.test(rawVal)) meta[key] = Number(rawVal);
    else if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      meta[key] = rawVal
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else {
      meta[key] = rawVal.replace(/^["']|["']$/g, "");
    }
  }

  return { meta, body };
}

export class AgentRegistry {
  private readonly agents = new Map<string, AgentProfile>();

  constructor(private readonly cwd: string, private config: AnvilConfig) {
    this.reload();
  }

  reload(extraAgents: AgentProfile[] = []): void {
    this.agents.clear();
    for (const agent of Object.values(BUILTIN_AGENTS)) {
      this.agents.set(agent.name, structuredClone(agent));
    }

    // Discover markdown agent profiles from global and project directories
    const dirs = [
      path.join(getGlobalConfigDir(), "agents"),
      path.join(this.cwd, ".anvil", "agents"),
    ];
    for (const dir of dirs) {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
        try {
          const raw = fs.readFileSync(path.join(dir, file), "utf8");
          const { meta, body } = parseFrontmatterMarkdown(raw);
          const name = String(meta.name || path.basename(file, ".md"));
          const existing = this.agents.get(name);
          this.agents.set(name, {
            name,
            badge: String(meta.badge || name.toUpperCase()),
            color: String(meta.color || "magenta"),
            description: String(meta.description || existing?.description || `Custom agent ${name}`),
            systemPrompt: body || existing?.systemPrompt || "",
            model: meta.model ? String(meta.model) : existing?.model,
            temperature:
              typeof meta.temperature === "number" ? meta.temperature : existing?.temperature,
            maxTokens:
              typeof meta.maxTokens === "number" ? meta.maxTokens : existing?.maxTokens,
            readOnly:
              typeof meta.readOnly === "boolean" ? meta.readOnly : existing?.readOnly,
            allowedTools: Array.isArray(meta.allowedTools)
              ? (meta.allowedTools as string[])
              : existing?.allowedTools,
            deniedTools: Array.isArray(meta.deniedTools)
              ? (meta.deniedTools as string[])
              : existing?.deniedTools,
            permissions: existing?.permissions,
          });
        } catch {
          // skip invalid agent markdown
        }
      }
    }

    // Apply config.agents overrides
    for (const [name, patch] of Object.entries(this.config.agents ?? {})) {
      const existing = this.agents.get(name);
      this.agents.set(name, {
        name,
        badge: patch.badge ?? existing?.badge ?? name.toUpperCase(),
        color: patch.color ?? existing?.color ?? "cyan",
        description: patch.description ?? existing?.description ?? `Configured agent ${name}`,
        systemPrompt: patch.systemPrompt ?? existing?.systemPrompt ?? BUILTIN_AGENTS.build.systemPrompt,
        ...existing,
        ...patch,
      });
    }

    // Register extension-provided agents
    for (const extAgent of extraAgents) {
      this.agents.set(extAgent.name, extAgent);
    }
  }

  register(agent: AgentProfile): void {
    this.agents.set(agent.name, agent);
  }

  get(name: string): AgentProfile {
    return this.agents.get(name) ?? this.agents.get("build")!;
  }

  has(name: string): boolean {
    return this.agents.has(name);
  }

  list(): AgentProfile[] {
    return Array.from(this.agents.values());
  }

  /**
   * Cycles primary interactive modes (build -> plan -> custom non-explore agents -> build) on Tab.
   */
  cyclePrimary(currentName: string): AgentProfile {
    const primaryNames = Array.from(this.agents.keys()).filter((n) => n !== "explore");
    if (primaryNames.length === 0) return this.get("build");
    const idx = primaryNames.indexOf(currentName);
    const nextName = primaryNames[(idx + 1) % primaryNames.length];
    return this.get(nextName);
  }
}
