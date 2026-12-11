import readline from "node:readline";
import { SessionStore } from "../session/store.js";
import type { PermissionDecision, PermissionRequest } from "../types.js";
import { executeSlashCommand } from "./commands.js";
import type { AnvilRuntime } from "./runtime.js";

interface RpcRequest {
  id?: string;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Bidirectional NDJSON JSON-RPC server over stdio.
 * Powers the native macOS SwiftUI app (`apps/AnvilMac`) and any external GUI/editor frontend.
 */
export async function startRpcServer(runtime: AnvilRuntime): Promise<void> {
  const send = (payload: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const emitEvent = (event: string, data: unknown) => {
    send({ type: "event", event, timestamp: Date.now(), data });
  };

  const pendingPerms = new Map<string, (decision: PermissionDecision) => void>();
  let permCounter = 1;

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
  forward("mcp_updated");
  forward("state_changed");

  const buildSnapshot = () => ({
    version: "0.3.1",
    cwd: runtime.cwd,
    gitBranch: runtime.getGitBranch(),
    sessionId: runtime.session.id,
    model: runtime.getActiveModel(),
    agent: runtime.getActiveAgent(),
    agents: runtime.agents.list().map((a) => ({
      name: a.name,
      badge: a.badge ?? a.name.toUpperCase(),
      description: a.description,
      readOnly: Boolean(a.readOnly),
    })),
    yolo: runtime.permissions.isYolo(),
    native: runtime.native.getStatus(),
    mcpServers: runtime.mcp.getServerStates(),
    todos: runtime.session.getTodos(),
    usage: runtime.session.getTotalUsage(),
    context: runtime.getContextBreakdown(),
    sessions: SessionStore.listSessions(runtime.cwd).slice(0, 30),
    messages: runtime.session.getAllActiveMessages(),
  });

  // Notify GUI that RPC bridge is ready
  emitEvent("ready", buildSnapshot());

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let req: RpcRequest;
    try {
      req = JSON.parse(trimmed) as RpcRequest;
    } catch (err) {
      send({
        type: "response",
        id: null,
        ok: false,
        error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const reply = (ok: boolean, resultOrError: unknown) => {
      if (ok) {
        send({ type: "response", id: req.id ?? null, ok: true, result: resultOrError });
      } else {
        send({
          type: "response",
          id: req.id ?? null,
          ok: false,
          error:
            resultOrError instanceof Error
              ? resultOrError.message
              : String(resultOrError),
        });
      }
    };

    const params = req.params ?? {};

    // Run non-blocking for `prompt` so `abort` and `permission_response` can be processed while a turn is running!
    if (req.method === "prompt") {
      const text = String(params.text ?? "").trim();
      if (!text) {
        reply(false, "Prompt text is required");
        continue;
      }
      reply(true, { accepted: true });
      runtime.runTurn(text).catch((err) => {
        emitEvent("error", {
          message: err instanceof Error ? err.message : String(err),
        });
        emitEvent("turn_end", { aborted: false });
      });
      continue;
    }

    try {
      switch (req.method) {
        case "init":
        case "snapshot": {
          reply(true, buildSnapshot());
          break;
        }

        case "command": {
          const input = String(params.input ?? "");
          const res = await executeSlashCommand(input, runtime, (msg, level = "info") => {
            emitEvent("log", { message: msg, level });
          });
          reply(true, {
            ...res,
            snapshot: buildSnapshot(),
          });
          if (res.promptToSend) {
            runtime.runTurn(res.promptToSend).catch((err) => {
              emitEvent("error", {
                message: err instanceof Error ? err.message : String(err),
              });
              emitEvent("turn_end", { aborted: false });
            });
          }
          break;
        }

        case "permission_response": {
          const requestId = String(params.requestId ?? "");
          const resolver = pendingPerms.get(requestId);
          if (!resolver) {
            reply(false, `Unknown permission requestId: ${requestId}`);
            break;
          }
          pendingPerms.delete(requestId);
          const decision = (params.decision ?? { allowed: false }) as PermissionDecision;
          resolver(decision);
          reply(true, { resolved: requestId });
          break;
        }

        case "set_model": {
          runtime.setActiveModel(String(params.model ?? ""));
          reply(true, buildSnapshot());
          break;
        }

        case "set_agent": {
          runtime.setActiveAgent(String(params.agent ?? "build"));
          reply(true, buildSnapshot());
          break;
        }

        case "set_yolo": {
          runtime.setYolo(Boolean(params.enabled));
          reply(true, buildSnapshot());
          break;
        }

        case "abort": {
          runtime.abort();
          reply(true, { aborted: true });
          break;
        }

        case "switch_session": {
          const sid = params.sessionId ? String(params.sessionId) : undefined;
          runtime.switchSession(sid);
          reply(true, buildSnapshot());
          break;
        }

        case "list_models": {
          const models = await runtime.router.discoverModels(Boolean(params.live ?? true));
          reply(true, { models });
          break;
        }

        case "reload_mcp": {
          const servers = await runtime.mcp.reload(
            params.server ? String(params.server) : undefined
          );
          reply(true, { servers, snapshot: buildSnapshot() });
          break;
        }

        case "get_context": {
          reply(true, runtime.getContextBreakdown());
          break;
        }

        case "shutdown": {
          reply(true, { ok: true });
          await runtime.shutdown();
          rl.close();
          return;
        }

        default:
          reply(false, `Unknown RPC method "${req.method}"`);
      }
    } catch (err) {
      reply(false, err);
    }
  }

  // Clean up any unresolved permission prompts if GUI closes stdin
  for (const resolve of pendingPerms.values()) {
    resolve({ allowed: false, feedback: "RPC client disconnected" });
  }
  pendingPerms.clear();
  await runtime.shutdown();
}
