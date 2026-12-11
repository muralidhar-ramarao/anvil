import fs from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";
import { getGlobalConfigDir } from "../config/loader.js";
import type {
  AgentProfile,
  AnvilConfig,
  ExtensionAPI,
  ExtensionFactory,
  HookEventMap,
  HookEventName,
  HookHandler,
  ModelProvider,
  SlashCommandDefinition,
  ToolDefinition,
} from "../types.js";

const EXTENSION_FILE_RE = /\.(ts|mts|js|mjs)$/;

export interface LoadedExtensionInfo {
  filePath: string;
  name: string;
  status: "loaded" | "error";
  error?: string;
  tools: string[];
  commands: string[];
  providers: string[];
  agents: string[];
  hooks: HookEventName[];
}

export class ExtensionHost {
  private tools: ToolDefinition[] = [];
  private commands: SlashCommandDefinition[] = [];
  private providers: ModelProvider[] = [];
  private agents: AgentProfile[] = [];
  private hooks = new Map<HookEventName, Array<HookHandler<HookEventName>>>();
  private loaded: LoadedExtensionInfo[] = [];
  private logger: (msg: string, level?: "info" | "warn" | "error") => void;

  private workspaceTrusted = false;

  constructor(
    private readonly cwd: string,
    private config: AnvilConfig,
    logger?: (msg: string, level?: "info" | "warn" | "error") => void,
    workspaceTrusted = false
  ) {
    this.logger = logger ?? (() => {});
    this.workspaceTrusted = workspaceTrusted;
  }

  updateConfig(config: AnvilConfig, workspaceTrusted?: boolean): void {
    this.config = config;
    if (workspaceTrusted !== undefined) {
      this.workspaceTrusted = workspaceTrusted;
    }
  }

  hasBlockedProjectExtensions(): boolean {
    if (this.workspaceTrusted) return false;
    const projectDir = path.join(this.cwd, ".anvil", "extensions");
    if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) return false;
    return fs
      .readdirSync(projectDir)
      .some((e) => !e.startsWith(".") && !e.startsWith("_") && EXTENSION_FILE_RE.test(e));
  }

  discoverExtensionPaths(): string[] {
    const dirs = [path.join(getGlobalConfigDir(), "extensions")];
    if (this.workspaceTrusted) {
      dirs.push(path.join(this.cwd, ".anvil", "extensions"));
    }
    const discovered: string[] = [];

    for (const dir of dirs) {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      for (const entry of fs.readdirSync(dir).sort()) {
        if (entry.startsWith("_") || entry.startsWith(".")) continue;
        const full = path.join(dir, entry);
        const stat = fs.statSync(full);
        if (stat.isFile() && EXTENSION_FILE_RE.test(entry)) {
          discovered.push(full);
        } else if (stat.isDirectory()) {
          for (const indexName of ["index.ts", "index.js", "index.mts", "index.mjs"]) {
            const idx = path.join(full, indexName);
            if (fs.existsSync(idx)) {
              discovered.push(idx);
              break;
            }
          }
        }
      }
    }

    for (const configured of this.config.extensions) {
      const resolved = path.resolve(this.cwd, configured);
      if (fs.existsSync(resolved)) {
        discovered.push(resolved);
      }
    }

    return [...new Set(discovered)];
  }

  async loadAll(): Promise<LoadedExtensionInfo[]> {
    this.tools = [];
    this.commands = [];
    this.providers = [];
    this.agents = [];
    this.hooks.clear();
    this.loaded = [];

    const paths = this.discoverExtensionPaths();
    // Use moduleCache: false so /reload picks up edits cleanly!
    const jiti = createJiti(import.meta.url, {
      moduleCache: false,
      interopDefault: true,
    });

    for (const filePath of paths) {
      const info: LoadedExtensionInfo = {
        filePath,
        name: path.basename(filePath, path.extname(filePath)),
        status: "loaded",
        tools: [],
        commands: [],
        providers: [],
        agents: [],
        hooks: [],
      };

      const api: ExtensionAPI = {
        cwd: this.cwd,
        config: this.config,
        registerTool: (tool) => {
          this.tools.push({ ...tool, category: tool.category ?? "extension" });
          info.tools.push(tool.name);
        },
        registerCommand: (cmd) => {
          const normalized = {
            ...cmd,
            name: cmd.name.replace(/^\//, ""),
          };
          this.commands.push(normalized);
          info.commands.push(normalized.name);
        },
        registerProvider: (provider) => {
          this.providers.push(provider);
          info.providers.push(provider.id);
        },
        registerAgent: (agent) => {
          this.agents.push(agent);
          info.agents.push(agent.name);
        },
        on: (event, handler) => {
          const list = this.hooks.get(event) ?? [];
          list.push(handler as HookHandler<HookEventName>);
          this.hooks.set(event, list);
          if (!info.hooks.includes(event)) info.hooks.push(event);
        },
        log: (msg, level = "info") => {
          this.logger(`[ext:${info.name}] ${msg}`, level);
        },
      };

      try {
        const mod = (await jiti.import(filePath)) as
          | ExtensionFactory
          | { default?: ExtensionFactory; activate?: ExtensionFactory };

        const factory: ExtensionFactory | undefined =
          typeof mod === "function"
            ? mod
            : typeof mod?.default === "function"
            ? mod.default
            : typeof mod?.activate === "function"
            ? mod.activate
            : undefined;

        if (!factory) {
          throw new Error(
            "Extension must export a default function or named `activate(api)` function"
          );
        }

        await factory(api);
      } catch (err) {
        info.status = "error";
        info.error = err instanceof Error ? err.message : String(err);
        this.logger(`Failed to load extension ${filePath}: ${info.error}`, "error");
      }

      this.loaded.push(info);
    }

    return this.loaded;
  }

  async reload(): Promise<LoadedExtensionInfo[]> {
    return this.loadAll();
  }

  getLoadedExtensions(): LoadedExtensionInfo[] {
    return this.loaded;
  }

  getTools(): ToolDefinition[] {
    return this.tools;
  }

  getCommands(): SlashCommandDefinition[] {
    return this.commands;
  }

  getProviders(): ModelProvider[] {
    return this.providers;
  }

  getAgents(): AgentProfile[] {
    return this.agents;
  }

  async runHook<K extends HookEventName>(
    event: K,
    payload: HookEventMap[K]
  ): Promise<HookEventMap[K]> {
    const handlers = this.hooks.get(event);
    if (!handlers || handlers.length === 0) return payload;

    let current = payload;
    for (const handler of handlers) {
      try {
        const patch = await handler(current);
        if (patch && typeof patch === "object") {
          current = { ...current, ...patch };
        }
      } catch (err) {
        this.logger(
          `Error in hook "${event}": ${err instanceof Error ? err.message : String(err)}`,
          "error"
        );
      }
    }
    return current;
  }
}
