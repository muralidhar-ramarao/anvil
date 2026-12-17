import { execSync } from "node:child_process";
import { EventEmitter } from "node:events";
import path from "node:path";
import {
  AgentRegistry,
  composeEffectiveProfile,
  isExecutionMode,
} from "../agents/registry.js";
import { loadConfig } from "../config/loader.js";
import { updateSettingsFile } from "../config/settings-store.js";
import { ExtensionHost, type LoadedExtensionInfo } from "../extensions/host.js";
import { McpManager } from "../mcp/manager.js";
import { getNativeBridge, type NativeBridge } from "../native/bridge.js";
import {
  PermissionEngine,
  type PermissionPrompter,
} from "../permissions/engine.js";
import { type FallbackNotice, ModelRouter } from "../providers/router.js";
import { trustWorkspace, untrustWorkspace } from "../security/trust.js";
import { generateId, SessionStore } from "../session/store.js";
import { SkillRegistry } from "../skills/registry.js";
import { createBuiltinTools } from "../tools/builtin.js";
import { ToolRegistry } from "../tools/registry.js";
import { compactConversation } from "./compactor.js";
import { LatencyTracker } from "./latency.js";
import {
  buildSystemPrompt as buildSystemPromptText,
  computeContextBreakdown,
  expandPromptMentions as expandPromptReferences,
  type ContextBreakdown,
} from "./prompt-builder.js";
import type {
  AgentProfile,
  AnvilConfig,
  BrowserCommandPayload,
  BrowserCommandResult,
  ContentPart,
  EffortLevel,
  ExecutionMode,
  FileSnapshot,
  LatencySummary,
  Message,
  ModelCallParams,
  ModelRole,
  McpServerState,
  TodoItem,
  TokenUsage,
  ToolResult,
  ToolUsePart,
  TurnLatencyMetrics,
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
  "stream_metrics": {
    tokensPerSec: number;
    ttftMs?: number;
    firstTextMs?: number;
    httpHeadersMs?: number;
    preflightMs?: number;
    elapsedMs?: number;
  };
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
  "turn_end": {
    aborted: boolean;
    usage?: TokenUsage;
    tokensPerSec?: number;
    latency?: TurnLatencyMetrics;
  };
  "todos_updated": { todos: TodoItem[] };
  "mcp_updated": { servers: McpServerState[] };
  "sessions_updated": { runningSessionIds: string[] };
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
  readonly skills: SkillRegistry;
  readonly tools: ToolRegistry;
  readonly permissions: PermissionEngine;
  readonly latency: LatencyTracker;
  session: SessionStore;

  private defaultModelSpec: string;
  private activeModel: string;
  private activeMode: ExecutionMode;
  private activeAgentName: string;
  private effortLevel: EffortLevel;
  private effortExplicit = false;
  private prompter?: PermissionPrompter;
  private browserHandler?: (
    cmd: BrowserCommandPayload,
    signal: AbortSignal
  ) => Promise<BrowserCommandResult>;
  private activeAbortController: AbortController | null = null;
  private isRunning = false;
  private runningSessionIds = new Set<string>();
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

    this.defaultModelSpec = this.config.roles.default || this.config.defaultModel;
    this.activeModel = this.defaultModelSpec;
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
    this.skills = new SkillRegistry(this.cwd, this.config);
    this.tools = new ToolRegistry(
      createBuiltinTools({ useNativePty: () => this.config.useNativePty })
    );
    this.permissions = new PermissionEngine(
      this.config.permissions,
      this.config.yolo,
      this.cwd
    );
    this.permissions.setPersistAllowHandler((rule) => {
      try {
        updateSettingsFile("global", this.cwd, (cur) => {
          const existing = cur.permissions ?? [];
          const duplicate = existing.some(
            (r) =>
              r.tool === rule.tool &&
              (r.pattern ?? "") === (rule.pattern ?? "") &&
              r.action === rule.action
          );
          if (duplicate) return cur;
          return {
            ...cur,
            permissions: [rule, ...existing],
          };
        });
        this.config.permissions = [rule, ...this.config.permissions];
      } catch (err) {
        this.emit("log", {
          message: `Could not persist permanent permission rule for ${rule.tool}: ${err instanceof Error ? err.message : String(err)}`,
          level: "warn",
        });
      }
    });
    this.latency = new LatencyTracker();
    this.session = new SessionStore(
      this.cwd,
      options.sessionId,
      undefined,
      options.sessionId ? undefined : { model: this.activeModel, agent: this.activeAgentName }
    );

    if (options.sessionId) {
      const sticky = this.session.getStickyModel();
      if (options.cliOverrides?.defaultModel) {
        this.activeModel = options.cliOverrides.defaultModel;
        this.session.recordModelChange(this.activeModel, sticky);
      } else if (sticky) {
        this.activeModel = sticky;
      } else {
        this.session.recordModelChange(this.activeModel);
      }
    }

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

  setBrowserHandler(
    handler?: (cmd: BrowserCommandPayload, signal: AbortSignal) => Promise<BrowserCommandResult>
  ): void {
    this.browserHandler = handler;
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
    const prev = this.activeModel;
    this.activeModel = resolved.spec;
    this.session.recordModelChange(resolved.spec, prev);
    this.emitStateChanged();
  }

  getDefaultModel(): string {
    return this.defaultModelSpec;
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

  getLatencySummary(): LatencySummary {
    return this.latency.getSummary();
  }

  isBusy(): boolean {
    return this.isRunning;
  }

  getRunningSessionIds(): string[] {
    return Array.from(this.runningSessionIds);
  }

  private emitSessionsUpdated(): void {
    this.emit("sessions_updated", {
      runningSessionIds: this.getRunningSessionIds(),
    });
  }

  abort(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
  }

  switchSession(sessionId?: string, opts?: { overrideModel?: string }): SessionStore {
    if (!sessionId) {
      const targetModel = opts?.overrideModel
        ? this.router.resolveSpec(opts.overrideModel).spec
        : this.defaultModelSpec;
      this.activeModel = targetModel;
      this.session = new SessionStore(this.cwd, undefined, undefined, {
        model: targetModel,
        agent: this.activeAgentName,
      });
    } else {
      this.session = new SessionStore(this.cwd, sessionId);
      const sticky = this.session.getStickyModel();
      if (opts?.overrideModel) {
        const overrideSpec = this.router.resolveSpec(opts.overrideModel).spec;
        this.activeModel = overrideSpec;
        this.session.recordModelChange(overrideSpec, sticky);
      } else if (sticky) {
        this.activeModel = this.router.resolveSpec(sticky).spec;
      } else {
        this.activeModel = this.defaultModelSpec;
        this.session.recordModelChange(this.activeModel);
      }
    }
    this.emit("todos_updated", { todos: this.session.getTodos() });
    this.emitStateChanged();
    return this.session;
  }

  clearCurrentSession(): void {
    this.session.clearInPlace(this.getActiveModel(), this.activeAgentName);
    this.emit("todos_updated", { todos: [] });
    this.emitStateChanged();
  }

  deleteSession(sessionId: string): boolean {
    const deleted = SessionStore.deleteSession(this.cwd, sessionId);
    if (deleted && this.session.id === sessionId) {
      const remaining = SessionStore.listSessions(this.cwd);
      const nextTop = remaining.find((s) => !s.isSubagent && !s.parentSessionId) ?? remaining[0];
      this.switchSession(nextTop?.id);
      return deleted;
    }
    this.emitSessionsUpdated();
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
    this.defaultModelSpec = this.config.roles.default || this.config.defaultModel;
    this.permissions.updateConfigRules(this.config.permissions);
    this.extensions.updateConfig(this.config, this.workspaceTrusted);
    this.agents.updateConfig(this.config);
    this.skills.updateConfig(this.config);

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

  async expandPromptMentions(prompt: string): Promise<{
    expandedPrompt: string;
    attachedLabels: string[];
  }> {
    return expandPromptReferences(prompt, {
      cwd: this.cwd,
      mcp: this.mcp,
      skills: this.skills,
      onLog: (message, level) => this.emit("log", { message, level }),
    });
  }

  private buildSystemPrompt(agent: AgentProfile): string {
    return buildSystemPromptText(agent, {
      cwd: this.cwd,
      config: this.config,
      projectInstructions: this.projectInstructions,
      native: this.native,
      tools: this.tools,
      mcp: this.mcp,
      skills: this.skills,
    });
  }

  getContextBreakdown(): ContextBreakdown {
    return computeContextBreakdown(this.getActiveAgent(), this.getActiveModel(), {
      cwd: this.cwd,
      config: this.config,
      projectInstructions: this.projectInstructions,
      native: this.native,
      tools: this.tools,
      mcp: this.mcp,
      skills: this.skills,
      router: this.router,
      session: this.session,
    });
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
    const activeTurnSessionId = this.session.id;
    this.runningSessionIds.add(activeTurnSessionId);
    this.emitSessionsUpdated();
    const abortController = new AbortController();
    this.activeAbortController = abortController;

    const turnStartedAt = Date.now();
    const turnSnapshots: FileSnapshot[] = [];
    let lastAssistantMessage: Message | undefined;
    let totalTurnUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    let totalPreflightMs = 0;
    let firstHttpHeadersMs: number | undefined;
    let firstTtftMs: number | undefined;
    let firstTextMs: number | undefined;
    let totalThinkingMs = 0;
    let totalStreamMs = 0;
    let totalToolMs = 0;
    let totalOutputTokens = 0;
    let totalStreamChars = 0;
    let completedSteps = 0;
    let lastResolvedSpec = this.getActiveModel();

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

        const stepPrepStartedAt = step === 0 ? turnStartedAt : Date.now();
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
        lastResolvedSpec = effectiveSpec;

        let textAccum = "";
        let thinkingAccum = "";
        let thinkingSignature: string | undefined;
        const toolCalls: ToolUsePart[] = [];
        let stepUsage: TokenUsage | undefined;
        let streamError: Error | undefined;
        const streamStartedAt = Date.now();
        const stepPreflightMs = Math.max(0, streamStartedAt - stepPrepStartedAt);
        totalPreflightMs += stepPreflightMs;
        let stepHttpHeadersMs: number | undefined;
        let stepTtftMs: number | undefined;
        let stepFirstTextMs: number | undefined;
        let stepThinkingStartedAt: number | undefined;
        let stepThinkingEndedAt: number | undefined;
        let streamChars = 0;
        let lastMetricEmit = 0;
        completedSteps++;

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

          const now = Date.now();
          if (ev.type === "http_connected") {
            stepHttpHeadersMs = ev.httpHeadersMs;
            if (firstHttpHeadersMs === undefined) firstHttpHeadersMs = ev.httpHeadersMs;
            this.emit("stream_metrics", {
              tokensPerSec: 0,
              httpHeadersMs: stepHttpHeadersMs,
              preflightMs: stepPreflightMs,
              elapsedMs: now - turnStartedAt,
            });
            continue;
          }

          if (ev.type === "text_delta") {
            if (stepTtftMs === undefined) {
              stepTtftMs = now - streamStartedAt;
              if (firstTtftMs === undefined) firstTtftMs = stepTtftMs;
            }
            if (stepFirstTextMs === undefined) {
              stepFirstTextMs = now - streamStartedAt;
              if (firstTextMs === undefined) firstTextMs = stepFirstTextMs;
              if (stepThinkingStartedAt !== undefined && stepThinkingEndedAt === undefined) {
                stepThinkingEndedAt = now;
              }
            }
            textAccum += ev.text;
            streamChars += ev.text.length;
            this.emit("text_delta", { text: ev.text });
          } else if (ev.type === "thinking_delta") {
            if (ev.thinking) {
              if (stepTtftMs === undefined) {
                stepTtftMs = now - streamStartedAt;
                if (firstTtftMs === undefined) firstTtftMs = stepTtftMs;
              }
              if (stepThinkingStartedAt === undefined) {
                stepThinkingStartedAt = now;
              }
              thinkingAccum += ev.thinking;
              streamChars += ev.thinking.length;
              this.emit("thinking_delta", { thinking: ev.thinking });
            }
            if (ev.signature) thinkingSignature = ev.signature;
          } else if (ev.type === "tool_call_start") {
            if (stepTtftMs === undefined) {
              stepTtftMs = now - streamStartedAt;
              if (firstTtftMs === undefined) firstTtftMs = stepTtftMs;
            }
            if (stepThinkingStartedAt !== undefined && stepThinkingEndedAt === undefined) {
              stepThinkingEndedAt = now;
            }
          } else if (ev.type === "tool_call_end") {
            toolCalls.push({
              type: "tool_use",
              id: ev.id,
              name: ev.name,
              input: ev.input,
              ...(ev.thoughtSignature ? { thoughtSignature: ev.thoughtSignature } : {}),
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

          if (streamChars > 0 && now - lastMetricEmit > 250) {
            const elapsedSec = Math.max(0.1, (now - streamStartedAt) / 1000);
            const approxTokPerSec = Math.round((streamChars / 4) / elapsedSec);
            this.emit("stream_metrics", {
              tokensPerSec: approxTokPerSec,
              ttftMs: stepTtftMs,
              firstTextMs: stepFirstTextMs,
              httpHeadersMs: stepHttpHeadersMs,
              preflightMs: stepPreflightMs,
              elapsedMs: now - turnStartedAt,
            });
            lastMetricEmit = now;
          }
        }

        const stepEndedAt = Date.now();
        const stepStreamMs = Math.max(0, stepEndedAt - streamStartedAt);
        totalStreamMs += stepStreamMs;
        if (stepThinkingStartedAt !== undefined) {
          totalThinkingMs += Math.max(
            0,
            (stepThinkingEndedAt ?? stepEndedAt) - stepThinkingStartedAt
          );
        }
        const totalElapsedSec = Math.max(0.1, stepStreamMs / 1000);
        const finalOutToks = stepUsage?.outputTokens || Math.ceil(streamChars / 4);
        totalOutputTokens += finalOutToks;
        totalStreamChars += streamChars;
        if (finalOutToks > 0 || stepTtftMs !== undefined) {
          this.emit("stream_metrics", {
            tokensPerSec: finalOutToks > 0 ? Math.round(finalOutToks / totalElapsedSec) : 0,
            ttftMs: stepTtftMs,
            firstTextMs: stepFirstTextMs,
            httpHeadersMs: stepHttpHeadersMs,
            preflightMs: stepPreflightMs,
            elapsedMs: stepEndedAt - turnStartedAt,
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

        // Execute tool calls: run any non-subagent tools sequentially, and run 2+ subagent calls concurrently
        // (even if paired with todo_write or read in the same turn) so child sub-sessions appear & execute in parallel!
        const toolResultParts: ContentPart[] = [];
        const toolVisualParts: ContentPart[] = [];
        const subagentToolCalls = toolCalls.filter((tc) => tc.name === "subagent");
        const nonSubagentToolCalls = toolCalls.filter((tc) => tc.name !== "subagent");
        const runParallelSubagents = subagentToolCalls.length > 1;
        const sequentialToolCalls = runParallelSubagents ? nonSubagentToolCalls : toolCalls;

        for (const tc of sequentialToolCalls) {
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
              loadSkill: async (name) => {
                const skill = this.skills.get(name);
                if (!skill) {
                  const avail = this.skills.listEnabled().map((s) => s.slug).join(", ");
                  return `Skill "${name}" not found. Available skills: ${avail || "none"}`;
                }
                if (!skill.enabled) {
                  return `Skill "${skill.slug}" is currently disabled in Settings.`;
                }
                return `# Skill: ${skill.name} (${skill.slug})\n\n${skill.instructions}`;
              },
              runBrowserAction: this.browserHandler
                ? (cmd) => this.browserHandler!(cmd, abortController.signal)
                : undefined,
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
          totalToolMs += durationMs;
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
          if (afterTool.result.images && afterTool.result.images.length > 0) {
            for (const img of afterTool.result.images) {
              toolVisualParts.push(img);
            }
          }
        }

        if (runParallelSubagents && !abortController.signal.aborted) {
          const prepared: Array<{
            tc: ToolUsePart;
            target: string;
            input: Record<string, unknown>;
            tool: ReturnType<ToolRegistry["get"]>;
            blockedResult?: ToolResult;
            denied?: boolean;
          }> = [];

          for (const tc of subagentToolCalls) {
            if (abortController.signal.aborted) break;
            const tool = this.tools.get(tc.name);
            const target = tool?.getTarget
              ? tool.getTarget(tc.input)
              : JSON.stringify(tc.input).slice(0, 120);
            if (!tool) {
              prepared.push({
                tc,
                target,
                input: tc.input,
                tool: undefined,
                blockedResult: { output: `Unknown tool "${tc.name}".`, isError: true },
              });
              continue;
            }
            const beforeTool = await this.extensions.runHook("tool:before", {
              toolName: tc.name,
              input: { ...tc.input },
            });
            if (beforeTool.block) {
              prepared.push({
                tc,
                target,
                input: beforeTool.input,
                tool,
                blockedResult: {
                  output: `Blocked by extension: ${beforeTool.blockReason || "No reason provided"}`,
                  isError: true,
                },
                denied: true,
              });
              continue;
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
                Boolean(beforeTool.autoApprove)
              ));
            if (!decision.allowed) {
              prepared.push({
                tc,
                target,
                input: beforeTool.input,
                tool,
                blockedResult: {
                  output: `Permission denied: ${decision.feedback || "User declined tool execution"}`,
                  isError: true,
                },
                denied: true,
              });
              continue;
            }
            prepared.push({ tc, target, input: beforeTool.input, tool });
          }

          const parallelOutputs = await Promise.all(
            prepared.map(async (item) => {
              if (item.blockedResult || !item.tool) {
                const res = item.blockedResult ?? { output: "Unknown tool", isError: true };
                this.emit("tool_end", {
                  id: item.tc.id,
                  name: item.tc.name,
                  input: item.input,
                  target: item.target,
                  result: res,
                  durationMs: 0,
                  ...(item.denied ? { denied: true } : {}),
                });
                return { tc: item.tc, result: res, durationMs: 0 };
              }

              this.emit("tool_start", {
                id: item.tc.id,
                name: item.tc.name,
                input: item.input,
                target: item.target,
              });
              const startTime = Date.now();
              let rawResult: ToolResult;
              try {
                rawResult = await item.tool.execute(item.input, {
                  cwd: this.cwd,
                  sessionId: this.session.id,
                  agentName: currentAgent.name,
                  signal: abortController.signal,
                  onProgress: (chunk) => {
                    this.emit("tool_progress", { id: item.tc.id, chunk });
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
                  runBrowserAction: this.browserHandler
                    ? (cmd) => this.browserHandler!(cmd, abortController.signal)
                    : undefined,
                });
              } catch (err) {
                rawResult = {
                  output: `Tool "${item.tc.name}" threw an error: ${err instanceof Error ? err.message : String(err)}`,
                  isError: true,
                };
              }
              const afterTool = await this.extensions.runHook("tool:after", {
                toolName: item.tc.name,
                input: item.input,
                result: rawResult,
              });
              const durationMs = Date.now() - startTime;
              this.emit("tool_end", {
                id: item.tc.id,
                name: item.tc.name,
                input: item.input,
                target: item.target,
                result: afterTool.result,
                durationMs,
              });
              return { tc: item.tc, result: afterTool.result, durationMs };
            })
          );

          for (const out of parallelOutputs) {
            totalToolMs += out.durationMs;
            toolResultParts.push({
              type: "tool_result",
              toolUseId: out.tc.id,
              toolName: out.tc.name,
              content: out.result.output,
              isError: out.result.isError,
              diff: out.result.diff,
              metadata: out.result.metadata,
            });
          }

          // Preserve original toolCalls ordering for strict provider matching (Gemini/Anthropic)
          const orderIndex = new Map(toolCalls.map((tc, idx) => [tc.id, idx]));
          toolResultParts.sort((a, b) => {
            const ia = a.type === "tool_result" ? (orderIndex.get(a.toolUseId) ?? 999) : 999;
            const ib = b.type === "tool_result" ? (orderIndex.get(b.toolUseId) ?? 999) : 999;
            return ia - ib;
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

        // Attach multimodal screenshots captured by tools (e.g. browser screenshot)
        // in a companion user turn so Anthropic, Gemini, and OpenAI-compatible vision models all see them.
        if (toolVisualParts.length > 0) {
          const visualMsg: Message = {
            id: generateId("vis"),
            role: "user",
            content: [
              {
                type: "text",
                text: "Visual screenshot captured by the browser tool above. Inspect it directly.",
              },
              ...toolVisualParts,
            ],
            timestamp: Date.now(),
          };
          this.session.addMessage(visualMsg);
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

      const totalMs = Math.max(0, Date.now() - turnStartedAt);
      const effectiveOutTokens =
        totalOutputTokens || totalTurnUsage.outputTokens || Math.ceil(totalStreamChars / 4);
      const turnTokensPerSec =
        effectiveOutTokens > 0 && totalStreamMs > 0
          ? Math.round(effectiveOutTokens / Math.max(0.1, totalStreamMs / 1000))
          : 0;

      const turnLatency: TurnLatencyMetrics = {
        model: lastResolvedSpec,
        effort: this.effortLevel,
        preflightMs: totalPreflightMs,
        httpHeadersMs: firstHttpHeadersMs,
        ttftMs: firstTtftMs,
        firstTextMs,
        thinkingMs: totalThinkingMs,
        streamMs: totalStreamMs,
        toolMs: totalToolMs,
        totalMs,
        steps: Math.max(1, completedSteps),
        outputTokens: effectiveOutTokens,
        tokensPerSec: turnTokensPerSec,
        timestamp: Date.now(),
      };
      if (!abortController.signal.aborted) {
        this.latency.record(turnLatency);
      }

      this.emit("turn_end", {
        aborted: abortController.signal.aborted,
        usage: totalTurnUsage,
        tokensPerSec: turnTokensPerSec,
        latency: turnLatency,
      });

      return {
        assistantMessage: lastAssistantMessage,
        aborted: abortController.signal.aborted,
      };
    } finally {
      this.runningSessionIds.delete(activeTurnSessionId);
      this.isRunning = false;
      this.activeAbortController = null;
      this.emitSessionsUpdated();
    }
  }

  /**
   * Runs an isolated subagent loop persisted as a real child sub-session of the active parent session.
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

    const parentSessionId = this.session.id;
    const promptSnippet = opts.prompt.trim().replace(/\s+/g, " ").slice(0, 56);
    const subTitle = promptSnippet
      ? `[${agent.name}] ${promptSnippet}`
      : `[${agent.name}] Subagent Task`;

    const subSession = new SessionStore(this.cwd, undefined, undefined, {
      model: modelSpec,
      agent: agent.name,
      parentSessionId,
      isSubagent: true,
      title: subTitle,
    });

    const userMsg: Message = {
      id: generateId("sub_u"),
      role: "user",
      content: [{ type: "text", text: opts.prompt }],
      timestamp: Date.now(),
    };
    subSession.addMessage(userMsg);

    this.runningSessionIds.add(subSession.id);
    this.emitSessionsUpdated();
    const messages: Message[] = [userMsg];
    const systemPrompt = this.buildSystemPrompt(agent);
    const toolSchemas = this.tools.toSchemas(agent);
    let finalOutput = "";

    try {
      for (let step = 0; step < maxTurns; step++) {
        if (controller.signal.aborted) break;

        let text = "";
        let thinking = "";
        let thinkingSignature: string | undefined;
        let stepUsage: TokenUsage | undefined;
        const toolCalls: ToolUsePart[] = [];

        for await (const ev of this.router.streamWithFallback(modelSpec, {
          systemPrompt,
          messages,
          tools: toolSchemas,
          temperature: agent.temperature ?? this.config.temperature,
          maxTokens: agent.maxTokens ?? 4096,
          effort: agent.effort ?? this.effortLevel,
          signal: controller.signal,
        })) {
          if (ev.type === "text_delta") text += ev.text;
          else if (ev.type === "thinking_delta") {
            if (ev.thinking) thinking += ev.thinking;
            if (ev.signature) thinkingSignature = ev.signature;
          } else if (ev.type === "usage") {
            stepUsage = ev.usage;
          } else if (ev.type === "tool_call_end") {
            toolCalls.push({
              type: "tool_use",
              id: ev.id,
              name: ev.name,
              input: ev.input,
              ...(ev.thoughtSignature ? { thoughtSignature: ev.thoughtSignature } : {}),
            });
          } else if (ev.type === "error") {
            const errMsg = `Subagent error: ${ev.error.message}`;
            subSession.addMessage({
              id: generateId("sub_err"),
              role: "assistant",
              content: [{ type: "text", text: errMsg }],
              timestamp: Date.now(),
              model: modelSpec,
            });
            this.emitSessionsUpdated();
            return errMsg;
          }
        }

        if (text) finalOutput = text;
        const parts: ContentPart[] = [];
        if (thinking) {
          parts.push({
            type: "thinking",
            thinking,
            ...(thinkingSignature ? { signature: thinkingSignature } : {}),
          });
        }
        if (text) parts.push({ type: "text", text });
        parts.push(...toolCalls);
        const assistantMsg: Message = {
          id: generateId("sub_a"),
          role: "assistant",
          content: parts,
          timestamp: Date.now(),
          model: modelSpec,
          usage: stepUsage,
        };
        messages.push(assistantMsg);
        subSession.addMessage(assistantMsg);
        this.emitSessionsUpdated();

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
            sessionId: subSession.id,
            agentName: agent.name,
            signal: controller.signal,
            recordSnapshot: () => {},
            getTodos: () => [],
            setTodos: () => {},
            readMcpResource: (s, u) => this.mcp.readResource(s, u),
            runBrowserAction: this.browserHandler
              ? (cmd) => this.browserHandler!(cmd, controller.signal)
              : undefined,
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
            diff: afterTool.result.diff,
          });
        }

        const toolMsg: Message = {
          id: generateId("sub_t"),
          role: "tool",
          content: results,
          timestamp: Date.now(),
        };
        messages.push(toolMsg);
        subSession.addMessage(toolMsg);
        this.emitSessionsUpdated();
      }

      return finalOutput || "(Subagent returned no output)";
    } finally {
      this.runningSessionIds.delete(subSession.id);
      this.emitSessionsUpdated();
    }
  }

  async compact(focus?: string): Promise<string> {
    return compactConversation({
      session: this.session,
      router: this.router,
      compactModel: this.config.roles.smol || this.getActiveModel(),
      focus,
    });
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
