import { updateSettingsFile } from "../../config/settings-store.js";
import {
  deletePluginFromDisk,
  installPluginFromPath,
  scaffoldPluginTemplate,
} from "../../extensions/host.js";
import {
  deleteSkillFromDisk,
  formatSkillMarkdown,
  importSkillMarkdownToDisk,
  saveSkillToDisk,
} from "../../skills/registry.js";
import { RpcError, validateRpcParams, type RpcMethod } from "../rpc-protocol.js";
import type { RpcHandlerContext } from "./types.js";

/**
 * Handles plugin lifecycle and portable SKILL.md management RPC methods.
 */
export async function handleExtensionsSkillsRpc(
  id: string | number | null,
  method: RpcMethod,
  rawParams: unknown,
  ctx: RpcHandlerContext
): Promise<boolean> {
  const { runtime, sendOk, buildSnapshot, resolveSettingsScope } = ctx;

  switch (method) {
    case "get_plugins": {
      validateRpcParams("get_plugins", rawParams);
      sendOk(id, {
        plugins: runtime.extensions.getAllDiscoveredExtensions(),
        workspaceTrusted: runtime.workspaceTrusted,
      });
      return true;
    }

    case "set_plugin_enabled": {
      const p = validateRpcParams("set_plugin_enabled", rawParams);
      const scope = resolveSettingsScope(p.scope);
      updateSettingsFile(scope, runtime.cwd, (cur) => {
        const set = new Set(cur.disabledExtensions ?? []);
        if (p.enabled) {
          set.delete(p.name);
        } else {
          set.add(p.name);
        }
        return { ...cur, disabledExtensions: Array.from(set) };
      });
      await runtime.reloadExtensions();
      sendOk(id, {
        plugins: runtime.extensions.getAllDiscoveredExtensions(),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "install_plugin": {
      const p = validateRpcParams("install_plugin", rawParams);
      if (p.scope === "project" && !runtime.workspaceTrusted) {
        throw new RpcError("WORKSPACE_UNTRUSTED", "WORKSPACE_UNTRUSTED");
      }
      const filePath = installPluginFromPath(p.sourcePath, p.scope, runtime.cwd);
      await runtime.reloadExtensions();
      sendOk(id, {
        filePath,
        plugins: runtime.extensions.getAllDiscoveredExtensions(),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "create_plugin": {
      const p = validateRpcParams("create_plugin", rawParams);
      if (p.scope === "project" && !runtime.workspaceTrusted) {
        throw new RpcError("WORKSPACE_UNTRUSTED", "WORKSPACE_UNTRUSTED");
      }
      const filePath = scaffoldPluginTemplate(p.name, p.scope, runtime.cwd);
      await runtime.reloadExtensions();
      sendOk(id, {
        filePath,
        plugins: runtime.extensions.getAllDiscoveredExtensions(),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "delete_plugin": {
      const p = validateRpcParams("delete_plugin", rawParams);
      const deleted = deletePluginFromDisk(p.filePath, runtime.cwd);
      await runtime.reloadExtensions();
      sendOk(id, {
        deleted,
        plugins: runtime.extensions.getAllDiscoveredExtensions(),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "reload_plugins": {
      validateRpcParams("reload_plugins", rawParams);
      await runtime.reloadExtensions();
      sendOk(id, {
        plugins: runtime.extensions.getAllDiscoveredExtensions(),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "get_skills": {
      validateRpcParams("get_skills", rawParams);
      sendOk(id, { skills: runtime.skills.reload() });
      return true;
    }

    case "save_skill": {
      const p = validateRpcParams("save_skill", rawParams);
      const saved = saveSkillToDisk(
        {
          name: p.name,
          slug: p.slug,
          description: p.description,
          instructions: p.instructions,
          tags: p.tags,
          version: p.version,
        },
        p.scope,
        runtime.cwd
      );
      const skills = runtime.skills.reload();
      sendOk(id, {
        skill: saved,
        skills,
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "import_skill": {
      const p = validateRpcParams("import_skill", rawParams);
      const imported = importSkillMarkdownToDisk(p.markdown, p.scope, runtime.cwd, p.fallbackName);
      const skills = runtime.skills.reload();
      sendOk(id, {
        skill: imported,
        skills,
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "export_skill": {
      const p = validateRpcParams("export_skill", rawParams);
      const skill = runtime.skills.get(p.slug);
      if (!skill) {
        throw new RpcError("NOT_FOUND", `Skill "${p.slug}" not found`);
      }
      sendOk(id, { slug: skill.slug, markdown: formatSkillMarkdown(skill) });
      return true;
    }

    case "delete_skill": {
      const p = validateRpcParams("delete_skill", rawParams);
      const deleted = deleteSkillFromDisk(p.slug, p.scope, runtime.cwd);
      const skills = runtime.skills.reload();
      sendOk(id, {
        deleted,
        skills,
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "set_skill_enabled": {
      const p = validateRpcParams("set_skill_enabled", rawParams);
      const scope = resolveSettingsScope(p.scope);
      updateSettingsFile(scope, runtime.cwd, (cur) => ({
        ...cur,
        skills: {
          ...(cur.skills ?? {}),
          [p.slug]: { enabled: p.enabled },
        },
      }));
      await runtime.reloadExtensions();
      sendOk(id, {
        skills: runtime.skills.list(),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    default:
      return false;
  }
}
