export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface TextPart {
  type: "text";
  text: string;
}

export interface ThinkingPart {
  type: "thinking";
  thinking: string;
  signature?: string;
}

export interface ToolUsePart {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  thoughtSignature?: string;
}

export interface ToolResultPart {
  type: "tool_result";
  toolUseId: string;
  toolName: string;
  content: string;
  isError?: boolean;
  diff?: string;
  metadata?: Record<string, unknown>;
}

export interface ImagePart {
  type: "image";
  mediaType: string;
  data: string; // base64
}

export type ContentPart =
  | TextPart
  | ThinkingPart
  | ToolUsePart
  | ToolResultPart
  | ImagePart;

export interface Message {
  id: string;
  role: MessageRole;
  content: ContentPart[];
  timestamp: number;
  model?: string;
  provider?: string;
  usage?: TokenUsage;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
}

export type ProviderApiKind =
  | "anthropic"
  | "openai-compatible"
  | "gemini"
  | "custom";

export interface ProviderConfig {
  id: string;
  name?: string;
  api: ProviderApiKind;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  defaultModel?: string;
  timeoutMs?: number;
  extraBody?: Record<string, unknown>;
  models?: Record<string, Partial<ModelInfo>>;
  enabled?: boolean;
}

export type ModelPricingTier = "free" | "local" | "paid";

export interface ModelInfo {
  id: string;
  provider: string;
  name?: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsTools: boolean;
  supportsThinking?: boolean;
  supportsVision?: boolean;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  /** Live-known pricing tier (`local` for local servers, `free` for $0 cloud models, `paid` when positive pricing or paid-tier lock is observed). */
  pricingTier?: ModelPricingTier;
  /** True when this model returned a hard billing/tier block (e.g., Free Tier limit: 0) for the active credential. */
  tierLocked?: boolean;
  /** Short user-facing explanation of why the model is locked. */
  tierLockReason?: string;
  /** Provider console / billing URL for obtaining or upgrading an API key. */
  upgradeUrl?: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export type EffortLevel = "off" | "low" | "medium" | "high";

export interface ModelCallParams {
  model: string;
  provider: string;
  systemPrompt: string;
  messages: Message[];
  tools: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
  thinkingBudget?: number;
  effort?: EffortLevel;
  headers?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface TurnLatencyMetrics {
  model: string;
  effort: EffortLevel;
  preflightMs: number;
  httpHeadersMs?: number;
  ttftMs?: number;
  firstTextMs?: number;
  thinkingMs: number;
  streamMs: number;
  toolMs: number;
  totalMs: number;
  steps: number;
  outputTokens: number;
  tokensPerSec: number;
  timestamp: number;
}

export interface LatencySummary {
  count: number;
  last?: TurnLatencyMetrics;
  avgTtftMs: number;
  p50TtftMs: number;
  p95TtftMs: number;
  avgHttpHeadersMs: number;
  avgPreflightMs: number;
  avgTotalMs: number;
  p95TotalMs: number;
  recent: TurnLatencyMetrics[];
}

export type StreamEvent =
  | { type: "http_connected"; httpHeadersMs: number }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; thinking: string; signature?: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_delta"; id: string; argsDelta: string }
  | {
      type: "tool_call_end";
      id: string;
      name: string;
      input: Record<string, unknown>;
      thoughtSignature?: string;
    }
  | { type: "usage"; usage: TokenUsage }
  | { type: "done"; stopReason?: string }
  | { type: "error"; error: Error; retryable?: boolean; statusCode?: number };

export interface ModelProvider {
  readonly id: string;
  readonly name: string;
  readonly api: ProviderApiKind;
  stream(params: ModelCallParams, config: ProviderConfig): AsyncGenerator<StreamEvent>;
  listModels?(config: ProviderConfig): Promise<ModelInfo[]>;
}

export type PermissionAction = "allow" | "ask" | "deny";

export interface PermissionRule {
  tool: string; // tool name or glob (e.g. "bash", "edit", "mcp:*", "mcp:github:*", "*")
  pattern?: string; // target pattern (file glob, command glob, URL glob)
  action: PermissionAction;
  reason?: string;
}

export interface PermissionRequest {
  tool: string;
  target: string;
  input: Record<string, unknown>;
  description: string;
  matchedRule?: PermissionRule;
  /** Owning session ID (parent or independent subagent worker session). */
  sessionId?: string;
  /** Agent name requesting permission. */
  agentName?: string;
}

export interface PermissionDecision {
  allowed: boolean;
  scope?: "once" | "session" | "always" | "pattern";
  pattern?: string;
  feedback?: string;
}

export interface FileSnapshot {
  path: string;
  existed: boolean;
  content: string | null;
}

export interface TodoItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
  priority?: "low" | "medium" | "high";
}

export interface BrowserConsoleEntry {
  level: "log" | "warn" | "error" | "network";
  message: string;
  source?: string;
  timestamp?: number;
}

export interface BrowserTabSummary {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserCommandPayload {
  action:
    | "open"
    | "snapshot"
    | "click"
    | "type"
    | "scroll"
    | "wait"
    | "screenshot"
    | "back"
    | "forward"
    | "reload"
    | "get_url"
    | "console_logs"
    | "new_tab"
    | "switch_tab"
    | "close_tab"
    | "list_tabs";
  url?: string;
  ref?: string;
  selector?: string;
  text?: string;
  submit?: boolean;
  direction?: "up" | "down" | "top" | "bottom";
  amount?: number;
  ms?: number;
  tabId?: string;
  level?: "all" | "error" | "warn" | "log";
  clear?: boolean;
}

export interface BrowserCommandResult {
  ok: boolean;
  url?: string;
  title?: string;
  text?: string;
  elements?: Array<{
    ref: string;
    tag: string;
    role?: string;
    text?: string;
    href?: string;
    inputType?: string;
    placeholder?: string;
    value?: string;
  }>;
  screenshotPath?: string;
  screenshotBase64?: string;
  screenshotMediaType?: string;
  consoleLogs?: BrowserConsoleEntry[];
  tabs?: BrowserTabSummary[];
  activeTabId?: string;
  note?: string;
  error?: string;
}

export interface ToolContext {
  cwd: string;
  sessionId: string;
  agentName: string;
  signal: AbortSignal;
  onProgress?: (chunk: string) => void;
  recordSnapshot: (snapshot: FileSnapshot) => void;
  getTodos: () => TodoItem[];
  setTodos: (todos: TodoItem[]) => void;
  runSubagent?: (opts: {
    prompt: string;
    agent?: string;
    model?: string;
    maxTurns?: number;
    background?: boolean;
  }) => Promise<string>;
  readMcpResource?: (server: string, uri: string) => Promise<string>;
  searchSessionRecall?: (query: string, topK?: number) => Promise<string>;
  searchDeferredTools?: (query: string) => Promise<string>;
  loadSkill?: (name: string) => Promise<string>;
  runBrowserAction?: (cmd: BrowserCommandPayload) => Promise<BrowserCommandResult>;
}

export interface ToolResult {
  output: string;
  isError?: boolean;
  diff?: string;
  metadata?: Record<string, unknown>;
  images?: ImagePart[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema object
  category?: "read" | "write" | "exec" | "network" | "mcp" | "agent" | "extension";
  readOnly?: boolean;
  getTarget?: (input: Record<string, unknown>) => string;
  execute: (
    input: Record<string, unknown>,
    ctx: ToolContext
  ) => Promise<ToolResult>;
}

export interface McpServerConfig {
  transport?: "stdio" | "http" | "sse" | "auto";
  // stdio
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  // http / sse
  url?: string;
  headers?: Record<string, string>;
  // common
  enabled?: boolean;
  timeoutMs?: number;
  autoApprove?: string[]; // tool names auto-approved for this server
  disabledTools?: string[]; // short or qualified tool names disabled for this server
}

export interface McpToolInfo {
  server: string;
  name: string;
  qualifiedName: string; // mcp__<server>__<name>
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpResourceInfo {
  server: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptInfo {
  server: string;
  name: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
}

export interface McpServerState {
  name: string;
  config: McpServerConfig;
  source?: "global" | "project" | "config";
  status: "disconnected" | "connecting" | "connected" | "error";
  error?: string;
  tools: McpToolInfo[];
  resources: McpResourceInfo[];
  prompts: McpPromptInfo[];
  connectedAt?: number;
}

export interface McpServerTestOutcome {
  name: string;
  ok: boolean;
  durationMs: number;
  error?: string;
  tools: Array<{
    name: string;
    description: string;
    parametersSummary: string;
  }>;
  resourcesCount: number;
  promptsCount: number;
}

export type ExecutionMode = "build" | "plan" | "explore";

export interface ModeProfile {
  name: ExecutionMode;
  badge: string;
  color: string;
  description: string;
  readOnly: boolean;
  promptOverlay?: string;
  deniedTools?: string[];
  permissions?: PermissionRule[];
}

export interface AgentProfile {
  name: string;
  description: string;
  systemPrompt: string;
  model?: string; // optional override e.g. "anthropic/claude-sonnet-4-5"
  effort?: EffortLevel;
  temperature?: number;
  maxTokens?: number;
  thinkingBudget?: number;
  allowedTools?: string[]; // glob or exact tool names
  deniedTools?: string[];
  allowedMcpServers?: string[]; // undefined = all servers; [] = none; [...] = selected servers
  permissions?: PermissionRule[];
  color?: string;
  badge?: string;
  readOnly?: boolean;
  enabled?: boolean;
  source?: "builtin" | "global" | "project" | "config" | "extension";
  filePath?: string;
}

export interface SessionNode {
  id: string;
  parentId: string | null;
  timestamp: number;
  type: "message" | "compaction" | "checkpoint" | "metadata" | "branch_label" | "model_change";
  message?: Message;
  summary?: string;
  compactedUpToId?: string;
  snapshots?: FileSnapshot[];
  label?: string;
  model?: string;
  previousModel?: string;
  metadata?: Record<string, unknown>;
}

export interface SessionSummary {
  id: string;
  title: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  headId: string | null;
  model?: string;
  originalModel?: string;
  agent?: string;
  parentSessionId?: string;
  isSubagent?: boolean;
  isRunning?: boolean;
  needsPermission?: boolean;
  filePath: string;
}

export type ProviderAuthMethod =
  | "oauth_pkce"
  | "oauth_device"
  | "api_key"
  | "env"
  | "local"
  | "none";

export interface ProviderAuthStatus {
  providerId: string;
  name: string;
  api: ProviderApiKind;
  baseUrl?: string;
  defaultModel?: string;
  apiKeyEnv?: string;
  isLocal: boolean;
  isBuiltin: boolean;
  enabled: boolean;
  connected: boolean;
  authMethod: ProviderAuthMethod;
  supportedAuth: "oauth_pkce" | "oauth_device" | "api_key" | "local";
  consoleUrl?: string;
  maskedKey?: string;
  accountLabel?: string;
  expiresAt?: number;
  oauthClientIdConfigured?: boolean;
}

export interface SkillProfile {
  name: string;
  slug: string;
  description: string;
  instructions: string;
  tags: string[];
  version?: string;
  source: "global" | "project";
  filePath: string;
  enabled: boolean;
}

export interface SlashCommandContext {
  args: string;
  cwd: string;
  sessionId: string;
  agent: string;
  model: string;
  notify: (message: string, level?: "info" | "warn" | "error") => void;
  sendPrompt: (prompt: string) => Promise<void>;
  setModel: (modelSpec: string) => void;
  setAgent: (agentName: string) => void;
}

export interface SlashCommandDefinition {
  name: string;
  description: string;
  usage?: string;
  execute: (ctx: SlashCommandContext) => Promise<string | void> | string | void;
}

export interface HookEventMap {
  "session:start": { sessionId: string; cwd: string };
  "session:end": { sessionId: string };
  "turn:start": { prompt: string; agent: string; model: string };
  "turn:end": {
    assistantMessage?: Message;
    usage?: TokenUsage;
    aborted?: boolean;
  };
  "context:transform": {
    systemPrompt: string;
    messages: Message[];
    agent: AgentProfile;
  };
  "model:before": {
    params: ModelCallParams;
  };
  "model:after": {
    message: Message;
    usage?: TokenUsage;
  };
  "tool:before": {
    toolName: string;
    input: Record<string, unknown>;
    block?: boolean;
    blockReason?: string;
    autoApprove?: boolean;
  };
  "tool:after": {
    toolName: string;
    input: Record<string, unknown>;
    result: ToolResult;
  };
  "permission:check": {
    request: PermissionRequest;
    decision?: PermissionDecision;
  };
}

export type HookEventName = keyof HookEventMap;
export type HookHandler<K extends HookEventName> = (
  payload: HookEventMap[K]
) => Promise<void | Partial<HookEventMap[K]>> | void | Partial<HookEventMap[K]>;

export interface ExtensionAPI {
  readonly cwd: string;
  readonly config: AnvilConfig;
  registerTool(tool: ToolDefinition): void;
  registerCommand(command: SlashCommandDefinition): void;
  registerProvider(provider: ModelProvider): void;
  registerAgent(agent: AgentProfile): void;
  on<K extends HookEventName>(event: K, handler: HookHandler<K>): void;
  log(message: string, level?: "info" | "warn" | "error"): void;
}

export type ExtensionFactory = (api: ExtensionAPI) => Promise<void> | void;

export type ModelRole = "default" | "plan" | "smol" | "slow";

export interface AnvilConfig {
  defaultModel: string;
  defaultAgent: string;
  roles: Partial<Record<ModelRole, string>>;
  fallbacks: string[];
  aliases: Record<string, string>;
  temperature?: number;
  maxTokens?: number;
  thinkingBudget?: number;
  maxTurns: number;
  autoCompactThreshold: number; // 0..1 ratio of context window
  deferMcpTools: "auto" | "always" | "never";
  deferToolsThreshold: number;
  useNativePty: boolean;
  yolo: boolean;
  showThinking: boolean;
  /** Run an independent Generate -> Audit check on final answers after tool calls. */
  verifyToolResponses?: boolean;
  providers: Record<string, ProviderConfig>;
  mcpServers: Record<string, McpServerConfig>;
  permissions: PermissionRule[];
  extensions: string[];
  disabledExtensions?: string[];
  agents: Record<string, Partial<AgentProfile>>;
  skills?: Record<string, { enabled?: boolean }>;
  instructions: string[]; // extra system instruction files/strings
}
