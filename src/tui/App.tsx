import os from "node:os";
import path from "node:path";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput } from "ink";
import {
  BUILTIN_SLASH_COMMANDS,
  executeSlashCommand,
  type StatuslineMode,
} from "../core/commands.js";
import { APP_VERSION } from "../version.js";
import type { AnvilRuntime } from "../core/runtime.js";
import { SessionStore } from "../session/store.js";
import type {
  AgentProfile,
  ExecutionMode,
  McpServerState,
  PermissionDecision,
  PermissionRequest,
  TodoItem,
} from "../types.js";
import { TuiErrorBoundary } from "./ErrorBoundary.js";
import { MarkdownText } from "./markdown.js";
import {
  McpOverlay,
  ModelPickerOverlay,
  PermissionOverlay,
  SessionPickerOverlay,
} from "./Overlays.js";
import { ToolCard, type ToolCardItem } from "./ToolCard.js";

const MAX_FEED_ITEMS = 250;
const MAX_STORED_TOOL_OUTPUT = 16_000;
const MAX_STORED_DIFF = 16_000;
const MAX_STREAM_PREVIEW_CHARS = 32_000;
const STREAM_FLUSH_INTERVAL_MS = 40;
const SLASH_DEBOUNCE_MS = 60;

type FeedItem =
  | { id: string; kind: "banner"; text: string }
  | { id: string; kind: "user"; text: string; agent: string }
  | { id: string; kind: "assistant"; text: string; thinking?: string; model?: string }
  | { id: string; kind: "tool"; tool: ToolCardItem }
  | { id: string; kind: "notice"; text: string; level: "info" | "warn" | "error" };

type ActiveOverlay = "none" | "model_picker" | "mcp" | "sessions";

function appendBoundedFeed(prev: FeedItem[], item: FeedItem): FeedItem[] {
  const next = [...prev, item];
  if (next.length > MAX_FEED_ITEMS) {
    return next.slice(next.length - MAX_FEED_ITEMS);
  }
  return next;
}

function capText(text: string | undefined, max: number): string | undefined {
  if (!text || text.length <= max) return text;
  return `${text.slice(0, max)}\n... [truncated ${text.length - max} chars in UI; full record saved in JSONL session]`;
}

function hydrateFeedFromSession(
  runtime: AnvilRuntime,
  bannerText: string
): FeedItem[] {
  const items: FeedItem[] = [
    { id: `banner_${Date.now()}`, kind: "banner", text: bannerText },
  ];
  const toolTargets = new Map<string, string>();
  const messages = runtime.session.getAllActiveMessages();

  for (const msg of messages) {
    if (msg.role === "user") {
      const text = msg.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (text) {
        items.push({
          id: `hist_${msg.id}`,
          kind: "user",
          text,
          agent: runtime.getActiveAgent().name,
        });
      }
    } else if (msg.role === "assistant") {
      const text = msg.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
      const thinking = msg.content
        .filter((p) => p.type === "thinking")
        .map((p) => p.thinking)
        .join("");
      for (const p of msg.content) {
        if (p.type === "tool_use") {
          const target = String(
            p.input.path ?? p.input.command ?? p.input.pattern ?? p.input.url ?? ""
          );
          toolTargets.set(p.id, target);
        }
      }
      if (text || thinking) {
        items.push({
          id: `hist_${msg.id}`,
          kind: "assistant",
          text,
          thinking: thinking || undefined,
          model: msg.model,
        });
      }
    } else if (msg.role === "tool") {
      for (const p of msg.content) {
        if (p.type === "tool_result") {
          items.push({
            id: `hist_${msg.id}_${p.toolUseId}`,
            kind: "tool",
            tool: {
              id: p.toolUseId,
              name: p.toolName,
              target: toolTargets.get(p.toolUseId) ?? "",
              status: p.isError ? "error" : "done",
              output: capText(p.content, MAX_STORED_TOOL_OUTPUT) ?? "",
              diff: capText(p.diff, MAX_STORED_DIFF),
            },
          });
        }
      }
    }
  }

  if (items.length > MAX_FEED_ITEMS) {
    return [items[0], ...items.slice(-(MAX_FEED_ITEMS - 1))];
  }
  return items;
}

export const AnvilApp: React.FC<{
  runtime: AnvilRuntime;
  initialPrompt?: string;
  initialOverlay?: ActiveOverlay;
}> = ({ runtime, initialPrompt, initialOverlay }) => {
  const { exit } = useApp();

  const [feed, setFeed] = useState<FeedItem[]>(() =>
    hydrateFeedFromSession(
      runtime,
      `Anvil v${APP_VERSION} (${runtime.native.isAvailable() ? "Rust native core" : "JS fallback"}) • Session ${runtime.session.id}`
    )
  );
  const [input, setInput] = useState("");
  const [debouncedSlashInput, setDebouncedSlashInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);

  const [busy, setBusy] = useState(false);
  const [statusActivity, setStatusActivity] = useState<string | null>(null);
  const [streamText, setStreamText] = useState("");
  const [streamThinking, setStreamThinking] = useState("");
  const [runningTools, setRunningTools] = useState<ToolCardItem[]>([]);
  const [tokensPerSec, setTokensPerSec] = useState<number>(0);

  const [activeModel, setActiveModel] = useState(runtime.getActiveModel());
  const [activeMode, setActiveMode] = useState<ExecutionMode>(runtime.getActiveMode());
  const [activeAgent, setActiveAgent] = useState<AgentProfile>(runtime.getActiveAgentRaw());
  const [yolo, setYolo] = useState(runtime.permissions.isYolo());
  const [showThinking, setShowThinking] = useState(runtime.config.showThinking);
  const [expandTools, setExpandTools] = useState(false);
  const [statuslineMode, setStatuslineMode] = useState<StatuslineMode>("full");

  const [mcpServers, setMcpServers] = useState<McpServerState[]>(
    runtime.mcp.getServerStates()
  );
  const [todos, setTodos] = useState<TodoItem[]>(runtime.session.getTodos());
  const [overlay, setOverlay] = useState<ActiveOverlay>(initialOverlay ?? "none");
  const [pendingPerm, setPendingPerm] = useState<{
    request: PermissionRequest;
    resolve: (d: PermissionDecision) => void;
  } | null>(null);

  const lastCtrlCRef = useRef<number>(0);
  const idCounterRef = useRef<number>(1);
  const nextId = () => `ui_${idCounterRef.current++}`;

  // Ref-buffered streaming accumulators to throttle high-frequency SSE chunks (~25fps)
  const streamTextRef = useRef("");
  const streamThinkingRef = useRef("");
  const streamDirtyRef = useRef(false);
  const toolProgressBufferRef = useRef<Map<string, string>>(new Map());
  const toolProgressDirtyRef = useRef(false);

  const pushNotice = useCallback(
    (text: string, level: "info" | "warn" | "error" = "info") => {
      setFeed((prev) =>
        appendBoundedFeed(prev, { id: nextId(), kind: "notice", text, level })
      );
    },
    []
  );

  // Debounce slash-command autocomplete calculation for snappy typing
  useEffect(() => {
    if (!input.startsWith("/") || input.includes(" ")) {
      setDebouncedSlashInput("");
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSlashInput(input);
    }, SLASH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [input]);

  // Throttled flush loop for streaming text, thinking, and tool progress
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => {
      if (streamDirtyRef.current) {
        streamDirtyRef.current = false;
        const txt = streamTextRef.current;
        const thk = streamThinkingRef.current;
        setStreamText(
          txt.length > MAX_STREAM_PREVIEW_CHARS
            ? txt.slice(-MAX_STREAM_PREVIEW_CHARS)
            : txt
        );
        setStreamThinking(thk.length > 800 ? thk.slice(-800) : thk);
      }
      if (toolProgressDirtyRef.current) {
        toolProgressDirtyRef.current = false;
        const updates = new Map(toolProgressBufferRef.current);
        toolProgressBufferRef.current.clear();
        if (updates.size > 0) {
          setRunningTools((prev) =>
            prev.map((t) => {
              const delta = updates.get(t.id);
              return delta
                ? { ...t, progress: ((t.progress ?? "") + delta).slice(-2000) }
                : t;
            })
          );
        }
      }
    }, STREAM_FLUSH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [busy]);

  const handleModelSwitch = useCallback(
    async (spec: string) => {
      setStatusActivity(`Switching model to ${spec}...`);
      try {
        // Yield a tick so loading state renders before resolving config/catalog
        await Promise.resolve();
        runtime.setActiveModel(spec);
        const resolved = runtime.router.resolveSpec(spec);
        pushNotice(
          `Switched model to ${resolved.spec} (${Math.round(resolved.info.contextWindow / 1000)}k ctx)`,
          "info"
        );
      } catch (err) {
        pushNotice(
          `Failed to switch model "${spec}": ${err instanceof Error ? err.message : String(err)}`,
          "error"
        );
      } finally {
        setStatusActivity(null);
      }
    },
    [runtime, pushNotice]
  );

  // Wire up interactive permission prompter & runtime events with full unmount cleanup
  useEffect(() => {
    runtime.setPrompter(
      (request) =>
        new Promise<PermissionDecision>((resolve) => {
          setPendingPerm({ request, resolve });
        })
    );

    const onLog = (ev: { message: string; level: "info" | "warn" | "error" }) => {
      pushNotice(ev.message, ev.level);
    };
    const onTextDelta = (ev: { text: string }) => {
      streamTextRef.current += ev.text;
      streamDirtyRef.current = true;
    };
    const onThinkingDelta = (ev: { thinking: string }) => {
      streamThinkingRef.current += ev.thinking;
      streamDirtyRef.current = true;
    };
    const onToolStart = (ev: { id: string; name: string; target: string }) => {
      setRunningTools((prev) => [
        ...prev,
        { id: ev.id, name: ev.name, target: ev.target, status: "running", progress: "" },
      ]);
    };
    const onToolProgress = (ev: { id: string; chunk: string }) => {
      const prev = toolProgressBufferRef.current.get(ev.id) ?? "";
      toolProgressBufferRef.current.set(ev.id, (prev + ev.chunk).slice(-2000));
      toolProgressDirtyRef.current = true;
    };
    const onToolEnd = (ev: {
      id: string;
      name: string;
      target: string;
      result: { output: string; isError?: boolean; diff?: string };
      durationMs: number;
      denied?: boolean;
    }) => {
      toolProgressBufferRef.current.delete(ev.id);
      setRunningTools((prev) => prev.filter((t) => t.id !== ev.id));
      const completed: ToolCardItem = {
        id: ev.id,
        name: ev.name,
        target: ev.target,
        status: ev.denied ? "denied" : ev.result.isError ? "error" : "done",
        output: capText(ev.result.output, MAX_STORED_TOOL_OUTPUT),
        diff: capText(ev.result.diff, MAX_STORED_DIFF),
        durationMs: ev.durationMs,
      };
      setFeed((prev) =>
        appendBoundedFeed(prev, { id: nextId(), kind: "tool", tool: completed })
      );
    };
    const onMessageComplete = (ev: {
      message: {
        role: string;
        model?: string;
        content: Array<{ type: string; text?: string; thinking?: string }>;
      };
    }) => {
      if (ev.message.role === "assistant") {
        const text = ev.message.content
          .filter((p) => p.type === "text")
          .map((p) => p.text ?? "")
          .join("");
        const thinking = ev.message.content
          .filter((p) => p.type === "thinking")
          .map((p) => p.thinking ?? "")
          .join("");
        streamTextRef.current = "";
        streamThinkingRef.current = "";
        streamDirtyRef.current = false;
        setStreamText("");
        setStreamThinking("");
        if (text || thinking) {
          setFeed((prev) =>
            appendBoundedFeed(prev, {
              id: nextId(),
              kind: "assistant",
              text: capText(text, MAX_STREAM_PREVIEW_CHARS) ?? "",
              thinking: thinking ? capText(thinking, 2000) : undefined,
              model: ev.message.model,
            })
          );
        }
      }
    };
    const onStateChanged = (ev: {
      model: string;
      mode?: ExecutionMode;
      agent: AgentProfile;
      yolo: boolean;
    }) => {
      setActiveModel(ev.model);
      if (ev.mode) setActiveMode(ev.mode);
      setActiveAgent(ev.agent);
      setYolo(ev.yolo);
    };
    const onMcpUpdated = (ev: { servers: McpServerState[] }) => {
      setMcpServers(ev.servers);
    };
    const onTodosUpdated = (ev: { todos: TodoItem[] }) => {
      setTodos(ev.todos);
    };
    const onStreamMetrics = (ev: { tokensPerSec: number }) => {
      setTokensPerSec(ev.tokensPerSec);
    };

    runtime.on("log", onLog);
    runtime.on("text_delta", onTextDelta);
    runtime.on("thinking_delta", onThinkingDelta);
    runtime.on("tool_start", onToolStart);
    runtime.on("tool_progress", onToolProgress);
    runtime.on("tool_end", onToolEnd);
    runtime.on("message_complete", onMessageComplete);
    runtime.on("state_changed", onStateChanged);
    runtime.on("mcp_updated", onMcpUpdated);
    runtime.on("todos_updated", onTodosUpdated);
    runtime.on("stream_metrics", onStreamMetrics);

    return () => {
      runtime.setPrompter(undefined);
      runtime.off("log", onLog);
      runtime.off("text_delta", onTextDelta);
      runtime.off("thinking_delta", onThinkingDelta);
      runtime.off("tool_start", onToolStart);
      runtime.off("tool_progress", onToolProgress);
      runtime.off("tool_end", onToolEnd);
      runtime.off("message_complete", onMessageComplete);
      runtime.off("state_changed", onStateChanged);
      runtime.off("mcp_updated", onMcpUpdated);
      runtime.off("todos_updated", onTodosUpdated);
      runtime.off("stream_metrics", onStreamMetrics);
    };
  }, [runtime, pushNotice]);

  const submitPrompt = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;

      setHistory((prev) => [trimmed, ...prev.slice(0, 99)]);
      setHistoryIdx(-1);

      if (trimmed.startsWith("/")) {
        const lower = trimmed.toLowerCase();
        if (lower.startsWith("/compact")) setStatusActivity("Compacting conversation...");
        else if (lower.startsWith("/reload")) setStatusActivity("Hot-reloading extensions...");
        else if (lower.startsWith("/mcp reload")) setStatusActivity("Reloading MCP servers...");
        else if (lower.startsWith("/model ")) setStatusActivity("Switching model...");
        else if (lower.startsWith("/models")) setStatusActivity("Discovering models...");

        try {
          const res = await executeSlashCommand(trimmed, runtime, pushNotice);
          if (res.output) pushNotice(res.output, "info");
          if (res.action === "clear") {
            setFeed([
              {
                id: nextId(),
                kind: "banner",
                text: `Cleared view • Session ${runtime.session.id}`,
              },
            ]);
          } else if (res.action === "exit") {
            await runtime.shutdown();
            exit();
            return;
          } else if (res.action === "open_model_picker") {
            setOverlay("model_picker");
          } else if (res.action === "open_mcp") {
            setOverlay("mcp");
          } else if (res.action === "open_sessions") {
            setOverlay("sessions");
          } else if (res.action === "hydrate_session") {
            setFeed(hydrateFeedFromSession(runtime, `Resumed session ${runtime.session.id}`));
          } else if (res.action === "toggle_thinking") {
            setShowThinking((s) => !s);
          } else if (res.action === "set_statusline" && res.statuslineMode) {
            setStatuslineMode(res.statuslineMode);
          }

          if (res.promptToSend) {
            setStatusActivity(null);
            await submitPrompt(res.promptToSend);
          }
        } catch (err) {
          pushNotice(err instanceof Error ? err.message : String(err), "error");
        } finally {
          setStatusActivity(null);
        }
        return;
      }

      setFeed((prev) =>
        appendBoundedFeed(prev, {
          id: nextId(),
          kind: "user",
          text: trimmed,
          agent: runtime.getActiveAgent().name,
        })
      );
      setBusy(true);
      streamTextRef.current = "";
      streamThinkingRef.current = "";
      streamDirtyRef.current = false;
      toolProgressBufferRef.current.clear();
      setStreamText("");
      setStreamThinking("");

      try {
        await runtime.runTurn(trimmed);
      } catch (err) {
        pushNotice(
          `Error: ${err instanceof Error ? err.message : String(err)}`,
          "error"
        );
      } finally {
        setBusy(false);
        streamTextRef.current = "";
        streamThinkingRef.current = "";
        streamDirtyRef.current = false;
        toolProgressBufferRef.current.clear();
        setStreamText("");
        setStreamThinking("");
        setRunningTools([]);
      }
    },
    [runtime, pushNotice, exit]
  );

  // Fire initial prompt if supplied via CLI args
  const sentInitialRef = useRef(false);
  useEffect(() => {
    if (initialPrompt && !sentInitialRef.current) {
      sentInitialRef.current = true;
      void submitPrompt(initialPrompt);
    }
  }, [initialPrompt, submitPrompt]);

  // Global keyboard handler (inactive while an overlay or permission modal is open)
  useInput(
    (ch, key) => {
      if (pendingPerm || overlay !== "none") return;

      if (key.ctrl && ch === "c") {
        if (busy) {
          runtime.abort();
          pushNotice("Aborted current operation.", "warn");
          return;
        }
        const now = Date.now();
        if (now - lastCtrlCRef.current < 1500) {
          runtime.shutdown().finally(() => exit());
        } else {
          lastCtrlCRef.current = now;
          pushNotice("Press Ctrl+C again within 1.5s to exit (or type /exit).", "info");
        }
        return;
      }

      if (key.escape && busy) {
        runtime.abort();
        pushNotice("Aborted current turn.", "warn");
        return;
      }

      if (key.tab && !busy && !statusActivity) {
        const next = runtime.cycleAgent();
        pushNotice(`Switched agent mode -> ${next.badge ?? next.name.toUpperCase()}`, "info");
        return;
      }

      if (key.ctrl && ch === "m" && !busy && !statusActivity) {
        setOverlay("model_picker");
        return;
      }

      if (key.ctrl && ch === "t") {
        setShowThinking((s) => !s);
        return;
      }

      if (key.ctrl && ch === "o") {
        setExpandTools((e) => !e);
        return;
      }

      if (key.ctrl && ch === "l") {
        setFeed([
          {
            id: nextId(),
            kind: "banner",
            text: `Anvil • Session ${runtime.session.id}`,
          },
        ]);
        return;
      }

      if (busy || statusActivity) return;

      if (key.return) {
        const toSend = input;
        setInput("");
        void submitPrompt(toSend);
        return;
      }

      if (key.upArrow) {
        if (history.length > 0) {
          const nextIdx = Math.min(history.length - 1, historyIdx + 1);
          setHistoryIdx(nextIdx);
          setInput(history[nextIdx]);
        }
        return;
      }

      if (key.downArrow) {
        if (historyIdx > 0) {
          const nextIdx = historyIdx - 1;
          setHistoryIdx(nextIdx);
          setInput(history[nextIdx]);
        } else {
          setHistoryIdx(-1);
          setInput("");
        }
        return;
      }

      if (key.backspace || key.delete) {
        setInput((prev) => prev.slice(0, -1));
        return;
      }

      if (key.ctrl && ch === "u") {
        setInput("");
        return;
      }

      if (!key.ctrl && !key.meta && ch) {
        setInput((prev) => prev + ch);
      }
    },
    { isActive: !pendingPerm && overlay === "none" }
  );

  // Debounced, memoized slash command inline suggestions
  const slashMatches = useMemo(() => {
    if (!debouncedSlashInput.startsWith("/") || debouncedSlashInput.includes(" ")) {
      return [];
    }
    const prefix = debouncedSlashInput.slice(1).toLowerCase();
    return [
      ...BUILTIN_SLASH_COMMANDS.map((c) => ({ name: c.name, desc: c.description })),
      ...runtime.extensions.getCommands().map((c) => ({ name: c.name, desc: c.description })),
    ]
      .filter((c) => c.name.startsWith(prefix))
      .slice(0, 5);
  }, [debouncedSlashInput, runtime]);

  const connectedMcpCount = mcpServers.filter((s) => s.status === "connected").length;
  const totalMcpTools = mcpServers.reduce((acc, s) => acc + s.tools.length, 0);
  const ctxInfo = runtime.getContextBreakdown();
  const totalUsage = runtime.session.getTotalUsage();
  const openTodos = todos.filter((t) => t.status !== "completed" && t.status !== "cancelled").length;
  const shortCwd = runtime.cwd.startsWith(os.homedir())
    ? `~${runtime.cwd.slice(os.homedir().length)}`
    : runtime.cwd;
  const branch = runtime.getGitBranch();
  const miniFilled = Math.round((ctxInfo.percentUsed / 100) * 10);
  const miniBar = `${"█".repeat(miniFilled)}${"░".repeat(10 - miniFilled)}`;
  const fmtTok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

  return (
    <TuiErrorBoundary label="AnvilApp">
      <Box flexDirection="column" width="100%">
        {/* Static completed transcript items (bounded to MAX_FEED_ITEMS to prevent memory bloat) */}
        <Static items={feed}>
          {(item) => {
            if (item.kind === "banner") {
              return (
                <Box
                  key={item.id}
                  borderStyle="round"
                  borderColor="cyan"
                  paddingX={2}
                  marginBottom={1}
                  flexDirection="column"
                >
                  <Text bold color="cyan">
                    ⚒ ANVIL — Extensible Local Agentic Harness
                  </Text>
                  <Text dimColor>{item.text}</Text>
                  <Text dimColor>
                    Workspace: {runtime.cwd}
                    {runtime.getGitBranch() ? ` (${runtime.getGitBranch()})` : ""} • Type /help for commands • Tab to switch BUILD/PLAN
                  </Text>
                </Box>
              );
            }

            if (item.kind === "user") {
              return (
                <Box key={item.id} marginTop={1} flexDirection="column">
                  <Text bold color="blue">
                    ❯ You <Text dimColor>[{item.agent}]</Text>
                  </Text>
                  <Box paddingLeft={2}>
                    <Text>{item.text}</Text>
                  </Box>
                </Box>
              );
            }

            if (item.kind === "assistant") {
              return (
                <Box key={item.id} marginTop={1} flexDirection="column">
                  <Text bold color="green">
                    ◆ Anvil {item.model ? <Text dimColor>({item.model})</Text> : null}
                  </Text>
                  {showThinking && item.thinking ? (
                    <Box
                      paddingLeft={2}
                      marginBottom={0}
                      borderStyle="single"
                      borderLeft={true}
                      borderTop={false}
                      borderRight={false}
                      borderBottom={false}
                      borderColor="gray"
                    >
                      <Text dimColor italic>
                        [thinking] {item.thinking.slice(0, 600)}
                        {item.thinking.length > 600 ? "..." : ""}
                      </Text>
                    </Box>
                  ) : null}
                  {item.text ? (
                    <Box paddingLeft={2}>
                      <TuiErrorBoundary label="markdown">
                        <MarkdownText text={item.text} />
                      </TuiErrorBoundary>
                    </Box>
                  ) : null}
                </Box>
              );
            }

            if (item.kind === "tool") {
              return (
                <Box key={item.id} paddingLeft={2}>
                  <ToolCard item={item.tool} expanded={expandTools} />
                </Box>
              );
            }

            return (
              <Box key={item.id} paddingLeft={1}>
                <Text
                  color={
                    item.level === "error"
                      ? "red"
                      : item.level === "warn"
                      ? "yellow"
                      : "gray"
                  }
                >
                  {item.level === "error" ? "✗ " : item.level === "warn" ? "⚠ " : "ℹ "}
                  {item.text}
                </Text>
              </Box>
            );
          }}
        </Static>

        {/* Live streaming response area (throttled at ~25fps) */}
        {busy && (
          <Box flexDirection="column" marginTop={1}>
            <Text bold color="cyan">
              ◆ Anvil <Text dimColor>(streaming... Esc to abort)</Text>
            </Text>
            {showThinking && streamThinking ? (
              <Box paddingLeft={2}>
                <Text dimColor italic>
                  [thinking] {streamThinking.slice(-400)}
                </Text>
              </Box>
            ) : null}
            {streamText ? (
              <Box paddingLeft={2}>
                <TuiErrorBoundary label="stream-markdown">
                  <MarkdownText text={streamText} />
                </TuiErrorBoundary>
              </Box>
            ) : null}
            {runningTools.map((t) => (
              <Box key={t.id} paddingLeft={2}>
                <ToolCard item={t} expanded={expandTools} />
              </Box>
            ))}
          </Box>
        )}

        {/* Modal overlays */}
        {pendingPerm && (
          <PermissionOverlay
            request={pendingPerm.request}
            onResolve={(decision) => {
              const resolver = pendingPerm.resolve;
              setPendingPerm(null);
              resolver(decision);
            }}
          />
        )}

        {overlay === "model_picker" && (
          <ModelPickerOverlay
            currentModel={activeModel}
            loadModels={() => runtime.router.discoverModels(true)}
            onSelect={async (spec) => {
              await handleModelSwitch(spec);
              setOverlay("none");
            }}
            onClose={() => setOverlay("none")}
          />
        )}

        {overlay === "mcp" && (
          <McpOverlay
            servers={mcpServers}
            onReload={async () => {
              setStatusActivity("Reloading MCP servers...");
              try {
                await runtime.mcp.reload();
                pushNotice("MCP servers hot-reloaded.", "info");
              } catch (err) {
                pushNotice(
                  `MCP reload failed: ${err instanceof Error ? err.message : String(err)}`,
                  "error"
                );
              } finally {
                setStatusActivity(null);
              }
            }}
            onClose={() => setOverlay("none")}
          />
        )}

        {overlay === "sessions" && (
          <SessionPickerOverlay
            sessions={SessionStore.listSessions(runtime.cwd)}
            currentSessionId={runtime.session.id}
            onSelect={(sid) => {
              try {
                runtime.switchSession(sid);
                setFeed(hydrateFeedFromSession(runtime, `Resumed session ${sid}`));
                pushNotice(`Resumed session ${sid}`, "info");
              } catch (err) {
                pushNotice(
                  `Failed to resume session ${sid}: ${err instanceof Error ? err.message : String(err)}`,
                  "error"
                );
              }
              setOverlay("none");
            }}
            onClose={() => setOverlay("none")}
          />
        )}

        {/* Live Task Plan Checklist (shown when agent plans multi-step work via todo_write) */}
        {todos.length > 0 && (
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor={openTodos > 0 ? "cyan" : "green"}
            paddingX={1}
            marginTop={1}
          >
            <Box justifyContent="space-between">
              <Text bold color={openTodos > 0 ? "cyan" : "green"}>
                {openTodos > 0 ? "Task Plan" : "✓ Plan Complete"} (
                {todos.filter((t) => t.status === "completed").length}/{todos.length})
              </Text>
              <Text dimColor>/todos</Text>
            </Box>
            {openTodos > 0 &&
              todos.slice(0, 8).map((item) => {
                const icon =
                  item.status === "completed"
                    ? "✓"
                    : item.status === "in_progress"
                    ? "◉"
                    : item.status === "cancelled"
                    ? "✕"
                    : "○";
                const color =
                  item.status === "completed"
                    ? "green"
                    : item.status === "in_progress"
                    ? "cyan"
                    : "gray";
                return (
                  <Text
                    key={item.id}
                    color={color}
                    bold={item.status === "in_progress"}
                    dimColor={item.status === "completed" || item.status === "cancelled"}
                  >
                    {"  "}
                    {icon} {item.content}
                  </Text>
                );
              })}
          </Box>
        )}

        {/* Top status bar above input */}
        <Box
          marginTop={1}
          borderStyle="round"
          borderColor={
            activeMode === "plan"
              ? "yellow"
              : activeMode === "explore"
              ? "cyan"
              : yolo
              ? "magenta"
              : "cyan"
          }
          flexDirection="column"
          paddingX={1}
        >
          <Box justifyContent="space-between">
            <Box gap={1}>
              <Text
                bold
                color="black"
                backgroundColor={
                  activeMode === "plan"
                    ? "yellow"
                    : activeMode === "explore"
                    ? "cyan"
                    : "green"
                }
              >
                {" "}
                {activeMode.toUpperCase()}{" "}
              </Text>
              <Text
                bold
                color="black"
                backgroundColor={activeAgent.name === "default" ? "magenta" : "cyan"}
              >
                {" "}
                {activeAgent.badge ?? activeAgent.name.toUpperCase()}{" "}
              </Text>
              <Text bold color="white">
                {activeModel}
              </Text>
              {yolo && (
                <Text bold color="black" backgroundColor="magenta">
                  {" "}YOLO{" "}
                </Text>
              )}
              {statusActivity && (
                <Text color="yellow"> ⠋ {statusActivity}</Text>
              )}
            </Box>
            <Box gap={2}>
              <Text dimColor>
                MCP:{connectedMcpCount}/{mcpServers.length} ({totalMcpTools}t)
              </Text>
              <Text dimColor>
                {path.basename(runtime.cwd)}
                {runtime.getGitBranch() ? `:${runtime.getGitBranch()}` : ""}
              </Text>
            </Box>
          </Box>

          {/* Prompt input row */}
          <Box marginTop={0}>
            <Text color={busy || statusActivity ? "gray" : "cyan"} bold>
              {busy || statusActivity ? "⋯ " : "❯ "}
            </Text>
            <Text>
              {statusActivity ? (
                <Text color="yellow">{statusActivity}</Text>
              ) : busy ? (
                <Text dimColor>Working... (press Esc to cancel)</Text>
              ) : (
                <>
                  {input}
                  <Text color="cyan">█</Text>
                </>
              )}
            </Text>
          </Box>
        </Box>

        {/* Debounced slash command inline autocomplete hints */}
        {slashMatches.length > 0 && (
          <Box flexDirection="column" paddingLeft={2}>
            {slashMatches.map((m) => (
              <Text key={m.name} dimColor>
                <Text color="cyan">/{m.name.padEnd(14)}</Text> {m.desc}
              </Text>
            ))}
          </Box>
        )}

        {/* Customizable statusline footer (/statusline [full|compact|minimal|off]) */}
        {statuslineMode !== "off" && (
          <Box flexDirection="column" paddingX={1}>
            <Box justifyContent="space-between">
              <Text dimColor>
                <Text color="cyan">{shortCwd}</Text>
                {branch ? <Text color="magenta"> ({branch})</Text> : null}
                {statuslineMode === "full" && (
                  <>
                    {" • "}in:{fmtTok(totalUsage.inputTokens)} out:{fmtTok(totalUsage.outputTokens)}
                    {totalUsage.cacheReadTokens ? ` cache:${fmtTok(totalUsage.cacheReadTokens)}` : ""}
                  </>
                )}
              </Text>
              <Text dimColor>
                {statuslineMode !== "minimal" && (
                  <>
                    <Text color={runtime.native.isAvailable() ? "green" : "gray"}>
                      {runtime.native.isAvailable() ? "rust" : "js"}
                    </Text>
                    {tokensPerSec > 0 ? ` • ~${tokensPerSec} tok/s` : ""}
                    {" • "}
                  </>
                )}
                {statuslineMode === "full" ? `[${miniBar}] ` : ""}
                ctx ~{fmtTok(ctxInfo.totalEstimatedTokens)}/{fmtTok(ctxInfo.contextWindow)} ({ctxInfo.percentUsed}%)
                {statuslineMode !== "minimal" && totalUsage.costUsd
                  ? ` • $${totalUsage.costUsd.toFixed(4)}`
                  : ""}
                {statuslineMode === "full" && openTodos > 0 ? ` • ${openTodos} todos` : ""}
              </Text>
            </Box>
            {statuslineMode === "full" && (
              <Text dimColor>
                Tab:mode • Ctrl+M:model • Ctrl+T:thinking({showThinking ? "on" : "off"}) • Ctrl+O:tools({expandTools ? "full" : "compact"}) • /context • /statusline • /compact • /clear
              </Text>
            )}
          </Box>
        )}
      </Box>
    </TuiErrorBoundary>
  );
};
