import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BUILTIN_PROVIDERS } from "../config/defaults.js";
import { getGlobalConfigDir } from "../config/loader.js";
import type {
  AnvilConfig,
  ProviderAuthMethod,
  ProviderAuthStatus,
  ProviderConfig,
} from "../types.js";

const KEYCHAIN_SERVICE = "dev.anvil.auth.master-key";
const KEYCHAIN_ACCOUNT = "default";
const AUTH_ENVELOPE_AAD = Buffer.from("anvil-auth-v2", "utf8");

export type AuthStorageBackend = "keychain-aes256gcm" | "env-aes256gcm" | "file-0600";

export interface AuthStorageInfo {
  backend: AuthStorageBackend;
  encrypted: boolean;
  filePath: string;
  label: string;
}

interface EncryptedAuthEnvelope {
  version: 2;
  alg: "aes-256-gcm";
  iv: string; // base64 (12 bytes)
  tag: string; // base64 (16 bytes)
  data: string; // base64 ciphertext
}

let cachedMasterKey: { key: Buffer; backend: "keychain-aes256gcm" | "env-aes256gcm" } | null = null;
let keychainUnavailable = false;
let keychainCheckedMissing = false;
let cachedAuthStore: {
  filePath: string;
  mtimeMs: number;
  size: number;
  store: AuthStoreFile;
} | null = null;

export function resetAuthKeyCacheForTesting(): void {
  cachedMasterKey = null;
  keychainUnavailable = false;
  keychainCheckedMissing = false;
  cachedAuthStore = null;
}

export interface StoredProviderCredential {
  authMethod: "oauth_pkce" | "oauth_device" | "api_key";
  apiKey?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  accountLabel?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  updatedAt: number;
}

export interface AuthStoreFile {
  version: 1;
  providers: Record<string, StoredProviderCredential>;
}

export interface ProviderAuthMeta {
  supportedAuth: "oauth_pkce" | "oauth_device" | "api_key" | "local";
  consoleUrl?: string;
  defaultDisplayName?: string;
}

export const PROVIDER_AUTH_METADATA: Record<string, ProviderAuthMeta> = {
  anthropic: {
    supportedAuth: "api_key",
    consoleUrl: "https://console.anthropic.com/settings/keys",
    defaultDisplayName: "Anthropic (Claude)",
  },
  openai: {
    supportedAuth: "api_key",
    consoleUrl: "https://platform.openai.com/api-keys",
    defaultDisplayName: "OpenAI",
  },
  gemini: {
    supportedAuth: "oauth_pkce",
    consoleUrl: "https://aistudio.google.com/apikey",
    defaultDisplayName: "Google Gemini",
  },
  xai: {
    supportedAuth: "api_key",
    consoleUrl: "https://console.x.ai",
    defaultDisplayName: "xAI (Grok)",
  },
  openrouter: {
    supportedAuth: "oauth_pkce",
    consoleUrl: "https://openrouter.ai/keys",
    defaultDisplayName: "OpenRouter",
  },
  "github-models": {
    supportedAuth: "oauth_device",
    consoleUrl: "https://github.com/settings/tokens",
    defaultDisplayName: "GitHub Models",
  },
  deepseek: {
    supportedAuth: "api_key",
    consoleUrl: "https://platform.deepseek.com/api_keys",
    defaultDisplayName: "DeepSeek",
  },
  groq: {
    supportedAuth: "api_key",
    consoleUrl: "https://console.groq.com/keys",
    defaultDisplayName: "Groq",
  },
  together: {
    supportedAuth: "api_key",
    consoleUrl: "https://api.together.xyz/settings/api-keys",
    defaultDisplayName: "Together AI",
  },
  ollama: {
    supportedAuth: "local",
    defaultDisplayName: "Ollama (Local)",
  },
  lmstudio: {
    supportedAuth: "local",
    defaultDisplayName: "LM Studio (Local)",
  },
  vllm: {
    supportedAuth: "local",
    defaultDisplayName: "vLLM (Local)",
  },
};

export function getAuthStorePath(): string {
  return path.join(getGlobalConfigDir(), "auth.enc.json");
}

export function getLegacyPlaintextAuthPath(): string {
  return path.join(getGlobalConfigDir(), "auth.json");
}

function readMacKeychainMasterKey(): Buffer | null {
  if (process.platform !== "darwin" || keychainUnavailable) return null;
  try {
    const out = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }
    ).trim();
    if (/^[0-9a-fA-F]{64}$/.test(out)) {
      return Buffer.from(out, "hex");
    }
    return null;
  } catch {
    return null;
  }
}

function writeMacKeychainMasterKey(key: Buffer): boolean {
  if (process.platform !== "darwin" || keychainUnavailable) return false;
  try {
    const hex = key.toString("hex");
    // Pass key via stdin (`security -i`) so the secret never appears in process argv/`ps`.
    const cmd = `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${KEYCHAIN_ACCOUNT}" -l "Anvil Encrypted Auth Master Key" -w "${hex}"\n`;
    execFileSync("/usr/bin/security", ["-i"], {
      input: cmd,
      encoding: "utf8",
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 5000,
    });
    // Verify round-trip read to ensure Keychain is actually accessible in this session
    const verified = readMacKeychainMasterKey();
    if (verified && crypto.timingSafeEqual(verified, key)) {
      keychainCheckedMissing = false;
      return true;
    }
    keychainUnavailable = true;
    return false;
  } catch {
    keychainUnavailable = true;
    return false;
  }
}

function getOrCreateMasterKey(
  createIfMissing: boolean
): { key: Buffer; backend: "keychain-aes256gcm" | "env-aes256gcm" } | null {
  if (process.env.ANVIL_AUTH_BACKEND === "file") return null;

  const envKeyHex = process.env.ANVIL_AUTH_MASTER_KEY?.trim();
  if (envKeyHex && /^[0-9a-fA-F]{64}$/.test(envKeyHex)) {
    return { key: Buffer.from(envKeyHex, "hex"), backend: "env-aes256gcm" };
  }

  if (cachedMasterKey) return cachedMasterKey;

  if (process.platform === "darwin" && !keychainUnavailable) {
    if (!keychainCheckedMissing) {
      const existing = readMacKeychainMasterKey();
      if (existing) {
        cachedMasterKey = { key: existing, backend: "keychain-aes256gcm" };
        return cachedMasterKey;
      }
      keychainCheckedMissing = true;
    }
    if (createIfMissing) {
      const generated = crypto.randomBytes(32);
      if (writeMacKeychainMasterKey(generated)) {
        cachedMasterKey = { key: generated, backend: "keychain-aes256gcm" };
        return cachedMasterKey;
      }
    }
  }

  return null;
}

function encryptAuthPayload(store: AuthStoreFile, key: Buffer): EncryptedAuthEnvelope {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AUTH_ENVELOPE_AAD);
  const plaintext = Buffer.from(JSON.stringify({ version: 1, providers: store.providers }), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 2,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
  };
}

function decryptAuthPayload(envelope: EncryptedAuthEnvelope, key: Buffer): AuthStoreFile | null {
  try {
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const ciphertext = Buffer.from(envelope.data, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(AUTH_ENVELOPE_AAD);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(decrypted) as Partial<AuthStoreFile>;
    if (parsed && typeof parsed === "object" && parsed.providers && typeof parsed.providers === "object") {
      return { version: 1, providers: parsed.providers as Record<string, StoredProviderCredential> };
    }
  } catch {
    // wrong key or tampered ciphertext
  }
  return null;
}

export function getAuthStorageInfo(): AuthStorageInfo {
  const master = getOrCreateMasterKey(false);
  if (master?.backend === "keychain-aes256gcm") {
    return {
      backend: "keychain-aes256gcm",
      encrypted: true,
      filePath: getAuthStorePath(),
      label: "AES-256-GCM Encrypted Vault • macOS Keychain",
    };
  }
  if (master?.backend === "env-aes256gcm") {
    return {
      backend: "env-aes256gcm",
      encrypted: true,
      filePath: getAuthStorePath(),
      label: "AES-256-GCM Encrypted Vault",
    };
  }
  if (process.platform === "darwin" && !keychainUnavailable && process.env.ANVIL_AUTH_BACKEND !== "file") {
    return {
      backend: "keychain-aes256gcm",
      encrypted: true,
      filePath: getAuthStorePath(),
      label: "AES-256-GCM Encrypted Vault • macOS Keychain",
    };
  }
  return {
    backend: "file-0600",
    encrypted: false,
    filePath: getLegacyPlaintextAuthPath(),
    label: "Local File (0600 permissions)",
  };
}

export function readAuthStore(): AuthStoreFile {
  const encPath = getAuthStorePath();
  const legacyPath = getLegacyPlaintextAuthPath();

  if (fs.existsSync(encPath)) {
    try {
      const stat = fs.statSync(encPath);
      if (
        cachedAuthStore &&
        cachedAuthStore.filePath === encPath &&
        cachedAuthStore.mtimeMs === stat.mtimeMs &&
        cachedAuthStore.size === stat.size
      ) {
        return { version: 1, providers: { ...cachedAuthStore.store.providers } };
      }
      const raw = fs.readFileSync(encPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<EncryptedAuthEnvelope>;
      if (parsed.version === 2 && parsed.alg === "aes-256-gcm" && parsed.iv && parsed.tag && parsed.data) {
        const master = getOrCreateMasterKey(false);
        if (master) {
          const decrypted = decryptAuthPayload(parsed as EncryptedAuthEnvelope, master.key);
          if (decrypted) {
            cachedAuthStore = {
              filePath: encPath,
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              store: decrypted,
            };
            return { version: 1, providers: { ...decrypted.providers } };
          }
        }
      }
    } catch {
      // ignore corrupted encrypted file
    }
  }

  if (fs.existsSync(legacyPath)) {
    try {
      const stat = fs.statSync(legacyPath);
      if (
        cachedAuthStore &&
        cachedAuthStore.filePath === legacyPath &&
        cachedAuthStore.mtimeMs === stat.mtimeMs &&
        cachedAuthStore.size === stat.size
      ) {
        return { version: 1, providers: { ...cachedAuthStore.store.providers } };
      }
      const raw = fs.readFileSync(legacyPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<AuthStoreFile>;
      if (parsed && typeof parsed === "object" && parsed.providers && typeof parsed.providers === "object") {
        const store: AuthStoreFile = {
          version: 1,
          providers: parsed.providers as Record<string, StoredProviderCredential>,
        };
        // Auto-migrate legacy plaintext auth.json to Keychain-encrypted auth.enc.json when Keychain is available
        const master = getOrCreateMasterKey(true);
        if (master && !fs.existsSync(encPath)) {
          writeAuthStore(store);
          try {
            fs.writeFileSync(legacyPath, "", { mode: 0o600 });
            fs.unlinkSync(legacyPath);
          } catch {
            // ignore cleanup failure
          }
          return { version: 1, providers: { ...store.providers } };
        }
        cachedAuthStore = {
          filePath: legacyPath,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          store,
        };
        return { version: 1, providers: { ...store.providers } };
      }
    } catch {
      // ignore corrupted legacy file
    }
  }

  return { version: 1, providers: {} };
}

export function writeAuthStore(store: AuthStoreFile): string {
  cachedAuthStore = null;
  const master = getOrCreateMasterKey(true);
  if (master) {
    const encPath = getAuthStorePath();
    const dir = path.dirname(encPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const envelope = encryptAuthPayload(store, master.key);
    fs.writeFileSync(encPath, `${JSON.stringify(envelope, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(encPath, 0o600);
    } catch {
      // ignore on non-POSIX filesystems
    }
    // Remove any legacy plaintext auth.json after encrypted save succeeds
    const legacyPath = getLegacyPlaintextAuthPath();
    if (fs.existsSync(legacyPath)) {
      try {
        fs.writeFileSync(legacyPath, "", { mode: 0o600 });
        fs.unlinkSync(legacyPath);
      } catch {
        // ignore
      }
    }
    return encPath;
  }

  // Graceful fallback when Keychain is unavailable (Linux/CI/sandbox)
  const filePath = getLegacyPlaintextAuthPath();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify({ version: 1, providers: store.providers }, null, 2)}\n`;
  fs.writeFileSync(filePath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on non-POSIX filesystems
  }
  return filePath;
}

export function getProviderCredential(providerId: string): StoredProviderCredential | undefined {
  return readAuthStore().providers[providerId];
}

export function setProviderApiKey(
  providerId: string,
  apiKey: string,
  options?: { authMethod?: "oauth_pkce" | "oauth_device" | "api_key"; accountLabel?: string }
): void {
  const store = readAuthStore();
  const existing = store.providers[providerId];
  store.providers[providerId] = {
    ...(existing ?? {}),
    authMethod: options?.authMethod ?? "api_key",
    apiKey: apiKey.trim(),
    accessToken: undefined,
    refreshToken: undefined,
    expiresAt: undefined,
    accountLabel: options?.accountLabel ?? existing?.accountLabel,
    updatedAt: Date.now(),
  };
  writeAuthStore(store);
}

export function setProviderOAuthTokens(
  providerId: string,
  tokens: {
    authMethod?: "oauth_pkce" | "oauth_device";
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number;
    accountLabel?: string;
    oauthClientId?: string;
    oauthClientSecret?: string;
  }
): void {
  const store = readAuthStore();
  const existing = store.providers[providerId];
  store.providers[providerId] = {
    ...(existing ?? {}),
    authMethod: tokens.authMethod ?? "oauth_pkce",
    apiKey: undefined,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken ?? existing?.refreshToken,
    expiresAt: tokens.expiresAt,
    accountLabel: tokens.accountLabel ?? existing?.accountLabel,
    oauthClientId: tokens.oauthClientId ?? existing?.oauthClientId,
    oauthClientSecret: tokens.oauthClientSecret ?? existing?.oauthClientSecret,
    updatedAt: Date.now(),
  };
  writeAuthStore(store);
}

export function setProviderOAuthClientConfig(
  providerId: string,
  clientId: string,
  clientSecret?: string
): void {
  const store = readAuthStore();
  const existing = store.providers[providerId];
  store.providers[providerId] = {
    ...(existing ?? { authMethod: "oauth_pkce", updatedAt: Date.now() }),
    oauthClientId: clientId.trim() || undefined,
    oauthClientSecret: clientSecret?.trim() || undefined,
    updatedAt: Date.now(),
  };
  writeAuthStore(store);
}

export function clearProviderCredential(providerId: string): boolean {
  const store = readAuthStore();
  if (!store.providers[providerId]) return false;
  delete store.providers[providerId];
  writeAuthStore(store);
  return true;
}

export function maskSecret(secret?: string): string | undefined {
  if (!secret) return undefined;
  const trimmed = secret.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 8) return "••••••••";
  const prefix = trimmed.slice(0, Math.min(6, Math.max(3, trimmed.indexOf("-") + 1 || 4)));
  const suffix = trimmed.slice(-4);
  return `${prefix}•••${suffix}`;
}

export function isLocalProvider(config: Pick<ProviderConfig, "id" | "baseUrl">): boolean {
  if (config.id === "ollama" || config.id === "lmstudio" || config.id === "vllm") {
    return true;
  }
  const url = config.baseUrl ?? "";
  return (
    url.includes("localhost") ||
    url.includes("127.0.0.1") ||
    url.includes("0.0.0.0")
  );
}

export interface ResolvedCredential {
  apiKey?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  oauthClientId?: string;
  oauthClientSecret?: string;
  source: ProviderAuthMethod;
}

export function resolveProviderCredential(
  config: Pick<ProviderConfig, "id" | "apiKey" | "apiKeyEnv" | "baseUrl">,
  env: NodeJS.ProcessEnv = process.env
): ResolvedCredential {
  const stored = getProviderCredential(config.id);
  if (stored?.accessToken && stored.accessToken.trim()) {
    return {
      accessToken: stored.accessToken,
      refreshToken: stored.refreshToken,
      expiresAt: stored.expiresAt,
      oauthClientId: stored.oauthClientId,
      oauthClientSecret: stored.oauthClientSecret,
      source: stored.authMethod,
    };
  }
  if (stored?.apiKey && stored.apiKey.trim()) {
    return {
      apiKey: stored.apiKey,
      source: stored.authMethod,
    };
  }

  if (isLocalProvider(config)) {
    return {
      apiKey: config.apiKey || "local",
      source: "local",
    };
  }

  if (config.apiKey && config.apiKey.trim() !== "") {
    return {
      apiKey: config.apiKey.trim(),
      source: "api_key",
    };
  }

  if (config.apiKeyEnv) {
    const val = env[config.apiKeyEnv];
    if (val && val.trim() !== "") {
      return { apiKey: val.trim(), source: "env" };
    }
  }

  if (config.id === "gemini" && env.GOOGLE_API_KEY?.trim()) {
    return { apiKey: env.GOOGLE_API_KEY.trim(), source: "env" };
  }

  return { source: "none" };
}

export function listProviderAuthStatuses(
  config: AnvilConfig,
  env: NodeJS.ProcessEnv = process.env
): ProviderAuthStatus[] {
  const store = readAuthStore();
  const seen = new Set<string>();
  const orderedIds: string[] = [
    "gemini",
    "anthropic",
    "openai",
    "xai",
    "openrouter",
    "github-models",
    "deepseek",
    "groq",
    "together",
    "ollama",
    "lmstudio",
    "vllm",
  ];

  const allIds: string[] = [];
  for (const id of orderedIds) {
    if (config.providers[id] || BUILTIN_PROVIDERS[id]) {
      allIds.push(id);
      seen.add(id);
    }
  }
  for (const id of Object.keys(config.providers)) {
    if (!seen.has(id)) {
      allIds.push(id);
      seen.add(id);
    }
  }

  return allIds.map((id) => {
    const pConf = config.providers[id] ?? BUILTIN_PROVIDERS[id];
    const meta = PROVIDER_AUTH_METADATA[id];
    const local = isLocalProvider(pConf);
    const stored = store.providers[id];
    const resolved = resolveProviderCredential(pConf, env);
    const connected = resolved.source !== "none";

    const oauthClientId =
      stored?.oauthClientId ||
      (id === "gemini" ? env.ANVIL_GOOGLE_OAUTH_CLIENT_ID : undefined) ||
      (id === "github-models" ? env.ANVIL_GITHUB_OAUTH_CLIENT_ID : undefined);

    return {
      providerId: id,
      name: pConf.name || meta?.defaultDisplayName || id,
      api: pConf.api,
      baseUrl: pConf.baseUrl,
      defaultModel: pConf.defaultModel,
      apiKeyEnv: pConf.apiKeyEnv,
      isLocal: local,
      isBuiltin: Boolean(BUILTIN_PROVIDERS[id]),
      enabled: pConf.enabled !== false,
      connected,
      authMethod: resolved.source,
      supportedAuth: meta?.supportedAuth ?? (local ? "local" : "api_key"),
      consoleUrl: meta?.consoleUrl,
      maskedKey: maskSecret(resolved.apiKey ?? resolved.accessToken),
      accountLabel: stored?.accountLabel,
      expiresAt: stored?.expiresAt,
      oauthClientIdConfigured: Boolean(oauthClientId),
    };
  });
}
