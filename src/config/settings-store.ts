import fs from "node:fs";
import path from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import type { AgentProfile, ModelRole, PermissionRule, ProviderConfig } from "../types.js";
import { getGlobalConfigDir } from "./loader.js";

export interface McpServerSettingOverride {
  enabled?: boolean;
  disabledTools?: string[];
  autoApprove?: string[];
}

export interface AnvilSettingsFile {
  defaultModel?: string;
  roles?: Partial<Record<ModelRole, string>>;
  fallbacks?: string[];
  aliases?: Record<string, string>;
  providers?: Record<string, Partial<ProviderConfig>>;
  permissions?: PermissionRule[];
  mcpServers?: Record<string, McpServerSettingOverride>;
  agents?: Record<string, Partial<AgentProfile>>;
  disabledExtensions?: string[];
  skills?: Record<string, { enabled?: boolean }>;
}

export function getGlobalSettingsPath(): string {
  return path.join(getGlobalConfigDir(), "settings.json");
}

export function getProjectSettingsPath(cwd: string): string {
  return path.join(path.resolve(cwd), ".anvil", "settings.json");
}

export function getSettingsPath(scope: "global" | "project", cwd: string): string {
  return scope === "project" ? getProjectSettingsPath(cwd) : getGlobalSettingsPath();
}

export function readSettingsFile(filePath: string): AnvilSettingsFile {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = parseJsonc(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as AnvilSettingsFile;
    }
  } catch {
    // ignore malformed settings
  }
  return {};
}

export function writeSettingsFile(filePath: string, data: AnvilSettingsFile): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(filePath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on non-POSIX filesystems
  }
}

export function updateSettingsFile(
  scope: "global" | "project",
  cwd: string,
  mutator: (current: AnvilSettingsFile) => AnvilSettingsFile
): string {
  const filePath = getSettingsPath(scope, cwd);
  const current = readSettingsFile(filePath);
  const next = mutator(current);
  writeSettingsFile(filePath, next);
  return filePath;
}
