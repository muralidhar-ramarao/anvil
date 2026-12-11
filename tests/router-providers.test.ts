import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import { ModelRouter } from "../src/providers/router.js";
import type { StreamEvent } from "../src/types.js";

describe("Universal ModelRouter & Streaming Providers", () => {
  let failingServer: http.Server;
  let openaiServer: http.Server;
  let anthropicServer: http.Server;
  let failingPort = 0;
  let openaiPort = 0;
  let anthropicPort = 0;
  let lastCustomHeader: string | undefined;

  beforeAll(async () => {
    // 1. Failing primary server (returns 503)
    failingServer = http.createServer((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Primary overloaded" } }));
    });
    await new Promise<void>((r) => failingServer.listen(0, "127.0.0.1", r));
    failingPort = (failingServer.address() as { port: number }).port;

    // 2. OpenAI-compatible SSE streaming server (text + reasoning + tool call)
    openaiServer = http.createServer((req, res) => {
      lastCustomHeader = String(req.headers["x-custom-anvil"] ?? "");
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "local-coder-7b", context_length: 64000 }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunks = [
        { choices: [{ delta: { reasoning_content: "Thinking... " } }] },
        { choices: [{ delta: { content: "Hello " } }] },
        { choices: [{ delta: { content: "world!" } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "tc_1", function: { name: "read", arguments: '{"pa' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: 'th":"README.md"}' } }],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
        { usage: { prompt_tokens: 100, completion_tokens: 25 }, choices: [] },
      ];
      for (const c of chunks) {
        res.write(`data: ${JSON.stringify(c)}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => openaiServer.listen(0, "127.0.0.1", r));
    openaiPort = (openaiServer.address() as { port: number }).port;

    // 3. Anthropic Messages API SSE server
    anthropicServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const events = [
        { type: "message_start", message: { usage: { input_tokens: 50, cache_read_input_tokens: 10 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "From Anthropic!" } },
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
      ];
      for (const e of events) {
        res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      }
      res.end();
    });
    await new Promise<void>((r) => anthropicServer.listen(0, "127.0.0.1", r));
    anthropicPort = (anthropicServer.address() as { port: number }).port;
  });

  afterAll(async () => {
    failingServer.close();
    openaiServer.close();
    anthropicServer.close();
  });

  it("streams OpenAI-compatible reasoning, text, tool calls, custom headers, and auto-failover", async () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.providers["primary-down"] = {
      id: "primary-down",
      api: "openai-compatible",
      baseUrl: `http://127.0.0.1:${failingPort}/v1`,
      apiKey: "test",
    };
    cfg.providers["backup-local"] = {
      id: "backup-local",
      api: "openai-compatible",
      baseUrl: `http://127.0.0.1:${openaiPort}/v1`,
      apiKey: "test",
      headers: { "X-Custom-Anvil": "works-great" },
    };
    cfg.fallbacks = ["backup-local/local-coder-7b"];

    const router = new ModelRouter(cfg);
    const fallbacks: Array<{ from: string; to: string }> = [];
    const events: StreamEvent[] = [];

    for await (const ev of router.streamWithFallback(
      "primary-down/broken-model",
      {
        systemPrompt: "You are helpful.",
        messages: [
          { id: "u1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() },
        ],
        tools: [],
      },
      {
        maxRetriesPerModel: 0,
        onFallback: (n) => fallbacks.push({ from: n.from, to: n.to }),
      }
    )) {
      events.push(ev);
    }

    expect(fallbacks).toEqual([
      { from: "primary-down/broken-model", to: "backup-local/local-coder-7b" },
    ]);
    expect(lastCustomHeader).toBe("works-great");
    expect(events.filter((e) => e.type === "thinking_delta").map((e) => e.thinking).join("")).toBe(
      "Thinking... "
    );
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toBe(
      "Hello world!"
    );
    const tcEnd = events.find((e) => e.type === "tool_call_end");
    expect(tcEnd && tcEnd.type === "tool_call_end" ? tcEnd.input : null).toEqual({
      path: "README.md",
    });

    // Live model discovery
    const discovered = await router.discoverModels(true);
    expect(discovered.some((m) => m.provider === "backup-local" && m.id === "local-coder-7b")).toBe(
      true
    );
  });

  it("streams Anthropic native SSE thinking, text, and usage", async () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.providers.anthropic = {
      ...cfg.providers.anthropic,
      baseUrl: `http://127.0.0.1:${anthropicPort}`,
      apiKey: "sk-ant-test",
    };

    const router = new ModelRouter(cfg);
    let thinking = "";
    let text = "";
    let inputTokens = 0;

    for await (const ev of router.streamWithFallback("anthropic/claude-sonnet-4-5", {
      systemPrompt: "sys",
      messages: [
        { id: "u1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() },
      ],
      tools: [],
    })) {
      if (ev.type === "thinking_delta") thinking += ev.thinking;
      if (ev.type === "text_delta") text += ev.text;
      if (ev.type === "usage") inputTokens = ev.usage.inputTokens;
    }

    expect(thinking).toBe("Step 1");
    expect(text).toBe("From Anthropic!");
    expect(inputTokens).toBe(50);
  });
});
