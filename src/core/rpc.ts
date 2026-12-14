import readline from "node:readline";
import { updateSettingsFile } from "../config/settings-store.js";
import {
  deleteMcpServerFromFile,
  formatMcpParametersSummary,
  parseMcpJsonInput,
  saveMcpServersToFile,
} from "../mcp/config-store.js";
import { SessionStore } from "../session/store.js";
import type {
  AgentProfile,
  ContentPart,
  EffortLevel,
  ExecutionMode,
  McpServerState,
  PermissionDecision,
  PermissionRequest,
} from "../types.js";
import { executeSlashCommand } from "./commands.js";
import {
  isKnownRpcMethod,
  RPC_CAPABILITIES,
  RPC_PROTOCOL_VERSION,
  RpcError,
  RpcRequestEnvelopeSchema,
  validateRpcParams,
  type RpcErrorCode,
  type RpcMethod,
} from "./rpc-protocol.js";
import type { AnvilRuntime } from "./runtime.js";

const BUILTIN_TOOL_LIST = [
  "read",
  "hash_edit",
  "edit",
  "write",
  "bash",
  "glob",
  "grep",
  "ls",
  "webfetch",
  "subagent",
  "todo_read",
  "todo_write",
];

function serializeAgentDetail(a: AgentProfile): Record<string, unknown> {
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

function serializeMcpServer(s: McpServerState): Record<string, unknown> {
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

/**
 * Bidirectional NDJSON JSON-RPC server over stdio (Protocol v1).
 * Powers the native macOS SwiftUI app (`apps/AnvilMac`) and any external GUI/editor frontend.
 */
export async function startRpcServer(runtime: AnvilRuntime): Promise<void> {
  // Capture raw stdout writer and redirect console.log/info/debug to stderr so
  // extensions or third-party dependencies cannot corrupt the NDJSON wire stream.
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  const origConsoleLog = console.log;
  const origConsoleInfo = console.info;
  const origConsoleDebug = console.debug;
  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);
  console.debug = (...args: unknown[]) => console.error(...args);

  let shuttingDown = false;
  let turnInFlight = false;

  const send = (payload: Record<string, unknown>) => {
    try {
      rawStdoutWrite(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore EPIPE when client has already closed stdout
    }
  };

  const emitEvent = (event: string, data: unknown) => {
    send({
      type: "event",
      protocolVersion: RPC_PROTOCOL_VERSION,
      event,
      timestamp: Date.now(),
      data,
    });
  };

  const sendOk = (id: string | number | null, result: unknown) => {
    send({
      type: "response",
      protocolVersion: RPC_PROTOCOL_VERSION,
      id,
      ok: true,
      result,
    });
  };

  const sendError = (
    id: string | number | null,
    code: RpcErrorCode,
    message: string,
    details?: unknown
  ) => {
    const frame: Record<string, unknown> = {
      type: "response",
      protocolVersion: RPC_PROTOCOL_VERSION,
      id,
      ok: false,
      error: message,
      errorCode: code,
    };
    if (details !== undefined) {
      frame.errorDetails = details;
    }
    send(frame);
  };

  const pendingPerms = new Map<string, (decision: PermissionDecision) => void>();
  let permCounter = 1;

  const resolvePendingPermissions = (feedback: string) => {
    for (const resolve of pendingPerms.values()) {
      resolve({ allowed: false, feedback });
    }
    pendingPerms.clear();
  };

  runtime.setPrompter(
    (request: PermissionRequest) =>
      new Promise<PermissionDecision>((resolve) => {
        const requestId = `perm_${permCounter++}_${Date.now()}`;
        pendingPerms.set(requestId, resolve);
        emitEvent("permission_request", {
          requestId,
          tool: request.tool,
          target: request.target,
          description: request.description,
          input: request.input,
        });
      })
  );

  // Forward all live runtime events to GUI client
  const forward = (eventName: string) => {
    runtime.on(eventName, (data: unknown) => emitEvent(eventName, data));
  };
  forward("log");
  forward("turn_start");
  forward("text_delta");
  forward("thinking_delta");
  forward("stream_metrics");
  forward("fallback");
  forward("tool_start");
  forward("tool_progress");
  forward("tool_end");
  forward("message_complete");
  forward("turn_end");
  forward("todos_updated");
  forward("state_changed");

  runtime.on("mcp_updated", (data: { servers: McpServerState[] }) => {
    emitEvent("mcp_updated", {
      servers: (data.servers ?? []).map(serializeMcpServer),
    });
  });

  const buildSnapshot = (options?: {
    includeMessages?: boolean;
    includeSessions?: boolean;
    sessionLimit?: number;
  }) => {
    const includeMessages = options?.includeMessages ?? false;
    const includeSessions = options?.includeSessions ?? false;
    const snap: Record<string, unknown> = {
      protocolVersion: RPC_PROTOCOL_VERSION,
      capabilities: [...RPC_CAPABILITIES],
      version: "0.4.0",
      cwd: runtime.cwd,
      workspaceTrusted: runtime.workspaceTrusted,
      gitBranch: runtime.getGitBranch(),
      sessionId: runtime.session.id,
      mode: runtime.getActiveMode(),
      modes: runtime.agents.listModes().map((m) => ({
        name: m.name,
        badge: m.badge,
        description: m.description,
        readOnly: m.readOnly,
      })),
      model: runtime.getActiveModel(),
      effort: runtime.getEffort(),
      agent: runtime.getActiveAgentRaw(),
      agents: runtime.agents.list().map((a) => ({
        name: a.name,
        badge: a.badge ?? a.name.toUpperCase(),
        description: a.description,
        readOnly: Boolean(a.readOnly),
      })),
      agentsDetailed: runtime.agents.listAll().map(serializeAgentDetail),
      builtinTools: BUILTIN_TOOL_LIST,
      yolo: runtime.permissions.isYolo(),
      native: runtime.native.getStatus(),
      mcpServers: runtime.mcp.getServerStates().map(serializeMcpServer),
      todos: runtime.session.getTodos(),
      usage: runtime.session.getTotalUsage(),
      context: runtime.getContextBreakdown(),
    };
    if (includeSessions) {
      snap.sessions = SessionStore.listSessions(runtime.cwd).slice(0, options?.sessionLimit ?? 50);
    }
    if (includeMessages) {
      snap.messages = runtime.session.getAllActiveMessages();
    }
    return snap;
  };

  const resolveSettingsScope = (requested?: unknown): "global" | "project" => {
    if (requested === "global" || requested === "project") {
      if (requested === "project" && !runtime.workspaceTrusted) return "global";
      return requested;
    }
    return runtime.workspaceTrusted ? "project" : "global";
  };

  const runTurnTracked = (text: string, extraParts: ContentPart[] = []) => {
    turnInFlight = true;
    runtime
      .runTurn(text, extraParts)
      .catch((err) => {
        emitEvent("error", {
          message: err instanceof Error ? err.message : String(err),
        });
        emitEvent("turn_end", { aborted: false });
      })
      .finally(() => {
        turnInFlight = false;
      });
  };

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const inFlightRequests = new Set<Promise<void>>();

  const handleMethod = async (
    id: string | number | null,
    method: RpcMethod,
    rawParams: unknown
  ): Promise<void> => {
    switch (method) {
      case "ping": {
        validateRpcParams("ping", rawParams);
        sendOk(id, {
          pong: true,
          timestamp: Date.now(),
          protocolVersion: RPC_PROTOCOL_VERSION,
          busy: turnInFlight,
        });
        return;
      }

      case "init": {
        const p = validateRpcParams("init", rawParams);
        sendOk(
          id,
          buildSnapshot({
            includeMessages: p.includeMessages ?? true,
            includeSessions: p.includeSessions ?? true,
          })
        );
        return;
      }

      case "snapshot": {
        const p = validateRpcParams("snapshot", rawParams);
        sendOk(
          id,
          buildSnapshot({
            includeMessages: p.includeMessages ?? false,
            includeSessions: p.includeSessions ?? true,
          })
        );
        return;
      }

      case "get_state": {
        const p = validateRpcParams("get_state", rawParams);
        sendOk(
          id,
          buildSnapshot({
            includeMessages: false,
            includeSessions: p.includeSessions ?? false,
          })
        );
        return;
      }

      case "get_messages": {
        validateRpcParams("get_messages", rawParams);
        sendOk(id, {
          sessionId: runtime.session.id,
          messages: runtime.session.getAllActiveMessages(),
        });
        return;
      }

      case "get_sessions": {
        const p = validateRpcParams("get_sessions", rawParams);
        sendOk(id, {
          sessions: SessionStore.listSessions(runtime.cwd).slice(0, p.limit ?? 50),
        });
        return;
      }

      case "prompt": {
        const p = validateRpcParams("prompt", rawParams);
        if (turnInFlight) {
          throw new RpcError(
            "BUSY",
            "A turn is already in progress. Abort the current turn before sending a new prompt."
          );
        }
        const rawText = p.text.trim();
        const extraParts: ContentPart[] = [];

        for (const item of p.attachments) {
          const att = item as Record<string, unknown>;
          const kind = String(att.kind ?? "");
          const name = String(att.name ?? "attachment").slice(0, 200);
          if (kind === "image") {
            const mediaType = String(att.mediaType ?? "image/png");
            const data = String(att.data ?? "");
            if (
              /^image\/(png|jpeg|jpg|webp|gif)$/i.test(mediaType) &&
              data.length > 0 &&
              data.length <= 14_000_000
            ) {
              extraParts.push({
                type: "image",
                mediaType: mediaType === "image/jpg" ? "image/jpeg" : mediaType,
                data,
              });
            }
          } else if (kind === "text") {
            const content = String(att.text ?? "").slice(0, 200_000);
            if (content.length > 0) {
              extraParts.push({
                type: "text",
                text: `<attached_file name="${name}">\n${content}\n</attached_file>`,
              });
            }
          }
        }

        const text =
          rawText || (extraParts.length > 0 ? "Please inspect the attached file(s)." : "");
        if (!text) {
          throw new RpcError("INVALID_PARAMS", "Prompt text or attachment is required");
        }
        sendOk(id, { accepted: true });
        runTurnTracked(text, extraParts);
        return;
      }

      case "command": {
        const p = validateRpcParams("command", rawParams);
        const res = await executeSlashCommand(p.input, runtime, (msg, level = "info") => {
          emitEvent("log", { message: msg, level });
        });
        const needsMessages = res.action === "hydrate_session" || res.action === "clear";
        sendOk(id, {
          ...res,
          snapshot: buildSnapshot({
            includeMessages: needsMessages,
            includeSessions: true,
          }),
        });
        if (res.promptToSend) {
          if (turnInFlight) {
            emitEvent("error", { message: "A turn is already in progress." });
          } else {
            runTurnTracked(res.promptToSend);
          }
        }
        return;
      }

      case "permission_response": {
        const p = validateRpcParams("permission_response", rawParams);
        const resolver = pendingPerms.get(p.requestId);
        if (!resolver) {
          throw new RpcError("NOT_FOUND", `Unknown permission requestId: ${p.requestId}`);
        }
        pendingPerms.delete(p.requestId);
        const decision: PermissionDecision = p.decision ?? { allowed: false };
        resolver(decision);
        sendOk(id, { resolved: p.requestId });
        return;
      }

      case "set_model": {
        const p = validateRpcParams("set_model", rawParams);
        runtime.setActiveModel(p.model);
        sendOk(id, buildSnapshot({ includeMessages: false, includeSessions: false }));
        return;
      }

      case "set_effort": {
        const p = validateRpcParams("set_effort", rawParams);
        runtime.setEffort(p.effort as EffortLevel);
        sendOk(id, buildSnapshot({ includeMessages: false, includeSessions: false }));
        return;
      }

      case "set_mode": {
        const p = validateRpcParams("set_mode", rawParams);
        runtime.setActiveMode(p.mode as ExecutionMode);
        sendOk(id, buildSnapshot({ includeMessages: false, includeSessions: false }));
        return;
      }

      case "set_agent": {
        const p = validateRpcParams("set_agent", rawParams);
        runtime.setActiveAgent(p.agent);
        sendOk(id, buildSnapshot({ includeMessages: false, includeSessions: false }));
        return;
      }

      // --- v0.4.0 Agent Management Endpoints ---

      case "save_agent": {
        const p = validateRpcParams("save_agent", rawParams);
        const saved = runtime.agents.saveAgentProfile(
          p.profile as Partial<AgentProfile> & { name: string },
          p.scope
        );
        await runtime.reloadExtensions();
        sendOk(id, {
          agent: serializeAgentDetail(saved),
          snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
        });
        return;
      }

      case "delete_agent": {
        const p = validateRpcParams("delete_agent", rawParams);
        const deleted = runtime.agents.deleteAgentProfile(p.name);
        if (runtime.getActiveAgentRaw().name === p.name) {
          runtime.setActiveAgent("default");
        }
        await runtime.reloadExtensions();
        sendOk(id, {
          deleted,
          snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
        });
        return;
      }

      case "set_agent_enabled": {
        const p = validateRpcParams("set_agent_enabled", rawParams);
        const scope = resolveSettingsScope(p.scope);
        const updated = runtime.agents.setAgentEnabled(p.name, p.enabled, scope);
        if (!p.enabled && runtime.getActiveAgentRaw().name === p.name) {
          runtime.setActiveAgent("default");
        }
        sendOk(id, {
          agent: serializeAgentDetail(updated),
          snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
        });
        return;
      }

      // --- v0.4.0 MCP Management, Dry-Run Test & Per-Tool Endpoints ---

      case "parse_mcp_json": {
        const p = validateRpcParams("parse_mcp_json", rawParams);
        const parsed = parseMcpJsonInput(p.json, p.name);
        sendOk(id, {
          serverNames: Object.keys(parsed.servers),
          secretWarnings: parsed.secretWarnings,
        });
        return;
      }

      case "test_mcp": {
        const p = validateRpcParams("test_mcp", rawParams);
        if (p.server && !p.json) {
          const state = runtime.mcp.getServerStates().find((s) => s.name === p.server);
          if (!state) {
            throw new RpcError("NOT_FOUND", `Unknown MCP server "${p.server}"`);
          }
          const outcome = await runtime.mcp.testServerConfig(p.server, state.config);
          sendOk(id, { outcomes: [outcome], secretWarnings: [] });
          return;
        }
        const parsed = parseMcpJsonInput(p.json ?? "", p.name);
        const outcomes = [];
        for (const [srvName, srvCfg] of Object.entries(parsed.servers)) {
          outcomes.push(await runtime.mcp.testServerConfig(srvName, srvCfg));
        }
        sendOk(id, { outcomes, secretWarnings: parsed.secretWarnings });
        return;
      }

      case "save_mcp": {
        const p = validateRpcParams("save_mcp", rawParams);
        const parsed = parseMcpJsonInput(p.json, p.name);

        if (p.scope === "project" && !runtime.workspaceTrusted) {
          if (p.trustWorkspace) {
            await runtime.trustCurrentWorkspace();
          } else {
            throw new RpcError("WORKSPACE_UNTRUSTED", "WORKSPACE_UNTRUSTED");
          }
        }

        saveMcpServersToFile(parsed.servers, p.scope, runtime.cwd);
        await runtime.reloadMcpFromDisk();
        sendOk(id, {
          saved: Object.keys(parsed.servers),
          secretWarnings: parsed.secretWarnings,
          snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
        });
        return;
      }

      case "delete_mcp": {
        const p = validateRpcParams("delete_mcp", rawParams);
        const deleted = deleteMcpServerFromFile(p.server, runtime.cwd, p.scope);
        await runtime.mcp.removeServer(p.server);
        await runtime.reloadExtensions();
        sendOk(id, {
          deleted,
          snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
        });
        return;
      }

      case "set_mcp_enabled": {
        const p = validateRpcParams("set_mcp_enabled", rawParams);
        const scope = resolveSettingsScope(p.scope);
        updateSettingsFile(scope, runtime.cwd, (cur) => ({
          ...cur,
          mcpServers: {
            ...(cur.mcpServers ?? {}),
            [p.server]: {
              ...(cur.mcpServers?.[p.server] ?? {}),
              enabled: p.enabled,
            },
          },
        }));
        runtime.mcp.updateServerConfig(p.server, { enabled: p.enabled });
        if (p.enabled) {
          await runtime.mcp.connectServer(p.server);
        } else {
          await runtime.mcp.disconnectServer(p.server);
        }
        sendOk(id, {
          snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
        });
        return;
      }

      case "set_mcp_tool_enabled": {
        const p = validateRpcParams("set_mcp_tool_enabled", rawParams);
        const existing = runtime.mcp.getServerStates().find((s) => s.name === p.server);
        if (!existing) {
          throw new RpcError("NOT_FOUND", `Unknown MCP server "${p.server}"`);
        }
        const nextDisabled = new Set(existing.config.disabledTools ?? []);
        if (p.enabled) {
          nextDisabled.delete(p.tool);
        } else {
          nextDisabled.add(p.tool);
        }
        const disabledList = Array.from(nextDisabled).sort();
        const scope = resolveSettingsScope(p.scope);
        updateSettingsFile(scope, runtime.cwd, (cur) => ({
          ...cur,
          mcpServers: {
            ...(cur.mcpServers ?? {}),
            [p.server]: {
              ...(cur.mcpServers?.[p.server] ?? {}),
              disabledTools: disabledList,
            },
          },
        }));
        runtime.mcp.updateServerConfig(p.server, { disabledTools: disabledList });
        sendOk(id, {
          snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
        });
        return;
      }

      case "set_yolo": {
        const p = validateRpcParams("set_yolo", rawParams);
        runtime.setYolo(p.enabled);
        sendOk(id, buildSnapshot({ includeMessages: false, includeSessions: false }));
        return;
      }

      case "abort": {
        validateRpcParams("abort", rawParams);
        resolvePendingPermissions("Turn aborted by user");
        runtime.abort();
        sendOk(id, { aborted: true });
        return;
      }

      case "switch_session": {
        const p = validateRpcParams("switch_session", rawParams);
        runtime.switchSession(p.sessionId);
        sendOk(id, buildSnapshot({ includeMessages: true, includeSessions: true }));
        return;
      }

      case "delete_session": {
        const p = validateRpcParams("delete_session", rawParams);
        const deleted = runtime.deleteSession(p.sessionId);
        sendOk(id, {
          deleted,
          snapshot: buildSnapshot({ includeMessages: true, includeSessions: true }),
        });
        return;
      }

      case "list_models": {
        const p = validateRpcParams("list_models", rawParams);
        const models = await runtime.router.discoverModels(p.live);
        sendOk(id, { models });
        return;
      }

      case "reload_mcp": {
        const p = validateRpcParams("reload_mcp", rawParams);
        const servers = await runtime.mcp.reload(p.server);
        sendOk(id, {
          servers: servers.map(serializeMcpServer),
          snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
        });
        return;
      }

      case "toggle_mcp": {
        const p = validateRpcParams("toggle_mcp", rawParams);
        const existing = runtime.mcp.getServerStates().find((s) => s.name === p.server);
        const shouldConnect =
          typeof p.enabled === "boolean" ? p.enabled : existing?.status !== "connected";
        const scope = resolveSettingsScope(p.scope);
        updateSettingsFile(scope, runtime.cwd, (cur) => ({
          ...cur,
          mcpServers: {
            ...(cur.mcpServers ?? {}),
            [p.server]: {
              ...(cur.mcpServers?.[p.server] ?? {}),
              enabled: shouldConnect,
            },
          },
        }));
        runtime.mcp.updateServerConfig(p.server, { enabled: shouldConnect });
        if (shouldConnect) {
          await runtime.mcp.connectServer(p.server);
        } else {
          await runtime.mcp.disconnectServer(p.server);
        }
        const servers = runtime.mcp.getServerStates();
        sendOk(id, {
          servers: servers.map(serializeMcpServer),
          snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
        });
        return;
      }

      case "get_context": {
        validateRpcParams("get_context", rawParams);
        sendOk(id, runtime.getContextBreakdown());
        return;
      }

      case "shutdown": {
        validateRpcParams("shutdown", rawParams);
        shuttingDown = true;
        resolvePendingPermissions("RPC server shutting down");
        sendOk(id, { ok: true });
        rl.close();
        return;
      }
    }
  };

  try {
    // Notify GUI that RPC bridge is ready (full initial snapshot including messages & sessions)
    emitEvent("ready", buildSnapshot({ includeMessages: true, includeSessions: true }));

    for await (const line of rl) {
      if (shuttingDown) break;
      const trimmed = line.trim();
      if (!trimmed) continue;

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(trimmed);
      } catch (err) {
        sendError(
          null,
          "INVALID_JSON",
          `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }

      const envResult = RpcRequestEnvelopeSchema.safeParse(parsedJson);
      if (!envResult.success) {
        const rawId =
          parsedJson && typeof parsedJson === "object" && "id" in parsedJson
            ? (parsedJson as { id?: unknown }).id
            : null;
        const safeId =
          typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
        sendError(
          safeId,
          "INVALID_PARAMS",
          `Invalid RPC request envelope: ${envResult.error.issues.map((i) => i.message).join("; ")}`,
          envResult.error.issues
        );
        continue;
      }

      const req = envResult.data;
      const reqId = req.id ?? null;

      if (!isKnownRpcMethod(req.method)) {
        sendError(reqId, "UNKNOWN_METHOD", `Unknown RPC method "${req.method}"`);
        continue;
      }

      // Dispatch asynchronously so slow calls (test_mcp, list_models, reload_mcp)
      // never head-of-line block urgent calls (abort, permission_response, ping).
      const method = req.method;
      const task = handleMethod(reqId, method, req.params ?? {})
        .catch((err: unknown) => {
          if (err instanceof RpcError) {
            sendError(reqId, err.code, err.message, err.details);
          } else {
            sendError(
              reqId,
              "INTERNAL_ERROR",
              err instanceof Error ? err.message : String(err)
            );
          }
        })
        .finally(() => {
          inFlightRequests.delete(task);
        });
      inFlightRequests.add(task);

      if (method === "shutdown") {
        await task;
        break;
      }
    }

    // Drain brief in-flight responses before final teardown
    if (inFlightRequests.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(inFlightRequests)),
        new Promise((r) => setTimeout(r, 1500)),
      ]);
    }
  } finally {
    resolvePendingPermissions("RPC client disconnected");
    console.log = origConsoleLog;
    console.info = origConsoleInfo;
    console.debug = origConsoleDebug;
    await runtime.shutdown();
  }
}
