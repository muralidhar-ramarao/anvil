import React from "react";
import { Box, Text } from "ink";

/**
 * Renders unified diff text with semantic ANSI colors (+ green, - red, @@ cyan).
 */
export const DiffView: React.FC<{ diff: string; maxLines?: number }> = React.memo(({
  diff,
  maxLines = 28,
}) => {
  const lines = diff.split(/\r?\n/);
  const visible = lines.slice(0, maxLines);
  const remaining = lines.length - visible.length;

  return (
    <Box flexDirection="column" marginTop={0} paddingLeft={1}>
      {visible.map((line, i) => {
        if (line.startsWith("+++") || line.startsWith("---")) {
          return (
            <Text key={i} dimColor bold>
              {line}
            </Text>
          );
        }
        if (line.startsWith("@@")) {
          return (
            <Text key={i} color="cyan">
              {line}
            </Text>
          );
        }
        if (line.startsWith("+")) {
          return (
            <Text key={i} color="green">
              {line}
            </Text>
          );
        }
        if (line.startsWith("-")) {
          return (
            <Text key={i} color="red">
              {line}
            </Text>
          );
        }
        return (
          <Text key={i} dimColor>
            {line}
          </Text>
        );
      })}
      {remaining > 0 && (
        <Text dimColor italic>
          ... +{remaining} more diff lines (Ctrl+O to expand)
        </Text>
      )}
    </Box>
  );
});

interface TextSegment {
  text: string;
  code?: boolean;
  bold?: boolean;
}

function parseInline(line: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const regex = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  for (const match of line.matchAll(regex)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      segments.push({ text: line.slice(lastIndex, idx) });
    }
    const token = match[0];
    if (token.startsWith("`")) {
      segments.push({ text: token.slice(1, -1), code: true });
    } else if (token.startsWith("**")) {
      segments.push({ text: token.slice(2, -2), bold: true });
    }
    lastIndex = idx + token.length;
  }
  if (lastIndex < line.length) {
    segments.push({ text: line.slice(lastIndex) });
  }
  return segments;
}

const InlineLine: React.FC<{ line: string }> = ({ line }) => {
  const segments = parseInline(line);
  return (
    <Text>
      {segments.map((seg, i) =>
        seg.code ? (
          <Text key={i} color="yellow">
            {seg.text}
          </Text>
        ) : seg.bold ? (
          <Text key={i} bold>
            {seg.text}
          </Text>
        ) : (
          <Text key={i}>{seg.text}</Text>
        )
      )}
    </Text>
  );
};

/**
 * Lightweight, flicker-free terminal Markdown renderer for Ink.
 */
export const MarkdownText: React.FC<{ text: string }> = React.memo(({ text }) => {
  const lines = text.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];

  let inCode = false;
  let codeLang = "";
  let codeLines: string[] = [];
  let keyCounter = 0;

  const flushCode = () => {
    const content = codeLines.join("\n");
    blocks.push(
      <Box
        key={`code-${keyCounter++}`}
        flexDirection="column"
        borderStyle="round"
        borderColor="gray"
        paddingX={1}
        marginY={0}
      >
        {codeLang ? (
          <Text dimColor color="cyan">
            {codeLang}
          </Text>
        ) : null}
        <Text color="whiteBright">{content}</Text>
      </Box>
    );
    codeLines = [];
    codeLang = "";
  };

  for (const line of lines) {
    if (line.trimStart().startsWith("```")) {
      if (!inCode) {
        inCode = true;
        codeLang = line.trimStart().slice(3).trim();
      } else {
        inCode = false;
        flushCode();
      }
      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    const headingMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      blocks.push(
        <Text key={`h-${keyCounter++}`} bold color="cyan">
          {headingMatch[2]}
        </Text>
      );
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const bulletContent = line.replace(/^\s*[-*]\s+/, "");
      const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
      blocks.push(
        <Box key={`li-${keyCounter++}`} paddingLeft={Math.min(indent, 6)}>
          <Text color="cyan">• </Text>
          <InlineLine line={bulletContent} />
        </Box>
      );
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      blocks.push(
        <Text key={`hr-${keyCounter++}`} dimColor>
          {"─".repeat(48)}
        </Text>
      );
      continue;
    }

    blocks.push(<InlineLine key={`p-${keyCounter++}`} line={line} />);
  }

  // Render open fenced code block while streaming
  if (inCode && codeLines.length > 0) {
    flushCode();
  }

  return <Box flexDirection="column">{blocks}</Box>;
});
