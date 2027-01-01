import readline from "node:readline";
import { getAuthStorageInfo, listProviderAuthStatuses } from "../providers/auth-store.js";
import { cancelOAuthFlow } from "../providers/oauth.js";
import { SessionStore } from "../session/store.js";
import type {
  BrowserCommandPayload,
  BrowserCommandResult,
  ContentPart,
  EffortLevel,
  ExecutionMode,
  McpServerState,
  Message,
  PermissionDecision,
  PermissionRequest,
} from "../types.js";
import { APP_VERSION } from "../version.js";
import { BUILTIN_SLASH_COMMANDS, executeSlashCommand } from "./commands.js";
import { handleExtensionsSkillsRpc } from "./rpc-handlers/extensions-skills.js";
import { handleMcpAgentsRpc } from "./rpc-handlers/mcp-agents.js";
import { handleProviderRpc } from "./rpc-handlers/providers.js";
import {
  serializeAgentDetail,
  serializeMcpServer,
  type RpcHandlerContext,
  type SnapshotOptions,
} from "./rpc-handlers/types.js";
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
  "web_search",
  "browser",
  "subagent",
  "todo_read",
  "todo_write",
];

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

  interface PendingPermEntry {
    sessionId: string;
    payload: Record<string, unknown>;
    resolve: (decision: PermissionDecision) => void;
  }
  const pendingPerms = new Map<string, PendingPermEntry>();
  let permCounter = 1;

  const pendingBrowserCalls = new Map<string, (result: BrowserCommandResult) => void>();
  let browserCounter = 1;

  const resolvePendingPermissions = (feedback: string, targetSessionId?: string) => {
    for (const [reqId, entry] of Array.from(pendingPerms.entries())) {
      if (targetSessionId && entry.sessionId !== targetSessionId) continue;
      pendingPerms.delete(reqId);
      entry.resolve({ allowed: false, feedback });
    }
  };

  const resolvePendingBrowserCalls = (error: string) => {
    for (const resolve of pendingBrowserCalls.values()) {
      resolve({ ok: false, error });
    }
    pendingBrowserCalls.clear();
  };

  runtime.setBrowserHandler(
    (cmd: BrowserCommandPayload, signal: AbortSignal) =>
      new Promise<BrowserCommandResult>((resolve) => {
        if (signal.aborted) {
          resolve({ ok: false, error: "Browser action aborted" });
          return;
        }
        const requestId = `brw_${browserCounter++}_${Date.now()}`;
        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          pendingBrowserCalls.delete(requestId);
        };
        const finish = (res: BrowserCommandResult) => {
          cleanup();
          resolve(res);
        };
        const onAbort = () => finish({ ok: false, error: "Browser action aborted" });
        const timer = setTimeout(() => {
          finish({ ok: false, error: "Timed out waiting for embedded browser response (35s)" });
        }, 35_000);
        signal.addEventListener("abort", onAbort, { once: true });
        pendingBrowserCalls.set(requestId, finish);

        emitEvent("browser_command", { requestId, ...cmd });
      })
  );

  runtime.setPrompter(
    (request: PermissionRequest) =>
      new Promise<PermissionDecision>((resolve) => {
        const requestId = `perm_${permCounter++}_${Date.now()}`;
        const ownerSessionId = request.sessionId || runtime.session.id;
        const payload: Record<string, unknown> = {
          requestId,
          sessionId: ownerSessionId,
          agentName: request.agentName,
          tool: request.tool,
          target: request.target,
          description: request.description,
          input: request.input,
        };
        pendingPerms.set(requestId, { sessionId: ownerSessionId, payload, resolve });
        emitEvent("permission_request", payload);
      })
  );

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

  const MAX_WIRE_MESSAGES = 250;
  const MAX_WIRE_TOOL_CHARS = 16_384;

  /**
   * Prepares messages for stdio NDJSON transport:
   * - Caps history to the most recent 250 messages (matching GUI feed cap)
   * - Strips multi-MB base64 `image.data` blobs (GUI only renders attachment counts, not raw PNGs)
   * - Caps oversized `tool_result` outputs & diffs to 16 KB
   */
  const serializeMessagesForWire = (messages: Message[]): Message[] => {
    const sliced =
      messages.length > MAX_WIRE_MESSAGES
        ? messages.slice(messages.length - MAX_WIRE_MESSAGES)
        : messages;
    return sliced.map((msg) => ({
      ...msg,
      content: msg.content.map((part): ContentPart => {
        if (part.type === "image") {
          return {
            type: "image",
            mediaType: part.mediaType,
            data: "",
          };
        }
        if (part.type === "tool_result") {
          const content =
            part.content.length > MAX_WIRE_TOOL_CHARS
              ? `${part.content.slice(0, MAX_WIRE_TOOL_CHARS)}\n…(truncated)`
              : part.content;
          const diff =
            part.diff && part.diff.length > MAX_WIRE_TOOL_CHARS
              ? `${part.diff.slice(0, MAX_WIRE_TOOL_CHARS)}\n…(truncated)`
              : part.diff;
          return { ...part, content, ...(diff !== undefined ? { diff } : {}) };
        }
        return part;
      }),
    }));
  };

  const listAnnotatedSessions = (limit = 100) => {
    const runningSet = new Set(runtime.getRunningSessionIds());
    const permWaitingSet = new Set(runtime.getPermissionWaitingSessionIds());
    return SessionStore.listSessions(runtime.cwd)
      .slice(0, limit)
      .map((s) => ({
        ...s,
        isRunning: runningSet.has(s.id),
        needsPermission: permWaitingSet.has(s.id),
      }));
  };

  /**
   * Fast lightweight payload for `switch_session` — omits static workspace metadata
   * (providers, plugins, skills, commands, agentsDetailed, mcpServers) that never changes
   * when moving between sessions in the same workspace.
   */
  const buildSessionSwitchPayload = (includeSessions: boolean): Record<string, unknown> => {
    const payload: Record<string, unknown> = {
      sessionId: runtime.session.id,
      mode: runtime.getActiveMode(),
      model: runtime.getActiveModel(),
      effort: runtime.getEffort(),
      agent: runtime.getActiveAgentRaw(),
      todos: runtime.session.getTodos(),
      usage: runtime.session.getTotalUsage(),
      context: runtime.getContextBreakdown(),
      latency: runtime.getLatencySummary(),
      runningSessionIds: runtime.getRunningSessionIds(),
      permissionWaitingSessionIds: runtime.getPermissionWaitingSessionIds(),
      messages: serializeMessagesForWire(runtime.session.getAllActiveMessages()),
    };
    if (includeSessions) {
      payload.sessions = listAnnotatedSessions(100);
    }
    return payload;
  };

  runtime.on(
    "sessions_updated",
    (data: { runningSessionIds?: string[]; permissionWaitingSessionIds?: string[] }) => {
      emitEvent("sessions_updated", {
        runningSessionIds: data.runningSessionIds ?? runtime.getRunningSessionIds(),
        permissionWaitingSessionIds:
          data.permissionWaitingSessionIds ?? runtime.getPermissionWaitingSessionIds(),
        sessions: listAnnotatedSessions(100),
      });
    }
  );

  const buildSnapshot = (options?: SnapshotOptions) => {
    const includeMessages = options?.includeMessages ?? false;
    const includeSessions = options?.includeSessions ?? false;
    const snap: Record<string, unknown> = {
      protocolVersion: RPC_PROTOCOL_VERSION,
      capabilities: [...RPC_CAPABILITIES],
      version: APP_VERSION,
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
      defaultModel: runtime.getDefaultModel(),
      roles: runtime.config.roles,
      fallbacks: runtime.config.fallbacks,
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
      verifyToolResponses: runtime.getVerifyToolResponses(),
      native: runtime.native.getStatus(),
      mcpServers: runtime.mcp.getServerStates().map(serializeMcpServer),
      providers: listProviderAuthStatuses(runtime.config),
      authStorage: getAuthStorageInfo(),
      plugins: runtime.extensions.getAllDiscoveredExtensions(),
      skills: runtime.skills.list(),
      commands: [
        ...BUILTIN_SLASH_COMMANDS.map((c) => ({ ...c, source: "builtin" })),
        ...runtime.extensions.getCommands().map((c) => ({
          name: c.name,
          usage: c.usage || `/${c.name}`,
          description: c.description,
          source: "plugin",
        })),
        ...runtime.mcp.getServerStates().flatMap((srv) =>
          (srv.prompts ?? []).map((pr) => ({
            name: `mcp:${srv.name}:${pr.name}`,
            usage: `/mcp:${srv.name}:${pr.name}`,
            description: pr.description || `MCP prompt from ${srv.name}`,
            source: "mcp",
          }))
        ),
      ],
      todos: runtime.session.getTodos(),
      usage: runtime.session.getTotalUsage(),
      context: runtime.getContextBreakdown(),
      latency: runtime.getLatencySummary(),
      runningSessionIds: runtime.getRunningSessionIds(),
      permissionWaitingSessionIds: runtime.getPermissionWaitingSessionIds(),
      pendingPermissions: Array.from(pendingPerms.values()).map((e) => e.payload),
    };
    if (includeSessions) {
      snap.sessions = listAnnotatedSessions(options?.sessionLimit ?? 100);
    }
    if (includeMessages) {
      snap.messages = serializeMessagesForWire(runtime.session.getAllActiveMessages());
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

  const handlerCtx: RpcHandlerContext = {
    runtime,
    sendOk,
    emitEvent,
    buildSnapshot,
    resolveSettingsScope,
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
    if (await handleMcpAgentsRpc(id, method, rawParams, handlerCtx)) return;
    if (await handleProviderRpc(id, method, rawParams, handlerCtx)) return;
    if (await handleExtensionsSkillsRpc(id, method, rawParams, handlerCtx)) return;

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
        const p = validateRpcParams("get_messages", rawParams);
        if (p.sessionId && p.sessionId !== runtime.session.id) {
          const loaded = SessionStore.readSessionMessages(runtime.cwd, p.sessionId);
          if (!loaded) {
            throw new RpcError("NOT_FOUND", `Session "${p.sessionId}" not found.`);
          }
          sendOk(id, {
            ...loaded,
            isRunning: runtime.getRunningSessionIds().includes(loaded.sessionId),
          });
          return;
        }
        sendOk(id, {
          sessionId: runtime.session.id,
          title: runtime.session.getSummary().title,
          isRunning: runtime.getRunningSessionIds().includes(runtime.session.id),
          messages: serializeMessagesForWire(runtime.session.getAllActiveMessages()),
        });
        return;
      }

      case "get_sessions": {
        const p = validateRpcParams("get_sessions", rawParams);
        sendOk(id, {
          sessions: listAnnotatedSessions(p.limit ?? 100),
          runningSessionIds: runtime.getRunningSessionIds(),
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
        const entry = pendingPerms.get(p.requestId);
        if (!entry) {
          throw new RpcError("NOT_FOUND", `Unknown permission requestId: ${p.requestId}`);
        }
        pendingPerms.delete(p.requestId);
        const decision: PermissionDecision = p.decision ?? { allowed: false };
        entry.resolve(decision);
        sendOk(id, { resolved: p.requestId, sessionId: entry.sessionId });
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

      case "set_yolo": {
        const p = validateRpcParams("set_yolo", rawParams);
        runtime.setYolo(p.enabled);
        sendOk(id, buildSnapshot({ includeMessages: false, includeSessions: false }));
        return;
      }

      case "set_verify": {
        const p = validateRpcParams("set_verify", rawParams);
        runtime.setVerifyToolResponses(p.enabled);
        sendOk(id, buildSnapshot({ includeMessages: false, includeSessions: false }));
        return;
      }

      case "browser_result": {
        const p = validateRpcParams("browser_result", rawParams);
        const resolver = pendingBrowserCalls.get(p.requestId);
        if (resolver) {
          resolver({
            ok: p.ok,
            url: p.url,
            title: p.title,
            text: p.text,
            elements: p.elements as BrowserCommandResult["elements"],
            screenshotPath: p.screenshotPath,
            screenshotBase64: p.screenshotBase64,
            screenshotMediaType: p.screenshotMediaType,
            consoleLogs: p.consoleLogs,
            tabs: p.tabs,
            activeTabId: p.activeTabId,
            note: p.note,
            error: p.error,
          });
        }
        sendOk(id, { acknowledged: Boolean(resolver) });
        return;
      }

      case "abort": {
        const p = validateRpcParams("abort", rawParams);
        const targetSid = p.sessionId || runtime.session.id;
        resolvePendingPermissions("Turn aborted by user", targetSid);
        if (!p.sessionId || targetSid === runtime.session.id) {
          resolvePendingBrowserCalls("Turn aborted by user");
        }
        runtime.abort(targetSid);
        sendOk(id, { aborted: true, sessionId: targetSid });
        return;
      }

      case "switch_session": {
        const p = validateRpcParams("switch_session", rawParams);
        runtime.switchSession(
          p.sessionId,
          p.overrideModel ? { overrideModel: p.overrideModel } : undefined
        );
        // Only rescan session list on disk when creating a new session or overriding its sticky model
        const needsSessionList = !p.sessionId || Boolean(p.overrideModel);
        sendOk(id, buildSessionSwitchPayload(needsSessionList));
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

      case "rewind_session": {
        const p = validateRpcParams("rewind_session", rawParams);
        if (turnInFlight) {
          throw new RpcError(
            "BUSY",
            "Cannot rewind while a turn is in progress. Abort the active turn first."
          );
        }
        const res = runtime.rewindToMessage(p.messageId, {
          includeMessage: p.includeMessage,
          restoreFiles: p.restoreFiles,
        });
        if (!res.ok) {
          throw new RpcError("NOT_FOUND", `Message "${p.messageId}" was not found in active session.`);
        }
        sendOk(id, {
          action: "hydrate_session",
          rewound: true,
          removedMessages: res.removedMessages,
          restoredPrompt: res.restoredPrompt,
          restoredFiles: res.restoredFiles,
          deletedFiles: res.deletedFiles,
          snapshot: buildSnapshot({ includeMessages: true, includeSessions: true }),
        });
        return;
      }

      case "trust_workspace": {
        validateRpcParams("trust_workspace", rawParams);
        const canonical = await runtime.trustCurrentWorkspace();
        sendOk(id, {
          trusted: true,
          path: canonical,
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
        cancelOAuthFlow();
        resolvePendingPermissions("RPC server shutting down");
        resolvePendingBrowserCalls("RPC server shutting down");
        sendOk(id, { ok: true });
        rl.close();
        return;
      }
    }
  };

  try {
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

    if (inFlightRequests.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(inFlightRequests)),
        new Promise((r) => setTimeout(r, 1500)),
      ]);
    }
  } finally {
    cancelOAuthFlow();
    resolvePendingPermissions("RPC client disconnected");
    resolvePendingBrowserCalls("RPC client disconnected");
    console.log = origConsoleLog;
    console.info = origConsoleInfo;
    console.debug = origConsoleDebug;
    await runtime.shutdown();
  }
}
