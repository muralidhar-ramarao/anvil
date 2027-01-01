import { execSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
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
import { type TurnToolObservation, verifyToolBackedResponse } from "./verifier.js";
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
  /** Defer persisting empty new sessions to disk until the first message is submitted. */
  lazySession?: boolean;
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

interface BackgroundWorker {
  id: string;
  parentSessionId: string;
  agentName: string;
  title: string;
  store: SessionStore;
  permissions: PermissionEngine;
  abortController: AbortController;
}

interface CompletedWorkerReport {
  subSessionId: string;
  agentName: string;
  title: string;
  summary: string;
  status: "completed" | "error" | "aborted";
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
  private readonly sessionCache = new Map<
    string,
    { mtimeMs: number; size: number; store: SessionStore }
  >();
  private static readonly MAX_CACHED_SESSIONS = 12;

  private defaultModelSpec: string;
  private activeModel: string;
  private activeMode: ExecutionMode;
  private activeAgentName: string;
  private effortLevel: EffortLevel;
  private effortExplicit = false;
  private verifyToolResponses = true;
  private prompter?: PermissionPrompter;
  private browserHandler?: (
    cmd: BrowserCommandPayload,
    signal: AbortSignal
  ) => Promise<BrowserCommandResult>;
  private activeAbortController: AbortController | null = null;
  private activeTurnSessionId: string | null = null;
  private activeTurnSessionStore: SessionStore | null = null;
  private isRunning = false;
  private shuttingDown = false;
  private runningSessionIds = new Set<string>();
  private permissionWaitingSessionIds = new Set<string>();
  private activeWorkers = new Map<string, BackgroundWorker>();
  private sessionPermissions = new Map<string, PermissionEngine>();
  private completedReportsByParent = new Map<string, CompletedWorkerReport[]>();
  private queuedParentWakeups = new Map<string, CompletedWorkerReport[]>();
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
    this.verifyToolResponses = this.config.verifyToolResponses ?? true;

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
    this.wirePersistAllowHandler(this.permissions);
    this.latency = new LatencyTracker();
    this.session = new SessionStore(
      this.cwd,
      options.sessionId,
      undefined,
      options.sessionId
        ? undefined
        : {
            model: this.activeModel,
            agent: this.activeAgentName,
            lazy: Boolean(options.lazySession),
          }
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
    this.shuttingDown = true;
    this.abortAll();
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

  getVerifyToolResponses(): boolean {
    return this.verifyToolResponses;
  }

  setVerifyToolResponses(enabled: boolean): void {
    this.verifyToolResponses = enabled;
    this.config.verifyToolResponses = enabled;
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

  private wirePersistAllowHandler(engine: PermissionEngine): void {
    engine.setPersistAllowHandler((rule) => {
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
        this.permissions.updateConfigRules(this.config.permissions);
        for (const subPerm of this.sessionPermissions.values()) {
          subPerm.updateConfigRules(this.config.permissions);
        }
      } catch (err) {
        this.emit("log", {
          message: `Could not persist permanent permission rule for ${rule.tool}: ${err instanceof Error ? err.message : String(err)}`,
          level: "warn",
        });
      }
    });
  }

  private getOrCreateIsolatedPermissions(sessionId: string): PermissionEngine {
    const existing = this.sessionPermissions.get(sessionId);
    if (existing) return existing;
    const engine = new PermissionEngine(this.config.permissions, false, this.cwd);
    this.wirePersistAllowHandler(engine);
    this.sessionPermissions.set(sessionId, engine);
    return engine;
  }

  private getPermissionEngineForSession(store: SessionStore): PermissionEngine {
    const summary = store.getSummary();
    if (summary.isSubagent || summary.parentSessionId) {
      return this.getOrCreateIsolatedPermissions(store.id);
    }
    return this.permissions;
  }

  private createScopedPrompter(
    targetSessionId: string,
    agentName: string
  ): PermissionPrompter | undefined {
    if (!this.prompter) return undefined;
    const basePrompter = this.prompter;
    return async (request) => {
      this.permissionWaitingSessionIds.add(targetSessionId);
      this.emitSessionsUpdated();
      try {
        return await basePrompter({
          ...request,
          sessionId: request.sessionId ?? targetSessionId,
          agentName: request.agentName ?? agentName,
        });
      } finally {
        this.permissionWaitingSessionIds.delete(targetSessionId);
        this.emitSessionsUpdated();
      }
    };
  }

  isBusy(): boolean {
    return this.isRunning;
  }

  isSessionRunning(sessionId: string): boolean {
    return this.runningSessionIds.has(sessionId);
  }

  getRunningSessionIds(): string[] {
    return Array.from(this.runningSessionIds);
  }

  getPermissionWaitingSessionIds(): string[] {
    return Array.from(this.permissionWaitingSessionIds);
  }

  private emitSessionsUpdated(): void {
    this.emit("sessions_updated", {
      runningSessionIds: this.getRunningSessionIds(),
      permissionWaitingSessionIds: this.getPermissionWaitingSessionIds(),
    });
  }

  abort(targetSessionId?: string): void {
    const sid = targetSessionId || this.session.id;
    const worker = this.activeWorkers.get(sid);
    if (worker) {
      worker.abortController.abort();
      return;
    }
    if (
      this.activeAbortController &&
      (!targetSessionId || this.activeTurnSessionId === targetSessionId)
    ) {
      this.activeAbortController.abort();
    }
  }

  abortAll(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
    for (const worker of this.activeWorkers.values()) {
      worker.abortController.abort();
    }
  }

  private cacheSessionStore(store: SessionStore): void {
    try {
      const stat = fs.statSync(store.filePath);
      this.sessionCache.delete(store.id);
      this.sessionCache.set(store.id, { mtimeMs: stat.mtimeMs, size: stat.size, store });
      if (this.sessionCache.size > AnvilRuntime.MAX_CACHED_SESSIONS) {
        const oldestKey = this.sessionCache.keys().next().value;
        if (oldestKey) this.sessionCache.delete(oldestKey);
      }
    } catch {
      // ignore stat errors
    }
  }

  private loadOrReuseSession(sessionId: string): SessionStore {
    const cached = this.sessionCache.get(sessionId);
    if (cached) {
      try {
        const stat = fs.statSync(cached.store.filePath);
        if (stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) {
          // Promote to MRU
          this.sessionCache.delete(sessionId);
          this.sessionCache.set(sessionId, cached);
          return cached.store;
        }
      } catch {
        this.sessionCache.delete(sessionId);
      }
    }
    const fresh = new SessionStore(this.cwd, sessionId);
    this.cacheSessionStore(fresh);
    return fresh;
  }

  switchSession(sessionId?: string, opts?: { overrideModel?: string }): SessionStore {
    if (this.session) {
      this.cacheSessionStore(this.session);
    }
    if (!sessionId) {
      const targetModel = opts?.overrideModel
        ? this.router.resolveSpec(opts.overrideModel).spec
        : this.defaultModelSpec;
      this.activeModel = targetModel;
      this.session = new SessionStore(this.cwd, undefined, undefined, {
        model: targetModel,
        agent: this.activeAgentName,
        lazy: Boolean(this.options.lazySession),
      });
      this.cacheSessionStore(this.session);
    } else {
      // Reuse live SessionStore when switching into an actively running worker or active turn
      const activeWorker = this.activeWorkers.get(sessionId);
      if (activeWorker) {
        this.session = activeWorker.store;
      } else if (this.activeTurnSessionId === sessionId && this.activeTurnSessionStore) {
        this.session = this.activeTurnSessionStore;
      } else {
        this.session = this.loadOrReuseSession(sessionId);
      }
      const sticky = this.session.getStickyModel();
      if (opts?.overrideModel) {
        const overrideSpec = this.router.resolveSpec(opts.overrideModel).spec;
        this.activeModel = overrideSpec;
        this.session.recordModelChange(overrideSpec, sticky);
        this.cacheSessionStore(this.session);
      } else if (sticky) {
        this.activeModel = this.router.resolveSpec(sticky).spec;
      } else {
        this.activeModel = this.defaultModelSpec;
        this.session.recordModelChange(this.activeModel);
        this.cacheSessionStore(this.session);
      }
    }
    this.emit("todos_updated", { todos: this.session.getTodos(), sessionId: this.session.id });
    this.emitStateChanged();
    return this.session;
  }

  clearCurrentSession(): void {
    this.session.clearInPlace(this.getActiveModel(), this.activeAgentName);
    this.cacheSessionStore(this.session);
    this.emit("todos_updated", { todos: [], sessionId: this.session.id });
    this.emitStateChanged();
  }

  rewindToMessage(
    messageId: string,
    opts?: { includeMessage?: boolean; restoreFiles?: boolean }
  ) {
    const result = this.session.rewindToMessage(messageId, opts);
    if (result.ok) {
      this.emit("todos_updated", { todos: this.session.getTodos() });
      this.emitStateChanged();
    }
    return result;
  }

  deleteSession(sessionId: string): boolean {
    this.sessionCache.delete(sessionId);
    const worker = this.activeWorkers.get(sessionId);
    if (worker) {
      worker.abortController.abort();
      this.activeWorkers.delete(sessionId);
    }
    this.sessionPermissions.delete(sessionId);
    this.completedReportsByParent.delete(sessionId);
    this.queuedParentWakeups.delete(sessionId);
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
      verifyToolResponses: this.verifyToolResponses,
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
    extraParts: ContentPart[] = [],
    targetSessionOverride?: SessionStore
  ): Promise<{
    assistantMessage?: Message;
    aborted: boolean;
  }> {
    if (this.isRunning) {
      throw new Error("A turn is already in progress. Press Esc to abort it first.");
    }

    this.isRunning = true;
    const turnSession = targetSessionOverride ?? this.session;
    const activeTurnSessionId = turnSession.id;
    const turnPermissions = this.getPermissionEngineForSession(turnSession);
    this.activeTurnSessionId = activeTurnSessionId;
    this.activeTurnSessionStore = turnSession;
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
        sessionId: activeTurnSessionId,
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
      turnSession.addMessage(userMessage);
      this.emit("message_complete", { sessionId: activeTurnSessionId, message: userMessage });
      this.emitSessionsUpdated();

      // Track repeated identical calls for doom-loop protection
      const recentSignatures: string[] = [];
      // Track raw tool observations in this turn for the post-tool verification pass
      const turnToolObservations: TurnToolObservation[] = [];

      for (let step = 0; step < this.config.maxTurns; step++) {
        if (abortController.signal.aborted) break;

        const stepPrepStartedAt = step === 0 ? turnStartedAt : Date.now();
        const currentAgent = this.getActiveAgent();
        const currentModelSpec = turnSession.getStickyModel() || this.getActiveModel();
        const resolvedModel = this.router.resolveSpec(currentModelSpec);

        // Auto-compact if context usage exceeds threshold
        const estTokens = turnSession.estimateContextTokens();
        if (
          resolvedModel.info.contextWindow > 0 &&
          estTokens > resolvedModel.info.contextWindow * this.config.autoCompactThreshold
        ) {
          this.emit("log", {
            message: `Context approaching limit (~${Math.round(estTokens / 1000)}k tokens). Auto-compacting...`,
            level: "info",
          });
          await compactConversation({
            session: turnSession,
            router: this.router,
            compactModel: this.config.roles.smol || currentModelSpec,
            focus: "Preserve active task state, modified files, and key decisions.",
          });
        }

        const baseSystemPrompt = this.buildSystemPrompt(currentAgent);
        const contextMessages = turnSession.getContextMessages();

        const transformed = await this.extensions.runHook("context:transform", {
          systemPrompt: baseSystemPrompt,
          messages: contextMessages,
          agent: currentAgent,
        });

        const toolSchemas = this.tools.toSchemas(currentAgent, {
          enableSessionRecall: turnSession.hasCompaction(),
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
              sessionId: activeTurnSessionId,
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
            this.emit("text_delta", { sessionId: activeTurnSessionId, text: ev.text });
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
              this.emit("thinking_delta", { sessionId: activeTurnSessionId, thinking: ev.thinking });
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
              sessionId: activeTurnSessionId,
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
            sessionId: activeTurnSessionId,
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

        // Post-tool Generate -> Audit verification pass:
        // When finishing a turn that ran tools, independently check numeric comparisons,
        // units, and factual alignment against the raw tool outputs before finalizing.
        if (
          toolCalls.length === 0 &&
          !abortController.signal.aborted &&
          this.verifyToolResponses &&
          turnToolObservations.length > 0
        ) {
          const draftText = lastAssistantMessage.content
            .filter((p): p is { type: "text"; text: string } => p.type === "text")
            .map((p) => p.text)
            .join("\n")
            .trim();
          if (draftText.length > 0) {
            const verification = await verifyToolBackedResponse({
              userPrompt: rawPrompt,
              toolObservations: turnToolObservations,
              draftResponse: draftText,
              modelSpec: effectiveSpec,
              router: this.router,
              signal: abortController.signal,
            });
            if (verification.corrected && verification.correctedResponse) {
              const nonTextParts = lastAssistantMessage.content.filter((p) => p.type !== "text");
              lastAssistantMessage = {
                ...lastAssistantMessage,
                content: [
                  ...nonTextParts,
                  { type: "text", text: verification.correctedResponse },
                ],
              };
              this.emit("log", {
                message: `Verifier caught & corrected (${verification.latencyMs}ms): ${verification.issue}`,
                level: "info",
              });
            }
          }
        }

        turnSession.addMessage(lastAssistantMessage);
        this.emit("message_complete", {
          sessionId: activeTurnSessionId,
          message: lastAssistantMessage,
        });

        if (toolCalls.length === 0 || abortController.signal.aborted) {
          break;
        }

        // Execute tool calls (`subagent` spawns independent background workers and returns immediately)
        const toolResultParts: ContentPart[] = [];
        const toolVisualParts: ContentPart[] = [];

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
            sessionId: activeTurnSessionId,
            agentName: currentAgent.name,
          };

          const permHook = await this.extensions.runHook("permission:check", {
            request: permReq,
          });

          const decision =
            permHook.decision ??
            (await turnPermissions.check(
              permReq,
              currentAgent,
              this.createScopedPrompter(activeTurnSessionId, currentAgent.name),
              Boolean(beforeTool.autoApprove || mcpAutoApprove)
            ));

          if (!decision.allowed) {
            const deniedRes: ToolResult = {
              output: `Permission denied: ${decision.feedback || "User declined tool execution"}`,
              isError: true,
            };
            this.emit("tool_end", {
              sessionId: activeTurnSessionId,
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
            sessionId: activeTurnSessionId,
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
              sessionId: activeTurnSessionId,
              agentName: currentAgent.name,
              signal: abortController.signal,
              onProgress: (chunk) => {
                this.emit("tool_progress", { sessionId: activeTurnSessionId, id: tc.id, chunk });
              },
              recordSnapshot: (snap) => {
                turnSnapshots.push(snap);
              },
              getTodos: () => turnSession.getTodos(),
              setTodos: (todos) => {
                turnSession.setTodos(todos);
                this.emit("todos_updated", { sessionId: activeTurnSessionId, todos });
              },
              runSubagent: (opts) =>
                this.runSubagent(opts, abortController.signal, activeTurnSessionId),
              readMcpResource: (server, uri) => this.mcp.readResource(server, uri),
              searchSessionRecall: async (query, topK = 6) => {
                const docs = turnSession.getPreCompactionDocs();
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
            sessionId: activeTurnSessionId,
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
          if (tc.name !== "todo_write" && tc.name !== "todo_read") {
            turnToolObservations.push({
              tool: tc.name,
              target,
              output: afterTool.result.output,
              isError: afterTool.result.isError,
            });
          }
          if (afterTool.result.images && afterTool.result.images.length > 0) {
            for (const img of afterTool.result.images) {
              toolVisualParts.push(img);
            }
          }
        }

        if (toolResultParts.length > 0) {
          const toolMsg: Message = {
            id: generateId("tol"),
            role: "tool",
            content: toolResultParts,
            timestamp: Date.now(),
          };
          turnSession.addMessage(toolMsg);
          this.emit("message_complete", { sessionId: activeTurnSessionId, message: toolMsg });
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
          turnSession.addMessage(visualMsg);
        }
      }

      if (turnSnapshots.length > 0) {
        turnSession.recordCheckpoint(turnSnapshots);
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
        sessionId: activeTurnSessionId,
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
      this.activeTurnSessionId = null;
      this.activeTurnSessionStore = null;
      this.emitSessionsUpdated();
      this.drainQueuedParentWakeups();
    }
  }

  /**
   * Spawns an independent subagent worker persisted as a real, interactive child sub-session
   * with its own isolated `PermissionEngine` and `AbortController`.
   *
   * By default (`background: true`), returns immediately without blocking the parent turn and
   * automatically delivers bundled summaries back to the parent once all active workers finish.
   */
  async runSubagent(
    opts: {
      prompt: string;
      agent?: string;
      model?: string;
      maxTurns?: number;
      background?: boolean;
    },
    parentSignal?: AbortSignal,
    explicitParentSessionId?: string
  ): Promise<string> {
    const requestedAgent = opts.agent || "default";
    const agent = this.agents.get(requestedAgent);
    const explicitSpec = opts.model
      ? this.config.roles[opts.model as ModelRole] ?? opts.model
      : undefined;
    const modelSpec =
      explicitSpec ||
      agent.model ||
      (agent.name === "explore" && this.config.roles.smol
        ? this.config.roles.smol
        : this.getActiveModel());
    const maxTurns = opts.maxTurns ?? 16;
    const runInBackground = opts.background !== false;

    const controller = new AbortController();
    // Only tie abort to parentSignal when running synchronously (`background: false`);
    // independent background workers own their own lifecycle & abort control.
    if (!runInBackground) {
      parentSignal?.addEventListener("abort", () => controller.abort(), { once: true });
    }

    const parentSessionId = explicitParentSessionId || this.session.id;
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

    const workerPermissions = this.getOrCreateIsolatedPermissions(subSession.id);
    const worker: BackgroundWorker = {
      id: subSession.id,
      parentSessionId,
      agentName: agent.name,
      title: subTitle,
      store: subSession,
      permissions: workerPermissions,
      abortController: controller,
    };

    this.activeWorkers.set(worker.id, worker);
    this.runningSessionIds.add(worker.id);
    this.emitSessionsUpdated();

    const workerPromise = this.executeWorkerLoop(worker, agent, modelSpec, maxTurns, userMsg, runInBackground);

    if (runInBackground) {
      void workerPromise.catch(() => {
        // errors are captured, persisted into subSession, and reported to parent inside executeWorkerLoop
      });
      return [
        `Spawned independent subagent worker "${subTitle}" (sessionId: ${worker.id}, agent: ${agent.name}).`,
        `It is now running asynchronously in its own interactive session with isolated permissions.`,
        `Do not wait or poll — once all active workers finish, their summaries will be delivered to you automatically.`,
      ].join(" ");
    }

    return workerPromise;
  }

  private async executeWorkerLoop(
    worker: BackgroundWorker,
    agent: AgentProfile,
    modelSpec: string,
    maxTurns: number,
    initialUserMsg: Message,
    notifyParentOnFinish: boolean
  ): Promise<string> {
    const messages: Message[] = [initialUserMsg];
    const systemPrompt = `${this.buildSystemPrompt(agent)}\n\n## Independent Worker Role\nYou are an independent subagent worker running in your own session. Complete your assigned task thoroughly using your tools, verify your findings/changes, and conclude with a clear, concise summary of your results for the parent agent.`;
    const toolSchemas = this.tools.toSchemas(agent);
    let finalOutput = "";
    let status: "completed" | "error" | "aborted" = "completed";

    this.emit("turn_start", {
      sessionId: worker.id,
      prompt: worker.title,
      agent: agent.name,
      model: modelSpec,
    });

    try {
      for (let step = 0; step < maxTurns; step++) {
        if (worker.abortController.signal.aborted) {
          status = "aborted";
          break;
        }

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
          signal: worker.abortController.signal,
        })) {
          if (worker.abortController.signal.aborted) {
            status = "aborted";
            break;
          }
          if (ev.type === "text_delta") {
            text += ev.text;
            this.emit("text_delta", { sessionId: worker.id, text: ev.text });
          } else if (ev.type === "thinking_delta") {
            if (ev.thinking) {
              thinking += ev.thinking;
              this.emit("thinking_delta", { sessionId: worker.id, thinking: ev.thinking });
            }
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
            status = "error";
            const errMsg = `Subagent error: ${ev.error.message}`;
            finalOutput = errMsg;
            const errAssistantMsg: Message = {
              id: generateId("sub_err"),
              role: "assistant",
              content: [{ type: "text", text: errMsg }],
              timestamp: Date.now(),
              model: modelSpec,
            };
            worker.store.addMessage(errAssistantMsg);
            this.emit("message_complete", { sessionId: worker.id, message: errAssistantMsg });
            this.emitSessionsUpdated();
            return errMsg;
          }
        }

        if (worker.abortController.signal.aborted) {
          status = "aborted";
          break;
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
        worker.store.addMessage(assistantMsg);
        this.emit("message_complete", { sessionId: worker.id, message: assistantMsg });
        this.emitSessionsUpdated();

        if (toolCalls.length === 0) break;

        const results: ContentPart[] = [];
        for (const tc of toolCalls) {
          if (worker.abortController.signal.aborted) {
            status = "aborted";
            break;
          }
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

          // Isolated per-worker PermissionEngine & session-scoped permission prompt
          const permReq = {
            tool: tc.name,
            target,
            input: beforeTool.input,
            description: `${tc.name}(${target})`,
            sessionId: worker.id,
            agentName: agent.name,
          };
          const permHook = await this.extensions.runHook("permission:check", {
            request: permReq,
          });
          const decision =
            permHook.decision ??
            (await worker.permissions.check(
              permReq,
              agent,
              this.createScopedPrompter(worker.id, agent.name),
              Boolean(beforeTool.autoApprove)
            ));

          if (!decision.allowed) {
            const deniedRes: ToolResult = {
              output: `Subagent permission denied: ${decision.feedback || "Not allowed"}`,
              isError: true,
            };
            this.emit("tool_end", {
              sessionId: worker.id,
              id: tc.id,
              name: tc.name,
              input: beforeTool.input,
              target,
              result: deniedRes,
              durationMs: 0,
              denied: true,
            });
            results.push({
              type: "tool_result",
              toolUseId: tc.id,
              toolName: tc.name,
              content: deniedRes.output,
              isError: true,
            });
            continue;
          }

          this.emit("tool_start", {
            sessionId: worker.id,
            id: tc.id,
            name: tc.name,
            input: beforeTool.input,
            target,
          });
          const toolStarted = Date.now();
          let rawRes: ToolResult;
          try {
            rawRes = await tool.execute(beforeTool.input, {
              cwd: this.cwd,
              sessionId: worker.id,
              agentName: agent.name,
              signal: worker.abortController.signal,
              onProgress: (chunk) => {
                this.emit("tool_progress", { sessionId: worker.id, id: tc.id, chunk });
              },
              recordSnapshot: () => {},
              getTodos: () => worker.store.getTodos(),
              setTodos: (todos) => {
                worker.store.setTodos(todos);
                this.emit("todos_updated", { sessionId: worker.id, todos });
              },
              readMcpResource: (s, u) => this.mcp.readResource(s, u),
              runBrowserAction: this.browserHandler
                ? (cmd) => this.browserHandler!(cmd, worker.abortController.signal)
                : undefined,
            });
          } catch (err) {
            rawRes = {
              output: `Tool "${tc.name}" threw an error: ${err instanceof Error ? err.message : String(err)}`,
              isError: true,
            };
          }
          const afterTool = await this.extensions.runHook("tool:after", {
            toolName: tc.name,
            input: beforeTool.input,
            result: rawRes,
          });
          this.emit("tool_end", {
            sessionId: worker.id,
            id: tc.id,
            name: tc.name,
            input: beforeTool.input,
            target,
            result: afterTool.result,
            durationMs: Date.now() - toolStarted,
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

        if (results.length > 0) {
          const toolMsg: Message = {
            id: generateId("sub_t"),
            role: "tool",
            content: results,
            timestamp: Date.now(),
          };
          messages.push(toolMsg);
          worker.store.addMessage(toolMsg);
          this.emit("message_complete", { sessionId: worker.id, message: toolMsg });
          this.emitSessionsUpdated();
        }
      }

      if (status === "aborted" && !finalOutput) {
        finalOutput = "(Subagent was aborted by user)";
      }
      return finalOutput || "(Subagent returned no output)";
    } catch (err) {
      status = worker.abortController.signal.aborted ? "aborted" : "error";
      const errMsg = `Subagent failed: ${err instanceof Error ? err.message : String(err)}`;
      finalOutput = errMsg;
      const errAssistantMsg: Message = {
        id: generateId("sub_err"),
        role: "assistant",
        content: [{ type: "text", text: errMsg }],
        timestamp: Date.now(),
        model: modelSpec,
      };
      worker.store.addMessage(errAssistantMsg);
      this.emit("message_complete", { sessionId: worker.id, message: errAssistantMsg });
      return errMsg;
    } finally {
      this.activeWorkers.delete(worker.id);
      this.runningSessionIds.delete(worker.id);
      this.permissionWaitingSessionIds.delete(worker.id);
      this.emit("turn_end", {
        sessionId: worker.id,
        aborted: status === "aborted",
      });
      this.emitSessionsUpdated();

      if (notifyParentOnFinish && !this.shuttingDown) {
        const list = this.completedReportsByParent.get(worker.parentSessionId) ?? [];
        list.push({
          subSessionId: worker.id,
          agentName: worker.agentName,
          title: worker.title,
          summary: (finalOutput || "(No output)").slice(0, 12_000),
          status,
        });
        this.completedReportsByParent.set(worker.parentSessionId, list);

        // Auto-wake parent once ALL active subagents for this parent have finished
        const hasRemainingForParent = Array.from(this.activeWorkers.values()).some(
          (w) => w.parentSessionId === worker.parentSessionId
        );
        if (!hasRemainingForParent) {
          const batch = this.completedReportsByParent.get(worker.parentSessionId) ?? [];
          this.completedReportsByParent.delete(worker.parentSessionId);
          if (batch.length > 0) {
            this.scheduleParentSynthesis(worker.parentSessionId, batch);
          }
        }
      }
    }
  }

  private scheduleParentSynthesis(parentSessionId: string, reports: CompletedWorkerReport[]): void {
    if (this.shuttingDown || reports.length === 0) return;
    if (this.isRunning) {
      const existing = this.queuedParentWakeups.get(parentSessionId) ?? [];
      this.queuedParentWakeups.set(parentSessionId, [...existing, ...reports]);
      return;
    }

    const reportBlocks = reports
      .map(
        (r, i) =>
          `### Worker #${i + 1}: ${r.title} (@${r.agentName}, status: ${r.status}, sessionId: ${r.subSessionId})\n${r.summary}`
      )
      .join("\n\n---\n\n");

    const synthesisPrompt = [
      `All ${reports.length} independent subagent worker${reports.length === 1 ? "" : "s"} have finished and reported their summaries:`,
      "",
      reportBlocks,
      "",
      `Synthesize these verified findings clearly and concisely to answer the user's request.`,
    ].join("\n");

    const parentStore =
      this.session.id === parentSessionId
        ? this.session
        : new SessionStore(this.cwd, parentSessionId);

    void this.runTurn(synthesisPrompt, [], parentStore).catch((err) => {
      this.emit("error", {
        sessionId: parentSessionId,
        message: err instanceof Error ? err.message : String(err),
      });
      this.emit("turn_end", { sessionId: parentSessionId, aborted: false });
    });
  }

  private drainQueuedParentWakeups(): void {
    if (this.shuttingDown || this.isRunning || this.queuedParentWakeups.size === 0) return;
    const nextEntry = this.queuedParentWakeups.entries().next().value as
      | [string, CompletedWorkerReport[]]
      | undefined;
    if (!nextEntry) return;
    const [parentSessionId, reports] = nextEntry;
    this.queuedParentWakeups.delete(parentSessionId);
    queueMicrotask(() => {
      this.scheduleParentSynthesis(parentSessionId, reports);
    });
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
