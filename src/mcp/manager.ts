import { EventEmitter } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { interpolateEnv } from "../config/loader.js";
import { scrubChildEnv } from "../security/env.js";
import type {
  McpPromptInfo,
  McpResourceInfo,
  McpServerConfig,
  McpServerState,
  McpServerTestOutcome,
  McpToolInfo,
  ToolDefinition,
  ToolResult,
} from "../types.js";
import { formatMcpParametersSummary } from "./config-store.js";

function sanitizeToolSegment(str: string): string {
  return str.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export function qualifyMcpToolName(server: string, tool: string): string {
  return `mcp__${sanitizeToolSegment(server)}__${sanitizeToolSegment(tool)}`;
}

interface ActiveConnection {
  client: Client;
  transport: { close: () => Promise<void> };
  state: McpServerState;
}

export class McpManager extends EventEmitter {
  private readonly connections = new Map<string, ActiveConnection>();
  private configs: Record<string, McpServerConfig> = {};
  private sources: Record<string, "global" | "project" | "config"> = {};

  constructor(private readonly cwd: string) {
    super();
  }

  setSources(sources: Record<string, "global" | "project" | "config">): void {
    this.sources = { ...sources };
    for (const [name, conn] of this.connections.entries()) {
      conn.state.source = this.sources[name];
    }
  }

  async initialize(
    servers: Record<string, McpServerConfig>,
    sources?: Record<string, "global" | "project" | "config">
  ): Promise<void> {
    this.configs = { ...servers };
    if (sources) this.sources = { ...sources };
    const entries = Object.entries(this.configs).filter(
      ([, cfg]) => cfg.enabled !== false
    );
    await Promise.allSettled(
      entries.map(([name, cfg]) => this.connectServer(name, cfg))
    );
  }

  getServerStates(): McpServerState[] {
    const states: McpServerState[] = [];
    for (const [name, cfg] of Object.entries(this.configs)) {
      const conn = this.connections.get(name);
      if (conn) {
        conn.state.config = cfg;
        conn.state.source = this.sources[name];
        states.push(conn.state);
      } else {
        states.push({
          name,
          config: cfg,
          source: this.sources[name],
          status: "disconnected",
          tools: [],
          resources: [],
          prompts: [],
        });
      }
    }
    return states;
  }

  getServerState(name: string): McpServerState | undefined {
    return this.connections.get(name)?.state;
  }

  updateServerConfig(name: string, patch: Partial<McpServerConfig>): void {
    const existing = this.configs[name];
    if (!existing) return;
    const updated: McpServerConfig = { ...existing, ...patch };
    this.configs[name] = updated;
    const conn = this.connections.get(name);
    if (conn) {
      conn.state.config = updated;
    }
    this.emit("updated", this.getServerStates());
  }

  async removeServer(name: string): Promise<void> {
    await this.disconnectServer(name);
    delete this.configs[name];
    delete this.sources[name];
    this.emit("updated", this.getServerStates());
  }

  /**
   * Ephemeral dry-run connection test for a candidate MCP server config (does not mutate active servers).
   */
  async testServerConfig(
    name: string,
    rawConfig: McpServerConfig
  ): Promise<McpServerTestOutcome> {
    const started = Date.now();
    const interpolated = interpolateEnv(rawConfig, process.env);
    const cfg: McpServerConfig = {
      ...interpolated,
      timeoutMs: Math.min(interpolated.timeoutMs ?? 15_000, 15_000),
    };
    let transport: { close: () => Promise<void> } | null = null;
    try {
      const opened = await this.openTransportAndConnect(name, cfg);
      transport = opened.transport;
      const [tools, resources, prompts] = await Promise.all([
        this.discoverTools(name, opened.client),
        this.discoverResources(name, opened.client),
        this.discoverPrompts(name, opened.client),
      ]);
      return {
        name,
        ok: true,
        durationMs: Date.now() - started,
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          parametersSummary: formatMcpParametersSummary(t.inputSchema),
        })),
        resourcesCount: resources.length,
        promptsCount: prompts.length,
      };
    } catch (err) {
      return {
        name,
        ok: false,
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
        tools: [],
        resourcesCount: 0,
        promptsCount: 0,
      };
    } finally {
      if (transport) {
        try {
          await transport.close();
        } catch {
          // ignore close errors
        }
      }
    }
  }

  async addAndConnect(
    name: string,
    config: McpServerConfig,
    source?: "global" | "project" | "config"
  ): Promise<McpServerState> {
    this.configs[name] = config;
    if (source) this.sources[name] = source;
    return this.connectServer(name, config);
  }

  async connectServer(name: string, configInput?: McpServerConfig): Promise<McpServerState> {
    const config = configInput ?? this.configs[name];
    if (!config) {
      throw new Error(`Unknown MCP server "${name}"`);
    }
    this.configs[name] = config;

    // Close existing connection if present
    await this.disconnectServer(name);

    const state: McpServerState = {
      name,
      config,
      source: this.sources[name],
      status: "connecting",
      tools: [],
      resources: [],
      prompts: [],
    };
    this.emit("updated", this.getServerStates());

    try {
      const { client, transport } = await this.openTransportAndConnect(name, config);
      const [tools, resources, prompts] = await Promise.all([
        this.discoverTools(name, client),
        this.discoverResources(name, client),
        this.discoverPrompts(name, client),
      ]);

      state.status = "connected";
      state.tools = tools;
      state.resources = resources;
      state.prompts = prompts;
      state.connectedAt = Date.now();
      state.error = undefined;

      this.connections.set(name, { client, transport, state });
      this.emit("updated", this.getServerStates());
      return state;
    } catch (err) {
      state.status = "error";
      state.error = err instanceof Error ? err.message : String(err);
      // Store error state without live client
      this.connections.set(name, {
        client: null as unknown as Client,
        transport: { close: async () => {} },
        state,
      });
      this.emit("updated", this.getServerStates());
      return state;
    }
  }

  private async openTransportAndConnect(
    name: string,
    config: McpServerConfig
  ): Promise<{ client: Client; transport: { close: () => Promise<void> } }> {
    const transportKind =
      config.transport ?? (config.command ? "stdio" : config.url ? "auto" : "stdio");

    if (transportKind === "stdio") {
      if (!config.command) {
        throw new Error(`MCP server "${name}" uses stdio transport but has no "command" configured`);
      }
      const env = scrubChildEnv(process.env, config.env);
      const transport = new StdioClientTransport({
        command: config.command,
        args: config.args ?? [],
        env,
        cwd: config.cwd || this.cwd,
        stderr: "pipe",
      });
      const client = new Client(
        { name: "anvil-code", version: "0.1.0" },
        { capabilities: {} }
      );
      await withTimeout(
        client.connect(transport),
        config.timeoutMs ?? 20_000,
        `Timed out connecting to MCP server "${name}"`
      );
      return { client, transport };
    }

    if (!config.url) {
      throw new Error(`MCP server "${name}" uses ${transportKind} transport but has no "url" configured`);
    }

    const parsedUrl = new URL(config.url);
    const requestInit: RequestInit | undefined = config.headers
      ? { headers: config.headers }
      : undefined;

    if (transportKind === "sse") {
      const transport = new SSEClientTransport(parsedUrl, { requestInit });
      const client = new Client(
        { name: "anvil-code", version: "0.1.0" },
        { capabilities: {} }
      );
      await withTimeout(
        client.connect(transport),
        config.timeoutMs ?? 20_000,
        `Timed out connecting to SSE MCP server "${name}"`
      );
      return { client, transport };
    }

    // "http" or "auto": try Streamable HTTP first, fall back to legacy SSE on "auto"
    try {
      const transport = new StreamableHTTPClientTransport(parsedUrl, { requestInit });
      const client = new Client(
        { name: "anvil-code", version: "0.1.0" },
        { capabilities: {} }
      );
      await withTimeout(
        client.connect(transport),
        config.timeoutMs ?? 15_000,
        `Timed out connecting to HTTP MCP server "${name}"`
      );
      return { client, transport };
    } catch (httpErr) {
      if (transportKind === "http") throw httpErr;
      // Fallback to SSE
      const sseTransport = new SSEClientTransport(parsedUrl, { requestInit });
      const client = new Client(
        { name: "anvil-code", version: "0.1.0" },
        { capabilities: {} }
      );
      await withTimeout(
        client.connect(sseTransport),
        config.timeoutMs ?? 15_000,
        `Timed out connecting to MCP server "${name}" via HTTP/SSE`
      );
      return { client, transport: sseTransport };
    }
  }

  private async discoverTools(server: string, client: Client): Promise<McpToolInfo[]> {
    try {
      const res = await client.listTools();
      return (res.tools ?? []).map((t) => ({
        server,
        name: t.name,
        qualifiedName: qualifyMcpToolName(server, t.name),
        description: t.description ?? `MCP tool ${t.name} from ${server}`,
        inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
          type: "object",
          properties: {},
        },
      }));
    } catch {
      return [];
    }
  }

  private async discoverResources(server: string, client: Client): Promise<McpResourceInfo[]> {
    try {
      const res = await client.listResources();
      return (res.resources ?? []).map((r) => ({
        server,
        uri: r.uri,
        name: r.name,
        description: r.description,
        mimeType: r.mimeType,
      }));
    } catch {
      return [];
    }
  }

  private async discoverPrompts(server: string, client: Client): Promise<McpPromptInfo[]> {
    try {
      const res = await client.listPrompts();
      return (res.prompts ?? []).map((p) => ({
        server,
        name: p.name,
        description: p.description,
        arguments: p.arguments,
      }));
    } catch {
      return [];
    }
  }

  async disconnectServer(name: string): Promise<void> {
    const conn = this.connections.get(name);
    if (!conn) return;
    this.connections.delete(name);
    try {
      await conn.transport.close();
    } catch {
      // ignore close errors
    }
    this.emit("updated", this.getServerStates());
  }

  async reload(serverName?: string): Promise<McpServerState[]> {
    if (serverName) {
      await this.connectServer(serverName);
      return this.getServerStates();
    }
    await this.closeAll();
    await this.initialize(this.configs);
    return this.getServerStates();
  }

  async closeAll(): Promise<void> {
    const names = Array.from(this.connections.keys());
    await Promise.allSettled(names.map((n) => this.disconnectServer(n)));
  }

  getAllTools(): McpToolInfo[] {
    const out: McpToolInfo[] = [];
    for (const conn of this.connections.values()) {
      if (conn.state.status === "connected") {
        out.push(...conn.state.tools);
      }
    }
    return out;
  }

  getAllResources(): McpResourceInfo[] {
    const out: McpResourceInfo[] = [];
    for (const conn of this.connections.values()) {
      if (conn.state.status === "connected") {
        out.push(...conn.state.resources);
      }
    }
    return out;
  }

  getAllPrompts(): McpPromptInfo[] {
    const out: McpPromptInfo[] = [];
    for (const conn of this.connections.values()) {
      if (conn.state.status === "connected") {
        out.push(...conn.state.prompts);
      }
    }
    return out;
  }

  /**
   * Converts all enabled discovered MCP tools into first-class Anvil ToolDefinitions.
   */
  toToolDefinitions(): ToolDefinition[] {
    const out: ToolDefinition[] = [];
    for (const conn of this.connections.values()) {
      if (conn.state.status !== "connected") continue;
      const disabled = new Set(conn.state.config.disabledTools ?? []);
      for (const info of conn.state.tools) {
        if (disabled.has(info.name) || disabled.has(info.qualifiedName)) continue;
        out.push({
          name: info.qualifiedName,
          description: `[MCP:${info.server}] ${info.description}`,
          parameters: info.inputSchema,
          category: "mcp",
          getTarget: () => `${info.server}:${info.name}`,
          execute: async (input) => this.callTool(info.server, info.name, input),
        });
      }
    }
    return out;
  }

  async callTool(
    server: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<ToolResult> {
    const conn = this.connections.get(server);
    if (!conn || conn.state.status !== "connected" || !conn.client) {
      return {
        output: `MCP server "${server}" is not connected.`,
        isError: true,
      };
    }

    try {
      const result = await withTimeout(
        conn.client.callTool({ name: toolName, arguments: args }),
        conn.state.config.timeoutMs ?? 60_000,
        `MCP tool ${server}:${toolName} timed out`
      );

      const content = (result.content ?? []) as Array<Record<string, unknown>>;
      const renderedParts: string[] = [];

      for (const item of content) {
        if (item.type === "text" && typeof item.text === "string") {
          renderedParts.push(item.text);
        } else if (item.type === "image") {
          renderedParts.push(
            `[Image: ${String(item.mimeType ?? "image/*")}, ${String(item.data ?? "").length} base64 chars]`
          );
        } else if (item.type === "resource" && item.resource && typeof item.resource === "object") {
          const r = item.resource as Record<string, unknown>;
          renderedParts.push(
            `[Resource ${String(r.uri ?? "")}]\n${String(r.text ?? r.blob ?? "")}`
          );
        } else {
          renderedParts.push(JSON.stringify(item, null, 2));
        }
      }

      return {
        output: renderedParts.join("\n") || "(empty MCP tool response)",
        isError: Boolean(result.isError),
        metadata: { mcpServer: server, mcpTool: toolName },
      };
    } catch (err) {
      return {
        output: `MCP error calling ${server}:${toolName}: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  }

  async readResource(server: string, uri: string): Promise<string> {
    const conn = this.connections.get(server);
    if (!conn || conn.state.status !== "connected" || !conn.client) {
      throw new Error(`MCP server "${server}" is not connected`);
    }
    const res = await conn.client.readResource({ uri });
    const parts = (res.contents ?? []).map((c) => {
      if ("text" in c && typeof c.text === "string") return c.text;
      if ("blob" in c && typeof c.blob === "string") {
        return `[Binary resource ${c.uri} (${c.mimeType ?? "application/octet-stream"}), ${c.blob.length} base64 chars]`;
      }
      return JSON.stringify(c);
    });
    return parts.join("\n");
  }

  async getPrompt(
    server: string,
    promptName: string,
    args?: Record<string, string>
  ): Promise<string> {
    const conn = this.connections.get(server);
    if (!conn || conn.state.status !== "connected" || !conn.client) {
      throw new Error(`MCP server "${server}" is not connected`);
    }
    const res = await conn.client.getPrompt({
      name: promptName,
      arguments: args,
    });
    return (res.messages ?? [])
      .map((m) => {
        const content = m.content as Record<string, unknown>;
        if (content.type === "text" && typeof content.text === "string") {
          return content.text;
        }
        return JSON.stringify(content);
      })
      .join("\n\n");
  }

  isToolAutoApproved(server: string, toolName: string): boolean {
    const cfg = this.configs[server];
    if (!cfg?.autoApprove) return false;
    return cfg.autoApprove.includes("*") || cfg.autoApprove.includes(toolName);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}
