import { spawn } from "node:child_process";
import type { NativeBridge } from "../native/bridge.js";
import { scrubChildEnv } from "../security/env.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { resolvePath, truncateOutput } from "./builtin-shared.js";

export function createExecTools(
  native: NativeBridge,
  useNativePty?: () => boolean
): ToolDefinition[] {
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

      if (useNativePty?.() !== false) {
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

  return [bashTool];
}
