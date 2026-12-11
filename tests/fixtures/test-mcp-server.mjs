import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "anvil-test-mcp", version: "1.0.0" });

server.tool(
  "add_numbers",
  "Add two numbers",
  { a: z.number(), b: z.number() },
  async ({ a, b }) => ({
    content: [{ type: "text", text: String(a + b) }],
  })
);

server.resource("greeting", "test://greeting", async (uri) => ({
  contents: [{ uri: uri.href, text: "Hello from MCP Resource!" }],
}));

server.prompt(
  "review",
  "Code review prompt",
  { topic: z.string().optional() },
  ({ topic }) => ({
    messages: [
      {
        role: "user",
        content: { type: "text", text: "Please review: " + (topic || "all") },
      },
    ],
  })
);

const transport = new StdioServerTransport();
await server.connect(transport);
