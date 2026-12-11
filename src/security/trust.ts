import fs from "node:fs";
import path from "node:path";
import { getGlobalConfigDir } from "../config/loader.js";

interface TrustStoreData {
  version: 1;
  trusted: string[];
}

function getTrustFilePath(): string {
  return path.join(getGlobalConfigDir(), "trusted-workspaces.json");
}

function normalizeWorkspacePath(cwd: string): string {
  const abs = path.resolve(cwd);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function readTrustStore(): TrustStoreData {
  const file = getTrustFilePath();
  if (!fs.existsSync(file)) return { version: 1, trusted: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<TrustStoreData>;
    return {
      version: 1,
      trusted: Array.isArray(parsed.trusted)
        ? parsed.trusted.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return { version: 1, trusted: [] };
  }
}

function writeTrustStore(data: TrustStoreData): void {
  const dir = getGlobalConfigDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = getTrustFilePath();
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

export function isWorkspaceTrusted(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ANVIL_TRUST_WORKSPACE === "1" || env.ANVIL_TRUST_WORKSPACE === "true") {
    return true;
  }
  const canonical = normalizeWorkspacePath(cwd);
  const store = readTrustStore();
  return store.trusted.includes(canonical);
}

export function trustWorkspace(cwd: string): string {
  const canonical = normalizeWorkspacePath(cwd);
  const store = readTrustStore();
  if (!store.trusted.includes(canonical)) {
    store.trusted.push(canonical);
    writeTrustStore(store);
  }
  return canonical;
}

export function untrustWorkspace(cwd: string): boolean {
  const canonical = normalizeWorkspacePath(cwd);
  const store = readTrustStore();
  const next = store.trusted.filter((p) => p !== canonical);
  if (next.length === store.trusted.length) return false;
  store.trusted = next;
  writeTrustStore(store);
  return true;
}

export function listTrustedWorkspaces(): string[] {
  return readTrustStore().trusted;
}
