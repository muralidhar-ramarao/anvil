import { formatMcpParametersSummary } from "../../mcp/config-store.js";
import type { AgentProfile, McpServerState } from "../../types.js";
import type { AnvilRuntime } from "../runtime.js";

export interface SnapshotOptions {
  includeMessages?: boolean;
  includeSessions?: boolean;
  sessionLimit?: number;
}

export interface RpcHandlerContext {
  runtime: AnvilRuntime;
  sendOk: (id: string | number | null, result: unknown) => void;
  emitEvent: (event: string, data: unknown) => void;
  buildSnapshot: (options?: SnapshotOptions) => Record<string, unknown>;
  resolveSettingsScope: (requested?: unknown) => "global" | "project";
}

export function serializeAgentDetail(a: AgentProfile): Record<string, unknown> {
  return {
    name: a.name,
    badge: a.badge ?? a.name.toUpperCase(),
    color: a.color ?? "cyan",
    description: a.description,
    systemPrompt: a.systemPrompt,
    model: a.model ?? null,
    effort: a.effort ?? null,
    readOnly: Boolean(a.readOnly),
    enabled: a.name === "default" ? true : a.enabled !== false,
    source: a.source ?? "builtin",
    allowedTools: a.allowedTools ?? [],
    deniedTools: a.deniedTools ?? [],
    allowedMcpServers: Array.isArray(a.allowedMcpServers) ? a.allowedMcpServers : null,
    permissions: a.permissions ?? [],
  };
}

export function serializeMcpServer(s: McpServerState): Record<string, unknown> {
  const disabledSet = new Set(s.config.disabledTools ?? []);
  const cleanConfig = { ...s.config };
  const configJson = JSON.stringify({ mcpServers: { [s.name]: cleanConfig } }, null, 2);
  return {
    name: s.name,
    status: s.status,
    error: s.error ?? null,
    source: s.source ?? "global",
    enabled: s.config.enabled !== false,
    disabledTools: s.config.disabledTools ?? [],
    configJson,
    tools: s.tools.map((t) => ({
      name: t.name,
      qualifiedName: t.qualifiedName,
      description: t.description,
      parametersSummary: formatMcpParametersSummary(t.inputSchema),
      enabled: !disabledSet.has(t.name) && !disabledSet.has(t.qualifiedName),
    })),
    resources: s.resources,
    prompts: s.prompts,
  };
}
