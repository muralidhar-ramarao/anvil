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

export type StreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; thinking: string; signature?: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_delta"; id: string; argsDelta: string }
  | {
      type: "tool_call_end";
      id: string;
      name: string;
      input: Record<string, unknown>;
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
}

export interface PermissionDecision {
  allowed: boolean;
  scope?: "once" | "session" | "pattern";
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
  }) => Promise<string>;
  readMcpResource?: (server: string, uri: string) => Promise<string>;
  searchSessionRecall?: (query: string, topK?: number) => Promise<string>;
  searchDeferredTools?: (query: string) => Promise<string>;
}

export interface ToolResult {
  output: string;
  isError?: boolean;
  diff?: string;
  metadata?: Record<string, unknown>;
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
  type: "message" | "compaction" | "checkpoint" | "metadata" | "branch_label";
  message?: Message;
  summary?: string;
  compactedUpToId?: string;
  snapshots?: FileSnapshot[];
  label?: string;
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
  agent?: string;
  filePath: string;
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
  providers: Record<string, ProviderConfig>;
  mcpServers: Record<string, McpServerConfig>;
  permissions: PermissionRule[];
  extensions: string[];
  agents: Record<string, Partial<AgentProfile>>;
  instructions: string[]; // extra system instruction files/strings
}
