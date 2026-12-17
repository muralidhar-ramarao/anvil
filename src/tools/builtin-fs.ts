import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import fg from "fast-glob";
import type { NativeBridge } from "../native/bridge.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { isBinaryBuffer, resolvePath, truncateOutput } from "./builtin-shared.js";
import { applyHashEdits, formatHashLine, type HashEditHunk } from "./hashline.js";

export function createFsTools(native: NativeBridge): ToolDefinition[] {
  const readTool: ToolDefinition = {
    name: "read",
    description:
      "Read a file from the filesystem with hash-anchored line numbers (`line:hash | content`) for zero-error `hash_edit` anchoring. Supports offset and limit.",
    category: "read",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute path to the file" },
        offset: { type: "number", description: "1-indexed starting line number (default: 1)" },
        limit: { type: "number", description: "Maximum number of lines to return (default: 400)" },
      },
      required: ["path"],
    },
    getTarget: (input) => String(input.path ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      const target = resolvePath(ctx.cwd, String(input.path ?? ""));
      if (!fs.existsSync(target)) {
        return { output: `File not found: ${target}`, isError: true };
      }
      const stat = fs.statSync(target);
      if (stat.isDirectory()) {
        return {
          output: `Path is a directory: ${target}. Use the \`ls\` tool instead.`,
          isError: true,
        };
      }

      const offset = Math.max(1, Number(input.offset ?? 1));
      const limit = Math.max(1, Math.min(2000, Number(input.limit ?? 400)));
      const rel = path.relative(ctx.cwd, target) || target;

      const nativeRes = await native.hashRead({ path: target, offset, limit });
      if (nativeRes) {
        if (nativeRes.binary) {
          return {
            output: `Binary file: ${target} (${nativeRes.sizeBytes ?? stat.size} bytes). Cannot display as text.`,
          };
        }
        const totalLines = nativeRes.totalLines ?? nativeRes.lines.length;
        const formatted = nativeRes.lines
          .map((l) => formatHashLine(l.line, l.text, l.hash))
          .join("\n");
        const eolTag = nativeRes.crlf ? " [CRLF]" : "";
        const utfTag = nativeRes.strictUtf8 === false ? " [lossy-utf8]" : "";
        const endLine = offset + Math.max(0, nativeRes.lines.length - 1);
        const header = `File: ${rel} (lines ${offset}-${endLine} of ${totalLines}${eolTag}${utfTag})`;
        return {
          output: truncateOutput(`${header}\n${formatted}`),
          metadata: { totalLines, shownLines: nativeRes.lines.length, native: true },
        };
      }

      const MAX_READ_BYTES = 10 * 1024 * 1024;
      if (stat.size > MAX_READ_BYTES) {
        return {
          output: `File exceeds 10 MB safety limit (${stat.size} bytes): ${target}`,
          isError: true,
        };
      }
      const buf = fs.readFileSync(target);
      if (isBinaryBuffer(buf)) {
        return {
          output: `Binary file: ${target} (${stat.size} bytes). Cannot display as text.`,
        };
      }
      const text = buf.toString("utf8");
      const crlf = text.includes("\r\n");
      const lines = text.split(/\r?\n/);
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      const formatted = slice
        .map((line, idx) => formatHashLine(offset + idx, line))
        .join("\n");

      const header = `File: ${rel} (lines ${offset}-${offset + slice.length - 1} of ${lines.length}${crlf ? " [CRLF]" : ""})`;
      return {
        output: truncateOutput(`${header}\n${formatted}`),
        metadata: { totalLines: lines.length, shownLines: slice.length, native: false },
      };
    },
  };

  const hashEditTool: ToolDefinition = {
    name: "hash_edit",
    description:
      "Perform atomic, hash-anchored line edits using `<line>:<hash>` anchors returned by `read` (e.g. `42:a3f`). Eliminates whitespace/indentation mismatch errors and preserves CRLF/LF.",
    category: "write",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file to edit" },
        hunks: {
          type: "array",
          description: "List of atomic edit hunks anchored by line:hash from `read`",
          items: {
            type: "object",
            properties: {
              start: { type: "string", description: "Start line anchor in `line:hash` format (e.g. `12:a3f`)" },
              end: { type: "string", description: "Optional inclusive end line anchor `line:hash` (defaults to start)" },
              replacement: { type: "string", description: "Replacement text (empty string deletes anchored lines in replace mode)" },
              mode: { type: "string", enum: ["replace", "insert_after", "insert_before"], description: "Edit mode (default: replace)" },
            },
            required: ["start", "replacement"],
          },
        },
      },
      required: ["path", "hunks"],
    },
    getTarget: (input) => String(input.path ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      const target = resolvePath(ctx.cwd, String(input.path ?? ""));
      if (!fs.existsSync(target)) {
        return { output: `File not found: ${target}`, isError: true };
      }

      const hunks = Array.isArray(input.hunks) ? (input.hunks as HashEditHunk[]) : [];
      const original = fs.readFileSync(target, "utf8");
      const res = applyHashEdits(original, hunks);

      if (!res.ok) {
        return { output: res.error, isError: true };
      }

      ctx.recordSnapshot({ path: target, existed: true, content: original });
      fs.writeFileSync(target, res.content, "utf8");

      const rel = path.relative(ctx.cwd, target) || target;
      const diff = createTwoFilesPatch(`a/${rel}`, `b/${rel}`, original, res.content, "", "", {
        context: 3,
      });

      return {
        output: `Applied ${res.appliedCount} hash-anchored hunk(s) to ${rel}.`,
        diff,
        metadata: { path: rel, hunks: res.appliedCount },
      };
    },
  };

  const writeTool: ToolDefinition = {
    name: "write",
    description:
      "Create a new file or overwrite an existing file with the provided content. Automatically creates parent directories.",
    category: "write",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file to write" },
        content: { type: "string", description: "Full content to write to the file" },
      },
      required: ["path", "content"],
    },
    getTarget: (input) => String(input.path ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      const target = resolvePath(ctx.cwd, String(input.path ?? ""));
      const newContent = String(input.content ?? "");
      const existed = fs.existsSync(target);
      const oldContent = existed ? fs.readFileSync(target, "utf8") : "";

      ctx.recordSnapshot({
        path: target,
        existed,
        content: existed ? oldContent : null,
      });

      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, newContent, "utf8");

      const rel = path.relative(ctx.cwd, target) || target;
      const diff = createTwoFilesPatch(
        existed ? `a/${rel}` : "/dev/null",
        `b/${rel}`,
        oldContent,
        newContent,
        "",
        "",
        { context: 3 }
      );

      return {
        output: `${existed ? "Updated" : "Created"} ${rel} (${newContent.split(/\r?\n/).length} lines)`,
        diff,
        metadata: { path: rel, created: !existed },
      };
    },
  };

  const editTool: ToolDefinition = {
    name: "edit",
    description:
      "Perform a surgical search-and-replace edit in a file. Fails if old_string is not found or matches multiple locations unless replace_all is true.",
    category: "write",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file to edit" },
        old_string: { type: "string", description: "Exact text to replace" },
        new_string: { type: "string", description: "Replacement text" },
        replace_all: { type: "boolean", description: "Replace all occurrences instead of requiring a unique match" },
      },
      required: ["path", "old_string", "new_string"],
    },
    getTarget: (input) => String(input.path ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      const target = resolvePath(ctx.cwd, String(input.path ?? ""));
      if (!fs.existsSync(target)) {
        return { output: `File not found: ${target}`, isError: true };
      }

      const oldStr = String(input.old_string ?? "");
      const newStr = String(input.new_string ?? "");
      const replaceAll = Boolean(input.replace_all);

      if (!oldStr) {
        return { output: "old_string must be non-empty", isError: true };
      }

      const original = fs.readFileSync(target, "utf8");
      let updated: string | null = null;

      if (original.includes(oldStr)) {
        const occurrences = original.split(oldStr).length - 1;
        if (occurrences > 1 && !replaceAll) {
          return {
            output: `Found ${occurrences} occurrences of old_string in ${target}. Provide more context, set replace_all: true, or use \`hash_edit\`.`,
            isError: true,
          };
        }
        updated = replaceAll
          ? original.split(oldStr).join(newStr)
          : original.replace(oldStr, newStr);
      } else {
        const fuzzy = fuzzyReplaceLines(original, oldStr, newStr);
        if (fuzzy) updated = fuzzy;
      }

      if (updated === null) {
        return {
          output: `Could not find old_string in ${target}. Re-read with \`read\` and consider using \`hash_edit\` with line:hash anchors.`,
          isError: true,
        };
      }

      ctx.recordSnapshot({ path: target, existed: true, content: original });
      fs.writeFileSync(target, updated, "utf8");

      const rel = path.relative(ctx.cwd, target) || target;
      const diff = createTwoFilesPatch(`a/${rel}`, `b/${rel}`, original, updated, "", "", {
        context: 3,
      });

      return {
        output: `Edited ${rel} successfully.`,
        diff,
        metadata: { path: rel },
      };
    },
  };

  const globTool: ToolDefinition = {
    name: "glob",
    description:
      "Find files matching a glob pattern (e.g. `src/**/*.ts`). Powered by native Rust `ignore` walker when available.",
    category: "read",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern to match" },
        cwd: { type: "string", description: "Optional base directory" },
        limit: { type: "number", description: "Max files to return (default: 200)" },
      },
      required: ["pattern"],
    },
    getTarget: (input) => String(input.pattern ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      const pattern = String(input.pattern ?? "**/*");
      const base = input.cwd ? resolvePath(ctx.cwd, String(input.cwd)) : ctx.cwd;
      const limit = Math.min(1000, Number(input.limit ?? 200));

      const nativeGlob = await native.glob({ pattern, cwd: base, limit });
      if (nativeGlob) {
        const extra =
          nativeGlob.total > nativeGlob.files.length
            ? `\n... and ${nativeGlob.total - nativeGlob.files.length} more files`
            : "";
        return {
          output:
            nativeGlob.files.length > 0
              ? nativeGlob.files.join("\n") + extra
              : `No files matched pattern "${pattern}"`,
          metadata: { count: nativeGlob.total, native: true },
        };
      }

      const matches = await fg(pattern, {
        cwd: base,
        dot: false,
        ignore: ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/target/**"],
        onlyFiles: true,
      });
      matches.sort();
      const shown = matches.slice(0, limit);
      const extra =
        matches.length > limit ? `\n... and ${matches.length - limit} more files` : "";
      return {
        output:
          shown.length > 0
            ? shown.join("\n") + extra
            : `No files matched pattern "${pattern}"`,
        metadata: { count: matches.length, native: false },
      };
    },
  };

  const grepTool: ToolDefinition = {
    name: "grep",
    description:
      "Search file contents using regex (powered by native Rust `ignore`+`regex` engine or ripgrep).",
    category: "read",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regex pattern to search for" },
        path: { type: "string", description: "Optional file or directory to search" },
        glob: { type: "string", description: "Optional file filter glob (e.g. '*.ts')" },
        ignore_case: { type: "boolean", description: "Case-insensitive search" },
      },
      required: ["pattern"],
    },
    getTarget: (input) => String(input.pattern ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      const pattern = String(input.pattern ?? "");
      const searchPath = input.path ? resolvePath(ctx.cwd, String(input.path)) : ctx.cwd;

      const nativeGrep = await native.grep({
        pattern,
        path: searchPath,
        glob: input.glob ? String(input.glob) : undefined,
        ignoreCase: Boolean(input.ignore_case),
        maxResults: 200,
      });
      if (nativeGrep) {
        const lines = nativeGrep.hits.map((h) => `${h.path}:${h.line}:${h.text}`);
        if (nativeGrep.truncated) lines.push("... [results truncated at 200 hits]");
        return {
          output: truncateOutput(lines.join("\n") || `No matches for "${pattern}"`),
          metadata: { hits: nativeGrep.hits.length, native: true },
        };
      }

      const args = [
        "--line-number",
        "--no-heading",
        "--color=never",
        "--max-count=50",
        "--glob=!node_modules/**",
        "--glob=!.git/**",
        "--glob=!target/**",
      ];
      if (input.ignore_case) args.push("--ignore-case");
      if (input.glob) args.push(`--glob=${String(input.glob)}`);
      args.push("--", pattern, searchPath);

      const rgResult = await runRipgrep(args, ctx.cwd, ctx.signal);
      if (rgResult !== null) {
        return {
          output: truncateOutput(rgResult || `No matches for "${pattern}"`),
        };
      }

      if (pattern.length > 500) {
        return { output: "Regex pattern exceeds 500 character safety limit.", isError: true };
      }
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, input.ignore_case ? "i" : "");
      } catch (err) {
        return {
          output: `Invalid regex: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
      const files = await fg(input.glob ? `**/${String(input.glob)}` : "**/*", {
        cwd: fs.statSync(searchPath).isDirectory() ? searchPath : path.dirname(searchPath),
        ignore: ["**/node_modules/**", "**/.git/**", "**/target/**"],
        onlyFiles: true,
      });
      const hits: string[] = [];
      for (const f of files.slice(0, 500)) {
        const full = path.join(searchPath, f);
        try {
          const buf = fs.readFileSync(full);
          if (isBinaryBuffer(buf)) continue;
          const lines = buf.toString("utf8").split(/\r?\n/);
          lines.forEach((line, idx) => {
            if (regex.test(line)) {
              hits.push(`${f}:${idx + 1}:${line}`);
            }
          });
        } catch {
          // ignore
        }
        if (hits.length >= 200) break;
      }
      return {
        output: truncateOutput(hits.join("\n") || `No matches for "${pattern}"`),
      };
    },
  };

  const lsTool: ToolDefinition = {
    name: "ls",
    description: "List directory contents up to a given depth.",
    category: "read",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (default: workspace root)" },
        depth: { type: "number", description: "Recursion depth (default: 2, max: 5)" },
      },
    },
    getTarget: (input) => String(input.path ?? "."),
    async execute(input, ctx): Promise<ToolResult> {
      const target = input.path ? resolvePath(ctx.cwd, String(input.path)) : ctx.cwd;
      if (!fs.existsSync(target)) {
        return { output: `Directory not found: ${target}`, isError: true };
      }
      const maxDepth = Math.max(1, Math.min(5, Number(input.depth ?? 2)));
      const lines: string[] = [];
      const ignore = new Set(["node_modules", ".git", "dist", "target", ".next", "__pycache__"]);

      function walk(dir: string, depth: number, prefix: string): void {
        if (depth > maxDepth || lines.length > 400) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        for (const entry of entries) {
          if (ignore.has(entry.name)) continue;
          const mark = entry.isDirectory() ? "/" : "";
          lines.push(`${prefix}${entry.name}${mark}`);
          if (entry.isDirectory() && depth < maxDepth) {
            walk(path.join(dir, entry.name), depth + 1, `${prefix}  `);
          }
          if (lines.length > 400) break;
        }
      }

      walk(target, 1, "");
      return { output: lines.join("\n") || "(empty directory)" };
    },
  };

  return [readTool, hashEditTool, writeTool, editTool, globTool, grepTool, lsTool];
}

function fuzzyReplaceLines(original: string, oldStr: string, newStr: string): string | null {
  const origLines = original.split("\n");
  const oldLines = oldStr.split("\n");
  if (oldLines.length === 0) return null;

  const trimmedOld = oldLines.map((l) => l.trim());
  const matches: number[] = [];

  for (let i = 0; i <= origLines.length - oldLines.length; i++) {
    let ok = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (origLines[i + j].trim() !== trimmedOld[j]) {
        ok = false;
        break;
      }
    }
    if (ok) matches.push(i);
  }

  if (matches.length !== 1) return null;
  const start = matches[0];
  const before = origLines.slice(0, start);
  const after = origLines.slice(start + oldLines.length);
  return [...before, ...newStr.split("\n"), ...after].join("\n");
}

function runRipgrep(args: string[], cwd: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn("rg", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    const onAbort = () => child.kill("SIGTERM");
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.on("error", () => {
      signal.removeEventListener("abort", onAbort);
      resolve(null);
    });
    child.on("close", (code) => {
      signal.removeEventListener("abort", onAbort);
      if (code === 0 || code === 1) {
        resolve(stdout.trim());
      } else {
        resolve(null);
      }
    });
  });
}
