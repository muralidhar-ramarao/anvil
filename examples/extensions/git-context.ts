import { execSync } from "node:child_process";
import type { ExtensionAPI } from "../../src/sdk.js";

/**
 * Example Pi-style extension:
 * - Injects live `git status --short` into system context before every model call
 * - Registers a custom `git_summary` tool
 * - Registers a `/diff-review` slash command
 */
export default function gitContextExtension(api: ExtensionAPI) {
  api.on("context:transform", (ev) => {
    try {
      const status = execSync("git status --short", {
        cwd: api.cwd,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .toString("utf8")
        .trim();
      if (status) {
        return {
          systemPrompt: `${ev.systemPrompt}\n\n## Live Git Status\n\`\`\`\n${status}\n\`\`\``,
        };
      }
    } catch {
      // Not a git repo
    }
  });

  api.registerTool({
    name: "git_summary",
    description: "Return current git branch, last 5 commits, and working tree status.",
    readOnly: true,
    parameters: { type: "object", properties: {} },
    async execute(_input, ctx) {
      try {
        const log = execSync("git log -n 5 --oneline", { cwd: ctx.cwd }).toString("utf8").trim();
        const status = execSync("git status --short", { cwd: ctx.cwd }).toString("utf8").trim();
        return {
          output: `Recent commits:\n${log}\n\nWorking tree:\n${status || "(clean)"}`,
        };
      } catch (err) {
        return {
          output: `Git unavailable: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    },
  });

  api.registerCommand({
    name: "diff-review",
    description: "Ask the model to review current unstaged & staged git changes",
    async execute(ctx) {
      await ctx.sendPrompt(
        "Inspect `git diff` and `git status` and give a concise code review focusing on bugs, edge cases, and missing tests."
      );
    },
  });
}
