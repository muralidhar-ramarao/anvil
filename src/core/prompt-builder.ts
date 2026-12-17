import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpManager } from "../mcp/manager.js";
import type { NativeBridge } from "../native/bridge.js";
import type { ModelRouter } from "../providers/router.js";
import { isPathInsideWorkspace, isSensitiveHostPath } from "../security/paths.js";
import type { SessionStore } from "../session/store.js";
import type { SkillRegistry } from "../skills/registry.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { AgentProfile, AnvilConfig } from "../types.js";

export interface PromptExpansionDeps {
  cwd: string;
  mcp: McpManager;
  skills: SkillRegistry;
  onLog: (message: string, level: "info" | "warn" | "error") => void;
}

/**
 * Expands `@path/to/file`, `@skill:<slug>`, and `@mcp:server:uri` references in user prompts.
 * Enforces workspace confinement and sensitive-path protection.
 */
export async function expandPromptMentions(
  prompt: string,
  deps: PromptExpansionDeps
): Promise<{
  expandedPrompt: string;
  attachedLabels: string[];
}> {
  const attachments: string[] = [];
  const attachedLabels: string[] = [];

  // 1. @mcp:<server>:<uri>
  const mcpRegex = /@mcp:([a-zA-Z0-9_-]+):([^\s]+)/g;
  for (const match of prompt.matchAll(mcpRegex)) {
    const [, server, uri] = match;
    try {
      const content = await deps.mcp.readResource(server, uri);
      attachments.push(
        `<mcp_resource server="${server}" uri="${uri}">\n${content.slice(0, 20_000)}\n</mcp_resource>`
      );
      attachedLabels.push(`mcp:${server}:${uri}`);
    } catch (err) {
      deps.onLog(
        `Could not read @mcp:${server}:${uri}: ${err instanceof Error ? err.message : String(err)}`,
        "warn"
      );
    }
  }

  // 1b. @skill:<slug> (model-agnostic portable skill injection)
  const skillRegex = /@skill:([a-zA-Z0-9_-]+)/g;
  for (const match of prompt.matchAll(skillRegex)) {
    const slug = match[1];
    const skill = deps.skills.get(slug);
    if (skill && skill.enabled) {
      attachments.push(
        `<portable_skill name="${skill.name}" slug="${skill.slug}">\n${skill.instructions}\n</portable_skill>`
      );
      attachedLabels.push(`skill:${skill.slug}`);
    } else {
      deps.onLog(`Skill "${slug}" not found or disabled.`, "warn");
    }
  }

  // 2. @relative/file (confined to workspace & non-sensitive paths)
  const fileRegex = /(?:^|\s)@((?!mcp:|skill:)[^\s,;:!?()[\]{}"']+)/g;
  for (const match of prompt.matchAll(fileRegex)) {
    const rawRef = match[1];
    const fullPath = path.isAbsolute(rawRef) ? rawRef : path.resolve(deps.cwd, rawRef);
    if (isSensitiveHostPath(fullPath, deps.cwd)) {
      deps.onLog(`Blocked @${rawRef}: sensitive host path cannot be auto-attached.`, "warn");
      continue;
    }
    if (!isPathInsideWorkspace(deps.cwd, fullPath)) {
      deps.onLog(`Blocked @${rawRef}: path is outside workspace (${deps.cwd}).`, "warn");
      continue;
    }
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      try {
        const stat = fs.statSync(fullPath);
        if (stat.size > 10 * 1024 * 1024) continue;
        const content = fs.readFileSync(fullPath, "utf8");
        const rel = path.relative(deps.cwd, fullPath) || fullPath;
        attachments.push(
          `<attached_file path="${rel}">\n${content.slice(0, 24_000)}\n</attached_file>`
        );
        attachedLabels.push(rel);
      } catch {
        // skip unreadable file
      }
    }
  }

  if (attachments.length === 0) {
    return { expandedPrompt: prompt, attachedLabels };
  }
  return {
    expandedPrompt: `${prompt}\n\n${attachments.join("\n\n")}`,
    attachedLabels,
  };
}

export interface SystemPromptDeps {
  cwd: string;
  config: AnvilConfig;
  projectInstructions: string;
  native: NativeBridge;
  tools: ToolRegistry;
  mcp: McpManager;
  skills: SkillRegistry;
}

/**
 * Builds a byte-stable system prompt to maximize provider prompt-cache hit rates (~99%).
 * Volatile fields (timestamps, live git diffs) are intentionally excluded from the cached prefix.
 */
export function buildSystemPrompt(agent: AgentProfile, deps: SystemPromptDeps): string {
  const sections: string[] = [agent.systemPrompt];

  const envInfo = [
    `Workspace: ${deps.cwd}`,
    `OS: ${os.platform()} ${os.arch()}`,
    `Active agent: ${agent.name} (${agent.readOnly ? "read-only" : "read-write"})`,
    `Native core: ${deps.native.isAvailable() ? "Rust anvil-core (PTY/search/BM25)" : "Node.js fallback"}`,
  ].join("\n");
  sections.push(`## Environment\n${envInfo}`);

  if (agent.name !== "explore") {
    sections.push(`## Task Planning & Step Execution
- **Simple questions or 1–2 step lookups**: Answer directly — do NOT create a task plan checklist.
- **Multi-step tasks (3+ distinct steps)**: Always plan first using \`todo_write\` with 3–8 concise, ordered imperative steps (e.g. "Inspect auth flow", "Implement token refresh", "Run unit tests").
  - Send the full ordered list on each \`todo_write\` call, marking the active step \`in_progress\` and remaining steps \`pending\`.
  - Work through steps in order. As each step finishes, mark it \`completed\` and advance the next step to \`in_progress\` (pair \`todo_write\` in the same turn as your next tool call to avoid extra latency).
  - If new findings change the plan, update the checklist in place rather than abandoning it.
  - Mark every step \`completed\` (or \`cancelled\`) before delivering your final answer.`);
  }

  sections.push(`## Research & Response Verification
- **Verify against primary sources**: Do not rely on memory, search snippets, or assumptions when tools can verify the truth. Open and inspect the actual files (\`read\`, \`grep\`) or primary web pages (\`webfetch\`, \`browser\`) to confirm facts, APIs, versions, specs, dates, symbols, and behavior before stating them.
- **Cross-check research**: For external research or non-trivial technical claims, corroborate key details against authoritative or independent sources, check recency, and call out contradictions if sources disagree.
- **Separate verified facts from gaps**: Cite only file paths, line numbers, symbols, commands, and URLs you actually observed in tool output. If something cannot be verified with available tools, state clearly what was verified and what remains unverified — never fabricate or extrapolate results.
- **Final Answer Alignment Check**: Before delivering your final response, re-read the user's prompt word-for-word and verify:
  1. Every part, constraint, and sub-question of the user's request is directly and accurately answered.
  2. Every factual claim, recommendation, or code reference in your draft matches observed evidence (and any code edits passed relevant builds/tests).
  3. If you spot an unverified claim, gap, or mismatch with what the user asked, perform the missing verification before responding.`);

  const deferMcp = deps.tools.isMcpDeferred(
    deps.config.deferMcpTools,
    deps.config.deferToolsThreshold
  );
  if (deferMcp) {
    const deferredNames = deps.tools.getDeferredMcpCatalogSummary();
    if (deferredNames.length > 0) {
      sections.push(
        `## Deferred MCP Tools (${deferredNames.length} available)\nCall \`tool_search\` with a keyword to load schemas on demand:\n${deferredNames.slice(0, 60).join(", ")}`
      );
    }
  }

  const mcpResources = deps.mcp.getAllResources();
  if (mcpResources.length > 0) {
    const resList = mcpResources
      .slice(0, 30)
      .map((r) => `- ${r.server}: ${r.uri}${r.description ? ` — ${r.description}` : ""}`)
      .join("\n");
    sections.push(
      `## Connected MCP Resources\nYou can read these via \`mcp_read_resource\`:\n${resList}`
    );
  }

  const skillsIndex = deps.skills.buildSystemPromptIndex();
  if (skillsIndex) {
    sections.push(skillsIndex);
  }

  if (deps.projectInstructions.trim()) {
    sections.push(`## Project Instructions\n${deps.projectInstructions}`);
  }

  return sections.join("\n\n");
}

export interface ContextBreakdown {
  modelSpec: string;
  contextWindow: number;
  autoCompactThreshold: number;
  systemPromptTokens: number;
  projectInstructionsTokens: number;
  toolSchemasCount: number;
  toolSchemasTokens: number;
  deferredMcpCount: number;
  userMessagesCount: number;
  userTokens: number;
  assistantMessagesCount: number;
  assistantTokens: number;
  toolResultsCount: number;
  toolResultTokens: number;
  totalEstimatedTokens: number;
  percentUsed: number;
  remainingTokens: number;
  hasCompaction: boolean;
  preCompactionDocsCount: number;
}

export function computeContextBreakdown(
  agent: AgentProfile,
  modelSpec: string,
  deps: SystemPromptDeps & { router: ModelRouter; session: SessionStore }
): ContextBreakdown {
  const modelInfo = deps.router.resolveSpec(modelSpec).info;
  const contextWindow = Math.max(1, modelInfo.contextWindow);

  const sysPrompt = buildSystemPrompt(agent, deps);
  const projectInstructionsTokens = Math.ceil(deps.projectInstructions.length / 4);
  const systemPromptTokens = Math.max(
    0,
    Math.ceil(sysPrompt.length / 4) - projectInstructionsTokens
  );

  const schemas = deps.tools.toSchemas(agent, {
    enableSessionRecall: deps.session.hasCompaction(),
    deferMcpMode: deps.config.deferMcpTools,
    deferThreshold: deps.config.deferToolsThreshold,
  });
  const toolSchemasTokens = Math.ceil(JSON.stringify(schemas).length / 4);
  const deferredMcpCount = deps.tools.isMcpDeferred(
    deps.config.deferMcpTools,
    deps.config.deferToolsThreshold
  )
    ? deps.tools.getDeferredMcpCatalogSummary().length
    : 0;

  let userMessagesCount = 0;
  let userTokens = 0;
  let assistantMessagesCount = 0;
  let assistantTokens = 0;
  let toolResultsCount = 0;
  let toolResultTokens = 0;

  for (const msg of deps.session.getContextMessages()) {
    let chars = 0;
    for (const p of msg.content) {
      if (p.type === "text") chars += p.text.length;
      else if (p.type === "thinking") chars += p.thinking.length;
      else if (p.type === "tool_use") chars += p.name.length + JSON.stringify(p.input).length;
      else if (p.type === "tool_result") chars += p.content.length;
    }
    const toks = Math.ceil(chars / 4);
    if (msg.role === "user") {
      userMessagesCount++;
      userTokens += toks;
    } else if (msg.role === "assistant") {
      assistantMessagesCount++;
      assistantTokens += toks;
    } else if (msg.role === "tool") {
      toolResultsCount += msg.content.filter((p) => p.type === "tool_result").length;
      toolResultTokens += toks;
    }
  }

  const totalEstimatedTokens =
    systemPromptTokens +
    projectInstructionsTokens +
    toolSchemasTokens +
    userTokens +
    assistantTokens +
    toolResultTokens;

  const percentUsed = Math.min(100, Math.round((totalEstimatedTokens / contextWindow) * 100));
  const remainingTokens = Math.max(0, contextWindow - totalEstimatedTokens);
  const hasCompaction = deps.session.hasCompaction();
  const preCompactionDocsCount = hasCompaction
    ? deps.session.getPreCompactionDocs().length
    : 0;

  return {
    modelSpec,
    contextWindow,
    autoCompactThreshold: deps.config.autoCompactThreshold,
    systemPromptTokens,
    projectInstructionsTokens,
    toolSchemasCount: schemas.length,
    toolSchemasTokens,
    deferredMcpCount,
    userMessagesCount,
    userTokens,
    assistantMessagesCount,
    assistantTokens,
    toolResultsCount,
    toolResultTokens,
    totalEstimatedTokens,
    percentUsed,
    remainingTokens,
    hasCompaction,
    preCompactionDocsCount,
  };
}
