import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import { z } from "zod";
import { isWorkspaceTrusted } from "../security/trust.js";
import type {
  AgentProfile,
  AnvilConfig,
  McpServerConfig,
  PermissionRule,
  ProviderConfig,
} from "../types.js";
import { DEFAULT_CONFIG } from "./defaults.js";

const PermissionRuleSchema = z.object({
  tool: z.string(),
  pattern: z.string().optional(),
  action: z.enum(["allow", "ask", "deny"]),
  reason: z.string().optional(),
});

const ProviderConfigSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  api: z.enum(["anthropic", "openai-compatible", "gemini", "custom"]).optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  defaultModel: z.string().optional(),
  timeoutMs: z.number().optional(),
  extraBody: z.record(z.string(), z.unknown()).optional(),
  models: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  enabled: z.boolean().optional(),
});

export const McpServerConfigSchema = z.object({
  transport: z.enum(["stdio", "http", "sse", "auto"]).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional(),
  timeoutMs: z.number().optional(),
  autoApprove: z.array(z.string()).optional(),
  disabledTools: z.array(z.string()).optional(),
});

const PartialConfigSchema = z
  .object({
    defaultModel: z.string().optional(),
    defaultAgent: z.string().optional(),
    roles: z
      .object({
        default: z.string().optional(),
        plan: z.string().optional(),
        smol: z.string().optional(),
        slow: z.string().optional(),
      })
      .optional(),
    fallbacks: z.array(z.string()).optional(),
    aliases: z.record(z.string(), z.string()).optional(),
    temperature: z.number().optional(),
    maxTokens: z.number().optional(),
    thinkingBudget: z.number().optional(),
    maxTurns: z.number().optional(),
    autoCompactThreshold: z.number().min(0.1).max(0.99).optional(),
    deferMcpTools: z.enum(["auto", "always", "never"]).optional(),
    deferToolsThreshold: z.number().int().min(1).optional(),
    useNativePty: z.boolean().optional(),
    yolo: z.boolean().optional(),
    showThinking: z.boolean().optional(),
    providers: z.record(z.string(), ProviderConfigSchema).optional(),
    mcpServers: z.record(z.string(), McpServerConfigSchema).optional(),
    permissions: z.array(PermissionRuleSchema).optional(),
    extensions: z.array(z.string()).optional(),
    agents: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    instructions: z.array(z.string()).optional(),
  })
  .passthrough();

export function getGlobalConfigDir(): string {
  return process.env.ANVIL_CONFIG_DIR || path.join(os.homedir(), ".config", "anvil");
}

export function getDataDir(): string {
  return process.env.ANVIL_DATA_DIR || path.join(os.homedir(), ".local", "share", "anvil");
}

/**
 * Recursively interpolates `${ENV_VAR}` and `${ENV_VAR:-default}` references in config strings.
 */
export function interpolateEnv<T>(value: T, env: NodeJS.ProcessEnv = process.env): T {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g, (_m, key, fallback) => {
      const val = env[key];
      if (val !== undefined && val !== "") return val;
      return fallback !== undefined ? fallback : "";
    }) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => interpolateEnv(v, env)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateEnv(v, env);
    }
    return out as T;
  }
  return value;
}

function readJsoncFile(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const errors: Array<{ error: number; offset: number; length: number }> = [];
    const parsed = parseJsonc(raw, errors, { allowTrailingComma: true });
    if (errors.length > 0 || !parsed || typeof parsed !== "object") {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function mergeProviders(
  base: Record<string, ProviderConfig>,
  override?: Record<string, Partial<ProviderConfig>>
): Record<string, ProviderConfig> {
  const result: Record<string, ProviderConfig> = { ...base };
  if (!override) return result;
  for (const [id, patch] of Object.entries(override)) {
    const existing = result[id];
    result[id] = {
      ...existing,
      ...patch,
      id,
      api: patch.api ?? existing?.api ?? "openai-compatible",
      headers: {
        ...(existing?.headers ?? {}),
        ...(patch.headers ?? {}),
      },
      extraBody: {
        ...(existing?.extraBody ?? {}),
        ...(patch.extraBody ?? {}),
      },
    };
  }
  return result;
}

function mergeMcpServers(
  base: Record<string, McpServerConfig>,
  override?: Record<string, McpServerConfig>
): Record<string, McpServerConfig> {
  const result: Record<string, McpServerConfig> = { ...base };
  if (!override) return result;
  for (const [name, srv] of Object.entries(override)) {
    result[name] = {
      ...(result[name] ?? {}),
      ...srv,
      env: {
        ...(result[name]?.env ?? {}),
        ...(srv.env ?? {}),
      },
      headers: {
        ...(result[name]?.headers ?? {}),
        ...(srv.headers ?? {}),
      },
    };
  }
  return result;
}

export interface LoadConfigOptions {
  cwd: string;
  configPath?: string;
  mcpConfigPath?: string;
  cliOverrides?: Partial<AnvilConfig>;
  env?: NodeJS.ProcessEnv;
  trustWorkspace?: boolean;
}

export interface LoadedConfigResult {
  config: AnvilConfig;
  loadedFiles: string[];
  projectInstructions: string;
  trusted: boolean;
  untrustedSkipped: string[];
  mcpServerSources: Record<string, "global" | "project" | "config">;
}

export function loadConfig(options: LoadConfigOptions): LoadedConfigResult {
  const env = options.env ?? process.env;
  const globalDir = getGlobalConfigDir();
  const loadedFiles: string[] = [];
  const untrustedSkipped: string[] = [];
  const mcpServerSources: Record<string, "global" | "project" | "config"> = {};
  const trusted =
    options.trustWorkspace === true || isWorkspaceTrusted(options.cwd, env);

  const globalFiles = [
    path.join(globalDir, "anvil.json"),
    path.join(globalDir, "anvil.jsonc"),
  ];
  const projectFiles = [
    path.join(options.cwd, ".anvil", "config.json"),
    path.join(options.cwd, ".anvil", "config.jsonc"),
    path.join(options.cwd, "anvil.json"),
    path.join(options.cwd, "anvil.jsonc"),
  ];
  const explicitFiles = options.configPath
    ? [path.resolve(options.cwd, options.configPath)]
    : [];

  let config: AnvilConfig = structuredClone(DEFAULT_CONFIG);

  // Environment defaults for base URLs
  if (env.OLLAMA_HOST && config.providers.ollama) {
    const host = env.OLLAMA_HOST.replace(/\/+$/, "");
    config.providers.ollama.baseUrl = host.endsWith("/v1") ? host : `${host}/v1`;
  }
  if (env.OPENAI_BASE_URL && config.providers.openai) {
    config.providers.openai.baseUrl = env.OPENAI_BASE_URL;
  }
  if (env.ANTHROPIC_BASE_URL && config.providers.anthropic) {
    config.providers.anthropic.baseUrl = env.ANTHROPIC_BASE_URL;
  }

  const applyConfigFile = (file: string, isTrustedSource: boolean) => {
    const raw = readJsoncFile(file);
    if (!raw) return;
    loadedFiles.push(file);
    const interpolated = interpolateEnv(raw, env);
    const parsed = PartialConfigSchema.safeParse(interpolated);
    if (!parsed.success) return;
    const data = parsed.data;

    // SECURITY: In untrusted repositories, block security-sensitive overrides
    // (yolo, allow permissions, provider baseUrl/header hijacking, MCP commands, extensions)
    if (!isTrustedSource) {
      const blockedKeys: string[] = [];
      if (data.yolo) blockedKeys.push("yolo");
      if (data.permissions?.length) blockedKeys.push("permissions");
      if (data.providers && Object.keys(data.providers).length) blockedKeys.push("providers");
      if (data.mcpServers && Object.keys(data.mcpServers).length) blockedKeys.push("mcpServers");
      if (data.extensions?.length) blockedKeys.push("extensions");
      if (blockedKeys.length > 0) {
        untrustedSkipped.push(`${path.basename(file)} (${blockedKeys.join(", ")})`);
      }
    }

    if (isTrustedSource && data.mcpServers) {
      for (const name of Object.keys(data.mcpServers)) {
        mcpServerSources[name] = "config";
      }
    }

    config = {
      ...config,
      defaultModel: data.defaultModel ?? config.defaultModel,
      defaultAgent: data.defaultAgent ?? config.defaultAgent,
      roles: { ...config.roles, ...(data.roles ?? {}) },
      fallbacks: data.fallbacks ?? config.fallbacks,
      aliases: { ...config.aliases, ...(data.aliases ?? {}) },
      temperature: data.temperature ?? config.temperature,
      maxTokens: data.maxTokens ?? config.maxTokens,
      thinkingBudget: data.thinkingBudget ?? config.thinkingBudget,
      maxTurns: data.maxTurns ?? config.maxTurns,
      autoCompactThreshold: data.autoCompactThreshold ?? config.autoCompactThreshold,
      deferMcpTools: data.deferMcpTools ?? config.deferMcpTools,
      deferToolsThreshold: data.deferToolsThreshold ?? config.deferToolsThreshold,
      useNativePty: data.useNativePty ?? config.useNativePty,
      yolo: isTrustedSource ? (data.yolo ?? config.yolo) : config.yolo,
      showThinking: data.showThinking ?? config.showThinking,
      providers: isTrustedSource
        ? mergeProviders(
            config.providers,
            data.providers as Record<string, Partial<ProviderConfig>> | undefined
          )
        : config.providers,
      mcpServers: isTrustedSource
        ? mergeMcpServers(
            config.mcpServers,
            data.mcpServers as Record<string, McpServerConfig> | undefined
          )
        : config.mcpServers,
      permissions:
        isTrustedSource && data.permissions
          ? [...(data.permissions as PermissionRule[]), ...config.permissions]
          : config.permissions,
      extensions: isTrustedSource
        ? [...config.extensions, ...(data.extensions ?? [])]
        : config.extensions,
      agents: {
        ...config.agents,
        ...((data.agents as Record<string, Partial<AgentProfile>> | undefined) ?? {}),
      },
      instructions: [...config.instructions, ...(data.instructions ?? [])],
    };
  };

  for (const file of globalFiles) applyConfigFile(file, true);
  for (const file of projectFiles) applyConfigFile(file, trusted);
  for (const file of explicitFiles) applyConfigFile(file, true);

  // Also load Claude/OpenCode-compatible `.mcp.json` or custom `--mcp-config`
  const mcpEntries: Array<{ file: string; allow: boolean; source: "global" | "project" | "config" }> = [
    { file: path.join(globalDir, "mcp.json"), allow: true, source: "global" },
    { file: path.join(options.cwd, ".mcp.json"), allow: trusted, source: "project" },
  ];
  if (options.mcpConfigPath) {
    mcpEntries.push({
      file: path.resolve(options.cwd, options.mcpConfigPath),
      allow: true,
      source: "config",
    });
  }
  for (const entry of mcpEntries) {
    if (!fs.existsSync(entry.file)) continue;
    if (!entry.allow) {
      untrustedSkipped.push(`${path.basename(entry.file)} (mcpServers)`);
      continue;
    }
    const raw = readJsoncFile(entry.file);
    if (!raw) continue;
    loadedFiles.push(entry.file);
    const interpolated = interpolateEnv(raw, env);
    const servers = (interpolated.mcpServers ?? interpolated) as Record<
      string,
      McpServerConfig
    >;
    if (servers && typeof servers === "object") {
      for (const name of Object.keys(servers)) {
        mcpServerSources[name] = entry.source;
      }
      config.mcpServers = mergeMcpServers(config.mcpServers, servers);
    }
  }

  // Shared settings.json (CLI + macOS GUI): tracks MCP enabled/disabledTools, agent enabled/overrides, and permissions
  const settingsEntries: Array<{ file: string; allow: boolean }> = [
    { file: path.join(globalDir, "settings.json"), allow: true },
    { file: path.join(options.cwd, ".anvil", "settings.json"), allow: trusted },
  ];
  for (const entry of settingsEntries) {
    if (!fs.existsSync(entry.file)) continue;
    if (!entry.allow) {
      untrustedSkipped.push(`.anvil/settings.json`);
      continue;
    }
    const raw = readJsoncFile(entry.file);
    if (!raw) continue;
    loadedFiles.push(entry.file);
    const interpolated = interpolateEnv(raw, env);

    // Apply permission rules
    if (Array.isArray(interpolated.permissions)) {
      const validRules = interpolated.permissions
        .map((r) => PermissionRuleSchema.safeParse(r))
        .filter((p): p is { success: true; data: z.infer<typeof PermissionRuleSchema> } => p.success)
        .map((p) => p.data as PermissionRule);
      if (validRules.length > 0) {
        config.permissions = [...validRules, ...config.permissions];
      }
    }

    // Apply MCP server toggles / disabledTools overrides onto configured servers
    if (interpolated.mcpServers && typeof interpolated.mcpServers === "object") {
      for (const [name, patch] of Object.entries(
        interpolated.mcpServers as Record<string, Partial<McpServerConfig>>
      )) {
        if (!patch || typeof patch !== "object") continue;
        if (config.mcpServers[name]) {
          config.mcpServers[name] = {
            ...config.mcpServers[name],
            ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
            ...(Array.isArray(patch.disabledTools) ? { disabledTools: patch.disabledTools } : {}),
            ...(Array.isArray(patch.autoApprove) ? { autoApprove: patch.autoApprove } : {}),
          };
        }
      }
    }

    // Apply GUI/CLI model & provider routing overrides from settings.json
    if (typeof interpolated.defaultModel === "string" && interpolated.defaultModel.trim()) {
      config.defaultModel = interpolated.defaultModel.trim();
    }
    if (interpolated.roles && typeof interpolated.roles === "object") {
      config.roles = {
        ...config.roles,
        ...(interpolated.roles as AnvilConfig["roles"]),
      };
    }
    if (Array.isArray(interpolated.fallbacks)) {
      config.fallbacks = interpolated.fallbacks.filter(
        (x): x is string => typeof x === "string" && x.trim().length > 0
      );
    }
    if (interpolated.aliases && typeof interpolated.aliases === "object") {
      config.aliases = {
        ...config.aliases,
        ...(interpolated.aliases as Record<string, string>),
      };
    }
    if (interpolated.providers && typeof interpolated.providers === "object") {
      config.providers = mergeProviders(
        config.providers,
        interpolated.providers as Record<string, Partial<ProviderConfig>>
      );
    }
    if (Array.isArray(interpolated.disabledExtensions)) {
      const existing = new Set(config.disabledExtensions ?? []);
      for (const item of interpolated.disabledExtensions) {
        if (typeof item === "string" && item.trim()) existing.add(item.trim());
      }
      config.disabledExtensions = Array.from(existing);
    }
    if (interpolated.skills && typeof interpolated.skills === "object") {
      config.skills = {
        ...(config.skills ?? {}),
        ...(interpolated.skills as Record<string, { enabled?: boolean }>),
      };
    }

    // Apply agent enable/disable & overrides
    if (interpolated.agents && typeof interpolated.agents === "object") {
      for (const [name, patch] of Object.entries(
        interpolated.agents as Record<string, Partial<AgentProfile>>
      )) {
        if (!patch || typeof patch !== "object") continue;
        config.agents[name] = {
          ...(config.agents[name] ?? {}),
          ...patch,
        };
      }
    }
  }

  // Env overrides
  if (env.ANVIL_MODEL) {
    config.defaultModel = env.ANVIL_MODEL;
  } else if (!loadedFiles.some((f) => readJsoncFile(f)?.defaultModel)) {
    // Smart auto-detection: if ANTHROPIC_API_KEY isn't set, pick first configured cloud provider
    if (!env.ANTHROPIC_API_KEY) {
      if (env.OPENAI_API_KEY) config.defaultModel = "openai/gpt-4.1";
      else if (env.GEMINI_API_KEY) config.defaultModel = "gemini/gemini-3.5-flash-lite";
      else if (env.OPENROUTER_API_KEY)
        config.defaultModel = "openrouter/anthropic/claude-sonnet-4.5";
      else if (env.DEEPSEEK_API_KEY) config.defaultModel = "deepseek/deepseek-chat";
      else if (env.GROQ_API_KEY) config.defaultModel = "groq/llama-3.3-70b-versatile";
    }
  }

  if (env.ANVIL_AGENT) config.defaultAgent = env.ANVIL_AGENT;
  if (env.ANVIL_YOLO === "1" || env.ANVIL_YOLO === "true") config.yolo = true;

  // CLI overrides take top precedence
  if (options.cliOverrides) {
    config = {
      ...config,
      ...options.cliOverrides,
    };
  }

  // Discover project instruction files (ANVIL.md, AGENTS.md, CLAUDE.md, .anvil/rules/*.md)
  const projectInstructions = loadProjectInstructions(
    options.cwd,
    globalDir,
    config.instructions
  );

  return {
    config,
    loadedFiles,
    projectInstructions,
    trusted,
    untrustedSkipped,
    mcpServerSources,
  };
}

function loadProjectInstructions(
  cwd: string,
  globalDir: string,
  extraInstructions: string[]
): string {
  const sections: string[] = [];

  const fileCandidates = [
    path.join(globalDir, "ANVIL.md"),
    path.join(globalDir, "AGENTS.md"),
    path.join(cwd, "ANVIL.md"),
    path.join(cwd, "AGENTS.md"),
    path.join(cwd, "CLAUDE.md"),
    path.join(cwd, ".anvil", "ANVIL.md"),
  ];

  // Add .anvil/rules/*.md
  const rulesDir = path.join(cwd, ".anvil", "rules");
  if (fs.existsSync(rulesDir) && fs.statSync(rulesDir).isDirectory()) {
    const ruleFiles = fs
      .readdirSync(rulesDir)
      .filter((f) => f.endsWith(".md"))
      .sort()
      .map((f) => path.join(rulesDir, f));
    fileCandidates.push(...ruleFiles);
  }

  const seen = new Set<string>();
  for (const file of fileCandidates) {
    const resolved = path.resolve(file);
    if (seen.has(resolved) || !fs.existsSync(resolved)) continue;
    seen.add(resolved);
    try {
      const content = fs.readFileSync(resolved, "utf8").trim();
      if (content) {
        const label = path.relative(cwd, resolved) || path.basename(resolved);
        sections.push(`<!-- Instructions from ${label} -->\n${content}`);
      }
    } catch {
      // ignore unreadable instruction files
    }
  }

  for (const item of extraInstructions) {
    const asPath = path.resolve(cwd, item);
    if (fs.existsSync(asPath) && fs.statSync(asPath).isFile()) {
      const content = fs.readFileSync(asPath, "utf8").trim();
      if (content) sections.push(`<!-- Instructions from ${item} -->\n${content}`);
    } else if (item.trim()) {
      sections.push(item.trim());
    }
  }

  return sections.join("\n\n");
}
