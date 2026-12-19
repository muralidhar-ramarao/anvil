import { BUILTIN_PROVIDERS } from "../../config/defaults.js";
import { updateSettingsFile } from "../../config/settings-store.js";
import {
  clearProviderCredential,
  getAuthStorageInfo,
  listProviderAuthStatuses,
  setProviderApiKey,
} from "../../providers/auth-store.js";
import { checkModelHealth, testProviderConnection } from "../../providers/health.js";
import { cancelOAuthFlow, startProviderSafariAuth } from "../../providers/oauth.js";
import { RpcError, validateRpcParams, type RpcMethod } from "../rpc-protocol.js";
import type { RpcHandlerContext } from "./types.js";

/**
 * Handles provider authentication, model discovery, health checks, and model routing RPC methods.
 * Returns `true` if the method was handled.
 */
export async function handleProviderRpc(
  id: string | number | null,
  method: RpcMethod,
  rawParams: unknown,
  ctx: RpcHandlerContext
): Promise<boolean> {
  const { runtime, sendOk, emitEvent, buildSnapshot } = ctx;

  switch (method) {
    case "list_models": {
      const p = validateRpcParams("list_models", rawParams);
      const models = await runtime.router.discoverModels(p.live);
      sendOk(id, { models });
      return true;
    }

    case "get_providers": {
      validateRpcParams("get_providers", rawParams);
      sendOk(id, {
        providers: listProviderAuthStatuses(runtime.config),
        authStorage: getAuthStorageInfo(),
      });
      return true;
    }

    case "start_provider_auth": {
      const p = validateRpcParams("start_provider_auth", rawParams);
      const started = await startProviderSafariAuth(p.providerId, {
        clientId: p.clientId,
        clientSecret: p.clientSecret,
        onComplete: (outcome) => {
          runtime.router.clearTierLocksForProvider(p.providerId);
          emitEvent("provider_auth_updated", {
            ...outcome,
            providers: listProviderAuthStatuses(runtime.config),
          });
        },
      });
      sendOk(id, started);
      return true;
    }

    case "cancel_provider_auth": {
      const p = validateRpcParams("cancel_provider_auth", rawParams);
      cancelOAuthFlow(p.flowId);
      sendOk(id, { cancelled: true });
      return true;
    }

    case "set_provider_key": {
      const p = validateRpcParams("set_provider_key", rawParams);
      setProviderApiKey(p.providerId, p.apiKey, {
        authMethod: "api_key",
        accountLabel: p.accountLabel,
      });
      runtime.router.clearTierLocksForProvider(p.providerId);
      let testResult:
        | { ok: boolean; latencyMs: number; modelCount?: number; error?: string }
        | undefined;
      const pConf = runtime.config.providers[p.providerId] ?? BUILTIN_PROVIDERS[p.providerId];
      if (p.verify && pConf) {
        testResult = await testProviderConnection(pConf);
      }
      const providers = listProviderAuthStatuses(runtime.config);
      emitEvent("provider_auth_updated", {
        providerId: p.providerId,
        ok: testResult ? testResult.ok : true,
        error: testResult?.error,
        providers,
      });
      sendOk(id, {
        ok: true,
        testResult,
        providers,
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "logout_provider": {
      const p = validateRpcParams("logout_provider", rawParams);
      cancelOAuthFlow();
      const cleared = clearProviderCredential(p.providerId);
      runtime.router.clearTierLocksForProvider(p.providerId);
      const providers = listProviderAuthStatuses(runtime.config);
      emitEvent("provider_auth_updated", {
        providerId: p.providerId,
        ok: true,
        loggedOut: true,
        providers,
      });
      sendOk(id, {
        cleared,
        providers,
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "test_provider": {
      const p = validateRpcParams("test_provider", rawParams);
      const pConf = runtime.config.providers[p.providerId] ?? BUILTIN_PROVIDERS[p.providerId];
      if (!pConf) {
        throw new RpcError("NOT_FOUND", `Unknown provider "${p.providerId}"`);
      }
      const outcome = await testProviderConnection(pConf);
      sendOk(id, outcome);
      return true;
    }

    case "check_model_health": {
      const p = validateRpcParams("check_model_health", rawParams);
      const spec = p.model || runtime.getActiveModel();
      const resolved = runtime.router.resolveSpec(spec);
      const outcome = await checkModelHealth(resolved.providerConfig, resolved.modelId, {
        warmUp: p.warmUp,
      });
      if (outcome.tierLocked) {
        runtime.router.markModelTierLocked(resolved.spec, outcome.message);
      } else if (outcome.ok && outcome.warmedUp) {
        runtime.router.clearTierLock(resolved.spec);
      }
      sendOk(id, outcome);
      return true;
    }

    case "save_provider_config": {
      const p = validateRpcParams("save_provider_config", rawParams);
      updateSettingsFile("global", runtime.cwd, (cur) => {
        const prev = cur.providers?.[p.providerId] ?? {};
        const mergedModels = p.customModels
          ? { ...(prev.models ?? {}), ...p.customModels }
          : prev.models;
        return {
          ...cur,
          providers: {
            ...(cur.providers ?? {}),
            [p.providerId]: {
              ...prev,
              id: p.providerId,
              ...(p.name !== undefined ? { name: p.name } : {}),
              ...(p.api !== undefined ? { api: p.api } : {}),
              ...(p.baseUrl !== undefined ? { baseUrl: p.baseUrl } : {}),
              ...(p.defaultModel !== undefined ? { defaultModel: p.defaultModel } : {}),
              ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
              ...(p.headers !== undefined ? { headers: p.headers } : {}),
              ...(mergedModels !== undefined ? { models: mergedModels } : {}),
            },
          },
        };
      });
      await runtime.reloadExtensions();
      sendOk(id, {
        providers: listProviderAuthStatuses(runtime.config),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "delete_custom_provider": {
      const p = validateRpcParams("delete_custom_provider", rawParams);
      if (BUILTIN_PROVIDERS[p.providerId]) {
        throw new RpcError("INVALID_PARAMS", `Cannot delete built-in provider "${p.providerId}"`);
      }
      clearProviderCredential(p.providerId);
      updateSettingsFile("global", runtime.cwd, (cur) => {
        const nextProviders = { ...(cur.providers ?? {}) };
        delete nextProviders[p.providerId];
        return { ...cur, providers: nextProviders };
      });
      await runtime.reloadExtensions();
      sendOk(id, {
        deleted: true,
        providers: listProviderAuthStatuses(runtime.config),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "save_models_config": {
      const p = validateRpcParams("save_models_config", rawParams);
      updateSettingsFile("global", runtime.cwd, (cur) => {
        const nextRoles = { ...(cur.roles ?? {}) };
        if (p.roles) {
          for (const key of ["default", "plan", "smol", "slow"] as const) {
            const val = p.roles[key];
            if (val === undefined) continue;
            if (val.trim() === "") {
              delete nextRoles[key];
            } else {
              nextRoles[key] = val.trim();
            }
          }
        }
        return {
          ...cur,
          ...(p.defaultModel !== undefined ? { defaultModel: p.defaultModel } : {}),
          ...(p.roles !== undefined ? { roles: nextRoles } : {}),
          ...(p.fallbacks !== undefined ? { fallbacks: p.fallbacks } : {}),
          ...(p.aliases !== undefined ? { aliases: p.aliases } : {}),
        };
      });
      await runtime.reloadExtensions();
      sendOk(id, {
        defaultModel: runtime.getDefaultModel(),
        roles: runtime.config.roles,
        fallbacks: runtime.config.fallbacks,
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    default:
      return false;
  }
}
