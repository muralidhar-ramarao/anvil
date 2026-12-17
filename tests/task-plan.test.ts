import { describe, expect, it } from "vitest";
import { DEFAULT_REACT_AGENT } from "../src/agents/registry.js";
import { buildSystemPrompt } from "../src/core/prompt-builder.js";
import { createAgentTools } from "../src/tools/builtin-agent.js";
import type { TodoItem } from "../src/types.js";

describe("Core Plan-Then-Execute Harness Discipline", () => {
  it("injects Task Planning & Step Execution instructions for non-explore agents", () => {
    const fakeDeps = {
      cwd: "/tmp/repo",
      config: { deferMcpTools: "auto", deferToolsThreshold: 12 } as never,
      projectInstructions: "",
      native: { isAvailable: () => false } as never,
      tools: {
        isMcpDeferred: () => false,
        getDeferredMcpCatalogSummary: () => [],
      } as never,
      mcp: { getAllResources: () => [] } as never,
      skills: { buildSystemPromptIndex: () => "" } as never,
    };

    const defaultPrompt = buildSystemPrompt(DEFAULT_REACT_AGENT, fakeDeps);
    expect(defaultPrompt).toContain("## Task Planning & Step Execution");
    expect(defaultPrompt).toContain("todo_write");
    expect(defaultPrompt).toContain("Simple questions or 1–2 step lookups");
    expect(defaultPrompt).toContain("## Research & Response Verification");
    expect(defaultPrompt).toContain("Verify against primary sources");
    expect(defaultPrompt).toContain("Final Answer Alignment Check");

    const explorePrompt = buildSystemPrompt(
      { ...DEFAULT_REACT_AGENT, name: "explore" },
      fakeDeps
    );
    expect(explorePrompt).not.toContain("## Task Planning & Step Execution");
    // Research & Response Verification must apply to explore and custom agents too
    expect(explorePrompt).toContain("## Research & Response Verification");
    expect(explorePrompt).toContain("Final Answer Alignment Check");
  });

  it("todo_write updates ordered steps and formats concise progress targets", async () => {
    const tools = createAgentTools();
    const todoWrite = tools.find((t) => t.name === "todo_write");
    expect(todoWrite).toBeDefined();

    let saved: TodoItem[] = [];
    const input = {
      todos: [
        { id: "1", content: "Inspect codebase", status: "completed" },
        { id: "2", content: "Implement fix", status: "in_progress" },
        { id: "3", content: "Run tests", status: "pending" },
      ],
    };

    expect(todoWrite!.getTarget?.(input)).toBe("1/3 • Implement fix");

    const res = await todoWrite!.execute(input, {
      cwd: "/tmp",
      sessionId: "s1",
      agentName: "default",
      signal: new AbortController().signal,
      recordSnapshot: () => {},
      getTodos: () => saved,
      setTodos: (t) => {
        saved = t;
      },
    });

    expect(saved).toHaveLength(3);
    expect(res.output).toContain("1/3 done");
    expect(res.output).toContain('active: "Implement fix"');
  });
});
