import React, { useEffect, useState } from "react";
import { Box, Text } from "ink";
import { TuiErrorBoundary } from "./ErrorBoundary.js";
import { DiffView } from "./markdown.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface ToolCardItem {
  id: string;
  name: string;
  target: string;
  status: "running" | "done" | "error" | "denied";
  output?: string;
  diff?: string;
  progress?: string;
  durationMs?: number;
}

export const ToolCard: React.FC<{
  item: ToolCardItem;
  expanded: boolean;
}> = React.memo(({ item, expanded }) => {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    if (item.status !== "running") return;
    const timer = setInterval(() => {
      setFrame((f) => (f + 1) % SPINNER_FRAMES.length);
    }, 90);
    return () => clearInterval(timer);
  }, [item.status]);

  const icon =
    item.status === "running"
      ? SPINNER_FRAMES[frame]
      : item.status === "done"
      ? "✓"
      : item.status === "denied"
      ? "⊘"
      : "✗";

  const color =
    item.status === "running"
      ? "cyan"
      : item.status === "done"
      ? "green"
      : item.status === "denied"
      ? "yellow"
      : "red";

  const displayName = item.name.startsWith("mcp__")
    ? item.name.replace(/^mcp__/, "mcp:").replace(/__/, ":")
    : item.name;

  const durationLabel =
    item.durationMs !== undefined
      ? item.durationMs >= 1000
        ? `${(item.durationMs / 1000).toFixed(1)}s`
        : `${item.durationMs}ms`
      : "";

  const previewText = item.status === "running" ? item.progress : item.output;
  const previewLines = previewText ? previewText.trimEnd().split(/\r?\n/) : [];
  const maxLines = expanded ? 60 : 5;
  const shownLines =
    item.status === "running"
      ? previewLines.slice(-4)
      : previewLines.slice(0, maxLines);

  return (
    <TuiErrorBoundary label={`tool:${displayName}`}>
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor={item.status === "error" ? "red" : item.status === "denied" ? "yellow" : "gray"}
        paddingX={1}
        marginY={0}
      >
        <Box justifyContent="space-between">
          <Box>
            <Text color={color} bold>
              {icon} {displayName}
            </Text>
            {item.target ? (
              <Text dimColor> {item.target.slice(0, 72)}</Text>
            ) : null}
          </Box>
          {durationLabel ? <Text dimColor>{durationLabel}</Text> : null}
        </Box>

        {item.diff ? (
          <DiffView diff={item.diff} maxLines={expanded ? 120 : 18} />
        ) : shownLines.length > 0 ? (
          <Box flexDirection="column" paddingLeft={1}>
            {shownLines.map((line, i) => (
              <Text
                key={i}
                dimColor={item.status !== "error"}
                color={item.status === "error" ? "red" : undefined}
              >
                {line.slice(0, 140)}
              </Text>
            ))}
            {previewLines.length > shownLines.length && (
              <Text dimColor italic>
                ... +{previewLines.length - shownLines.length} more lines (Ctrl+O to toggle)
              </Text>
            )}
          </Box>
        ) : null}
      </Box>
    </TuiErrorBoundary>
  );
});
