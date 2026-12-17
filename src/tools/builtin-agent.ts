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
