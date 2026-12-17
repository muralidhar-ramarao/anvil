import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnvilRuntime } from "../src/core/runtime.js";
import {
  clearProviderCredential,
  getAuthStorageInfo,
  getAuthStorePath,
  getLegacyPlaintextAuthPath,
  listProviderAuthStatuses,
  maskSecret,
  resetAuthKeyCacheForTesting,
  setProviderApiKey,
} from "../src/providers/auth-store.js";
import { generateCodeChallenge, generateCodeVerifier } from "../src/providers/oauth.js";
import { SessionStore } from "../src/session/store.js";
import {
  deleteSkillFromDisk,
  formatSkillMarkdown,
  importSkillMarkdownToDisk,
  saveSkillToDisk,
  SkillRegistry,
} from "../src/skills/registry.js";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("v0.5 Sticky Session Models, Provider Auth, Portable Skills & Plugins", () => {
  it("persists sticky session models, infers legacy JSONL models, and supports resume override", async () => {
    const cwd = makeTmpDir("anvil-sticky-cwd-");
    const cfgDir = makeTmpDir("anvil-sticky-cfg-");
    const dataDir = makeTmpDir("anvil-sticky-data-");
    const prevCfg = process.env.ANVIL_CONFIG_DIR;
    const prevData = process.env.ANVIL_DATA_DIR;
    process.env.ANVIL_CONFIG_DIR = cfgDir;
    process.env.ANVIL_DATA_DIR = dataDir;

    try {
      const runtime = new AnvilRuntime({
        cwd,
        skipMcp: true,
        cliOverrides: { defaultModel: "anthropic/claude-sonnet-4-5" },
      });

      const sessionAId = runtime.session.id;
      expect(runtime.getActiveModel()).toBe("anthropic/claude-sonnet-4-5");
      expect(runtime.session.getStickyModel()).toBe("anthropic/claude-sonnet-4-5");

      // Switch session A to Gemini — should stick to session A
      runtime.setActiveModel("gemini/gemini-2.5-pro");
      expect(runtime.session.getStickyModel()).toBe("gemini/gemini-2.5-pro");
      expect(runtime.session.getOriginalModel()).toBe("anthropic/claude-sonnet-4-5");

      // Create a brand new session B — should reset to global default model
      runtime.switchSession(undefined);
      const sessionBId = runtime.session.id;
      expect(sessionBId).not.toBe(sessionAId);
      expect(runtime.getActiveModel()).toBe("anthropic/claude-sonnet-4-5");

      // Switch session B to OpenAI
      runtime.setActiveModel("openai/gpt-4.1");
      expect(runtime.session.getStickyModel()).toBe("openai/gpt-4.1");

      // Switch back to session A — restores Gemini automatically!
      runtime.switchSession(sessionAId);
      expect(runtime.getActiveModel()).toBe("gemini/gemini-2.5-pro");

      // Resume session B with an explicit override model
      runtime.switchSession(sessionBId, { overrideModel: "xai/grok-3" });
      expect(runtime.getActiveModel()).toBe("xai/grok-3");
      expect(runtime.session.getStickyModel()).toBe("xai/grok-3");

      // Verify listSessions surfaces sticky model metadata
      const list = SessionStore.listSessions(cwd);
      const foundA = list.find((s) => s.id === sessionAId);
      const foundB = list.find((s) => s.id === sessionBId);
      expect(foundA?.model).toBe("gemini/gemini-2.5-pro");
      expect(foundA?.originalModel).toBe("anthropic/claude-sonnet-4-5");
      expect(foundB?.model).toBe("xai/grok-3");

      // Verify backward-compatibility with legacy JSONL files lacking metadata.model
      const legacyDir = makeTmpDir("anvil-legacy-");
      const legacyId = "legacy-session-1";
      const legacyFile = path.join(legacyDir, `${legacyId}.jsonl`);
      fs.writeFileSync(
        legacyFile,
        [
          JSON.stringify({
            id: "meta_1",
            parentId: null,
            timestamp: 1000,
            type: "metadata",
            metadata: { sessionId: legacyId, cwd, title: "Legacy Chat" },
          }),
          JSON.stringify({
            id: "msg_1",
            parentId: "meta_1",
            timestamp: 2000,
            type: "message",
            message: {
              id: "msg_1",
              role: "assistant",
              model: "gpt-4o",
              provider: "openai",
              content: [{ type: "text", text: "Hello from legacy" }],
              timestamp: 2000,
            },
          }),
        ].join("\n") + "\n",
        "utf8"
      );
      const legacyStore = new SessionStore(cwd, legacyId, legacyDir);
      expect(legacyStore.getStickyModel()).toBe("openai/gpt-4o");
      const legacyListed = SessionStore.listSessions(cwd, legacyDir);
      expect(legacyListed[0]?.model).toBe("openai/gpt-4o");

      await runtime.shutdown();
    } finally {
      if (prevCfg === undefined) delete process.env.ANVIL_CONFIG_DIR;
      else process.env.ANVIL_CONFIG_DIR = prevCfg;
      if (prevData === undefined) delete process.env.ANVIL_DATA_DIR;
      else process.env.ANVIL_DATA_DIR = prevData;
    }
  });

  it("lists all default providers as logged-out by default and encrypts auth.enc.json with AES-256-GCM", () => {
    const cfgDir = makeTmpDir("anvil-auth-cfg-");
    const prevCfg = process.env.ANVIL_CONFIG_DIR;
    const prevMaster = process.env.ANVIL_AUTH_MASTER_KEY;
    const testMasterKey = crypto.randomBytes(32).toString("hex");
    process.env.ANVIL_CONFIG_DIR = cfgDir;
    process.env.ANVIL_AUTH_MASTER_KEY = testMasterKey;
    resetAuthKeyCacheForTesting();

    try {
      const cleanEnv: NodeJS.ProcessEnv = {};
      const initial = listProviderAuthStatuses(structuredClone(DEFAULT_CONFIG), cleanEnv);
      const ids = initial.map((p) => p.providerId);
      expect(ids).toEqual(
        expect.arrayContaining([
          "gemini",
          "anthropic",
          "openai",
          "xai",
          "openrouter",
          "github-models",
          "ollama",
        ])
      );
      expect(initial.find((p) => p.providerId === "gemini")?.connected).toBe(false);
      expect(initial.find((p) => p.providerId === "anthropic")?.connected).toBe(false);
      expect(initial.find((p) => p.providerId === "openai")?.connected).toBe(false);
      expect(initial.find((p) => p.providerId === "xai")?.connected).toBe(false);
      expect(initial.find((p) => p.providerId === "ollama")?.isLocal).toBe(true);

      const fakeTesterApiKey = "FAKE_TESTER_API_KEY_NOT_REAL";
      setProviderApiKey("anthropic", fakeTesterApiKey, {
        accountLabel: "Work Anthropic",
      });
      const authPath = getAuthStorePath();
      expect(fs.existsSync(authPath)).toBe(true);
      const mode = fs.statSync(authPath).mode & 0o777;
      expect(mode).toBe(0o600);
      expect(getAuthStorageInfo().encrypted).toBe(true);

      // Verify on-disk file is AES-256-GCM ciphertext and contains no plaintext secret
      const rawOnDisk = fs.readFileSync(authPath, "utf8");
      expect(rawOnDisk).toContain('"alg": "aes-256-gcm"');
      expect(rawOnDisk).not.toContain("FAKE_TESTER_API_KEY");
      expect(rawOnDisk).not.toContain("NOT_REAL");

      // Wrong key cannot decrypt the vault
      process.env.ANVIL_AUTH_MASTER_KEY = crypto.randomBytes(32).toString("hex");
      const withWrongKey = listProviderAuthStatuses(structuredClone(DEFAULT_CONFIG), cleanEnv);
      expect(withWrongKey.find((p) => p.providerId === "anthropic")?.connected).toBe(false);

      // Restoring correct key decrypts cleanly
      process.env.ANVIL_AUTH_MASTER_KEY = testMasterKey;
      const afterSave = listProviderAuthStatuses(structuredClone(DEFAULT_CONFIG), cleanEnv);
      const ant = afterSave.find((p) => p.providerId === "anthropic");
      expect(ant?.connected).toBe(true);
      expect(ant?.authMethod).toBe("api_key");
      expect(ant?.maskedKey).toBe(maskSecret(fakeTesterApiKey));
      expect(ant?.maskedKey).not.toContain("TESTER_API_KEY");

      expect(clearProviderCredential("anthropic")).toBe(true);
      const afterLogout = listProviderAuthStatuses(structuredClone(DEFAULT_CONFIG), cleanEnv);
      expect(afterLogout.find((p) => p.providerId === "anthropic")?.connected).toBe(false);

      // Legacy plaintext auth.json automatically migrates to encrypted auth.enc.json and removes plaintext
      fs.rmSync(authPath, { force: true });
      const legacyPath = getLegacyPlaintextAuthPath();
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({
          version: 1,
          providers: {
            openai: { authMethod: "api_key", apiKey: "FAKE_TESTER_LEGACY_API_KEY", updatedAt: Date.now() },
          },
        }),
        { mode: 0o600 }
      );
      const migrated = listProviderAuthStatuses(structuredClone(DEFAULT_CONFIG), cleanEnv);
      expect(migrated.find((p) => p.providerId === "openai")?.connected).toBe(true);
      expect(fs.existsSync(authPath)).toBe(true);
      expect(fs.existsSync(legacyPath)).toBe(false);

      // PKCE challenge helper check
      const verifier = generateCodeVerifier();
      const challenge = generateCodeChallenge(verifier);
      expect(verifier.length).toBeGreaterThanOrEqual(40);
      expect(challenge.length).toBeGreaterThanOrEqual(40);
      expect(challenge).not.toBe(verifier);
    } finally {
      resetAuthKeyCacheForTesting();
      if (prevCfg === undefined) delete process.env.ANVIL_CONFIG_DIR;
      else process.env.ANVIL_CONFIG_DIR = prevCfg;
      if (prevMaster === undefined) delete process.env.ANVIL_AUTH_MASTER_KEY;
      else process.env.ANVIL_AUTH_MASTER_KEY = prevMaster;
    }
  });

  it("creates, imports, exports, toggles, and injects model-agnostic portable SKILL.md skills", async () => {
    const cwd = makeTmpDir("anvil-skills-cwd-");
    const cfgDir = makeTmpDir("anvil-skills-cfg-");
    const dataDir = makeTmpDir("anvil-skills-data-");
    const prevCfg = process.env.ANVIL_CONFIG_DIR;
    const prevData = process.env.ANVIL_DATA_DIR;
    process.env.ANVIL_CONFIG_DIR = cfgDir;
    process.env.ANVIL_DATA_DIR = dataDir;

    try {
      const saved = saveSkillToDisk(
        {
          name: "SwiftUI Audit",
          description: "Audit macOS SwiftUI views for ternary color type errors",
          tags: ["swift", "macos"],
          instructions: "# Audit Steps\n1. Check foregroundStyle ternaries.\n2. Verify @MainActor.",
        },
        "global",
        cwd
      );
      expect(saved.slug).toBe("swiftui-audit");
      expect(fs.existsSync(saved.filePath)).toBe(true);

      const exported = formatSkillMarkdown(saved);
      expect(exported).toContain("name: SwiftUI Audit");
      expect(exported).toContain("tags: [swift, macos]");

      // Round-trip import into project scope with a new name
      const imported = importSkillMarkdownToDisk(
        `---\nname: SQL Safety\ndescription: Verify parameterized queries\ntags: [sql, security]\n---\n\nAlways use bound parameters.`,
        "project",
        cwd
      );
      expect(imported.slug).toBe("sql-safety");
      expect(imported.source).toBe("project");

      const reg = new SkillRegistry(cwd, structuredClone(DEFAULT_CONFIG));
      expect(reg.list().map((s) => s.slug)).toEqual(["sql-safety", "swiftui-audit"]);
      const idx = reg.buildSystemPromptIndex();
      expect(idx).toContain("swiftui-audit");
      expect(idx).toContain("load_skill");

      // Test @skill:<slug> prompt expansion in AnvilRuntime
      const runtime = new AnvilRuntime({ cwd, skipMcp: true });
      const expanded = await runtime.expandPromptMentions("Review this view @skill:swiftui-audit");
      expect(expanded.expandedPrompt).toContain("<portable_skill name=\"SwiftUI Audit\"");
      expect(expanded.attachedLabels).toContain("skill:swiftui-audit");

      expect(deleteSkillFromDisk("sql-safety", "project", cwd)).toBe(true);
      expect(reg.reload().map((s) => s.slug)).toEqual(["swiftui-audit"]);
      await runtime.shutdown();
    } finally {
      if (prevCfg === undefined) delete process.env.ANVIL_CONFIG_DIR;
      else process.env.ANVIL_CONFIG_DIR = prevCfg;
      if (prevData === undefined) delete process.env.ANVIL_DATA_DIR;
      else process.env.ANVIL_DATA_DIR = prevData;
    }
  });

  it("handles v0.5 RPC methods for providers, models config, skills, plugins, and sticky session resume", async () => {
    const cwd = makeTmpDir("anvil-rpc-v05-cwd-");
    const cfgDir = makeTmpDir("anvil-rpc-v05-cfg-");
    const dataDir = makeTmpDir("anvil-rpc-v05-data-");
    const cliPath = path.resolve(process.cwd(), "dist/cli.js");

    const proc = spawn(process.execPath, [cliPath, "rpc", "--cwd", cwd, "--no-mcp"], {
      env: {
        ...process.env,
        ANVIL_CONFIG_DIR: cfgDir,
        ANVIL_DATA_DIR: dataDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const frames: Array<Record<string, unknown>> = [];
    let buf = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) {
          frames.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
    });

    const waitFor = async (
      pred: (f: Record<string, unknown>) => boolean,
      timeoutMs = 5000
    ): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = frames.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for RPC frame. Received ${frames.length} frames.`);
    };

    const call = async (id: string, method: string, params: Record<string, unknown> = {}) => {
      proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      return waitFor((f) => f.type === "response" && f.id === id);
    };

    try {
      const ready = await waitFor((f) => f.type === "event" && f.event === "ready");
      const readyData = ready.data as Record<string, unknown>;
      expect(readyData.capabilities).toEqual(
        expect.arrayContaining([
          "sticky_models",
          "provider_auth",
          "models_config",
          "plugins_crud",
          "skills_crud",
        ])
      );
      expect(Array.isArray(readyData.providers)).toBe(true);

      // Save & logout provider key (without network verify)
      const saveKey = await call("r1", "set_provider_key", {
        providerId: "xai",
        apiKey: "FAKE_TESTER_XAI_API_KEY",
        verify: false,
      });
      expect(saveKey.ok).toBe(true);
      const saveKeyProviders = (saveKey.result as { providers: Array<{ providerId: string; connected: boolean }> }).providers;
      expect(saveKeyProviders.find((p) => p.providerId === "xai")?.connected).toBe(true);

      const logoutRes = await call("r2", "logout_provider", { providerId: "xai" });
      expect(logoutRes.ok).toBe(true);
      const afterLogout = (logoutRes.result as { providers: Array<{ providerId: string; connected: boolean }> }).providers;
      expect(afterLogout.find((p) => p.providerId === "xai")?.connected).toBe(false);

      // Save models config
      const modelsCfg = await call("r3", "save_models_config", {
        defaultModel: "gemini/gemini-2.5-pro",
        roles: { plan: "anthropic/claude-opus-4-6", smol: "gemini/gemini-2.5-flash" },
        fallbacks: ["openai/gpt-4.1"],
      });
      expect(modelsCfg.ok).toBe(true);
      expect((modelsCfg.result as { defaultModel: string }).defaultModel).toBe("gemini/gemini-2.5-pro");

      // Skills CRUD via RPC
      const saveSkillRes = await call("r4", "save_skill", {
        name: "Code Quality",
        description: "Keep code crisp and modular",
        instructions: "Always prefer small pure functions.",
        tags: ["quality"],
        scope: "global",
      });
      expect(saveSkillRes.ok).toBe(true);

      const exportSkillRes = await call("r5", "export_skill", { slug: "code-quality" });
      expect(exportSkillRes.ok).toBe(true);
      expect((exportSkillRes.result as { markdown: string }).markdown).toContain("Code Quality");

      const toggleSkillRes = await call("r6", "set_skill_enabled", {
        slug: "code-quality",
        enabled: false,
        scope: "global",
      });
      expect(toggleSkillRes.ok).toBe(true);

      // Plugin scaffold & disable via RPC
      const createPlugRes = await call("r7", "create_plugin", {
        name: "demo-helper",
        scope: "global",
      });
      expect(createPlugRes.ok).toBe(true);
      const plugList = (createPlugRes.result as { plugins: Array<{ name: string; status: string }> }).plugins;
      expect(plugList.some((p) => p.name === "demo-helper" && p.status === "loaded")).toBe(true);

      const disablePlugRes = await call("r8", "set_plugin_enabled", {
        name: "demo-helper",
        enabled: false,
        scope: "global",
      });
      expect(disablePlugRes.ok).toBe(true);
      const plugList2 = (disablePlugRes.result as { plugins: Array<{ name: string; status: string }> }).plugins;
      expect(plugList2.some((p) => p.name === "demo-helper" && p.status === "disabled")).toBe(true);

      // Sticky session + resume with overrideModel via RPC
      const setM = await call("r9", "set_model", { model: "openai/gpt-4.1" });
      expect(setM.ok).toBe(true);
      const sess1Id = (readyData.sessionId as string);

      const newSess = await call("r10", "switch_session", {});
      expect(newSess.ok).toBe(true);
      expect((newSess.result as { model: string }).model).toBe("gemini/gemini-2.5-pro");

      const resumeSticky = await call("r11", "switch_session", { sessionId: sess1Id });
      expect(resumeSticky.ok).toBe(true);
      expect((resumeSticky.result as { model: string }).model).toBe("openai/gpt-4.1");

      const resumeOverride = await call("r12", "switch_session", {
        sessionId: sess1Id,
        overrideModel: "anthropic/claude-opus-4-6",
      });
      expect(resumeOverride.ok).toBe(true);
      expect((resumeOverride.result as { model: string }).model).toBe("anthropic/claude-opus-4-6");

      await call("r13", "shutdown", {});
    } finally {
      proc.kill();
    }
  });
});
