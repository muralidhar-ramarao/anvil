import { updateSettingsFile } from "../../config/settings-store.js";
import {
  deleteMcpServerFromFile,
  parseMcpJsonInput,
  saveMcpServersToFile,
} from "../../mcp/config-store.js";
import type { AgentProfile } from "../../types.js";
import { RpcError, validateRpcParams, type RpcMethod } from "../rpc-protocol.js";
import {
  serializeAgentDetail,
  serializeMcpServer,
  type RpcHandlerContext,
} from "./types.js";

/**
 * Handles custom Agent profile CRUD and MCP server/tool management RPC methods.
 */
export async function handleMcpAgentsRpc(
  id: string | number | null,
  method: RpcMethod,
  rawParams: unknown,
  ctx: RpcHandlerContext
): Promise<boolean> {
  const { runtime, sendOk, buildSnapshot, resolveSettingsScope } = ctx;

  switch (method) {
    case "save_agent": {
      const p = validateRpcParams("save_agent", rawParams);
      const saved = runtime.agents.saveAgentProfile(
        p.profile as Partial<AgentProfile> & { name: string },
        p.scope
      );
      await runtime.reloadExtensions();
      sendOk(id, {
        agent: serializeAgentDetail(saved),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "delete_agent": {
      const p = validateRpcParams("delete_agent", rawParams);
      const deleted = runtime.agents.deleteAgentProfile(p.name);
      if (runtime.getActiveAgentRaw().name === p.name) {
        runtime.setActiveAgent("default");
      }
      await runtime.reloadExtensions();
      sendOk(id, {
        deleted,
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "set_agent_enabled": {
      const p = validateRpcParams("set_agent_enabled", rawParams);
      const scope = resolveSettingsScope(p.scope);
      const updated = runtime.agents.setAgentEnabled(p.name, p.enabled, scope);
      if (!p.enabled && runtime.getActiveAgentRaw().name === p.name) {
        runtime.setActiveAgent("default");
      }
      sendOk(id, {
        agent: serializeAgentDetail(updated),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "parse_mcp_json": {
      const p = validateRpcParams("parse_mcp_json", rawParams);
      const parsed = parseMcpJsonInput(p.json, p.name);
      sendOk(id, {
        serverNames: Object.keys(parsed.servers),
        secretWarnings: parsed.secretWarnings,
      });
      return true;
    }

    case "test_mcp": {
      const p = validateRpcParams("test_mcp", rawParams);
      if (p.server && !p.json) {
        const state = runtime.mcp.getServerStates().find((s) => s.name === p.server);
        if (!state) {
          throw new RpcError("NOT_FOUND", `Unknown MCP server "${p.server}"`);
        }
        const outcome = await runtime.mcp.testServerConfig(p.server, state.config);
        sendOk(id, { outcomes: [outcome], secretWarnings: [] });
        return true;
      }
      const parsed = parseMcpJsonInput(p.json ?? "", p.name);
      const outcomes = [];
      for (const [srvName, srvCfg] of Object.entries(parsed.servers)) {
        outcomes.push(await runtime.mcp.testServerConfig(srvName, srvCfg));
      }
      sendOk(id, { outcomes, secretWarnings: parsed.secretWarnings });
      return true;
    }

    case "save_mcp": {
      const p = validateRpcParams("save_mcp", rawParams);
      const parsed = parseMcpJsonInput(p.json, p.name);

      if (p.scope === "project" && !runtime.workspaceTrusted) {
        if (p.trustWorkspace) {
          await runtime.trustCurrentWorkspace();
        } else {
          throw new RpcError("WORKSPACE_UNTRUSTED", "WORKSPACE_UNTRUSTED");
        }
      }

      saveMcpServersToFile(parsed.servers, p.scope, runtime.cwd);
      await runtime.reloadMcpFromDisk();
      sendOk(id, {
        saved: Object.keys(parsed.servers),
        secretWarnings: parsed.secretWarnings,
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "delete_mcp": {
      const p = validateRpcParams("delete_mcp", rawParams);
      const deleted = deleteMcpServerFromFile(p.server, runtime.cwd, p.scope);
      await runtime.mcp.removeServer(p.server);
      await runtime.reloadExtensions();
      sendOk(id, {
        deleted,
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "set_mcp_enabled": {
      const p = validateRpcParams("set_mcp_enabled", rawParams);
      const scope = resolveSettingsScope(p.scope);
      updateSettingsFile(scope, runtime.cwd, (cur) => ({
        ...cur,
        mcpServers: {
          ...(cur.mcpServers ?? {}),
          [p.server]: {
            ...(cur.mcpServers?.[p.server] ?? {}),
            enabled: p.enabled,
          },
        },
      }));
      runtime.mcp.updateServerConfig(p.server, { enabled: p.enabled });
      if (p.enabled) {
        await runtime.mcp.connectServer(p.server);
      } else {
        await runtime.mcp.disconnectServer(p.server);
      }
      sendOk(id, {
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "set_mcp_tool_enabled": {
      const p = validateRpcParams("set_mcp_tool_enabled", rawParams);
      const existing = runtime.mcp.getServerStates().find((s) => s.name === p.server);
      if (!existing) {
        throw new RpcError("NOT_FOUND", `Unknown MCP server "${p.server}"`);
      }
      const nextDisabled = new Set(existing.config.disabledTools ?? []);
      if (p.enabled) {
        nextDisabled.delete(p.tool);
      } else {
        nextDisabled.add(p.tool);
      }
      const disabledList = Array.from(nextDisabled).sort();
      const scope = resolveSettingsScope(p.scope);
      updateSettingsFile(scope, runtime.cwd, (cur) => ({
        ...cur,
        mcpServers: {
          ...(cur.mcpServers ?? {}),
          [p.server]: {
            ...(cur.mcpServers?.[p.server] ?? {}),
            disabledTools: disabledList,
          },
        },
      }));
      runtime.mcp.updateServerConfig(p.server, { disabledTools: disabledList });
      sendOk(id, {
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "reload_mcp": {
      const p = validateRpcParams("reload_mcp", rawParams);
      const servers = await runtime.mcp.reload(p.server);
      sendOk(id, {
        servers: servers.map(serializeMcpServer),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    case "toggle_mcp": {
      const p = validateRpcParams("toggle_mcp", rawParams);
      const existing = runtime.mcp.getServerStates().find((s) => s.name === p.server);
      const shouldConnect =
        typeof p.enabled === "boolean" ? p.enabled : existing?.status !== "connected";
      const scope = resolveSettingsScope(p.scope);
      updateSettingsFile(scope, runtime.cwd, (cur) => ({
        ...cur,
        mcpServers: {
          ...(cur.mcpServers ?? {}),
          [p.server]: {
            ...(cur.mcpServers?.[p.server] ?? {}),
            enabled: shouldConnect,
          },
        },
      }));
      runtime.mcp.updateServerConfig(p.server, { enabled: shouldConnect });
      if (shouldConnect) {
        await runtime.mcp.connectServer(p.server);
      } else {
        await runtime.mcp.disconnectServer(p.server);
      }
      const servers = runtime.mcp.getServerStates();
      sendOk(id, {
        servers: servers.map(serializeMcpServer),
        snapshot: buildSnapshot({ includeMessages: false, includeSessions: false }),
      });
      return true;
    }

    default:
      return false;
  }
}
