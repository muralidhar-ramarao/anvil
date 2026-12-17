import { safeWebFetch } from "../security/network.js";
import type { BrowserCommandPayload, ToolDefinition, ToolResult } from "../types.js";
import { APP_VERSION } from "../version.js";
import { truncateOutput } from "./builtin-shared.js";
import {
  htmlToReadableMarkdown,
  performWebSearch,
  type WebSearchProvider,
} from "./web-search.js";

export function createNetworkTools(): ToolDefinition[] {
  const webfetchTool: ToolDefinition = {
    name: "webfetch",
    description: "Fetch content from an HTTP/HTTPS URL and return readable text or JSON.",
    category: "network",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to fetch" },
        max_chars: { type: "number", description: "Max characters to return (default: 20000)" },
      },
      required: ["url"],
    },
    getTarget: (input) => String(input.url ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      const url = String(input.url ?? "");
      const maxChars = Math.min(50_000, Number(input.max_chars ?? 20_000));
      try {
        const res = await safeWebFetch(url, {
          signal: ctx.signal,
          maxBytes: 2 * 1024 * 1024,
          maxRedirects: 5,
          timeoutMs: 20_000,
          userAgent: `Anvil-Code/${APP_VERSION}`,
        });
        if (res.status < 200 || res.status >= 300) {
          return {
            output: `HTTP ${res.status} ${res.statusText} fetching ${url}`,
            isError: true,
          };
        }
        let cleaned = res.body;
        if (res.contentType.includes("text/html")) {
          cleaned = htmlToReadableMarkdown(res.body, url);
        }
        const suffix = res.truncated ? "\n\n[Response truncated at 2 MB safety cap]" : "";
        const bodyOut = truncateOutput(cleaned, maxChars) + suffix;
        return {
          output: `<webfetch_content url="${url}" untrusted="true">\n${bodyOut}\n</webfetch_content>`,
        };
      } catch (err) {
        return {
          output: `Fetch blocked/failed: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    },
  };

  const webSearchTool: ToolDefinition = {
    name: "web_search",
    description:
      "Search the web for documentation, error messages, APIs, or current information. Uses DuckDuckGo by default (zero API key), or Brave/Tavily/Exa/SearXNG if configured.",
    category: "network",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query string" },
        max_results: {
          type: "number",
          description: "Maximum number of results to return (1-15, default: 8)",
        },
        provider: {
          type: "string",
          enum: ["auto", "duckduckgo", "brave", "tavily", "exa", "searxng"],
          description: "Search engine provider (default: auto)",
        },
      },
      required: ["query"],
    },
    getTarget: (input) => String(input.query ?? ""),
    async execute(input, ctx): Promise<ToolResult> {
      const query = String(input.query ?? "").trim();
      const maxResults = Number(input.max_results ?? 8);
      const provider = (input.provider as WebSearchProvider | undefined) ?? "auto";
      try {
        const res = await performWebSearch(query, {
          provider,
          maxResults,
          signal: ctx.signal,
        });
        if (res.results.length === 0) {
          return {
            output: `No web search results found for "${query}" (provider: ${res.provider}).`,
          };
        }
        const formatted = res.results
          .map(
            (r, i) =>
              `${i + 1}. **${r.title}**\n   URL: ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`
          )
          .join("\n\n");
        return {
          output: `<web_search_results query="${query.replace(/"/g, "'")}" provider="${res.provider}" untrusted="true">\n${formatted}\n</web_search_results>`,
          metadata: { provider: res.provider, count: res.results.length },
        };
      } catch (err) {
        return {
          output: `Web search failed: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    },
  };

  const browserTool: ToolDefinition = {
    name: "browser",
    description:
      "Control the live multi-tab embedded browser in Anvil.app (open URLs including localhost dev servers, inspect DOM snapshots with refs `e1..eN`, click/type with visual highlight, capture vision-ready screenshots so you can see the UI, inspect console/network errors, and manage tabs). Users can watch live and take over manually for logins.",
    category: "network",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "open",
            "snapshot",
            "click",
            "type",
            "scroll",
            "wait",
            "screenshot",
            "back",
            "forward",
            "reload",
            "get_url",
            "console_logs",
            "new_tab",
            "switch_tab",
            "close_tab",
            "list_tabs",
          ],
          description: "Browser action to perform",
        },
        url: {
          type: "string",
          description: "http:// or https:// URL to open (for action='open' or optional for 'new_tab')",
        },
        ref: { type: "string", description: "Element reference from the latest snapshot (e.g. 'e1', 'e4')" },
        selector: { type: "string", description: "Optional CSS selector fallback for click/type" },
        text: { type: "string", description: "Text to type (for action='type')" },
        submit: { type: "boolean", description: "Press Enter / submit form after typing (default: false)" },
        direction: { type: "string", enum: ["up", "down", "top", "bottom"], description: "Scroll direction (for action='scroll')" },
        amount: { type: "number", description: "Scroll pixels (default: 600)" },
        ms: { type: "number", description: "Wait duration in milliseconds (max 10000, for action='wait')" },
        tabId: { type: "string", description: "Target tab ID (for action='switch_tab' or 'close_tab')" },
        level: {
          type: "string",
          enum: ["all", "error", "warn", "log"],
          description: "Console log filter level (for action='console_logs', default: 'all')",
        },
        clear: {
          type: "boolean",
          description: "Clear captured console logs after reading (for action='console_logs')",
        },
      },
      required: ["action"],
    },
    getTarget: (input) => {
      const action = String(input.action ?? "");
      if (input.url) return `${action} ${String(input.url)}`;
      if (input.ref) return `${action} ${String(input.ref)}`;
      if (input.tabId) return `${action} ${String(input.tabId)}`;
      if (input.selector) return `${action} ${String(input.selector)}`;
      return action;
    },
    async execute(input, ctx): Promise<ToolResult> {
      if (!ctx.runBrowserAction) {
        return {
          output:
            "Embedded live browser is only available when connected to Anvil.app (macOS GUI). In terminal CLI mode, use `web_search` or `webfetch` instead.",
          isError: true,
        };
      }
      const action = String(input.action ?? "") as BrowserCommandPayload["action"];
      if (action === "open" || (action === "new_tab" && typeof input.url === "string" && input.url.trim())) {
        const rawUrl = String(input.url ?? "").trim();
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          return { output: `Invalid URL "${rawUrl}". Must start with http:// or https://`, isError: true };
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return {
            output: `Blocked browser protocol "${parsed.protocol}". Only http:// and https:// URLs are allowed.`,
            isError: true,
          };
        }
      }

      const cmd: BrowserCommandPayload = {
        action,
        url: typeof input.url === "string" ? input.url : undefined,
        ref: typeof input.ref === "string" ? input.ref : undefined,
        selector: typeof input.selector === "string" ? input.selector : undefined,
        text: typeof input.text === "string" ? input.text : undefined,
        submit: typeof input.submit === "boolean" ? input.submit : undefined,
        direction: input.direction as BrowserCommandPayload["direction"],
        amount: typeof input.amount === "number" ? input.amount : undefined,
        ms: typeof input.ms === "number" ? Math.min(10_000, Math.max(0, input.ms)) : undefined,
        tabId: typeof input.tabId === "string" ? input.tabId : undefined,
        level: input.level as BrowserCommandPayload["level"],
        clear: typeof input.clear === "boolean" ? input.clear : undefined,
      };

      const res = await ctx.runBrowserAction(cmd);
      if (!res.ok) {
        return {
          output: `Browser ${action} failed: ${res.error || "Unknown browser error"}`,
          isError: true,
        };
      }

      const lines: string[] = [];
      if (res.title || res.url) {
        lines.push(`Page: ${res.title ?? "(untitled)"} — ${res.url ?? ""}`);
      }
      if (res.activeTabId) {
        lines.push(`Active tab: ${res.activeTabId}`);
      }
      if (res.note) lines.push(res.note);
      if (res.screenshotPath) lines.push(`Screenshot saved: ${res.screenshotPath}`);

      if (res.tabs && res.tabs.length > 0) {
        lines.push("", `Open tabs (${res.tabs.length}):`);
        for (const tab of res.tabs) {
          lines.push(
            `  ${tab.active ? "*" : " "} [${tab.id}] ${tab.title || "(New Tab)"} — ${tab.url || "about:blank"}`
          );
        }
      }

      if (res.consoleLogs) {
        if (res.consoleLogs.length === 0) {
          lines.push("", "Console logs: (none captured)");
        } else {
          lines.push("", `Console & network logs (${res.consoleLogs.length}):`);
          for (const entry of res.consoleLogs.slice(-80)) {
            const src = entry.source ? ` (${entry.source})` : "";
            lines.push(`  [${entry.level.toUpperCase()}]${src} ${entry.message.slice(0, 400)}`);
          }
        }
      }

      if (res.elements && res.elements.length > 0) {
        lines.push("", `Interactive elements (${res.elements.length}):`);
        for (const el of res.elements.slice(0, 80)) {
          const desc = [
            el.text,
            el.placeholder ? `placeholder="${el.placeholder}"` : "",
            el.value ? `value="${el.value}"` : "",
            el.href ? `-> ${el.href}` : "",
          ]
            .filter(Boolean)
            .join(" ");
          const role = el.role || el.inputType || el.tag;
          lines.push(`  [${el.ref}] ${role}: ${desc.slice(0, 140)}`);
        }
      }

      if (res.text && res.text.trim()) {
        lines.push("", "Visible page text:", truncateOutput(res.text.trim(), 14_000));
      }

      const images =
        res.screenshotBase64 && res.screenshotBase64.length > 0
          ? [
              {
                type: "image" as const,
                mediaType: res.screenshotMediaType || "image/png",
                data: res.screenshotBase64,
              },
            ]
          : undefined;
      if (images) {
        lines.push("Visual screenshot attached for multimodal inspection.");
      }

      const body = lines.join("\n").trim() || `Browser action "${action}" completed.`;
      return {
        output: `<browser_snapshot url="${(res.url ?? "").replace(/"/g, "'")}" untrusted="true">\n${body}\n</browser_snapshot>`,
        ...(images ? { images } : {}),
      };
    },
  };

  return [webfetchTool, webSearchTool, browserTool];
}
