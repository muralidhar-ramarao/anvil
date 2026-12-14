import { execSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AgentRegistry,
  composeEffectiveProfile,
  isExecutionMode,
} from "../agents/registry.js";
import { loadConfig } from "../config/loader.js";
import { ExtensionHost, type LoadedExtensionInfo } from "../extensions/host.js";
import { McpManager } from "../mcp/manager.js";
import { getNativeBridge, type NativeBridge } from "../native/bridge.js";
import {
  PermissionEngine,
  type PermissionPrompter,
} from "../permissions/engine.js";
import { type FallbackNotice, ModelRouter } from "../providers/router.js";
import {
  isPathInsideWorkspace,
  isSensitiveHostPath,
} from "../security/paths.js";
import { trustWorkspace, untrustWorkspace } from "../security/trust.js";
import { generateId, SessionStore } from "../session/store.js";
import { createBuiltinTools } from "../tools/builtin.js";
import { ToolRegistry } from "../tools/registry.js";
import type {
  AgentProfile,
  AnvilConfig,
  ContentPart,
  EffortLevel,
  ExecutionMode,
  FileSnapshot,
  Message,
  ModelCallParams,
  ModelRole,
  McpServerState,
  TodoItem,
  TokenUsage,
  ToolResult,
  ToolUsePart,
} from "../types.js";

const EFFORT_BUDGET_MAP: Record<EffortLevel, number> = {
  off: 0,
  low: 2048,
  medium: 8192,
  high: 24576,
};

function effortFromBudget(budget?: number): EffortLevel {
  if (budget === undefined) return "medium";
  if (budget <= 0) return "off";
  if (budget <= 3072) return "low";
  if (budget <= 12288) return "medium";
  return "high";
}

export interface RuntimeOptions {
  cwd: string;
  configPath?: string;
  mcpConfigPath?: string;
  sessionId?: string;
  cliOverrides?: Partial<AnvilConfig>;
  prompter?: PermissionPrompter;
  skipMcp?: boolean;
  trustWorkspace?: boolean;
}

export interface RuntimeEventMap {
  "log": { message: string; level: "info" | "warn" | "error" };
  "turn_start": { prompt: string; agent: string; model: string };
  "text_delta": { text: string };
  "thinking_delta": { thinking: string };
  "stream_metrics": { tokensPerSec: number };
  "fallback": FallbackNotice;
  "tool_start": {
    id: string;
    name: string;
    input: Record<string, unknown>;
    target: string;
  };
  "tool_progress": { id: string; chunk: string };
  "tool_end": {
    id: string;
    name: string;
    input: Record<string, unknown>;
    target: string;
    result: ToolResult;
    durationMs: number;
    denied?: boolean;
  };
  "message_complete": { message: Message };
  "turn_end": { aborted: boolean; usage?: TokenUsage; tokensPerSec?: number };
  "todos_updated": { todos: TodoItem[] };
  "mcp_updated": { servers: McpServerState[] };
  "state_changed": {
    mode: ExecutionMode;
    model: string;
    agent: AgentProfile;
    yolo: boolean;
    effort: EffortLevel;
    sessionId: string;
  };
}

export class AnvilRuntime extends EventEmitter {
  readonly cwd: string;
  config: AnvilConfig;
  loadedConfigFiles: string[];
  projectInstructions: string;
  workspaceTrusted: boolean;
  untrustedSkipped: string[];
  mcpServerSources: Record<string, "global" | "project" | "config">;

  readonly native: NativeBridge;
  readonly router: ModelRouter;
  readonly mcp: McpManager;
  readonly extensions: ExtensionHost;
  readonly agents: AgentRegistry;
  readonly tools: ToolRegistry;
  readonly permissions: PermissionEngine;
  session: SessionStore;

  private activeModel: string;
  private activeMode: ExecutionMode;
  private activeAgentName: string;
  private effortLevel: EffortLevel;
  private effortExplicit = false;
  private prompter?: PermissionPrompter;
  private activeAbortController: AbortController | null = null;
  private isRunning = false;
  private readonly options: RuntimeOptions;
  private gitBranch: string | null = null;

  constructor(options: RuntimeOptions) {
    super();
    this.options = options;
    this.cwd = path.resolve(options.cwd);
    this.prompter = options.prompter;

    const loaded = loadConfig({
      cwd: this.cwd,
      configPath: options.configPath,
      mcpConfigPath: options.mcpConfigPath,
      cliOverrides: options.cliOverrides,
      trustWorkspace: options.trustWorkspace,
    });
    this.config = loaded.config;
    this.loadedConfigFiles = loaded.loadedFiles;
    this.projectInstructions = loaded.projectInstructions;
    this.workspaceTrusted = loaded.trusted;
    this.untrustedSkipped = loaded.untrustedSkipped;
    this.mcpServerSources = loaded.mcpServerSources;

    this.activeModel = this.config.roles.default || this.config.defaultModel;
    if (isExecutionMode(this.config.defaultAgent)) {
      this.activeMode = this.config.defaultAgent;
      this.activeAgentName = "default";
    } else {
      this.activeMode = "build";
      this.activeAgentName = this.config.defaultAgent || "default";
    }
    this.effortLevel = effortFromBudget(this.config.thinkingBudget);

    this.native = getNativeBridge();
    this.router = new ModelRouter(this.config);
    this.mcp = new McpManager(this.cwd);
    this.mcp.setSources(this.mcpServerSources);
    this.extensions = new ExtensionHost(
      this.cwd,
      this.config,
      (msg, level = "info") => {
        this.emit("log", { message: msg, level });
      },
      this.workspaceTrusted
    );
    this.agents = new AgentRegistry(this.cwd, this.config);
    this.tools = new ToolRegistry(
      createBuiltinTools({ useNativePty: () => this.config.useNativePty })
    );
    this.permissions = new PermissionEngine(
      this.config.permissions,
      this.config.yolo,
      this.cwd
    );
    this.session = new SessionStore(this.cwd, options.sessionId);

    this.gitBranch = detectGitBranch(this.cwd);

    this.mcp.on("updated", (servers: McpServerState[]) => {
      this.tools.setMcpTools(this.mcp.toToolDefinitions());
      this.emit("mcp_updated", { servers });
    });
  }

  async initialize(): Promise<{
    extensions: LoadedExtensionInfo[];
    mcpServers: McpServerState[];
  }> {
    const extInfo = await this.reloadExtensions();

    if (!this.options.skipMcp && Object.keys(this.config.mcpServers).length > 0) {
      await this.mcp.initialize(this.config.mcpServers, this.mcpServerSources);
    }
    this.tools.setMcpTools(this.mcp.toToolDefinitions());

    if (
      !this.workspaceTrusted &&
      (this.untrustedSkipped.length > 0 || this.extensions.hasBlockedProjectExtensions())
    ) {
      const details = [
        ...this.untrustedSkipped,
        ...(this.extensions.hasBlockedProjectExtensions() ? [".anvil/extensions/*"] : []),
      ].join(", ");
      this.emit("log", {
        message: `Untrusted workspace: skipped project security-sensitive entries [${details}]. Run /trust (or \`anvil trust\`) if you trust this repository.`,
        level: "warn",
      });
    }

    await this.extensions.runHook("session:start", {
      sessionId: this.session.id,
      cwd: this.cwd,
    });

    this.emitStateChanged();
    return {
      extensions: extInfo,
      mcpServers: this.mcp.getServerStates(),
    };
  }

  async reloadMcpFromDisk(): Promise<McpServerState[]> {
    await this.reloadExtensions();
    await this.mcp.closeAll();
    if (!this.options.skipMcp && Object.keys(this.config.mcpServers).length > 0) {
      await this.mcp.initialize(this.config.mcpServers, this.mcpServerSources);
    }
    this.tools.setMcpTools(this.mcp.toToolDefinitions());
    const states = this.mcp.getServerStates();
    this.emit("mcp_updated", { servers: states });
    return states;
  }

  async trustCurrentWorkspace(): Promise<string> {
    const canonical = trustWorkspace(this.cwd);
    this.workspaceTrusted = true;
    await this.reloadExtensions();
    if (!this.options.skipMcp && Object.keys(this.config.mcpServers).length > 0) {
      await this.mcp.initialize(this.config.mcpServers, this.mcpServerSources);
    }
    this.tools.setMcpTools(this.mcp.toToolDefinitions());
    this.emitStateChanged();
    return canonical;
  }

  async untrustCurrentWorkspace(): Promise<boolean> {
    const changed = untrustWorkspace(this.cwd);
    this.workspaceTrusted = false;
    await this.reloadExtensions();
    this.emitStateChanged();
    return changed;
  }

  async shutdown(): Promise<void> {
    this.abort();
    await this.extensions.runHook("session:end", { sessionId: this.session.id });
    await this.mcp.closeAll();
  }

  setPrompter(prompter?: PermissionPrompter): void {
    this.prompter = prompter;
  }

  getModelForRole(role: ModelRole): string {
    const mapped = this.config.roles[role];
    if (mapped) return this.router.resolveSpec(mapped).spec;
    return this.activeModel;
  }

  setRoleModel(role: ModelRole, modelSpec: string): string {
    const resolved = this.router.resolveSpec(modelSpec);
    this.config.roles[role] = resolved.spec;
    if (role === "default") {
      this.activeModel = resolved.spec;
    }
    this.emitStateChanged();
    return resolved.spec;
  }

  getActiveModel(): string {
    const rawAgent = this.getActiveAgentRaw();
    if (rawAgent.model) return this.router.resolveSpec(rawAgent.model).spec;
    if (this.activeMode === "plan" && this.config.roles.plan) {
      return this.router.resolveSpec(this.config.roles.plan).spec;
    }
    if (this.activeMode === "explore" && this.config.roles.smol) {
      return this.router.resolveSpec(this.config.roles.smol).spec;
    }
    return this.activeModel;
  }

  setActiveModel(modelSpec: string): void {
    const asRole = this.config.roles[modelSpec as ModelRole];
    const resolved = this.router.resolveSpec(asRole ?? modelSpec);
    this.activeModel = resolved.spec;
    this.emitStateChanged();
  }

  getActiveMode(): ExecutionMode {
    return this.activeMode;
  }

  setActiveMode(mode: ExecutionMode): ExecutionMode {
    if (!isExecutionMode(mode)) {
      throw new Error(`Unknown mode "${mode}". Available: build, plan, explore`);
    }
    this.activeMode = mode;
    this.emitStateChanged();
    return this.activeMode;
  }

  /**
   * Returns the selected Agent profile (`default` or custom agent) without mode overlay.
   */
  getActiveAgentRaw(): AgentProfile {
    return this.agents.get(this.activeAgentName);
  }

  /**
   * Returns the effective composed profile (active Agent + active Mode safety/prompt overlay).
   */
  getActiveAgent(): AgentProfile {
    return composeEffectiveProfile(this.getActiveAgentRaw(), this.activeMode);
  }

  setActiveAgent(name: string): AgentProfile {
    const normalized = name.trim().toLowerCase();
    // Backward compatibility: allow `build`, `plan`, `explore` to switch Execution Mode
    if (isExecutionMode(normalized)) {
      this.activeMode = normalized;
      this.emitStateChanged();
      return this.getActiveAgent();
    }
    if (!this.agents.has(normalized)) {
      throw new Error(
        `Unknown agent "${name}". Available: ${this.agents.list().map((a) => a.name).join(", ")}`
      );
    }
    this.activeAgentName = normalized;
    const raw = this.getActiveAgentRaw();
    if (raw.effort) {
      this.effortLevel = raw.effort;
      this.effortExplicit = true;
      this.config.thinkingBudget = EFFORT_BUDGET_MAP[raw.effort];
    }
    this.emitStateChanged();
    return this.getActiveAgent();
  }

  cycleAgent(): AgentProfile {
    this.activeMode = this.activeMode === "build" ? "plan" : "build";
    this.emitStateChanged();
    return this.getActiveAgent();
  }

  setYolo(enabled: boolean): void {
    this.config.yolo = enabled;
    this.permissions.setYolo(enabled);
    this.emitStateChanged();
  }

  getEffort(): EffortLevel {
    return this.effortLevel;
  }

  setEffort(level: EffortLevel): void {
    if (!(["off", "low", "medium", "high"] as const).includes(level)) {
      throw new Error(`Invalid effort level "${level}". Expected: off, low, medium, high.`);
    }
    this.effortLevel = level;
    this.effortExplicit = true;
    this.config.thinkingBudget = EFFORT_BUDGET_MAP[level];
    this.emitStateChanged();
  }

  getGitBranch(): string | null {
    return this.gitBranch;
  }

  isBusy(): boolean {
    return this.isRunning;
  }

  abort(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
  }

  switchSession(sessionId?: string): SessionStore {
    this.session = new SessionStore(this.cwd, sessionId);
    this.emit("todos_updated", { todos: this.session.getTodos() });
    this.emitStateChanged();
    return this.session;
  }

  deleteSession(sessionId: string): boolean {
    const deleted = SessionStore.deleteSession(this.cwd, sessionId);
    if (deleted && this.session.id === sessionId) {
      const remaining = SessionStore.listSessions(this.cwd);
      this.session = new SessionStore(this.cwd, remaining[0]?.id);
      this.emit("todos_updated", { todos: this.session.getTodos() });
    }
    this.emitStateChanged();
    return deleted;
  }

  async reloadExtensions(): Promise<LoadedExtensionInfo[]> {
    const loaded = loadConfig({
      cwd: this.cwd,
      configPath: this.options.configPath,
      mcpConfigPath: this.options.mcpConfigPath,
      cliOverrides: this.options.cliOverrides,
      trustWorkspace: this.options.trustWorkspace || this.workspaceTrusted,
    });
    this.config = loaded.config;
    this.projectInstructions = loaded.projectInstructions;
    this.workspaceTrusted = loaded.trusted;
    this.untrustedSkipped = loaded.untrustedSkipped;
    this.mcpServerSources = loaded.mcpServerSources;
    this.mcp.setSources(this.mcpServerSources);
    this.router.updateConfig(this.config);
    this.permissions.updateConfigRules(this.config.permissions);
    this.extensions.updateConfig(this.config, this.workspaceTrusted);
    this.agents.updateConfig(this.config);

    const extInfo = await this.extensions.reload();
    for (const provider of this.extensions.getProviders()) {
      this.router.registerProvider(provider);
    }
    this.agents.reload(this.extensions.getAgents());
    this.tools.setExtensionTools(this.extensions.getTools());
    return extInfo;
  }

  private emitStateChanged(): void {
    this.emit("state_changed", {
      mode: this.activeMode,
      model: this.getActiveModel(),
      agent: this.getActiveAgentRaw(),
      yolo: this.permissions.isYolo(),
      effort: this.effortLevel,
      sessionId: this.session.id,
    });
  }

  /**
   * Expands `@path/to/file` and `@mcp:server:uri` references in user prompts.
   * Enforces workspace confinement and sensitive-path protection.
   */
  async expandPromptMentions(prompt: string): Promise<{
    expandedPrompt: string;
    attachedLabels: string[];
  }> {
    const attachments: string[] = [];
    const attachedLabels: string[] = [];

    // 1. @mcp:<server>:<uri>
    const mcpRegex = /@mcp:([a-zA-Z0-9_-]+):([^\s]+)/g;
    for (const match of prompt.matchAll(mcpRegex)) {
      const [, server, uri] = match;
      try {
        const content = await this.mcp.readResource(server, uri);
        attachments.push(
          `<mcp_resource server="${server}" uri="${uri}">\n${content.slice(0, 20_000)}\n</mcp_resource>`
        );
        attachedLabels.push(`mcp:${server}:${uri}`);
      } catch (err) {
        this.emit("log", {
          message: `Could not read @mcp:${server}:${uri}: ${err instanceof Error ? err.message : String(err)}`,
          level: "warn",
        });
      }
    }

    // 2. @relative/file (confined to workspace & non-sensitive paths)
    const fileRegex = /(?:^|\s)@((?!mcp:)[^\s,;:!?()[\]{}"']+)/g;
    for (const match of prompt.matchAll(fileRegex)) {
      const rawRef = match[1];
      const fullPath = path.isAbsolute(rawRef)
        ? rawRef
        : path.resolve(this.cwd, rawRef);
      if (isSensitiveHostPath(fullPath, this.cwd)) {
        this.emit("log", {
          message: `Blocked @${rawRef}: sensitive host path cannot be auto-attached.`,
          level: "warn",
        });
        continue;
      }
      if (!isPathInsideWorkspace(this.cwd, fullPath)) {
        this.emit("log", {
          message: `Blocked @${rawRef}: path is outside workspace (${this.cwd}).`,
          level: "warn",
        });
        continue;
      }
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.size > 10 * 1024 * 1024) continue;
          const content = fs.readFileSync(fullPath, "utf8");
          const rel = path.relative(this.cwd, fullPath) || fullPath;
          attachments.push(
            `<attached_file path="${rel}">\n${content.slice(0, 24_000)}\n</attached_file>`
          );
          attachedLabels.push(rel);
        } catch {
          // skip unreadable file
        }
      }
    }

    if (attachments.length === 0) {
      return { expandedPrompt: prompt, attachedLabels };
    }
    return {
      expandedPrompt: `${prompt}\n\n${attachments.join("\n\n")}`,
      attachedLabels,
    };
  }

  /**
   * Builds a byte-stable system prompt to maximize provider prompt-cache hit rates (~99%).
   * Volatile fields (timestamps, live git diffs) are intentionally excluded from the cached prefix.
   */
  private buildSystemPrompt(agent: AgentProfile): string {
    const sections: string[] = [agent.systemPrompt];

    const envInfo = [
      `Workspace: ${this.cwd}`,
      `OS: ${os.platform()} ${os.arch()}`,
      `Active agent: ${agent.name} (${agent.readOnly ? "read-only" : "read-write"})`,
      `Native core: ${this.native.isAvailable() ? "Rust anvil-core (PTY/search/BM25)" : "Node.js fallback"}`,
    ].join("\n");
    sections.push(`## Environment\n${envInfo}`);

    const deferMcp = this.tools.isMcpDeferred(
      this.config.deferMcpTools,
      this.config.deferToolsThreshold
    );
    if (deferMcp) {
      const deferredNames = this.tools.getDeferredMcpCatalogSummary();
      if (deferredNames.length > 0) {
        sections.push(
          `## Deferred MCP Tools (${deferredNames.length} available)\nCall \`tool_search\` with a keyword to load schemas on demand:\n${deferredNames.slice(0, 60).join(", ")}`
        );
      }
    }

    const mcpResources = this.mcp.getAllResources();
    if (mcpResources.length > 0) {
      const resList = mcpResources
        .slice(0, 30)
        .map((r) => `- ${r.server}: ${r.uri}${r.description ? ` — ${r.description}` : ""}`)
        .join("\n");
      sections.push(
        `## Connected MCP Resources\nYou can read these via \`mcp_read_resource\`:\n${resList}`
      );
    }

    if (this.projectInstructions.trim()) {
      sections.push(`## Project Instructions\n${this.projectInstructions}`);
    }

    return sections.join("\n\n");
  }

  /**
   * Computes a detailed token breakdown across system prompt, tool schemas, and active messages.
   */
  getContextBreakdown(): {
    modelSpec: string;
    contextWindow: number;
    autoCompactThreshold: number;
    systemPromptTokens: number;
    projectInstructionsTokens: number;
    toolSchemasCount: number;
    toolSchemasTokens: number;
    deferredMcpCount: number;
    userMessagesCount: number;
    userTokens: number;
    assistantMessagesCount: number;
    assistantTokens: number;
    toolResultsCount: number;
    toolResultTokens: number;
    totalEstimatedTokens: number;
    percentUsed: number;
    remainingTokens: number;
    hasCompaction: boolean;
    preCompactionDocsCount: number;
  } {
    const agent = this.getActiveAgent();
    const modelSpec = this.getActiveModel();
    const modelInfo = this.router.resolveSpec(modelSpec).info;
    const contextWindow = Math.max(1, modelInfo.contextWindow);

    const sysPrompt = this.buildSystemPrompt(agent);
    const projectInstructionsTokens = Math.ceil(this.projectInstructions.length / 4);
    const systemPromptTokens = Math.max(
      0,
      Math.ceil(sysPrompt.length / 4) - projectInstructionsTokens
    );

    const schemas = this.tools.toSchemas(agent, {
      enableSessionRecall: this.session.hasCompaction(),
      deferMcpMode: this.config.deferMcpTools,
      deferThreshold: this.config.deferToolsThreshold,
    });
    const toolSchemasTokens = Math.ceil(JSON.stringify(schemas).length / 4);
    const deferredMcpCount = this.tools.isMcpDeferred(
      this.config.deferMcpTools,
      this.config.deferToolsThreshold
    )
      ? this.tools.getDeferredMcpCatalogSummary().length
      : 0;

    let userMessagesCount = 0;
    let userTokens = 0;
    let assistantMessagesCount = 0;
    let assistantTokens = 0;
    let toolResultsCount = 0;
    let toolResultTokens = 0;

    for (const msg of this.session.getContextMessages()) {
      let chars = 0;
      for (const p of msg.content) {
        if (p.type === "text") chars += p.text.length;
        else if (p.type === "thinking") chars += p.thinking.length;
        else if (p.type === "tool_use") chars += p.name.length + JSON.stringify(p.input).length;
        else if (p.type === "tool_result") chars += p.content.length;
      }
      const toks = Math.ceil(chars / 4);
      if (msg.role === "user") {
        userMessagesCount++;
        userTokens += toks;
      } else if (msg.role === "assistant") {
        assistantMessagesCount++;
        assistantTokens += toks;
      } else if (msg.role === "tool") {
        toolResultsCount += msg.content.filter((p) => p.type === "tool_result").length;
        toolResultTokens += toks;
      }
    }

    const totalEstimatedTokens =
      systemPromptTokens +
      projectInstructionsTokens +
      toolSchemasTokens +
      userTokens +
      assistantTokens +
      toolResultTokens;

    const percentUsed = Math.min(100, Math.round((totalEstimatedTokens / contextWindow) * 100));
    const remainingTokens = Math.max(0, contextWindow - totalEstimatedTokens);
    const hasCompaction = this.session.hasCompaction();
    const preCompactionDocsCount = hasCompaction
      ? this.session.getPreCompactionDocs().length
      : 0;

    return {
      modelSpec,
      contextWindow,
      autoCompactThreshold: this.config.autoCompactThreshold,
      systemPromptTokens,
      projectInstructionsTokens,
      toolSchemasCount: schemas.length,
      toolSchemasTokens,
      deferredMcpCount,
      userMessagesCount,
      userTokens,
      assistantMessagesCount,
      assistantTokens,
      toolResultsCount,
      toolResultTokens,
      totalEstimatedTokens,
      percentUsed,
      remainingTokens,
      hasCompaction,
      preCompactionDocsCount,
    };
  }

  /**
   * Executes a full multi-step agentic turn for a user prompt.
   */
  async runTurn(
    rawPrompt: string,
    extraParts: ContentPart[] = []
  ): Promise<{
    assistantMessage?: Message;
    aborted: boolean;
  }> {
    if (this.isRunning) {
      throw new Error("A turn is already in progress. Press Esc to abort it first.");
    }

    this.isRunning = true;
    const abortController = new AbortController();
    this.activeAbortController = abortController;

    const turnSnapshots: FileSnapshot[] = [];
    let lastAssistantMessage: Message | undefined;
    let totalTurnUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

    try {
      const agent = this.getActiveAgent();
      const modelSpec = this.getActiveModel();

      const { expandedPrompt } = await this.expandPromptMentions(rawPrompt);

      const hookStart = await this.extensions.runHook("turn:start", {
        prompt: expandedPrompt,
        agent: agent.name,
        model: modelSpec,
      });

      this.emit("turn_start", {
        prompt: rawPrompt,
        agent: agent.name,
        model: hookStart.model,
      });

      const userMessage: Message = {
        id: generateId("usr"),
        role: "user",
        content: [{ type: "text", text: hookStart.prompt }, ...extraParts],
        timestamp: Date.now(),
      };
      this.session.addMessage(userMessage);
      this.emit("message_complete", { message: userMessage });

      // Track repeated identical calls for doom-loop protection
      const recentSignatures: string[] = [];

      for (let step = 0; step < this.config.maxTurns; step++) {
        if (abortController.signal.aborted) break;

        const currentAgent = this.getActiveAgent();
        const currentModelSpec = this.getActiveModel();
        const resolvedModel = this.router.resolveSpec(currentModelSpec);

        // Auto-compact if context usage exceeds threshold
        const estTokens = this.session.estimateContextTokens();
        if (
          resolvedModel.info.contextWindow > 0 &&
          estTokens > resolvedModel.info.contextWindow * this.config.autoCompactThreshold
        ) {
          this.emit("log", {
            message: `Context approaching limit (~${Math.round(estTokens / 1000)}k tokens). Auto-compacting...`,
            level: "info",
          });
          await this.compact("Preserve active task state, modified files, and key decisions.");
        }

        const baseSystemPrompt = this.buildSystemPrompt(currentAgent);
        const contextMessages = this.session.getContextMessages();

        const transformed = await this.extensions.runHook("context:transform", {
          systemPrompt: baseSystemPrompt,
          messages: contextMessages,
          agent: currentAgent,
        });

        const toolSchemas = this.tools.toSchemas(currentAgent, {
          enableSessionRecall: this.session.hasCompaction(),
          deferMcpMode: this.config.deferMcpTools,
          deferThreshold: this.config.deferToolsThreshold,
        });
        const resolvedThinkingBudget = this.effortExplicit
          ? EFFORT_BUDGET_MAP[this.effortLevel]
          : currentAgent.thinkingBudget ?? this.config.thinkingBudget;
        let callParams: ModelCallParams = {
          model: resolvedModel.modelId,
          provider: resolvedModel.providerId,
          systemPrompt: transformed.systemPrompt,
          messages: transformed.messages,
          tools: toolSchemas,
          temperature: currentAgent.temperature ?? this.config.temperature,
          maxTokens: currentAgent.maxTokens ?? this.config.maxTokens,
          thinkingBudget:
            resolvedThinkingBudget && resolvedThinkingBudget > 0
              ? resolvedThinkingBudget
              : undefined,
          effort: this.effortLevel,
          signal: abortController.signal,
        };

        const beforeModel = await this.extensions.runHook("model:before", {
          params: callParams,
        });
        callParams = beforeModel.params;

        const effectiveSpec = `${callParams.provider}/${callParams.model}`;

        let textAccum = "";
        let thinkingAccum = "";
        let thinkingSignature: string | undefined;
        const toolCalls: ToolUsePart[] = [];
        let stepUsage: TokenUsage | undefined;
        let streamError: Error | undefined;
        const streamStartedAt = Date.now();
        let streamChars = 0;
        let lastMetricEmit = 0;

        for await (const ev of this.router.streamWithFallback(effectiveSpec, callParams, {
          onFallback: (notice) => {
            this.emit("fallback", notice);
            this.emit("log", {
              message: `Fallback: ${notice.from} -> ${notice.to} (${notice.reason})`,
              level: "warn",
            });
          },
        })) {
          if (abortController.signal.aborted) break;

          if (ev.type === "text_delta") {
            textAccum += ev.text;
            streamChars += ev.text.length;
            this.emit("text_delta", { text: ev.text });
          } else if (ev.type === "thinking_delta") {
            if (ev.thinking) {
              thinkingAccum += ev.thinking;
              streamChars += ev.thinking.length;
              this.emit("thinking_delta", { thinking: ev.thinking });
            }
            if (ev.signature) thinkingSignature = ev.signature;
          } else if (ev.type === "tool_call_end") {
            toolCalls.push({
              type: "tool_use",
              id: ev.id,
              name: ev.name,
              input: ev.input,
            });
          } else if (ev.type === "usage") {
            stepUsage = ev.usage;
            totalTurnUsage.inputTokens += ev.usage.inputTokens;
            totalTurnUsage.outputTokens += ev.usage.outputTokens;
            totalTurnUsage.costUsd = Number(
              ((totalTurnUsage.costUsd ?? 0) + (ev.usage.costUsd ?? 0)).toFixed(6)
            );
          } else if (ev.type === "error") {
            streamError = ev.error;
            break;
          }

          const now = Date.now();
          if (streamChars > 0 && now - lastMetricEmit > 250) {
            const elapsedSec = Math.max(0.1, (now - streamStartedAt) / 1000);
            const approxTokPerSec = Math.round((streamChars / 4) / elapsedSec);
            this.emit("stream_metrics", { tokensPerSec: approxTokPerSec });
            lastMetricEmit = now;
          }
        }

        const totalElapsedSec = Math.max(0.1, (Date.now() - streamStartedAt) / 1000);
        const finalOutToks = stepUsage?.outputTokens || Math.ceil(streamChars / 4);
        if (finalOutToks > 0) {
          this.emit("stream_metrics", {
            tokensPerSec: Math.round(finalOutToks / totalElapsedSec),
          });
        }

        if (streamError) {
          throw streamError;
        }

        const parts: ContentPart[] = [];
        if (thinkingAccum) {
          parts.push({
            type: "thinking",
            thinking: thinkingAccum,
            signature: thinkingSignature,
          });
        }
        if (textAccum) {
          parts.push({ type: "text", text: textAccum });
        }
        for (const tc of toolCalls) {
          parts.push(tc);
        }

        const assistantMsg: Message = {
          id: generateId("ast"),
          role: "assistant",
          content: parts,
          timestamp: Date.now(),
          model: callParams.model,
          provider: callParams.provider,
          usage: stepUsage,
        };

        const afterModel = await this.extensions.runHook("model:after", {
          message: assistantMsg,
          usage: stepUsage,
        });
        lastAssistantMessage = afterModel.message;
        this.session.addMessage(lastAssistantMessage);
        this.emit("message_complete", { message: lastAssistantMessage });

        if (toolCalls.length === 0 || abortController.signal.aborted) {
          break;
        }

        // Execute tool calls
        const toolResultParts: ContentPart[] = [];
        for (const tc of toolCalls) {
          if (abortController.signal.aborted) break;

          const sig = `${tc.name}:${JSON.stringify(tc.input)}`;
          recentSignatures.push(sig);
          if (recentSignatures.length > 6) recentSignatures.shift();
          const repeatCount = recentSignatures.filter((s) => s === sig).length;

          const tool = this.tools.get(tc.name);
          const target = tool?.getTarget
            ? tool.getTarget(tc.input)
            : JSON.stringify(tc.input).slice(0, 120);

          if (!tool) {
            const errResult: ToolResult = {
              output: `Unknown tool "${tc.name}".`,
              isError: true,
            };
            this.emit("tool_end", {
              id: tc.id,
              name: tc.name,
              input: tc.input,
              target,
              result: errResult,
              durationMs: 0,
            });
            toolResultParts.push({
              type: "tool_result",
              toolUseId: tc.id,
              toolName: tc.name,
              content: errResult.output,
              isError: true,
            });
            continue;
          }

          if (repeatCount >= 3) {
            const loopRes: ToolResult = {
              output: `Doom-loop guard: "${tc.name}" was called 3 times with identical arguments. Try a different approach or ask the user.`,
              isError: true,
            };
            this.emit("tool_end", {
              id: tc.id,
              name: tc.name,
              input: tc.input,
              target,
              result: loopRes,
              durationMs: 0,
            });
            toolResultParts.push({
              type: "tool_result",
              toolUseId: tc.id,
              toolName: tc.name,
              content: loopRes.output,
              isError: true,
            });
            continue;
          }

          // Extension tool:before hook
          const beforeTool = await this.extensions.runHook("tool:before", {
            toolName: tc.name,
            input: { ...tc.input },
          });

          if (beforeTool.block) {
            const blockedRes: ToolResult = {
              output: `Blocked by extension: ${beforeTool.blockReason || "No reason provided"}`,
              isError: true,
            };
            this.emit("tool_end", {
              id: tc.id,
              name: tc.name,
              input: beforeTool.input,
              target,
              result: blockedRes,
              durationMs: 0,
              denied: true,
            });
            toolResultParts.push({
              type: "tool_result",
              toolUseId: tc.id,
              toolName: tc.name,
              content: blockedRes.output,
              isError: true,
            });
            continue;
          }

          // Check MCP server autoApprove list
          let mcpAutoApprove = false;
          if (tc.name.startsWith("mcp__")) {
            const rest = tc.name.slice(5);
            const sep = rest.indexOf("__");
            if (sep !== -1) {
              mcpAutoApprove = this.mcp.isToolAutoApproved(
                rest.slice(0, sep),
                rest.slice(sep + 2)
              );
            }
          }

          const permReq = {
            tool: tc.name,
            target,
            input: beforeTool.input,
            description: `${tc.name}(${target})`,
          };

          const permHook = await this.extensions.runHook("permission:check", {
            request: permReq,
          });

          const decision =
            permHook.decision ??
            (await this.permissions.check(
              permReq,
              currentAgent,
              this.prompter,
              Boolean(beforeTool.autoApprove || mcpAutoApprove)
            ));

          if (!decision.allowed) {
            const deniedRes: ToolResult = {
              output: `Permission denied: ${decision.feedback || "User declined tool execution"}`,
              isError: true,
            };
            this.emit("tool_end", {
              id: tc.id,
              name: tc.name,
              input: beforeTool.input,
              target,
              result: deniedRes,
              durationMs: 0,
              denied: true,
            });
            toolResultParts.push({
              type: "tool_result",
              toolUseId: tc.id,
              toolName: tc.name,
              content: deniedRes.output,
              isError: true,
            });
            continue;
          }

          this.emit("tool_start", {
            id: tc.id,
            name: tc.name,
            input: beforeTool.input,
            target,
          });

          const startTime = Date.now();
          let rawResult: ToolResult;
          try {
            rawResult = await tool.execute(beforeTool.input, {
              cwd: this.cwd,
              sessionId: this.session.id,
              agentName: currentAgent.name,
              signal: abortController.signal,
              onProgress: (chunk) => {
                this.emit("tool_progress", { id: tc.id, chunk });
              },
              recordSnapshot: (snap) => {
                turnSnapshots.push(snap);
              },
              getTodos: () => this.session.getTodos(),
              setTodos: (todos) => {
                this.session.setTodos(todos);
                this.emit("todos_updated", { todos });
              },
              runSubagent: (opts) => this.runSubagent(opts, abortController.signal),
              readMcpResource: (server, uri) => this.mcp.readResource(server, uri),
              searchSessionRecall: async (query, topK = 6) => {
                const docs = this.session.getPreCompactionDocs();
                if (docs.length === 0) return "No pre-compaction history found.";
                const hits = await this.native.bm25Search(query, docs, topK);
                if (hits.length === 0) return `No matches found in compacted history for "${query}".`;
                return hits
                  .map((h, i) => `[#${i + 1} ${h.id} | score=${h.score}]\n${h.snippet}`)
                  .join("\n\n---\n\n");
              },
              searchDeferredTools: async (query) => {
                const activated = this.tools.searchAndActivateMcpTools(query, 8);
                if (activated.length === 0) {
                  return `No deferred MCP tools matched "${query}". Available: ${this.tools.getDeferredMcpCatalogSummary().slice(0, 30).join(", ")}`;
                }
                return `Activated ${activated.length} MCP tool(s) for immediate use:\n` +
                  activated.map((t) => `- ${t.name}: ${t.description}`).join("\n");
              },
            });
          } catch (err) {
            rawResult = {
              output: `Tool "${tc.name}" threw an error: ${err instanceof Error ? err.message : String(err)}`,
              isError: true,
            };
          }

          const afterTool = await this.extensions.runHook("tool:after", {
            toolName: tc.name,
            input: beforeTool.input,
            result: rawResult,
          });

          const durationMs = Date.now() - startTime;
          this.emit("tool_end", {
            id: tc.id,
            name: tc.name,
            input: beforeTool.input,
            target,
            result: afterTool.result,
            durationMs,
          });

          toolResultParts.push({
            type: "tool_result",
            toolUseId: tc.id,
            toolName: tc.name,
            content: afterTool.result.output,
            isError: afterTool.result.isError,
            diff: afterTool.result.diff,
            metadata: afterTool.result.metadata,
          });
        }

        if (toolResultParts.length > 0) {
          const toolMsg: Message = {
            id: generateId("tol"),
            role: "tool",
            content: toolResultParts,
            timestamp: Date.now(),
          };
          this.session.addMessage(toolMsg);
          this.emit("message_complete", { message: toolMsg });
        }
      }

      if (turnSnapshots.length > 0) {
        this.session.recordCheckpoint(turnSnapshots);
      }

      await this.extensions.runHook("turn:end", {
        assistantMessage: lastAssistantMessage,
        usage: totalTurnUsage,
        aborted: abortController.signal.aborted,
      });

      this.emit("turn_end", {
        aborted: abortController.signal.aborted,
        usage: totalTurnUsage,
      });

      return {
        assistantMessage: lastAssistantMessage,
        aborted: abortController.signal.aborted,
      };
    } finally {
      this.isRunning = false;
      this.activeAbortController = null;
    }
  }

  /**
   * Runs an isolated subagent loop (used by the built-in `subagent` tool).
   */
  async runSubagent(
    opts: { prompt: string; agent?: string; model?: string; maxTurns?: number },
    parentSignal?: AbortSignal
  ): Promise<string> {
    const agent = this.agents.get(opts.agent || "explore");
    const explicitSpec = opts.model
      ? this.config.roles[opts.model as ModelRole] ?? opts.model
      : undefined;
    const modelSpec =
      explicitSpec ||
      agent.model ||
      (agent.name === "explore" && this.config.roles.smol
        ? this.config.roles.smol
        : this.getActiveModel());
    const maxTurns = opts.maxTurns ?? 12;
    const controller = new AbortController();
    parentSignal?.addEventListener("abort", () => controller.abort(), { once: true });

    const messages: Message[] = [
      {
        id: generateId("sub_u"),
        role: "user",
        content: [{ type: "text", text: opts.prompt }],
        timestamp: Date.now(),
      },
    ];
    const systemPrompt = this.buildSystemPrompt(agent);
    const toolSchemas = this.tools.toSchemas(agent);
    let finalOutput = "";

    for (let step = 0; step < maxTurns; step++) {
      if (controller.signal.aborted) break;

      let text = "";
      const toolCalls: ToolUsePart[] = [];

      for await (const ev of this.router.streamWithFallback(modelSpec, {
        systemPrompt,
        messages,
        tools: toolSchemas,
        temperature: agent.temperature ?? this.config.temperature,
        maxTokens: agent.maxTokens ?? 4096,
        signal: controller.signal,
      })) {
        if (ev.type === "text_delta") text += ev.text;
        else if (ev.type === "tool_call_end") {
          toolCalls.push({
            type: "tool_use",
            id: ev.id,
            name: ev.name,
            input: ev.input,
          });
        } else if (ev.type === "error") {
          return `Subagent error: ${ev.error.message}`;
        }
      }

      if (text) finalOutput = text;
      const parts: ContentPart[] = [];
      if (text) parts.push({ type: "text", text });
      parts.push(...toolCalls);
      messages.push({
        id: generateId("sub_a"),
        role: "assistant",
        content: parts,
        timestamp: Date.now(),
      });

      if (toolCalls.length === 0) break;

      const results: ContentPart[] = [];
      for (const tc of toolCalls) {
        const tool = this.tools.get(tc.name);
        const target = tool?.getTarget ? tool.getTarget(tc.input) : "";
        if (!tool) {
          results.push({
            type: "tool_result",
            toolUseId: tc.id,
            toolName: tc.name,
            content: `Subagent tool "${tc.name}" not found.`,
            isError: true,
          });
          continue;
        }

        // SECURITY: Run the full extension hook + interactive permission pipeline in subagents too!
        const beforeTool = await this.extensions.runHook("tool:before", {
          toolName: tc.name,
          input: { ...tc.input },
        });
        if (beforeTool.block) {
          results.push({
            type: "tool_result",
            toolUseId: tc.id,
            toolName: tc.name,
            content: `Blocked by extension: ${beforeTool.blockReason || "No reason provided"}`,
            isError: true,
          });
          continue;
        }

        const permReq = {
          tool: tc.name,
          target,
          input: beforeTool.input,
          description: `[subagent:${agent.name}] ${tc.name}(${target})`,
        };
        const permHook = await this.extensions.runHook("permission:check", {
          request: permReq,
        });
        const decision =
          permHook.decision ??
          (await this.permissions.check(
            permReq,
            agent,
            this.prompter,
            Boolean(beforeTool.autoApprove)
          ));

        if (!decision.allowed) {
          results.push({
            type: "tool_result",
            toolUseId: tc.id,
            toolName: tc.name,
            content: `Subagent permission denied: ${decision.feedback || "Not allowed"}`,
            isError: true,
          });
          continue;
        }

        const rawRes = await tool.execute(beforeTool.input, {
          cwd: this.cwd,
          sessionId: this.session.id,
          agentName: agent.name,
          signal: controller.signal,
          recordSnapshot: () => {},
          getTodos: () => [],
          setTodos: () => {},
          readMcpResource: (s, u) => this.mcp.readResource(s, u),
        });
        const afterTool = await this.extensions.runHook("tool:after", {
          toolName: tc.name,
          input: beforeTool.input,
          result: rawRes,
        });
        results.push({
          type: "tool_result",
          toolUseId: tc.id,
          toolName: tc.name,
          content: afterTool.result.output,
          isError: afterTool.result.isError,
        });
      }

      messages.push({
        id: generateId("sub_t"),
        role: "tool",
        content: results,
        timestamp: Date.now(),
      });
    }

    return finalOutput || "(Subagent returned no output)";
  }

  /**
   * Compacts the active conversation branch using the LLM into a crisp summary node.
   */
  async compact(focus?: string): Promise<string> {
    const messages = this.session.getContextMessages();
    if (messages.length < 3) {
      return "Not enough conversation history to compact.";
    }

    const transcript = messages
      .map((m) => {
        const body = m.content
          .map((p) => {
            if (p.type === "text") return p.text;
            if (p.type === "tool_use") return `[Tool call: ${p.name}(${JSON.stringify(p.input).slice(0, 200)})]`;
            if (p.type === "tool_result") return `[Tool result (${p.toolName}): ${p.content.slice(0, 400)}]`;
            return "";
          })
          .filter(Boolean)
          .join("\n");
        return `${m.role.toUpperCase()}: ${body}`;
      })
      .join("\n\n")
      .slice(0, 60_000);

    const compactPrompt = `Summarize this coding session concisely so work can continue seamlessly.
Include:
1. User's goals & constraints
2. Key files read, created, or modified
3. Important decisions, findings, and errors resolved
4. Pending next steps
${focus ? `\nExtra focus: ${focus}` : ""}

Conversation:
${transcript}`;

    let summary = "";
    const compactModel = this.config.roles.smol || this.getActiveModel();
    try {
      for await (const ev of this.router.streamWithFallback(compactModel, {
        systemPrompt: "You are a precise technical summarizer.",
        messages: [
          {
            id: generateId("cmp_req"),
            role: "user",
            content: [{ type: "text", text: compactPrompt }],
            timestamp: Date.now(),
          },
        ],
        tools: [],
        maxTokens: 2048,
      })) {
        if (ev.type === "text_delta") summary += ev.text;
      }
    } catch {
      // Fallback deterministic compaction if LLM unavailable
      summary = `Compacted ${messages.length} messages. Last user request: ${
        messages
          .filter((m) => m.role === "user")
          .slice(-1)[0]
          ?.content.find((p) => p.type === "text")?.text ?? ""
      }`;
    }

    if (!summary.trim()) {
      summary = `Compacted ${messages.length} earlier messages.`;
    }

    this.session.addCompaction(summary.trim());
    return summary.trim();
  }
}

function detectGitBranch(cwd: string): string | null {
  try {
    return execSync("git rev-parse --abbrev-ref HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString("utf8")
      .trim();
  } catch {
    return null;
  }
}
