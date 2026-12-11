import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import fg from "fast-glob";
import { getNativeBridge } from "../native/bridge.js";
import { scrubChildEnv } from "../security/env.js";
import { safeWebFetch } from "../security/network.js";
import type { TodoItem, ToolDefinition, ToolResult } from "../types.js";
import { applyHashEdits, formatHashLine, type HashEditHunk } from "./hashline.js";

const MAX_OUTPUT_CHARS = 30_000;

function truncateOutput(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.65);
  const tail = limit - head;
  const omitted = text.length - limit;
  return `${text.slice(0, head)}\n\n... [${omitted} characters omitted] ...\n\n${text.slice(-tail)}`;
}

function resolvePath(cwd: string, filePath: string): string {
  if (path.isAbsolute(filePath)) return filePath;
  return path.resolve(cwd, filePath);
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export interface BuiltinToolsOptions {
  useNativePty?: () => boolean;
}

export function createBuiltinTools(opts: BuiltinToolsOptions = {}): ToolDefinition[] {
  const native = getNativeBridge();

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
        offset: {
          type: "number",
          description: "1-indexed starting line number (default: 1)",
        },
        limit: {
          type: "number",
          description: "Maximum number of lines to return (default: 400)",
        },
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

      // Try native Rust strict UTF-8 hashline reader first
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

      // Pure-TS fallback (exact same FNV-1a hashes)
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
              start: {
                type: "string",
                description: "Start line anchor in `line:hash` format (e.g. `12:a3f`)",
              },
              end: {
                type: "string",
                description: "Optional inclusive end line anchor `line:hash` (defaults to start)",
              },
              replacement: {
                type: "string",
                description: "Replacement text (empty string deletes anchored lines in replace mode)",
              },
              mode: {
                type: "string",
                enum: ["replace", "insert_after", "insert_before"],
                description: "Edit mode (default: replace)",
              },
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
        replace_all: {
          type: "boolean",
          description: "Replace all occurrences instead of requiring a unique match",
        },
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
        if (fuzzy) {
          updated = fuzzy;
        }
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

  const bashTool: ToolDefinition = {
    name: "bash",
    description:
      "Run a shell command in the workspace directory using a native Rust PTY (with process-group timeout reaping & ANSI cleaning) or bash fallback.",
    category: "exec",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute" },
        cwd: {
          type: "string",
          description: "Optional working directory (defaults to workspace root)",
        },
        timeout_ms: {
          type: "number",
          description: "Command timeout in milliseconds (default: 60000)",
        },
      },
      required: ["command"],
    },
    getTarget: (input) => String(input.command ?? "").trim(),
    async execute(input, ctx): Promise<ToolResult> {
      const command = String(input.command ?? "");
      const cwd = input.cwd ? resolvePath(ctx.cwd, String(input.cwd)) : ctx.cwd;
      const timeoutMs = Math.max(1000, Math.min(600_000, Number(input.timeout_ms ?? 60_000)));

      // 1. Prefer native Rust PTY when available and enabled
      if (opts.useNativePty?.() !== false) {
        const ptyRes = await native.ptyExec({
          command,
          cwd,
          timeoutMs,
          signal: ctx.signal,
          onProgress: ctx.onProgress,
          stripAnsi: true,
        });
        if (ptyRes) {
          const suffix = ptyRes.aborted
            ? "\n[Command aborted]"
            : ptyRes.timedOut
            ? `\n[Command timed out after ${timeoutMs}ms — process group terminated]`
            : `\n[Exit code: ${ptyRes.exitCode}]`;
          return {
            output: truncateOutput((ptyRes.output.trimEnd() || "(no output)") + suffix),
            isError: ptyRes.aborted || ptyRes.timedOut || ptyRes.exitCode !== 0,
            metadata: {
              exitCode: ptyRes.exitCode,
              timedOut: ptyRes.timedOut,
              aborted: ptyRes.aborted,
              pty: true,
            },
          };
        }
      }

      // 2. Fallback to standard Node child_process (with scrubbed secrets)
      return new Promise<ToolResult>((resolve) => {
        const child = spawn("bash", ["-c", command], {
          cwd,
          env: { ...scrubChildEnv(process.env), PAGER: "cat", CI: "true" },
          stdio: ["ignore", "pipe", "pipe"],
        });

        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let aborted = false;

        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 2000).unref();
        }, timeoutMs);

        const onAbort = () => {
          aborted = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 1000).unref();
        };
        ctx.signal.addEventListener("abort", onAbort, { once: true });

        child.stdout.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          stdout += text;
          ctx.onProgress?.(text);
        });
        child.stderr.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          stderr += text;
          ctx.onProgress?.(text);
        });

        child.on("error", (err) => {
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
          resolve({ output: `Failed to spawn command: ${err.message}`, isError: true });
        });

        child.on("close", (code) => {
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
          const combined = [
            stdout.trimEnd(),
            stderr.trimEnd() ? `[stderr]\n${stderr.trimEnd()}` : "",
          ]
            .filter(Boolean)
            .join("\n");

          const suffix = aborted
            ? "\n[Command aborted]"
            : timedOut
            ? `\n[Command timed out after ${timeoutMs}ms]`
            : `\n[Exit code: ${code ?? 0}]`;

          resolve({
            output: truncateOutput((combined || "(no output)") + suffix),
            isError: aborted || timedOut || (code !== 0 && code !== null),
            metadata: { exitCode: code, timedOut, aborted, pty: false },
          });
        });
      });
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

      // 1. Native Rust search engine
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

      // 2. Fallback to ripgrep CLI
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

      // 3. Pure-Node fallback (guard against ReDoS/oversized patterns)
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

  const webfetchTool: ToolDefinition = {
    name: "webfetch",
    description: "Fetch content from an HTTP/HTTPS URL and return readable text or JSON.",
    category: "network",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to fetch" },
        max_chars: { type: "number", description: "Max characters to return (default: 20000)" },
      },
      required: ["url"],
    },
    getTarget: (input) => String(input.url ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      const url = String(input.url ?? "");
      const maxChars = Math.min(50_000, Number(input.max_chars ?? 20_000));
      try {
        const res = await safeWebFetch(url, {
          signal: ctx.signal,
          maxBytes: 2 * 1024 * 1024,
          maxRedirects: 5,
          timeoutMs: 20_000,
          userAgent: "Anvil-Code/0.3",
        });
        if (res.status < 200 || res.status >= 300) {
          return {
            output: `HTTP ${res.status} ${res.statusText} fetching ${url}`,
            isError: true,
          };
        }
        let cleaned = res.body;
        if (res.contentType.includes("text/html")) {
          cleaned = res.body
            .replace(/<script[\s\S]*?<\/script>/gi, "")
            .replace(/<style[\s\S]*?<\/style>/gi, "")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim();
        }
        const suffix = res.truncated ? "\n\n[Response truncated at 2 MB safety cap]" : "";
        return { output: truncateOutput(cleaned, maxChars) + suffix };
      } catch (err) {
        return {
          output: `Fetch blocked/failed: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    },
  };

  const todoReadTool: ToolDefinition = {
    name: "todo_read",
    description: "Read the current session task checklist.",
    category: "agent",
    readOnly: true,
    parameters: { type: "object", properties: {} },
    async execute(_input, ctx): Promise<ToolResult> {
      const todos = ctx.getTodos();
      if (todos.length === 0) return { output: "No todos recorded." };
      const formatted = todos
        .map((t) => `[${t.status}] (${t.id}) ${t.content}`)
        .join("\n");
      return { output: formatted };
    },
  };

  const todoWriteTool: ToolDefinition = {
    name: "todo_write",
    description: "Update the session task checklist to track multi-step work.",
    category: "agent",
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              content: { type: "string" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed", "cancelled"],
              },
              priority: { type: "string", enum: ["low", "medium", "high"] },
            },
            required: ["id", "content", "status"],
          },
        },
      },
      required: ["todos"],
    },
    async execute(input, ctx): Promise<ToolResult> {
      const todos = Array.isArray(input.todos) ? (input.todos as TodoItem[]) : [];
      ctx.setTodos(todos);
      return {
        output: `Updated ${todos.length} todo item(s).`,
        metadata: { count: todos.length },
      };
    },
  };

  const subagentTool: ToolDefinition = {
    name: "subagent",
    description:
      "Delegate a focused subtask to an isolated subagent (defaults to the read-only `explore` agent routed to `roles.smol` when configured).",
    category: "agent",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Clear task description for the subagent" },
        agent: {
          type: "string",
          description: "Agent profile name (default: 'explore'; can also be 'plan', 'build', or custom)",
        },
        model: {
          type: "string",
          description: "Optional model or role override (e.g. 'smol', 'slow', 'openai/gpt-4o')",
        },
      },
      required: ["prompt"],
    },
    getTarget: (input) => String(input.agent ?? "explore"),
    async execute(input, ctx): Promise<ToolResult> {
      if (!ctx.runSubagent) {
        return { output: "Subagent execution is not available in this context.", isError: true };
      }
      const result = await ctx.runSubagent({
        prompt: String(input.prompt ?? ""),
        agent: input.agent ? String(input.agent) : "explore",
        model: input.model ? String(input.model) : undefined,
      });
      return { output: result };
    },
  };

  const mcpReadResourceTool: ToolDefinition = {
    name: "mcp_read_resource",
    description: "Read a resource exposed by a connected MCP server by server name and URI.",
    category: "mcp",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        server: { type: "string", description: "Connected MCP server name" },
        uri: { type: "string", description: "Resource URI" },
      },
      required: ["server", "uri"],
    },
    getTarget: (input) => `${String(input.server ?? "")}:${String(input.uri ?? "")}`,
    async execute(input, ctx): Promise<ToolResult> {
      if (!ctx.readMcpResource) {
        return { output: "MCP manager is not available.", isError: true };
      }
      try {
        const content = await ctx.readMcpResource(
          String(input.server ?? ""),
          String(input.uri ?? "")
        );
        return { output: truncateOutput(content) };
      } catch (err) {
        return {
          output: `Failed to read MCP resource: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    },
  };

  const sessionRecallTool: ToolDefinition = {
    name: "session_recall",
    description:
      "Search earlier pre-compaction messages and tool outputs from this session branch using BM25 ranking. Use when you need exact file paths, errors, or details that were compacted.",
    category: "agent",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords or symbols to search in compacted session history",
        },
        top_k: {
          type: "number",
          description: "Number of top-ranked excerpts to return (default: 6)",
        },
      },
      required: ["query"],
    },
    getTarget: (input) => String(input.query ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      if (!ctx.searchSessionRecall) {
        return { output: "Session recall is not available.", isError: true };
      }
      const res = await ctx.searchSessionRecall(
        String(input.query ?? ""),
        input.top_k ? Number(input.top_k) : 6
      );
      return { output: res };
    },
  };

  const toolSearchTool: ToolDefinition = {
    name: "tool_search",
    description:
      "Search deferred MCP tools by keyword or server name and activate matching tools so you can call them in the next step.",
    category: "mcp",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query matching MCP server name, tool name, or capability",
        },
      },
      required: ["query"],
    },
    getTarget: (input) => String(input.query ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      if (!ctx.searchDeferredTools) {
        return { output: "No deferred MCP tools are registered." };
      }
      const res = await ctx.searchDeferredTools(String(input.query ?? ""));
      return { output: res };
    },
  };

  return [
    readTool,
    hashEditTool,
    writeTool,
    editTool,
    bashTool,
    globTool,
    grepTool,
    lsTool,
    webfetchTool,
    todoReadTool,
    todoWriteTool,
    subagentTool,
    mcpReadResourceTool,
    sessionRecallTool,
    toolSearchTool,
  ];
}

function fuzzyReplaceLines(
  original: string,
  oldStr: string,
  newStr: string
): string | null {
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

function runRipgrep(
  args: string[],
  cwd: string,
  signal: AbortSignal
): Promise<string | null> {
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
