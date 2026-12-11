import type { ExtensionAPI } from "../../src/sdk.js";

const SECRET_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /AIza[0-9A-Za-z_-]{35}/g,
];

/**
 * Example Pi-style extension:
 * 1. Blocks reading `.env` secret files via `tool:before`
 * 2. Redacts API tokens from any tool output via `tool:after`
 */
export default function secretGuard(api: ExtensionAPI) {
  api.on("tool:before", (ev) => {
    if (ev.toolName === "read") {
      const filePath = String(ev.input.path ?? "");
      if (/(^|\/)\.env(\.local|\.production)?$/.test(filePath)) {
        return {
          block: true,
          blockReason: `Reading "${filePath}" is blocked by secret-guard extension.`,
        };
      }
    }
  });

  api.on("tool:after", (ev) => {
    let output = ev.result.output;
    let redacted = false;
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(output)) {
        output = output.replace(pattern, "[REDACTED_SECRET]");
        redacted = true;
      }
    }
    if (redacted) {
      api.log(`Redacted sensitive token from ${ev.toolName} output`, "warn");
      return { result: { ...ev.result, output } };
    }
  });
}
