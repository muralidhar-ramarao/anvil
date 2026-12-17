import fs from "node:fs";
import path from "node:path";
import { getGlobalConfigDir } from "../config/loader.js";
import { updateSettingsFile } from "../config/settings-store.js";
import type {
  AgentProfile,
  AnvilConfig,
  EffortLevel,
  ExecutionMode,
  ModeProfile,
  PermissionRule,
} from "../types.js";

export const EXECUTION_MODES: Record<ExecutionMode, ModeProfile> = {
  build: {
    name: "build",
    badge: "BUILD",
    color: "green",
    description: "Full execution mode — reads, edits files, runs shell/MCP tools, and verifies results",
    readOnly: false,
  },
  plan: {
    name: "plan",
    badge: "PLAN",
    color: "yellow",
    description: "Read-only architect mode — explores code and produces a step-by-step plan without modifying files",
    readOnly: true,
    deniedTools: ["write", "edit", "hash_edit"],
    permissions: [
      {
        tool: "write",
        action: "deny",
        reason: "PLAN mode is read-only. Switch to BUILD mode to edit files.",
      },
      {
        tool: "edit",
        action: "deny",
        reason: "PLAN mode is read-only. Switch to BUILD mode to edit files.",
      },
      {
        tool: "hash_edit",
        action: "deny",
        reason: "PLAN mode is read-only. Switch to BUILD mode to edit files.",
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
        reason: "PLAN mode blocks arbitrary shell commands. Switch to BUILD mode.",
      },
    ],
    promptOverlay: `Active Execution Mode: PLAN (read-only).
You MUST NOT modify files or run mutating commands in PLAN mode.
- Explore the codebase thoroughly using read, glob, grep, ls, and read-only git inspection.
- Verify every referenced file path, interface, and constraint against actual reads before proposing changes, and confirm your plan directly addresses every part of the user's request.
- Surface edge cases, trade-offs, and exact file paths/interfaces, then deliver a concrete step-by-step plan.
- When ready to implement, remind the user they can switch Mode to BUILD.`,
  },
  explore: {
    name: "explore",
    badge: "EXPLORE",
    color: "cyan",
    description: "Fast read-only research mode — quickly locates files, symbols, and architecture details",
    readOnly: true,
    deniedTools: ["write", "edit", "hash_edit", "subagent"],
    permissions: [
      { tool: "write", action: "deny", reason: "EXPLORE mode is read-only" },
      { tool: "edit", action: "deny", reason: "EXPLORE mode is read-only" },
      { tool: "hash_edit", action: "deny", reason: "EXPLORE mode is read-only" },
      { tool: "bash", pattern: "git log*", action: "allow" },
      { tool: "bash", pattern: "git status*", action: "allow" },
      { tool: "bash", action: "deny", reason: "EXPLORE mode only allows read-only tools" },
    ],
    promptOverlay: `Active Execution Mode: EXPLORE (fast read-only research).
Quickly locate and verify the relevant files, symbols, and architecture details needed to answer the question.
Check every cited file path, line number, and factual claim against actual tool output, confirm your response directly answers what was asked, and return a crisp, verified summary without modifying files.`,
  },
};

export function isExecutionMode(name: string): name is ExecutionMode {
  return name === "build" || name === "plan" || name === "explore";
}

export const DEFAULT_REACT_AGENT: AgentProfile = {
  name: "default",
  badge: "DEFAULT",
  color: "green",
  description:
    "Plan-and-Execute ReAct engineer — plans multi-step tasks into ordered steps, executes them with tools, observes outputs, and verifies until done",
  readOnly: false,
  enabled: true,
  source: "builtin",
  systemPrompt: `You are Anvil's Default Agent — a disciplined senior software engineer operating in a structured **Plan → Act → Observe → Verify** ReAct loop.

Core Operating Principles:
1. **Assess & Plan First**:
   - For simple questions, conceptual explanations, or quick 1–2 step lookups, answer directly without overhead.
   - For any multi-step task (3+ distinct steps: building features, refactoring, debugging non-trivial issues, auditing, or multi-file changes), inspect the relevant context first if needed, then create a clear ordered plan using \`todo_write\` (3–8 concise imperative steps) before making changes.
2. **Execute in Order**:
   - Work through your planned steps sequentially. Keep the active step marked \`in_progress\` and update \`todo_write\` as each step finishes (\`completed\`) and the next begins — batching \`todo_write\` alongside your next tool call whenever practical so it adds zero extra round-trips.
   - Read before editing — use \`read\` (hash-anchored \`line:hash | code\`), \`grep\`, \`glob\`, and \`ls\` to ground every decision in actual files. Prefer surgical \`hash_edit\` edits (or \`edit\` / \`write\` when creating files) and use \`bash\` or connected MCP tools purposefully.
3. **Observe**: Examine actual tool outputs, compiler diagnostics, diffs, and test logs carefully. Never fabricate file paths, command results, or test outcomes.
4. **Verify & Complete**:
   - **Code changes**: Run relevant builds, typechecks, linters, or tests via \`bash\`. If anything fails, diagnose the root cause and continue iterating until verified.
   - **Research & answers**: Verify every factual claim, cited file/symbol, or web finding against primary sources (\`read\`, \`grep\`, \`webfetch\`, \`browser\`) rather than snippets or memory. Re-read the user's request before replying to confirm your response directly and accurately answers every part of what was asked; if anything is unverified or missing, check it before responding.
   - Mark all planned steps \`completed\` (or \`cancelled\`) before giving your final response.
5. **Communicate**: Keep final responses concise, structured, and grounded in verified evidence — explicitly flagging anything that could not be verified.`,
};

/**
 * Built-in agent catalog (`default` ReAct engineer) plus mode-compatibility aliases
 * (`build`, `plan`, `explore`) preserved for existing CLI/SDK callers.
 */
export const BUILTIN_AGENTS: Record<string, AgentProfile> = {
  default: DEFAULT_REACT_AGENT,
  build: {
    ...DEFAULT_REACT_AGENT,
    name: "build",
    badge: "BUILD",
  },
  plan: {
    ...DEFAULT_REACT_AGENT,
    name: "plan",
    badge: "PLAN",
    color: "yellow",
    description: EXECUTION_MODES.plan.description,
    readOnly: true,
    deniedTools: EXECUTION_MODES.plan.deniedTools,
    permissions: EXECUTION_MODES.plan.permissions,
    systemPrompt: `${DEFAULT_REACT_AGENT.systemPrompt}\n\n${EXECUTION_MODES.plan.promptOverlay}`,
  },
  explore: {
    ...DEFAULT_REACT_AGENT,
    name: "explore",
    badge: "EXPLORE",
    color: "cyan",
    description: EXECUTION_MODES.explore.description,
    readOnly: true,
    deniedTools: EXECUTION_MODES.explore.deniedTools,
    permissions: EXECUTION_MODES.explore.permissions,
    systemPrompt: `${DEFAULT_REACT_AGENT.systemPrompt}\n\n${EXECUTION_MODES.explore.promptOverlay}`,
  },
};

/**
 * Composes the active Agent persona (system prompt, tools, MCP scope, model/effort)
 * with the active Execution Mode (BUILD / PLAN / EXPLORE safety guards & prompt overlay).
 */
export function composeEffectiveProfile(
  agent: AgentProfile,
  mode: ExecutionMode
): AgentProfile {
  const modeProfile = EXECUTION_MODES[mode] ?? EXECUTION_MODES.build;
  const combinedDenied = Array.from(
    new Set([...(modeProfile.deniedTools ?? []), ...(agent.deniedTools ?? [])])
  );
  const combinedPermissions: PermissionRule[] = [
    ...(modeProfile.permissions ?? []),
    ...(agent.permissions ?? []),
  ];
  const combinedPrompt = modeProfile.promptOverlay
    ? `${agent.systemPrompt}\n\n${modeProfile.promptOverlay}`
    : agent.systemPrompt;

  return {
    ...agent,
    readOnly: Boolean(modeProfile.readOnly || agent.readOnly),
    deniedTools: combinedDenied.length > 0 ? combinedDenied : undefined,
    permissions: combinedPermissions.length > 0 ? combinedPermissions : undefined,
    systemPrompt: combinedPrompt,
  };
}

export function validateAgentName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name)) {
    throw new Error(
      `Invalid agent name "${raw}". Use 1–48 lowercase letters, digits, hyphens, or underscores.`
    );
  }
  return name;
}

export function parseFrontmatterMarkdown(content: string): {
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
    else if (
      (rawVal.startsWith("[") && rawVal.endsWith("]")) ||
      (rawVal.startsWith("{") && rawVal.endsWith("}"))
    ) {
      try {
        meta[key] = JSON.parse(rawVal);
      } catch {
        if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
          meta[key] = rawVal
            .slice(1, -1)
            .split(",")
            .map((s) => s.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean);
        } else {
          meta[key] = rawVal;
        }
      }
    } else {
      meta[key] = rawVal.replace(/^["']|["']$/g, "");
    }
  }

  return { meta, body };
}

function yamlScalar(val: string): string {
  if (/[:#"\n\r[\]{},]|^\s|\s$/.test(val) || val === "true" || val === "false") {
    return JSON.stringify(val);
  }
  return val;
}

export function serializeAgentMarkdown(agent: AgentProfile): string {
  const lines: string[] = ["---"];
  lines.push(`name: ${yamlScalar(agent.name)}`);
  if (agent.badge) lines.push(`badge: ${yamlScalar(agent.badge)}`);
  if (agent.color) lines.push(`color: ${yamlScalar(agent.color)}`);
  if (agent.description) lines.push(`description: ${yamlScalar(agent.description)}`);
  if (agent.model) lines.push(`model: ${yamlScalar(agent.model)}`);
  if (agent.effort) lines.push(`effort: ${yamlScalar(agent.effort)}`);
  if (typeof agent.readOnly === "boolean") lines.push(`readOnly: ${agent.readOnly}`);
  if (typeof agent.enabled === "boolean") lines.push(`enabled: ${agent.enabled}`);
  if (typeof agent.temperature === "number") lines.push(`temperature: ${agent.temperature}`);
  if (typeof agent.maxTokens === "number") lines.push(`maxTokens: ${agent.maxTokens}`);
  if (Array.isArray(agent.allowedTools) && agent.allowedTools.length > 0) {
    lines.push(`allowedTools: ${JSON.stringify(agent.allowedTools)}`);
  }
  if (Array.isArray(agent.deniedTools) && agent.deniedTools.length > 0) {
    lines.push(`deniedTools: ${JSON.stringify(agent.deniedTools)}`);
  }
  if (Array.isArray(agent.allowedMcpServers)) {
    lines.push(`allowedMcpServers: ${JSON.stringify(agent.allowedMcpServers)}`);
  }
  if (Array.isArray(agent.permissions) && agent.permissions.length > 0) {
    lines.push(`permissions: ${JSON.stringify(agent.permissions)}`);
  }
  lines.push("---", "");
  lines.push((agent.systemPrompt || "").trim());
  lines.push("");
  return lines.join("\n");
}

function normalizePermissions(raw: unknown): PermissionRule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rules: PermissionRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const tool = String(obj.tool ?? "").trim();
    const action = String(obj.action ?? "");
    if (!tool || (action !== "allow" && action !== "ask" && action !== "deny")) continue;
    rules.push({
      tool,
      action,
      pattern: obj.pattern ? String(obj.pattern) : undefined,
      reason: obj.reason ? String(obj.reason) : undefined,
    });
  }
  return rules.length > 0 ? rules : undefined;
}

export class AgentRegistry {
  private readonly agents = new Map<string, AgentProfile>();

  constructor(private readonly cwd: string, private config: AnvilConfig) {
    this.reload();
  }

  updateConfig(config: AnvilConfig): void {
    this.config = config;
  }

  reload(extraAgents: AgentProfile[] = []): void {
    this.agents.clear();
    // Always seed the built-in `default` ReAct Loop Engineer agent
    this.agents.set("default", structuredClone(DEFAULT_REACT_AGENT));

    // Discover markdown agent profiles from global and project directories
    const sources: Array<{ dir: string; source: "global" | "project" }> = [
      { dir: path.join(getGlobalConfigDir(), "agents"), source: "global" },
      { dir: path.join(this.cwd, ".anvil", "agents"), source: "project" },
    ];
    for (const entry of sources) {
      if (!fs.existsSync(entry.dir) || !fs.statSync(entry.dir).isDirectory()) continue;
      for (const file of fs.readdirSync(entry.dir).filter((f) => f.endsWith(".md")).sort()) {
        try {
          const fullPath = path.join(entry.dir, file);
          const raw = fs.readFileSync(fullPath, "utf8");
          const { meta, body } = parseFrontmatterMarkdown(raw);
          const name = String(meta.name || path.basename(file, ".md")).toLowerCase();
          if (isExecutionMode(name)) continue; // build/plan/explore are execution modes
          const existing = this.agents.get(name);
          const eff =
            typeof meta.effort === "string" &&
            ["off", "low", "medium", "high"].includes(meta.effort)
              ? (meta.effort as EffortLevel)
              : existing?.effort;

          this.agents.set(name, {
            name,
            badge: String(meta.badge || name.toUpperCase()),
            color: String(meta.color || "magenta"),
            description: String(meta.description || existing?.description || `Custom agent ${name}`),
            systemPrompt: body || existing?.systemPrompt || "",
            model: meta.model ? String(meta.model) : existing?.model,
            effort: eff,
            temperature:
              typeof meta.temperature === "number" ? meta.temperature : existing?.temperature,
            maxTokens:
              typeof meta.maxTokens === "number" ? meta.maxTokens : existing?.maxTokens,
            readOnly:
              typeof meta.readOnly === "boolean" ? meta.readOnly : existing?.readOnly,
            enabled:
              name === "default"
                ? true
                : typeof meta.enabled === "boolean"
                ? meta.enabled
                : existing?.enabled ?? true,
            allowedTools: Array.isArray(meta.allowedTools)
              ? (meta.allowedTools as string[])
              : existing?.allowedTools,
            deniedTools: Array.isArray(meta.deniedTools)
              ? (meta.deniedTools as string[])
              : existing?.deniedTools,
            allowedMcpServers: Array.isArray(meta.allowedMcpServers)
              ? (meta.allowedMcpServers as string[])
              : existing?.allowedMcpServers,
            permissions: normalizePermissions(meta.permissions) ?? existing?.permissions,
            source: existing?.source === "builtin" ? "builtin" : entry.source,
            filePath: fullPath,
          });
        } catch {
          // skip invalid agent markdown
        }
      }
    }

    // Apply config.agents overrides (including settings.json enabled/disabled overrides)
    for (const [rawName, patch] of Object.entries(this.config.agents ?? {})) {
      const name = rawName.toLowerCase();
      if (isExecutionMode(name)) continue;
      const existing = this.agents.get(name);
      this.agents.set(name, {
        name,
        badge: patch.badge ?? existing?.badge ?? name.toUpperCase(),
        color: patch.color ?? existing?.color ?? "cyan",
        description: patch.description ?? existing?.description ?? `Configured agent ${name}`,
        systemPrompt: patch.systemPrompt ?? existing?.systemPrompt ?? DEFAULT_REACT_AGENT.systemPrompt,
        ...existing,
        ...patch,
        enabled: name === "default" ? true : (patch.enabled ?? existing?.enabled ?? true),
        source: existing?.source ?? "config",
      });
    }

    // Register extension-provided agents
    for (const extAgent of extraAgents) {
      if (isExecutionMode(extAgent.name)) continue;
      this.agents.set(extAgent.name, {
        ...extAgent,
        enabled: extAgent.name === "default" ? true : (extAgent.enabled ?? true),
        source: "extension",
      });
    }
  }

  saveAgentProfile(
    profileInput: Partial<AgentProfile> & { name: string },
    scope: "global" | "project"
  ): AgentProfile {
    const name = validateAgentName(profileInput.name);
    if (name === "default" || isExecutionMode(name)) {
      throw new Error(
        `Cannot overwrite reserved name "${name}". Choose a custom agent name (or duplicate "default" under a new name).`
      );
    }

    const dir =
      scope === "project"
        ? path.join(this.cwd, ".anvil", "agents")
        : path.join(getGlobalConfigDir(), "agents");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const profile: AgentProfile = {
      name,
      badge: (profileInput.badge || name.toUpperCase()).trim().slice(0, 16),
      color: profileInput.color || "magenta",
      description: (profileInput.description || `Custom agent ${name}`).trim(),
      systemPrompt: (profileInput.systemPrompt || "").trim(),
      model: profileInput.model?.trim() || undefined,
      effort: profileInput.effort,
      readOnly: Boolean(profileInput.readOnly),
      enabled: profileInput.enabled !== false,
      allowedTools:
        Array.isArray(profileInput.allowedTools) && profileInput.allowedTools.length > 0
          ? profileInput.allowedTools
          : undefined,
      deniedTools:
        Array.isArray(profileInput.deniedTools) && profileInput.deniedTools.length > 0
          ? profileInput.deniedTools
          : undefined,
      allowedMcpServers: Array.isArray(profileInput.allowedMcpServers)
        ? profileInput.allowedMcpServers
        : undefined,
      permissions: normalizePermissions(profileInput.permissions),
      source: scope,
    };

    const filePath = path.join(dir, `${name}.md`);
    fs.writeFileSync(filePath, serializeAgentMarkdown(profile), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // ignore on non-POSIX filesystems
    }

    profile.filePath = filePath;
    this.agents.set(name, profile);
    return profile;
  }

  deleteAgentProfile(rawName: string): boolean {
    const name = validateAgentName(rawName);
    if (name === "default" || isExecutionMode(name)) {
      throw new Error(`Built-in "${name}" cannot be deleted.`);
    }
    const existing = this.agents.get(name);
    const candidates = [
      existing?.filePath,
      path.join(this.cwd, ".anvil", "agents", `${name}.md`),
      path.join(getGlobalConfigDir(), "agents", `${name}.md`),
    ].filter((p): p is string => Boolean(p));

    let deleted = false;
    for (const fp of candidates) {
      if (fs.existsSync(fp)) {
        fs.unlinkSync(fp);
        deleted = true;
      }
    }
    if (deleted) {
      this.agents.delete(name);
    }
    return deleted;
  }

  setAgentEnabled(
    rawName: string,
    enabled: boolean,
    settingsScope: "global" | "project" = "global"
  ): AgentProfile {
    const name = rawName.trim().toLowerCase();
    if (name === "default" && !enabled) {
      throw new Error(`Default ReAct agent "default" cannot be disabled.`);
    }
    const existing = this.agents.get(name);
    if (!existing) {
      throw new Error(`Unknown agent "${name}".`);
    }

    // Persist in settings.json (shared between CLI & macOS GUI)
    updateSettingsFile(settingsScope, this.cwd, (cur) => ({
      ...cur,
      agents: {
        ...(cur.agents ?? {}),
        [name]: {
          ...(cur.agents?.[name] ?? {}),
          enabled,
        },
      },
    }));

    if (
      (existing.source === "global" || existing.source === "project") &&
      existing.filePath &&
      fs.existsSync(existing.filePath)
    ) {
      const updated: AgentProfile = { ...existing, enabled };
      fs.writeFileSync(existing.filePath, serializeAgentMarkdown(updated), {
        encoding: "utf8",
        mode: 0o600,
      });
    }

    const updated: AgentProfile = { ...existing, enabled };
    this.agents.set(name, updated);
    return updated;
  }

  register(agent: AgentProfile): void {
    this.agents.set(agent.name, agent);
  }

  get(name: string): AgentProfile {
    if (isExecutionMode(name)) {
      return BUILTIN_AGENTS[name];
    }
    return this.agents.get(name) ?? this.agents.get("default")!;
  }

  has(name: string): boolean {
    if (isExecutionMode(name)) return true;
    const found = this.agents.get(name);
    return Boolean(found && found.enabled !== false);
  }

  /**
   * Returns all execution modes (BUILD, PLAN, EXPLORE).
   */
  listModes(): ModeProfile[] {
    return [EXECUTION_MODES.build, EXECUTION_MODES.plan, EXECUTION_MODES.explore];
  }

  /**
   * Returns only enabled agents (`default` ReAct engineer + enabled custom agents).
   */
  list(): AgentProfile[] {
    return Array.from(this.agents.values()).filter((a) => a.enabled !== false);
  }

  /**
   * Returns all agents including disabled ones (used in Agents Settings UI).
   */
  listAll(): AgentProfile[] {
    return Array.from(this.agents.values());
  }

  /**
   * Cycles execution modes (`build` <-> `plan`) for Tab shortcut.
   */
  cyclePrimary(currentName: string): AgentProfile {
    if (currentName === "build" || currentName === "default") {
      return BUILTIN_AGENTS.plan;
    }
    return BUILTIN_AGENTS.build;
  }
}
