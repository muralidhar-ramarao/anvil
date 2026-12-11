import React, { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import type {
  McpServerState,
  ModelInfo,
  PermissionDecision,
  PermissionRequest,
  SessionSummary,
} from "../types.js";

export const PermissionOverlay: React.FC<{
  request: PermissionRequest;
  onResolve: (decision: PermissionDecision) => void;
}> = ({ request, onResolve }) => {
  const [feedbackMode, setFeedbackMode] = useState(false);
  const [feedback, setFeedback] = useState("");

  useInput((input, key) => {
    if (feedbackMode) {
      if (key.return) {
        onResolve({ allowed: false, feedback: feedback.trim() || "Denied by user" });
      } else if (key.escape) {
        setFeedbackMode(false);
      } else if (key.backspace || key.delete) {
        setFeedback((f) => f.slice(0, -1));
      } else if (!key.ctrl && !key.meta && input) {
        setFeedback((f) => f + input);
      }
      return;
    }

    const ch = input.toLowerCase();
    if (ch === "y" || key.return) {
      onResolve({ allowed: true, scope: "once" });
    } else if (ch === "a") {
      onResolve({ allowed: true, scope: "session" });
    } else if (ch === "p") {
      onResolve({ allowed: true, scope: "pattern", pattern: request.target });
    } else if (ch === "n" || key.escape) {
      onResolve({ allowed: false, feedback: "User denied permission" });
    } else if (ch === "d") {
      setFeedbackMode(true);
    }
  });

  const argsPreview = JSON.stringify(request.input, null, 2)
    .split("\n")
    .slice(0, 8)
    .join("\n");

  return (
    <Box
      flexDirection="column"
      borderStyle="double"
      borderColor="yellow"
      paddingX={2}
      paddingY={1}
      marginY={1}
    >
      <Text bold color="yellow">
        Permission Required — {request.tool}
      </Text>
      <Box marginTop={1} flexDirection="column">
        <Text>
          Target: <Text color="cyan" bold>{request.target || "(none)"}</Text>
        </Text>
        <Text dimColor>{argsPreview}</Text>
      </Box>

      {feedbackMode ? (
        <Box marginTop={1} flexDirection="column">
          <Text color="red">Deny reason (Enter to send, Esc to cancel):</Text>
          <Text>
            {"> "}
            {feedback}█
          </Text>
        </Box>
      ) : (
        <Box marginTop={1} flexDirection="row" gap={2}>
          <Text color="green" bold>[y/Enter] Allow once</Text>
          <Text color="cyan">[a] Always ({request.tool})</Text>
          <Text color="blue">[p] Always pattern</Text>
          <Text color="red">[n] Deny</Text>
          <Text color="magenta">[d] Deny w/ note</Text>
        </Box>
      )}
    </Box>
  );
};

export const ModelPickerOverlay: React.FC<{
  currentModel: string;
  loadModels: () => Promise<ModelInfo[]>;
  onSelect: (spec: string) => Promise<void> | void;
  onClose: () => void;
}> = ({ currentModel, loadModels, onSelect, onClose }) => {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    let active = true;
    loadModels()
      .then((list) => {
        if (active) {
          setModels(list);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (active) {
          setLoadError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [loadModels]);

  const filtered = models.filter((m) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return `${m.provider}/${m.id} ${m.name ?? ""}`.toLowerCase().includes(q);
  });

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  useInput((input, key) => {
    if (switching) return;
    if (key.escape) {
      onClose();
      return;
    }
    if (key.upArrow) {
      setSelectedIdx((i) => Math.max(0, i - 1));
      return;
    }
    if (key.downArrow) {
      setSelectedIdx((i) => Math.min(Math.max(0, filtered.length - 1), i + 1));
      return;
    }
    if (key.return) {
      const picked = filtered[selectedIdx];
      const targetSpec = picked
        ? `${picked.provider}/${picked.id}`
        : query.trim();
      if (targetSpec) {
        setSwitching(true);
        Promise.resolve(onSelect(targetSpec)).catch((err) => {
          setLoadError(err instanceof Error ? err.message : String(err));
          setSwitching(false);
        });
      }
      return;
    }
    if (key.backspace || key.delete) {
      setQuery((q) => q.slice(0, -1));
      return;
    }
    if (!key.ctrl && !key.meta && input) {
      setQuery((q) => q + input);
    }
  });

  const windowStart = Math.max(0, selectedIdx - 6);
  const visible = filtered.slice(windowStart, windowStart + 12);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
      marginY={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          Model Picker (Enter to select, Esc to cancel)
        </Text>
        <Text dimColor>Current: {currentModel}</Text>
      </Box>

      <Box marginTop={1}>
        <Text color="yellow">Filter / custom spec: </Text>
        <Text>{query}█</Text>
      </Box>

      {loadError ? (
        <Box marginTop={1}>
          <Text color="red">✗ {loadError}</Text>
        </Box>
      ) : null}

      <Box flexDirection="column" marginTop={1}>
        {switching ? (
          <Text color="cyan">⠋ Switching model...</Text>
        ) : loading ? (
          <Text dimColor>⠋ Discovering models (catalog + local Ollama/OpenAI endpoints)...</Text>
        ) : visible.length === 0 ? (
          <Text dimColor>
            No catalog match. Press Enter to use custom spec "{query}".
          </Text>
        ) : (
          visible.map((m, idx) => {
            const actualIdx = windowStart + idx;
            const spec = `${m.provider}/${m.id}`;
            const isSelected = actualIdx === selectedIdx;
            const isCurrent = spec === currentModel;
            return (
              <Box key={spec} justifyContent="space-between">
                <Text
                  color={isSelected ? "black" : isCurrent ? "green" : undefined}
                  backgroundColor={isSelected ? "cyan" : undefined}
                  bold={isSelected || isCurrent}
                >
                  {isSelected ? "▶ " : "  "}
                  {spec}
                  {isCurrent ? " (active)" : ""}
                </Text>
                <Text dimColor>
                  {Math.round(m.contextWindow / 1000)}k
                  {m.supportsThinking ? " • thinking" : ""}
                </Text>
              </Box>
            );
          })
        )}
      </Box>
    </Box>
  );
};

export const McpOverlay: React.FC<{
  servers: McpServerState[];
  onReload: () => Promise<void>;
  onClose: () => void;
}> = ({ servers, onReload, onClose }) => {
  const [reloading, setReloading] = useState(false);

  useInput((input, key) => {
    if (key.escape || input.toLowerCase() === "q") {
      onClose();
    } else if (input.toLowerCase() === "r" && !reloading) {
      setReloading(true);
      onReload().finally(() => setReloading(false));
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="magenta"
      paddingX={2}
      paddingY={1}
      marginY={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="magenta">
          MCP Servers Dashboard
        </Text>
        <Text dimColor>[r] Hot-reload • [Esc] Close</Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {reloading ? (
          <Text color="yellow">Reloading all MCP connections...</Text>
        ) : servers.length === 0 ? (
          <Text dimColor>
            No MCP servers configured. Add `mcpServers` to anvil.json or .mcp.json.
          </Text>
        ) : (
          servers.map((srv) => {
            const dot =
              srv.status === "connected"
                ? "●"
                : srv.status === "connecting"
                ? "◐"
                : srv.status === "error"
                ? "✗"
                : "○";
            const color =
              srv.status === "connected"
                ? "green"
                : srv.status === "connecting"
                ? "yellow"
                : srv.status === "error"
                ? "red"
                : "gray";
            return (
              <Box key={srv.name} flexDirection="column" marginBottom={0}>
                <Box justifyContent="space-between">
                  <Text>
                    <Text color={color} bold>
                      {dot} {srv.name}
                    </Text>{" "}
                    <Text dimColor>({srv.config.transport ?? (srv.config.command ? "stdio" : "http")})</Text>
                  </Text>
                  <Text dimColor>
                    tools:{srv.tools.length} res:{srv.resources.length} prompts:{srv.prompts.length}
                  </Text>
                </Box>
                {srv.error && (
                  <Text color="red" dimColor>
                    {"  "}Error: {srv.error}
                  </Text>
                )}
              </Box>
            );
          })
        )}
      </Box>
    </Box>
  );
};

export const SessionPickerOverlay: React.FC<{
  sessions: SessionSummary[];
  currentSessionId: string;
  onSelect: (sessionId: string) => void;
  onClose: () => void;
}> = ({ sessions, currentSessionId, onSelect, onClose }) => {
  const [selectedIdx, setSelectedIdx] = useState(0);

  useInput((_input, key) => {
    if (key.escape) {
      onClose();
    } else if (key.upArrow) {
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (key.downArrow) {
      setSelectedIdx((i) => Math.min(Math.max(0, sessions.length - 1), i + 1));
    } else if (key.return && sessions[selectedIdx]) {
      onSelect(sessions[selectedIdx].id);
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="blue"
      paddingX={2}
      paddingY={1}
      marginY={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="blue">
          Saved Sessions (Enter to resume, Esc to close)
        </Text>
        <Text dimColor>{sessions.length} total</Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {sessions.length === 0 ? (
          <Text dimColor>No saved sessions yet.</Text>
        ) : (
          sessions.slice(0, 12).map((s, idx) => {
            const isSel = idx === selectedIdx;
            const isCur = s.id === currentSessionId;
            return (
              <Box key={s.id} justifyContent="space-between">
                <Text
                  color={isSel ? "black" : isCur ? "green" : undefined}
                  backgroundColor={isSel ? "blue" : undefined}
                >
                  {isSel ? "▶ " : "  "}
                  {s.title.slice(0, 48)}
                  {isCur ? " (current)" : ""}
                </Text>
                <Text dimColor>
                  {s.messageCount} msgs • {new Date(s.updatedAt).toLocaleDateString()}
                </Text>
              </Box>
            );
          })
        )}
      </Box>
    </Box>
  );
};
