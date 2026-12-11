import { computeLineHash } from "../native/bridge.js";

export interface HashAnchor {
  line: number; // 1-indexed
  hash: string; // 3-hex-char FNV-1a hash
}

export interface HashEditHunk {
  /** Single line anchor `"42:a3f"` or range start anchor */
  start: string;
  /** Optional inclusive end anchor `"48:c12"` (defaults to `start`) */
  end?: string;
  /** Replacement content (use `""` to delete lines; or insert_after/insert_before mode) */
  replacement: string;
  /** Operation mode: replace (default), insert_after, insert_before */
  mode?: "replace" | "insert_after" | "insert_before";
}

export function parseAnchor(raw: string): HashAnchor | null {
  const match = raw.trim().match(/^(\d+):([0-9a-fA-F]{3})$/);
  if (!match) return null;
  const line = Number(match[1]);
  if (!Number.isInteger(line) || line < 1) return null;
  return { line, hash: match[2].toLowerCase() };
}

export function formatHashLine(lineNum: number, text: string, hash?: string): string {
  const h = hash ?? computeLineHash(text);
  return `${String(lineNum).padStart(5, " ")}:${h} | ${text}`;
}

/**
 * Applies one or more hash-anchored edit hunks atomically while preserving original
 * CRLF vs LF line endings and rejecting stale/mismatched line hashes cleanly.
 */
export function applyHashEdits(
  originalContent: string,
  hunks: HashEditHunk[]
): { ok: true; content: string; appliedCount: number } | { ok: false; error: string } {
  if (hunks.length === 0) {
    return { ok: false, error: "At least one edit hunk is required." };
  }

  const eol = originalContent.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingNewline = originalContent.endsWith("\n");
  const lines = originalContent.split(/\r?\n/);

  interface ResolvedHunk {
    startIdx: number; // 0-indexed
    endIdx: number; // 0-indexed inclusive
    mode: "replace" | "insert_after" | "insert_before";
    replacementLines: string[];
  }

  const resolved: ResolvedHunk[] = [];

  for (let i = 0; i < hunks.length; i++) {
    const h = hunks[i];
    const startAnchor = parseAnchor(h.start);
    if (!startAnchor) {
      return {
        ok: false,
        error: `Hunk #${i + 1}: invalid start anchor "${h.start}". Expected "<line>:<3-hex-hash>" (e.g. "42:a3f") from \`read\`.`,
      };
    }

    const endAnchor = h.end ? parseAnchor(h.end) : startAnchor;
    if (!endAnchor) {
      return {
        ok: false,
        error: `Hunk #${i + 1}: invalid end anchor "${h.end}". Expected "<line>:<3-hex-hash>".`,
      };
    }

    if (endAnchor.line < startAnchor.line) {
      return {
        ok: false,
        error: `Hunk #${i + 1}: end line ${endAnchor.line} is before start line ${startAnchor.line}.`,
      };
    }

    if (startAnchor.line > lines.length || endAnchor.line > lines.length) {
      return {
        ok: false,
        error: `Hunk #${i + 1}: line range ${startAnchor.line}-${endAnchor.line} exceeds file length (${lines.length} lines).`,
      };
    }

    const startLineText = lines[startAnchor.line - 1];
    const actualStartHash = computeLineHash(startLineText);
    if (actualStartHash !== startAnchor.hash) {
      return {
        ok: false,
        error: `Hash mismatch at line ${startAnchor.line}: expected ${startAnchor.hash}, actual ${actualStartHash} ("${startLineText.trim().slice(0, 60)}"). Re-read the file to get fresh anchors.`,
      };
    }

    if (endAnchor.line !== startAnchor.line) {
      const endLineText = lines[endAnchor.line - 1];
      const actualEndHash = computeLineHash(endLineText);
      if (actualEndHash !== endAnchor.hash) {
        return {
          ok: false,
          error: `Hash mismatch at end line ${endAnchor.line}: expected ${endAnchor.hash}, actual ${actualEndHash} ("${endLineText.trim().slice(0, 60)}"). Re-read the file to get fresh anchors.`,
        };
      }
    }

    const mode = h.mode ?? "replace";
    const repLines =
      h.replacement === "" && mode === "replace"
        ? []
        : h.replacement.replace(/\r\n/g, "\n").split("\n");

    resolved.push({
      startIdx: startAnchor.line - 1,
      endIdx: endAnchor.line - 1,
      mode,
      replacementLines: repLines,
    });
  }

  // Sort bottom-to-top so applying earlier hunks doesn't shift line numbers of later ones
  resolved.sort((a, b) => b.startIdx - a.startIdx);

  // Check for overlapping ranges
  for (let i = 0; i < resolved.length - 1; i++) {
    const lower = resolved[i];
    const upper = resolved[i + 1];
    if (upper.endIdx >= lower.startIdx && upper.mode === "replace" && lower.mode === "replace") {
      return {
        ok: false,
        error: `Overlapping edit hunks detected around lines ${upper.startIdx + 1}-${lower.endIdx + 1}.`,
      };
    }
  }

  const mutable = [...lines];
  for (const h of resolved) {
    if (h.mode === "insert_before") {
      mutable.splice(h.startIdx, 0, ...h.replacementLines);
    } else if (h.mode === "insert_after") {
      mutable.splice(h.endIdx + 1, 0, ...h.replacementLines);
    } else {
      const deleteCount = h.endIdx - h.startIdx + 1;
      mutable.splice(h.startIdx, deleteCount, ...h.replacementLines);
    }
  }

  let output = mutable.join(eol);
  if (hadTrailingNewline && !output.endsWith("\n") && output.length > 0) {
    output += eol;
  }

  return { ok: true, content: output, appliedCount: resolved.length };
}
