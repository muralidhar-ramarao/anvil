import { minimatch } from "minimatch";
import type { AgentProfile, ToolDefinition, ToolSchema } from "../types.js";

export interface ToolVisibilityOptions {
  enableSessionRecall?: boolean;
  deferMcpMode?: "auto" | "always" | "never";
  deferThreshold?: number;
}

export class ToolRegistry {
  private readonly builtins = new Map<string, ToolDefinition>();
  private readonly mcpTools = new Map<string, ToolDefinition>();
  private readonly extensionTools = new Map<string, ToolDefinition>();
  private readonly activatedDeferredMcp = new Set<string>();

  constructor(builtinList: ToolDefinition[]) {
    for (const tool of builtinList) {
      this.builtins.set(tool.name, tool);
    }
  }

  setMcpTools(tools: ToolDefinition[]): void {
    this.mcpTools.clear();
    for (const t of tools) {
      this.mcpTools.set(t.name, t);
    }
  }

  setExtensionTools(tools: ToolDefinition[]): void {
    this.extensionTools.clear();
    for (const t of tools) {
      this.extensionTools.set(t.name, t);
    }
  }

  clearActivatedDeferredTools(): void {
    this.activatedDeferredMcp.clear();
  }

  isMcpDeferred(
    mode: "auto" | "always" | "never" = "auto",
    threshold = 12
  ): boolean {
    if (this.mcpTools.size === 0) return false;
    if (mode === "never") return false;
    if (mode === "always") return true;
    return this.mcpTools.size > threshold;
  }

  /**
   * Searches deferred MCP tools by query and activates matching tool schemas for subsequent turns.
   */
  searchAndActivateMcpTools(query: string, limit = 8): ToolDefinition[] {
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const all = Array.from(this.mcpTools.values());

    const scored = all
      .map((tool) => {
        const hay = `${tool.name} ${tool.description}`.toLowerCase();
        let score = 0;
        for (const term of terms) {
          if (tool.name.toLowerCase().includes(term)) score += 3;
          if (hay.includes(term)) score += 1;
        }
        return { tool, score };
      })
      .filter((x) => (terms.length === 0 ? true : x.score > 0))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    for (const item of scored) {
      this.activatedDeferredMcp.add(item.tool.name);
    }
    return scored.map((s) => s.tool);
  }

  getDeferredMcpCatalogSummary(): string[] {
    return Array.from(this.mcpTools.values())
      .filter((t) => !this.activatedDeferredMcp.has(t.name))
      .map((t) => t.name)
      .sort();
  }

  get(name: string): ToolDefinition | undefined {
    return (
      this.extensionTools.get(name) ??
      this.mcpTools.get(name) ??
      this.builtins.get(name)
    );
  }

  listAll(): ToolDefinition[] {
    const merged = new Map<string, ToolDefinition>();
    for (const t of this.builtins.values()) merged.set(t.name, t);
    for (const t of this.mcpTools.values()) merged.set(t.name, t);
    for (const t of this.extensionTools.values()) merged.set(t.name, t);
    return Array.from(merged.values());
  }

  listForAgent(
    agent: AgentProfile,
    vis: ToolVisibilityOptions = {}
  ): ToolDefinition[] {
    const deferMcp = this.isMcpDeferred(vis.deferMcpMode, vis.deferThreshold);

    const visible: ToolDefinition[] = [];
    for (const tool of this.listAll()) {
      // Keep session_recall hidden until compaction has occurred (zero schema bloat)
      if (tool.name === "session_recall" && !vis.enableSessionRecall) {
        continue;
      }
      // Keep tool_search hidden unless MCP tools are actually deferred
      if (tool.name === "tool_search" && !deferMcp) {
        continue;
      }
      // When MCP tools are deferred, only expose activated ones
      if (
        deferMcp &&
        this.mcpTools.has(tool.name) &&
        !this.extensionTools.has(tool.name) &&
        !this.activatedDeferredMcp.has(tool.name)
      ) {
        continue;
      }

      // Per-agent MCP server scoping (undefined = all servers, [] = none, [...] = selected servers)
      if (
        tool.name.startsWith("mcp__") &&
        Array.isArray(agent.allowedMcpServers)
      ) {
        const rest = tool.name.slice("mcp__".length);
        const sep = rest.indexOf("__");
        const serverName = sep > 0 ? rest.slice(0, sep) : rest;
        if (!agent.allowedMcpServers.includes(serverName)) {
          continue;
        }
      }

      if (agent.deniedTools?.some((pat) => minimatch(tool.name, pat))) {
        continue;
      }
      if (agent.allowedTools && agent.allowedTools.length > 0) {
        if (!agent.allowedTools.some((pat) => minimatch(tool.name, pat))) {
          continue;
        }
      }
      visible.push(tool);
    }

    // Deterministic sort preserves Anthropic/OpenAI prompt cache prefix byte-for-byte!
    visible.sort((a, b) => a.name.localeCompare(b.name));
    return visible;
  }

  toSchemas(
    agent: AgentProfile,
    vis: ToolVisibilityOptions = {}
  ): ToolSchema[] {
    return this.listForAgent(agent, vis).map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }
}
