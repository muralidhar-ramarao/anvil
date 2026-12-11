import path from "node:path";
import { describe, expect, it } from "vitest";
import { McpManager } from "../src/mcp/manager.js";

describe("Full MCP Client Manager (Real stdio MCP Server)", () => {
  it("discovers tools, resources, prompts, executes calls, and hot-reloads", async () => {
    const serverScript = path.resolve(
      process.cwd(),
      "tests/fixtures/test-mcp-server.mjs"
    );

    const manager = new McpManager(process.cwd());
    await manager.initialize({
      math: {
        transport: "stdio",
        command: process.execPath,
        args: [serverScript],
        autoApprove: ["add_numbers"],
      },
    });

    const states = manager.getServerStates();
    expect(states).toHaveLength(1);
    expect(states[0].error).toBeUndefined();
    expect(states[0].status).toBe("connected");
    expect(states[0].tools.map((t) => t.qualifiedName)).toEqual([
      "mcp__math__add_numbers",
    ]);
    expect(states[0].resources.map((r) => r.uri)).toEqual(["test://greeting"]);
    expect(states[0].prompts.map((p) => p.name)).toEqual(["review"]);
    expect(manager.isToolAutoApproved("math", "add_numbers")).toBe(true);

    // Call tool via ToolDefinition wrapper
    const toolDefs = manager.toToolDefinitions();
    expect(toolDefs).toHaveLength(1);
    const callRes = await manager.callTool("math", "add_numbers", {
      a: 17,
      b: 25,
    });
    expect(callRes.isError).toBe(false);
    expect(callRes.output).toBe("42");

    // Read resource
    const resText = await manager.readResource("math", "test://greeting");
    expect(resText).toBe("Hello from MCP Resource!");

    // Get prompt
    const promptText = await manager.getPrompt("math", "review", {
      topic: "auth",
    });
    expect(promptText).toBe("Please review: auth");

    // Hot-reload
    const reloaded = await manager.reload("math");
    expect(reloaded[0].status).toBe("connected");
    expect(reloaded[0].tools).toHaveLength(1);

    await manager.closeAll();
  });
});
