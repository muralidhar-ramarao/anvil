import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDataDir, getGlobalConfigDir, loadConfig } from "../config/loader.js";
import { getNativeBridge } from "../native/bridge.js";
import {
  getAuthStorageInfo,
  getAuthStorePath,
  listProviderAuthStatuses,
} from "../providers/auth-store.js";
import { isWorkspaceTrusted } from "../security/trust.js";
import { SessionStore } from "../session/store.js";
import { APP_VERSION } from "../version.js";

export type DoctorStatus = "ok" | "warn" | "error";

export interface DoctorCheckItem {
  name: string;
  status: DoctorStatus;
  detail: string;
}

export interface DoctorReport {
  version: string;
  cwd: string;
  checks: DoctorCheckItem[];
  ok: boolean;
}

function shortenHome(p: string): string {
  const home = os.homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

async function probeLocalOllama(baseUrl: string): Promise<{ reachable: boolean; modelCount: number }> {
  const rootUrl = (baseUrl || "http://127.0.0.1:11434/v1")
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(`${rootUrl}/api/tags`, { signal: controller.signal });
    if (!res.ok) return { reachable: false, modelCount: 0 };
    const data = (await res.json()) as { models?: unknown[] };
    return { reachable: true, modelCount: Array.isArray(data.models) ? data.models.length : 0 };
  } catch {
    return { reachable: false, modelCount: 0 };
  } finally {
    clearTimeout(timer);
  }
}

export async function runDoctorChecks(
  cwd: string,
  options: { skipOllamaProbe?: boolean } = {}
): Promise<DoctorReport> {
  const resolvedCwd = path.resolve(cwd);
  const checks: DoctorCheckItem[] = [];

  // 1. Node.js runtime
  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split(".")[0] ?? "0", 10);
  checks.push({
    name: "Node.js",
    status: nodeMajor >= 20 ? "ok" : "error",
    detail:
      nodeMajor >= 20
        ? `v${nodeVersion} (${process.arch}-${process.platform})`
        : `v${nodeVersion} — Node.js >= 20 is required`,
  });

  // 2. Native Rust core
  const native = getNativeBridge().getStatus();
  checks.push({
    name: "Rust Core",
    status: native.available ? "ok" : "warn",
    detail: native.available
      ? `active (${native.version ?? "v0.x"}) at ${shortenHome(native.binaryPath ?? "")}`
      : "not compiled (using JS fallbacks — run ./setup.sh or cargo build --release in native/anvil-core)",
  });

  // 3. Config & Workspace Trust
  const trusted = isWorkspaceTrusted(resolvedCwd);
  const loaded = loadConfig({ cwd: resolvedCwd });
  const isGitRepo = fs.existsSync(path.join(resolvedCwd, ".git"));
  checks.push({
    name: "Workspace",
    status: "ok",
    detail: `${shortenHome(resolvedCwd)} (${isGitRepo ? "git repo" : "folder"}, ${trusted ? "trusted" : "untrusted"})`,
  });

  // 4. Credential vault
  const vault = getAuthStorageInfo();
  checks.push({
    name: "Auth Vault",
    status: vault.encrypted ? "ok" : "warn",
    detail: `${vault.label} (${shortenHome(getAuthStorePath())})`,
  });

  // 5. Providers & local Ollama
  const statuses = listProviderAuthStatuses(loaded.config);
  const connectedCloud = statuses.filter((p) => !p.isLocal && p.connected);
  let ollamaSummary = "";
  if (!options.skipOllamaProbe && loaded.config.providers.ollama) {
    const ollama = await probeLocalOllama(loaded.config.providers.ollama.baseUrl || "http://127.0.0.1:11434/v1");
    ollamaSummary = ollama.reachable
      ? ` • Ollama online (${ollama.modelCount} local model${ollama.modelCount === 1 ? "" : "s"})`
      : " • Ollama offline";
  }

  checks.push({
    name: "Providers",
    status: connectedCloud.length > 0 || ollamaSummary.includes("online") ? "ok" : "warn",
    detail:
      connectedCloud.length > 0
        ? `${connectedCloud.length} cloud connected (${connectedCloud.map((p) => p.providerId).join(", ")})${ollamaSummary}`
        : `0 cloud providers signed in${ollamaSummary}`,
  });

  // 6. Active default model
  const activeModel = loaded.config.roles.default || loaded.config.defaultModel;
  checks.push({
    name: "Default Model",
    status: activeModel ? "ok" : "warn",
    detail: activeModel || "not configured",
  });

  // 7. MCP servers
  const mcpNames = Object.keys(loaded.config.mcpServers ?? {});
  checks.push({
    name: "MCP Servers",
    status: "ok",
    detail:
      mcpNames.length > 0
        ? `${mcpNames.length} configured (${mcpNames.slice(0, 6).join(", ")}${mcpNames.length > 6 ? ", …" : ""})`
        : "none configured",
  });

  // 8. Storage directories & saved sessions
  const configDir = getGlobalConfigDir();
  const dataDir = getDataDir();
  const savedSessions = SessionStore.listSessions(resolvedCwd).length;
  checks.push({
    name: "Storage",
    status: "ok",
    detail: `config: ${shortenHome(configDir)} • data: ${shortenHome(dataDir)} (${savedSessions} workspace session${savedSessions === 1 ? "" : "s"})`,
  });

  const ok = !checks.some((c) => c.status === "error");
  return {
    version: APP_VERSION,
    cwd: resolvedCwd,
    checks,
    ok,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = [`Anvil Doctor — v${report.version}`, ""];
  for (const c of report.checks) {
    const icon = c.status === "ok" ? "✓" : c.status === "warn" ? "!" : "✗";
    lines.push(`  ${icon} ${c.name.padEnd(14)} ${c.detail}`);
  }
  lines.push("");
  const warns = report.checks.filter((c) => c.status === "warn").length;
  const errs = report.checks.filter((c) => c.status === "error").length;
  if (errs > 0) {
    lines.push(`Result: ${errs} error(s), ${warns} warning(s).`);
  } else if (warns > 0) {
    lines.push(`Result: healthy with ${warns} warning(s).`);
  } else {
    lines.push("Result: all checks passed.");
  }
  return lines.join("\n");
}
