import fs from "node:fs";
import path from "node:path";
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import { getGlobalConfigDir, McpServerConfigSchema } from "../config/loader.js";
import { updateSettingsFile } from "../config/settings-store.js";
import type { McpServerConfig } from "../types.js";

export interface ParsedMcpJsonResult {
  servers: Record<string, McpServerConfig>;
  secretWarnings: string[];
}

const VALID_SERVER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const SECRET_KEY_RE = /(key|token|secret|password|passwd|auth|bearer|credential|api)/i;
const SECRET_VALUE_PREFIX_RE = /^(sk-|sk_live_|ghp_|gho_|github_pat_|xoxb-|xoxp-|AIza|Bearer\s+|glpat-|AKIA)/i;

export function validateMcpServerName(raw: string): string {
  const name = raw.trim();
  if (!VALID_SERVER_NAME.test(name)) {
    throw new Error(
      `Invalid MCP server name "${raw}". Use 1–64 letters, digits, hyphens, underscores, or dots.`
    );
  }
  return name;
}

function isSingleServerObject(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.command === "string" ||
    typeof obj.url === "string" ||
    typeof obj.transport === "string"
  );
}

/**
 * Smart parser supporting:
 * 1) Claude/Cursor/OpenCode `{ "mcpServers": { "name": { ... }, ... } }`
 * 2) Keyed server map `{ "name": { "command": ... }, ... }`
 * 3) Single server object `{ "command": ... }` or `{ "url": ... }` (using `fallbackName`)
 */
export function parseMcpJsonInput(
  rawJson: string,
  fallbackName?: string
): ParsedMcpJsonResult {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    throw new Error("MCP JSON config cannot be empty.");
  }

  const errors: ParseError[] = [];
  const parsed = parseJsonc(trimmed, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    const first = errors[0];
    throw new Error(
      `Invalid JSON syntax (${printParseErrorCode(first.error)} at offset ${first.offset}).`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("MCP config must be a JSON object.");
  }

  const root = parsed as Record<string, unknown>;
  let rawMap: Record<string, unknown>;

  if (root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)) {
    rawMap = root.mcpServers as Record<string, unknown>;
  } else if (isSingleServerObject(root)) {
    if (!fallbackName || !fallbackName.trim()) {
      throw new Error(
        'Provide a Server Name field, or wrap the config as { "mcpServers": { "my-server": { ... } } }.'
      );
    }
    rawMap = { [fallbackName.trim()]: root };
  } else {
    rawMap = root;
  }

  const entries = Object.entries(rawMap);
  if (entries.length === 0) {
    throw new Error("No MCP server definitions found in JSON.");
  }

  const servers: Record<string, McpServerConfig> = {};
  for (const [rawName, rawCfg] of entries) {
    const name = validateMcpServerName(rawName);
    const checked = McpServerConfigSchema.safeParse(rawCfg);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      throw new Error(
        `Invalid config for server "${name}": ${issue?.path.join(".") || "config"} — ${issue?.message}`
      );
    }
    const cfg = checked.data as McpServerConfig;
    if (!cfg.command && !cfg.url) {
      throw new Error(
        `MCP server "${name}" must specify either "command" (stdio) or "url" (HTTP/SSE).`
      );
    }
    if (cfg.url) {
      try {
        const u = new URL(cfg.url);
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          throw new Error("URL must start with http:// or https://");
        }
      } catch (err) {
        throw new Error(
          `MCP server "${name}" has an invalid URL "${cfg.url}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    servers[name] = cfg;
  }

  return {
    servers,
    secretWarnings: detectLiteralSecrets(servers),
  };
}

export function detectLiteralSecrets(servers: Record<string, McpServerConfig>): string[] {
  const warnings: string[] = [];
  const checkMap = (serverName: string, section: "env" | "headers", map?: Record<string, string>) => {
    if (!map) return;
    for (const [k, v] of Object.entries(map)) {
      if (typeof v !== "string") continue;
      const val = v.trim();
      if (!val || /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/.test(val)) continue;
      if (SECRET_VALUE_PREFIX_RE.test(val) || (SECRET_KEY_RE.test(k) && val.length >= 8)) {
        warnings.push(
          `${serverName}.${section}.${k} looks like a literal secret — consider using "\${${k.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}}" instead.`
        );
      }
    }
  };

  for (const [name, cfg] of Object.entries(servers)) {
    checkMap(name, "env", cfg.env);
    checkMap(name, "headers", cfg.headers);
  }
  return warnings;
}

export function getMcpFilePath(scope: "global" | "project", cwd: string): string {
  return scope === "project"
    ? path.join(path.resolve(cwd), ".mcp.json")
    : path.join(getGlobalConfigDir(), "mcp.json");
}

function readRawMcpFile(filePath: string): { mcpServers: Record<string, McpServerConfig> } {
  if (!fs.existsSync(filePath)) return { mcpServers: {} };
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = parseJsonc(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)) {
        return { mcpServers: obj.mcpServers as Record<string, McpServerConfig> };
      }
      return { mcpServers: obj as Record<string, McpServerConfig> };
    }
  } catch {
    // fallback empty
  }
  return { mcpServers: {} };
}

function writeRawMcpFile(
  filePath: string,
  mcpServers: Record<string, McpServerConfig>
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({ mcpServers }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 }
  );
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on non-POSIX filesystems
  }
}

export function saveMcpServersToFile(
  servers: Record<string, McpServerConfig>,
  scope: "global" | "project",
  cwd: string
): string {
  const filePath = getMcpFilePath(scope, cwd);
  const existing = readRawMcpFile(filePath);
  const merged: Record<string, McpServerConfig> = {
    ...existing.mcpServers,
    ...servers,
  };
  writeRawMcpFile(filePath, merged);
  return filePath;
}

export function deleteMcpServerFromFile(
  name: string,
  cwd: string,
  scope?: "global" | "project"
): boolean {
  const scopes: Array<"global" | "project"> = scope ? [scope] : ["project", "global"];
  let removed = false;
  for (const s of scopes) {
    const filePath = getMcpFilePath(s, cwd);
    if (!fs.existsSync(filePath)) continue;
    const existing = readRawMcpFile(filePath);
    if (name in existing.mcpServers) {
      delete existing.mcpServers[name];
      writeRawMcpFile(filePath, existing.mcpServers);
      removed = true;
    }
    // Clean up any settings.json override for this server in the same scope
    updateSettingsFile(s, cwd, (cur) => {
      if (!cur.mcpServers || !(name in cur.mcpServers)) return cur;
      const nextServers = { ...cur.mcpServers };
      delete nextServers[name];
      return { ...cur, mcpServers: nextServers };
    });
  }
  return removed;
}

export function formatMcpParametersSummary(inputSchema?: Record<string, unknown>): string {
  if (!inputSchema || typeof inputSchema !== "object") return "";
  const props = inputSchema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return "";
  const req = new Set(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((x): x is string => typeof x === "string")
      : []
  );
  const keys = Object.keys(props as Record<string, unknown>);
  if (keys.length === 0) return "no args";
  const shown = keys.slice(0, 5).map((k) => (req.has(k) ? k : `${k}?`));
  if (keys.length > 5) shown.push(`+${keys.length - 5} more`);
  return shown.join(", ");
}
