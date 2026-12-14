import { z } from "zod";

/**
 * Single source of truth for the Anvil NDJSON stdio RPC wire protocol (`anvil rpc`).
 *
 * Versioning policy:
 *  - Additive fields & new optional methods/capabilities stay within the same `RPC_PROTOCOL_VERSION`.
 *  - Breaking field removals or incompatible payload changes bump `RPC_PROTOCOL_VERSION`.
 */
export const RPC_PROTOCOL_VERSION = 1 as const;

export const RPC_CAPABILITIES = [
  "modes",
  "effort",
  "agents_crud",
  "mcp_crud",
  "mcp_test",
  "sessions_crud",
  "attachments",
  "heartbeat",
  "lightweight_state",
] as const;

export type RpcCapability = (typeof RPC_CAPABILITIES)[number];

export const RpcErrorCodeSchema = z.enum([
  "INVALID_JSON",
  "INVALID_PARAMS",
  "UNKNOWN_METHOD",
  "BUSY",
  "NOT_FOUND",
  "WORKSPACE_UNTRUSTED",
  "INTERNAL_ERROR",
]);

export type RpcErrorCode = z.infer<typeof RpcErrorCodeSchema>;

export class RpcError extends Error {
  readonly code: RpcErrorCode;
  readonly details?: unknown;

  constructor(code: RpcErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.details = details;
  }
}

export const RPC_EVENT_NAMES = [
  "ready",
  "log",
  "error",
  "turn_start",
  "text_delta",
  "thinking_delta",
  "stream_metrics",
  "fallback",
  "tool_start",
  "tool_progress",
  "tool_end",
  "message_complete",
  "turn_end",
  "todos_updated",
  "state_changed",
  "mcp_updated",
  "permission_request",
] as const;

export type RpcEventName = (typeof RPC_EVENT_NAMES)[number];

// --- Request Envelope ---

export const RpcRequestEnvelopeSchema = z.object({
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1, "RPC method must be a non-empty string"),
  params: z.record(z.string(), z.unknown()).optional(),
});

// --- Shared Param Sub-Schemas ---

const ScopeSchema = z.enum(["global", "project"]);
const EffortSchema = z.enum(["off", "low", "medium", "high"]);
const ModeSchema = z.enum(["build", "plan", "explore"]);

const PermissionRuleSchema = z.object({
  tool: z.string().min(1),
  pattern: z.string().optional(),
  action: z.enum(["allow", "ask", "deny"]),
});

const ImageAttachmentSchema = z.object({
  kind: z.literal("image"),
  name: z.string().max(200).optional(),
  mediaType: z.string().optional(),
  data: z.string(),
});

const TextAttachmentSchema = z.object({
  kind: z.literal("text"),
  name: z.string().max(200).optional(),
  text: z.string(),
});

const UnknownAttachmentSchema = z
  .object({
    kind: z.string(),
  })
  .passthrough();

const AgentProfileInputSchema = z
  .object({
    name: z.string().trim().min(1, "Agent name is required"),
    badge: z.string().optional(),
    color: z.string().optional(),
    description: z.string().optional(),
    systemPrompt: z.string().optional(),
    model: z.string().nullable().optional(),
    effort: EffortSchema.nullable().optional(),
    readOnly: z.boolean().optional(),
    enabled: z.boolean().optional(),
    allowedTools: z.array(z.string()).optional(),
    deniedTools: z.array(z.string()).optional(),
    allowedMcpServers: z.array(z.string()).nullable().optional(),
    permissions: z.array(PermissionRuleSchema).optional(),
  })
  .passthrough();

// --- Per-Method Parameter Schemas ---

export const RPC_PARAM_SCHEMAS = {
  ping: z.object({}).passthrough(),
  init: z.object({
    includeMessages: z.boolean().optional(),
    includeSessions: z.boolean().optional(),
  }),
  snapshot: z.object({
    includeMessages: z.boolean().optional(),
    includeSessions: z.boolean().optional(),
  }),
  get_state: z.object({
    includeSessions: z.boolean().optional(),
  }),
  get_messages: z.object({}),
  get_sessions: z.object({
    limit: z.number().int().min(1).max(200).optional(),
  }),
  prompt: z.object({
    text: z.string().optional().default(""),
    attachments: z
      .array(z.union([ImageAttachmentSchema, TextAttachmentSchema, UnknownAttachmentSchema]))
      .optional()
      .default([]),
  }),
  command: z.object({
    input: z.string().trim().min(1, "Command input is required"),
  }),
  permission_response: z.object({
    requestId: z.string().min(1, "requestId is required"),
    decision: z
      .object({
        allowed: z.boolean(),
        scope: z.enum(["once", "session", "pattern"]).optional(),
        pattern: z.string().optional(),
        feedback: z.string().optional(),
      })
      .optional(),
  }),
  set_model: z.object({
    model: z.string().trim().min(1, "model is required"),
  }),
  set_effort: z.object({
    effort: EffortSchema,
  }),
  set_mode: z.object({
    mode: ModeSchema,
  }),
  set_agent: z.object({
    agent: z.string().trim().min(1, "agent is required"),
  }),
  save_agent: z.object({
    profile: AgentProfileInputSchema,
    scope: ScopeSchema.optional().default("global"),
  }),
  delete_agent: z.object({
    name: z.string().trim().min(1, "Agent name is required"),
  }),
  set_agent_enabled: z.object({
    name: z.string().trim().min(1, "Agent name is required"),
    enabled: z.boolean(),
    scope: ScopeSchema.optional(),
  }),
  parse_mcp_json: z.object({
    json: z.string().min(1, "MCP JSON input is required"),
    name: z.string().optional(),
  }),
  test_mcp: z
    .object({
      json: z.string().optional(),
      name: z.string().optional(),
      server: z.string().optional(),
    })
    .refine((v) => Boolean(v.json?.trim() || v.server?.trim()), {
      message: "Either json or server is required for test_mcp",
    }),
  save_mcp: z.object({
    json: z.string().min(1, "MCP JSON input is required"),
    name: z.string().optional(),
    scope: ScopeSchema.optional().default("global"),
    trustWorkspace: z.boolean().optional().default(false),
  }),
  delete_mcp: z.object({
    server: z.string().trim().min(1, "server name is required"),
    scope: ScopeSchema.optional(),
  }),
  set_mcp_enabled: z.object({
    server: z.string().trim().min(1, "server name is required"),
    enabled: z.boolean(),
    scope: ScopeSchema.optional(),
  }),
  set_mcp_tool_enabled: z.object({
    server: z.string().trim().min(1, "server name is required"),
    tool: z.string().trim().min(1, "tool name is required"),
    enabled: z.boolean(),
    scope: ScopeSchema.optional(),
  }),
  set_yolo: z.object({
    enabled: z.boolean(),
  }),
  abort: z.object({}).passthrough(),
  switch_session: z.object({
    sessionId: z.string().min(1).optional(),
  }),
  delete_session: z.object({
    sessionId: z.string().trim().min(1, "sessionId is required"),
  }),
  list_models: z.object({
    live: z.boolean().optional().default(true),
  }),
  reload_mcp: z.object({
    server: z.string().min(1).optional(),
  }),
  toggle_mcp: z.object({
    server: z.string().trim().min(1, "server name is required"),
    enabled: z.boolean().optional(),
    scope: ScopeSchema.optional(),
  }),
  get_context: z.object({}).passthrough(),
  shutdown: z.object({}).passthrough(),
} as const;

export type RpcMethod = keyof typeof RPC_PARAM_SCHEMAS;

export function isKnownRpcMethod(method: string): method is RpcMethod {
  return Object.prototype.hasOwnProperty.call(RPC_PARAM_SCHEMAS, method);
}

export function validateRpcParams<M extends RpcMethod>(
  method: M,
  rawParams: unknown
): z.infer<(typeof RPC_PARAM_SCHEMAS)[M]> {
  const schema = RPC_PARAM_SCHEMAS[method];
  const parsed = schema.safeParse(rawParams ?? {});
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((i) => `${i.path.length > 0 ? `${i.path.join(".")}: ` : ""}${i.message}`)
      .join("; ");
    throw new RpcError("INVALID_PARAMS", `Invalid params for "${method}": ${summary}`, parsed.error.issues);
  }
  return parsed.data as z.infer<(typeof RPC_PARAM_SCHEMAS)[M]>;
}

// --- Response & Event Wire Schemas (for Contract Validation & Testing) ---

export const RpcResponseOkSchema = z.object({
  type: z.literal("response"),
  protocolVersion: z.number().int(),
  id: z.union([z.string(), z.number(), z.null()]),
  ok: z.literal(true),
  result: z.unknown(),
});

export const RpcResponseErrorSchema = z.object({
  type: z.literal("response"),
  protocolVersion: z.number().int(),
  id: z.union([z.string(), z.number(), z.null()]),
  ok: z.literal(false),
  error: z.string(),
  errorCode: RpcErrorCodeSchema,
  errorDetails: z.unknown().optional(),
});

export const RpcResponseEnvelopeSchema = z.union([RpcResponseOkSchema, RpcResponseErrorSchema]);

export const RpcEventEnvelopeSchema = z.object({
  type: z.literal("event"),
  protocolVersion: z.number().int(),
  event: z.string().min(1),
  timestamp: z.number(),
  data: z.unknown(),
});

export const RpcStateSnapshotSchema = z.object({
  protocolVersion: z.number().int(),
  capabilities: z.array(z.string()),
  version: z.string(),
  cwd: z.string(),
  workspaceTrusted: z.boolean(),
  gitBranch: z.string().nullable().optional(),
  sessionId: z.string(),
  mode: ModeSchema,
  modes: z.array(
    z.object({
      name: ModeSchema,
      badge: z.string(),
      description: z.string(),
      readOnly: z.boolean(),
    })
  ),
  model: z.string(),
  effort: EffortSchema,
  agent: z.object({ name: z.string() }).passthrough(),
  agents: z.array(
    z.object({
      name: z.string(),
      badge: z.string(),
      description: z.string(),
      readOnly: z.boolean(),
    })
  ),
  agentsDetailed: z.array(z.record(z.string(), z.unknown())),
  builtinTools: z.array(z.string()),
  yolo: z.boolean(),
  native: z.record(z.string(), z.unknown()),
  mcpServers: z.array(z.record(z.string(), z.unknown())),
  todos: z.array(z.record(z.string(), z.unknown())),
  usage: z.record(z.string(), z.unknown()),
  context: z.record(z.string(), z.unknown()),
  sessions: z.array(z.record(z.string(), z.unknown())).optional(),
  messages: z.array(z.record(z.string(), z.unknown())).optional(),
});
