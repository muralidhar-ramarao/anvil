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
  scope: "global" | "project" | "config";
  enabled: boolean;
  status: "loaded" | "disabled" | "blocked" | "error";
  error?: string;
  tools: string[];
  commands: string[];
  providers: string[];
  agents: string[];
  hooks: HookEventName[];
}

export function getExtensionsDir(scope: "global" | "project", cwd: string): string {
  return scope === "project"
    ? path.join(path.resolve(cwd), ".anvil", "extensions")
    : path.join(getGlobalConfigDir(), "extensions");
}

export function scaffoldPluginTemplate(
  rawName: string,
  scope: "global" | "project",
  cwd: string
): string {
  const slug = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!slug) throw new Error("Plugin name is required");
  const baseDir = getExtensionsDir(scope, cwd);
  const pluginDir = path.join(baseDir, slug);
  fs.mkdirSync(pluginDir, { recursive: true, mode: 0o755 });
  const entryPath = path.join(pluginDir, "index.ts");
  if (!fs.existsSync(entryPath)) {
    fs.writeFileSync(
      entryPath,
      `import type { ExtensionAPI } from "anvil-code/sdk";

export default function activate(api: ExtensionAPI) {
  api.registerCommand({
    name: "${slug}",
    description: "Run the ${slug} plugin command",
    execute: () => "Hello from ${slug} plugin!",
  });
}
`,
      "utf8"
    );
  }
  return entryPath;
}

export function installPluginFromPath(
  sourcePath: string,
  scope: "global" | "project",
  cwd: string
): string {
  const resolvedSource = path.resolve(sourcePath);
  if (!fs.existsSync(resolvedSource)) {
    throw new Error(`Plugin source does not exist: ${sourcePath}`);
  }
  const stat = fs.statSync(resolvedSource);
  const baseDir = getExtensionsDir(scope, cwd);
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o755 });

  if (stat.isFile()) {
    if (!EXTENSION_FILE_RE.test(resolvedSource)) {
      throw new Error("Plugin file must end in .ts, .mts, .js, or .mjs");
    }
    const dest = path.join(baseDir, path.basename(resolvedSource));
    fs.copyFileSync(resolvedSource, dest);
    return dest;
  }

  if (stat.isDirectory()) {
    const hasEntry = ["index.ts", "index.js", "index.mts", "index.mjs"].some((f) =>
      fs.existsSync(path.join(resolvedSource, f))
    );
    if (!hasEntry) {
      throw new Error("Plugin directory must contain an index.ts or index.js entry file");
    }
    const destDir = path.join(baseDir, path.basename(resolvedSource));
    fs.cpSync(resolvedSource, destDir, { recursive: true, force: true });
    for (const f of ["index.ts", "index.js", "index.mts", "index.mjs"]) {
      const candidate = path.join(destDir, f);
      if (fs.existsSync(candidate)) return candidate;
    }
    return destDir;
  }

  throw new Error("Unsupported plugin source path");
}

export function deletePluginFromDisk(targetPath: string, cwd: string): boolean {
  const resolved = path.resolve(targetPath);
  const allowedRoots = [
    path.resolve(getExtensionsDir("global", cwd)),
    path.resolve(getExtensionsDir("project", cwd)),
  ];
  const insideRoot = allowedRoots.find(
    (root) => resolved.startsWith(`${root}${path.sep}`) && resolved !== root
  );
  if (!insideRoot) {
    throw new Error("Refusing to delete plugin outside Anvil extensions directory");
  }
  // If file is <root>/<pluginDir>/index.ts, remove the plugin directory
  const rel = path.relative(insideRoot, resolved);
  const topSegment = rel.split(path.sep)[0];
  const deleteTarget = path.join(insideRoot, topSegment);
  if (!fs.existsSync(deleteTarget)) return false;
  fs.rmSync(deleteTarget, { recursive: true, force: true });
  return true;
}

export class ExtensionHost {
  private tools: ToolDefinition[] = [];
  private commands: SlashCommandDefinition[] = [];
  private providers: ModelProvider[] = [];
  private agents: AgentProfile[] = [];
  private hooks = new Map<HookEventName, Array<HookHandler<HookEventName>>>();
  private loaded: LoadedExtensionInfo[] = [];
  private blockedProject: LoadedExtensionInfo[] = [];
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

  private discoverEntries(): Array<{
    filePath: string;
    name: string;
    scope: "global" | "project" | "config";
    blocked: boolean;
  }> {
    const dirs: Array<{ dir: string; scope: "global" | "project"; blocked: boolean }> = [
      { dir: path.join(getGlobalConfigDir(), "extensions"), scope: "global", blocked: false },
      {
        dir: path.join(this.cwd, ".anvil", "extensions"),
        scope: "project",
        blocked: !this.workspaceTrusted,
      },
    ];
    const entries: Array<{
      filePath: string;
      name: string;
      scope: "global" | "project" | "config";
      blocked: boolean;
    }> = [];
    const seen = new Set<string>();

    for (const { dir, scope, blocked } of dirs) {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      for (const entry of fs.readdirSync(dir).sort()) {
        if (entry.startsWith("_") || entry.startsWith(".")) continue;
        const full = path.join(dir, entry);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (stat.isFile() && EXTENSION_FILE_RE.test(entry)) {
          if (!seen.has(full)) {
            seen.add(full);
            entries.push({
              filePath: full,
              name: path.basename(full, path.extname(full)),
              scope,
              blocked,
            });
          }
        } else if (stat.isDirectory()) {
          for (const indexName of ["index.ts", "index.js", "index.mts", "index.mjs"]) {
            const idx = path.join(full, indexName);
            if (fs.existsSync(idx)) {
              if (!seen.has(idx)) {
                seen.add(idx);
                entries.push({
                  filePath: idx,
                  name: entry,
                  scope,
                  blocked,
                });
              }
              break;
            }
          }
        }
      }
    }

    for (const configured of this.config.extensions) {
      const resolved = path.resolve(this.cwd, configured);
      if (fs.existsSync(resolved) && !seen.has(resolved)) {
        seen.add(resolved);
        entries.push({
          filePath: resolved,
          name: path.basename(resolved, path.extname(resolved)),
          scope: "config",
          blocked: false,
        });
      }
    }

    return entries;
  }

  discoverExtensionPaths(): string[] {
    return this.discoverEntries()
      .filter((e) => !e.blocked)
      .map((e) => e.filePath);
  }

  async loadAll(): Promise<LoadedExtensionInfo[]> {
    this.tools = [];
    this.commands = [];
    this.providers = [];
    this.agents = [];
    this.hooks.clear();
    this.loaded = [];
    this.blockedProject = [];

    const disabledSet = new Set(this.config.disabledExtensions ?? []);
    const entries = this.discoverEntries();
    // Use moduleCache: false so /reload picks up edits cleanly!
    const jiti = createJiti(import.meta.url, {
      moduleCache: false,
      interopDefault: true,
    });

    for (const entry of entries) {
      const { filePath, name, scope, blocked } = entry;
      const isDisabled = disabledSet.has(name) || disabledSet.has(filePath);
      const info: LoadedExtensionInfo = {
        filePath,
        name,
        scope,
        enabled: !isDisabled,
        status: blocked ? "blocked" : isDisabled ? "disabled" : "loaded",
        error: blocked ? "Workspace is not trusted. Trust workspace to load project plugins." : undefined,
        tools: [],
        commands: [],
        providers: [],
        agents: [],
        hooks: [],
      };

      if (blocked) {
        this.blockedProject.push(info);
        continue;
      }
      if (isDisabled) {
        this.loaded.push(info);
        continue;
      }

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

  getAllDiscoveredExtensions(): LoadedExtensionInfo[] {
    return [...this.loaded, ...this.blockedProject];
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
