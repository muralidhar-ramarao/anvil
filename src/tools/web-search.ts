import { assertSafePublicUrl } from "../security/network.js";

export type WebSearchProvider = "auto" | "duckduckgo" | "brave" | "tavily" | "exa" | "searxng";

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResponse {
  provider: string;
  query: string;
  results: WebSearchResultItem[];
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    });
}

function resolveMaybeRelativeUrl(href: string, baseUrl?: string): string {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#") || /^javascript:/i.test(trimmed)) return "";
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

/**
 * Extracts clean, readable Markdown from raw HTML with boilerplate stripping
 * (scripts, styles, nav, footer, aside, svg) while preserving headings, links, lists, and code blocks.
 */
export function htmlToReadableMarkdown(html: string, baseUrl?: string): string {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim()) : "";

  // Prefer <article> or <main> when substantial to cut sidebar/header chrome
  let working = html;
  const articleMatch = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);

  const stripTagsLen = (s: string) => s.replace(/<[^>]+>/g, "").trim().length;
  if (articleMatch && stripTagsLen(articleMatch[1]) > 250) {
    working = articleMatch[1];
  } else if (mainMatch && stripTagsLen(mainMatch[1]) > 250) {
    working = mainMatch[1];
  } else if (bodyMatch) {
    working = bodyMatch[1];
  }

  // Strip non-content / boilerplate blocks
  working = working
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|form)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

  // Preserve fenced code blocks first with placeholders
  const codeBlocks: string[] = [];
  working = working.replace(/<pre\b[^>]*>\s*(?:<code\b[^>]*>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi, (_m, code) => {
    const cleanCode = decodeHtmlEntities(code.replace(/<[^>]+>/g, "")).trim();
    const token = `@@ANVIL_CODE_BLOCK_${codeBlocks.length}@@`;
    codeBlocks.push(`\n\`\`\`\n${cleanCode}\n\`\`\`\n`);
    return token;
  });

  // Inline code
  working = working.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, code) => {
    const clean = decodeHtmlEntities(code.replace(/<[^>]+>/g, "")).trim();
    return clean ? `\`${clean}\`` : "";
  });

  // Headings
  working = working.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => {
    const hashes = "#".repeat(Number(level));
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    return text ? `\n\n${hashes} ${text}\n\n` : "";
  });

  // Links
  working = working.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => {
    const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    const resolved = resolveMaybeRelativeUrl(decodeHtmlEntities(href), baseUrl);
    if (!label) return "";
    if (!resolved || resolved === label) return label;
    return `[${label}](${resolved})`;
  });

  // Lists & structural breaks
  working = working
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|blockquote|tr|ul|ol|table|header)>/gi, "\n\n")
    .replace(/<t[dh]\b[^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, " ");

  let text = decodeHtmlEntities(working);

  // Restore code blocks
  for (let i = 0; i < codeBlocks.length; i++) {
    text = text.replace(`@@ANVIL_CODE_BLOCK_${i}@@`, codeBlocks[i]);
  }

  // Clean whitespace per line while preserving paragraph structure
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd());

  const collapsed: string[] = [];
  let blankStreak = 0;
  for (const line of lines) {
    if (line.trim() === "") {
      blankStreak++;
      if (blankStreak <= 2) collapsed.push("");
    } else {
      blankStreak = 0;
      collapsed.push(line);
    }
  }

  const body = collapsed.join("\n").trim();
  if (title && !body.startsWith(`# ${title}`)) {
    return `# ${title}\n\n${body}`;
  }
  return body;
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref.trim());
  try {
    const parsed = new URL(decoded.startsWith("//") ? `https:${decoded}` : decoded, "https://duckduckgo.com");
    const uddg = parsed.searchParams.get("uddg");
    if (uddg) return uddg;
    return parsed.toString();
  } catch {
    return decoded;
  }
}

export function parseDuckDuckGoHtmlResults(html: string, maxResults: number): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const seen = new Set<string>();

  // Match result blocks from html.duckduckgo.com/html/
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;

  const links: Array<{ url: string; title: string; index: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    const url = unwrapDuckDuckGoUrl(m[1]);
    const title = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    if (url && title && /^https?:\/\//i.test(url) && !seen.has(url)) {
      seen.add(url);
      links.push({ url, title, index: m.index });
    }
  }

  const snippets: Array<{ text: string; index: number }> = [];
  while ((m = snippetRe.exec(html)) !== null) {
    const raw = m[1] ?? m[2] ?? "";
    const text = decodeHtmlEntities(raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    if (text) snippets.push({ text, index: m.index });
  }

  for (let i = 0; i < links.length && results.length < maxResults; i++) {
    const cur = links[i];
    const nextIdx = links[i + 1]?.index ?? Number.MAX_SAFE_INTEGER;
    const matchedSnippet = snippets.find((s) => s.index > cur.index && s.index < nextIdx);
    results.push({
      title: cur.title,
      url: cur.url,
      snippet: matchedSnippet?.text ?? "",
    });
  }

  return results;
}

async function searchDuckDuckGo(
  query: string,
  maxResults: number,
  signal?: AbortSignal
): Promise<WebSearchResultItem[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const resp = await fetch(url, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      accept: "text/html,application/xhtml+xml",
    },
    signal,
  });
  if (!resp.ok) {
    throw new Error(`DuckDuckGo search failed (HTTP ${resp.status})`);
  }
  const html = await resp.text();
  return parseDuckDuckGoHtmlResults(html, maxResults);
}

async function searchBrave(
  query: string,
  maxResults: number,
  apiKey: string,
  signal?: AbortSignal
): Promise<WebSearchResultItem[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`;
  const resp = await fetch(url, {
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": apiKey,
    },
    signal,
  });
  if (!resp.ok) {
    throw new Error(`Brave Search API failed (HTTP ${resp.status})`);
  }
  const data = (await resp.json()) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
  };
  return (data.web?.results ?? []).slice(0, maxResults).map((r) => ({
    title: r.title ?? r.url ?? "",
    url: r.url ?? "",
    snippet: r.description ?? "",
  }));
}

async function searchTavily(
  query: string,
  maxResults: number,
  apiKey: string,
  signal?: AbortSignal
): Promise<WebSearchResultItem[]> {
  const resp = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: maxResults,
      search_depth: "basic",
    }),
    signal,
  });
  if (!resp.ok) {
    throw new Error(`Tavily Search API failed (HTTP ${resp.status})`);
  }
  const data = (await resp.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  return (data.results ?? []).slice(0, maxResults).map((r) => ({
    title: r.title ?? r.url ?? "",
    url: r.url ?? "",
    snippet: r.content ?? "",
  }));
}

async function searchExa(
  query: string,
  maxResults: number,
  apiKey: string,
  signal?: AbortSignal
): Promise<WebSearchResultItem[]> {
  const resp = await fetch("https://api.exa.ai/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
    },
    body: JSON.stringify({
      query,
      numResults: maxResults,
      contents: { text: { maxCharacters: 400 } },
    }),
    signal,
  });
  if (!resp.ok) {
    throw new Error(`Exa Search API failed (HTTP ${resp.status})`);
  }
  const data = (await resp.json()) as {
    results?: Array<{ title?: string; url?: string; text?: string }>;
  };
  return (data.results ?? []).slice(0, maxResults).map((r) => ({
    title: r.title ?? r.url ?? "",
    url: r.url ?? "",
    snippet: (r.text ?? "").replace(/\s+/g, " ").trim(),
  }));
}

async function searchSearxng(
  query: string,
  maxResults: number,
  baseUrl: string,
  signal?: AbortSignal
): Promise<WebSearchResultItem[]> {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const fullUrl = `${cleanBase}/search?format=json&q=${encodeURIComponent(query)}`;
  // Allow user-configured SearXNG even on private LAN if explicitly set, or validate http/https
  const parsed = new URL(fullUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("SEARXNG_URL must use http:// or https://");
  }
  const resp = await fetch(parsed.toString(), {
    headers: { Accept: "application/json" },
    signal,
  });
  if (!resp.ok) {
    throw new Error(`SearXNG search failed (HTTP ${resp.status})`);
  }
  const data = (await resp.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  return (data.results ?? []).slice(0, maxResults).map((r) => ({
    title: r.title ?? r.url ?? "",
    url: r.url ?? "",
    snippet: r.content ?? "",
  }));
}

export async function performWebSearch(
  query: string,
  options: {
    provider?: WebSearchProvider;
    maxResults?: number;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
  } = {}
): Promise<WebSearchResponse> {
  const trimmed = query.trim();
  if (!trimmed) {
    throw new Error("Search query must not be empty.");
  }
  const env = options.env ?? process.env;
  const maxResults = Math.max(1, Math.min(15, options.maxResults ?? 8));
  let chosen: Exclude<WebSearchProvider, "auto"> =
    options.provider && options.provider !== "auto" ? options.provider : "duckduckgo";

  if (!options.provider || options.provider === "auto") {
    if (env.TAVILY_API_KEY) chosen = "tavily";
    else if (env.BRAVE_API_KEY) chosen = "brave";
    else if (env.EXA_API_KEY) chosen = "exa";
    else if (env.SEARXNG_URL) chosen = "searxng";
    else chosen = "duckduckgo";
  }

  let results: WebSearchResultItem[];
  switch (chosen) {
    case "tavily":
      if (!env.TAVILY_API_KEY) throw new Error("TAVILY_API_KEY is not set.");
      results = await searchTavily(trimmed, maxResults, env.TAVILY_API_KEY, options.signal);
      break;
    case "brave":
      if (!env.BRAVE_API_KEY) throw new Error("BRAVE_API_KEY is not set.");
      results = await searchBrave(trimmed, maxResults, env.BRAVE_API_KEY, options.signal);
      break;
    case "exa":
      if (!env.EXA_API_KEY) throw new Error("EXA_API_KEY is not set.");
      results = await searchExa(trimmed, maxResults, env.EXA_API_KEY, options.signal);
      break;
    case "searxng":
      if (!env.SEARXNG_URL) throw new Error("SEARXNG_URL is not set.");
      results = await searchSearxng(trimmed, maxResults, env.SEARXNG_URL, options.signal);
      break;
    case "duckduckgo":
    default:
      await assertSafePublicUrl("https://html.duckduckgo.com/html/").catch(() => {});
      results = await searchDuckDuckGo(trimmed, maxResults, options.signal);
      break;
  }

  return {
    provider: chosen,
    query: trimmed,
    results,
  };
}
