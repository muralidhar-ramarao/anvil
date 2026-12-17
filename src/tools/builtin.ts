import { getNativeBridge } from "../native/bridge.js";
import type { ToolDefinition } from "../types.js";
import { createAgentTools } from "./builtin-agent.js";
import { createExecTools } from "./builtin-exec.js";
import { createFsTools } from "./builtin-fs.js";
import { createNetworkTools } from "./builtin-network.js";

export interface BuiltinToolsOptions {
  useNativePty?: () => boolean;
}

export function createBuiltinTools(opts: BuiltinToolsOptions = {}): ToolDefinition[] {
  const native = getNativeBridge();
  return [
    ...createFsTools(native),
    ...createExecTools(native, opts.useNativePty),
    ...createNetworkTools(),
    ...createAgentTools(),
  ];
}
