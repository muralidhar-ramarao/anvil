import type { TodoItem, ToolDefinition, ToolResult } from "../types.js";
import { truncateOutput } from "./builtin-shared.js";

export function createAgentTools(): ToolDefinition[] {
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
    description:
      "Create or update the live ordered task plan checklist shown to the user. Use for multi-step tasks (3–8 steps): plan first with step 1 `in_progress`, advance step-by-step in order, and mark all steps `completed` before finishing. Skip for simple questions or 1–2 step lookups.",
    category: "agent",
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          description: "Full ordered list of plan steps (replaces previous list)",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Stable short step id (e.g. '1', '2', '3')" },
              content: { type: "string", description: "Short imperative step title (2–8 words)" },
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
    getTarget: (input) => {
      const items = Array.isArray(input.todos) ? (input.todos as TodoItem[]) : [];
      const done = items.filter((t) => t.status === "completed").length;
      const active = items.find((t) => t.status === "in_progress");
      if (active) return `${done}/${items.length} • ${active.content}`;
      return `${done}/${items.length} steps`;
    },
    async execute(input, ctx): Promise<ToolResult> {
      const todos = Array.isArray(input.todos) ? (input.todos as TodoItem[]) : [];
      ctx.setTodos(todos);
      const completed = todos.filter((t) => t.status === "completed").length;
      const active = todos.find((t) => t.status === "in_progress");
      const summary = active
        ? `Plan updated (${completed}/${todos.length} done • active: "${active.content}")`
        : `Plan updated (${completed}/${todos.length} completed)`;
      return {
        output: summary,
        metadata: { count: todos.length, completed },
      };
    },
  };

  const subagentTool: ToolDefinition = {
    name: "subagent",
    description:
      "Spawn an independent background subagent worker in its own interactive child session (defaults to the full read-write `default` agent with its own isolated permissions; pass `agent: 'explore'` only for read-only lookups). Returns immediately so you do not need to wait or babysit — once all active workers finish, their summaries are automatically delivered back to you to synthesize.",
    category: "agent",
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Clear, self-contained task description and what summary to return when done",
        },
        agent: {
          type: "string",
          description: "Agent profile name (default: 'default'; can also be 'explore', 'plan', 'build', or custom)",
        },
        model: {
          type: "string",
          description: "Optional model or role override (e.g. 'smol', 'slow', 'openai/gpt-4o')",
        },
      },
      required: ["prompt"],
    },
    getTarget: (input) => String(input.agent ?? "default"),
    async execute(input, ctx): Promise<ToolResult> {
      if (!ctx.runSubagent) {
        return { output: "Subagent execution is not available in this context.", isError: true };
      }
      const result = await ctx.runSubagent({
        prompt: String(input.prompt ?? ""),
        agent: input.agent ? String(input.agent) : "default",
        model: input.model ? String(input.model) : undefined,
        background: true,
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

  const loadSkillTool: ToolDefinition = {
    name: "load_skill",
    description:
      "Load the full Markdown instructions for a portable skill by slug or name. Works across all models.",
    category: "read",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Slug or name of the skill to load (see Available Portable Skills in system prompt)",
        },
      },
      required: ["name"],
    },
    getTarget: (input) => String(input.name ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      if (!ctx.loadSkill) {
        return { output: "Skills registry is not available.", isError: true };
      }
      const res = await ctx.loadSkill(String(input.name ?? ""));
      return { output: res };
    },
  };

  return [
    todoReadTool,
    todoWriteTool,
    subagentTool,
    mcpReadResourceTool,
    sessionRecallTool,
    toolSearchTool,
    loadSkillTool,
  ];
}
