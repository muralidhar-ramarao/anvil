import dns from "node:dns/promises";
import net from "node:net";

function isPrivateOrBlockedIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata!)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrBlockedIPv6(ip: string): boolean {
  const norm = ip.toLowerCase();
  if (norm === "::1" || norm === "::") return true;
  if (norm.startsWith("fc") || norm.startsWith("fd")) return true; // ULA fc00::/7
  if (norm.startsWith("fe8") || norm.startsWith("fe9") || norm.startsWith("fea") || norm.startsWith("feb")) {
    return true; // link-local fe80::/10
  }
  if (norm.startsWith("::ffff:")) {
    const v4 = norm.slice(7);
    if (net.isIPv4(v4)) return isPrivateOrBlockedIPv4(v4);
  }
  return false;
}

export function isBlockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) return isPrivateOrBlockedIPv4(ip);
  if (net.isIPv6(ip)) return isPrivateOrBlockedIPv6(ip);
  return true;
}

/**
 * Validates that a URL uses http/https and resolves only to public non-private IPs
 * (blocks localhost, loopback, RFC1918 private LANs, and cloud metadata 169.254.169.254).
 */
export async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked URL protocol "${parsed.protocol}". Only http: and https: are allowed.`);
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error(`Blocked local/internal host "${host}" (SSRF protection).`);
  }

  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new Error(`Blocked private/loopback/metadata IP "${host}" (SSRF protection).`);
    }
    return parsed;
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch (err) {
    throw new Error(`DNS lookup failed for "${host}": ${err instanceof Error ? err.message : String(err)}`);
  }

  if (addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for "${host}"`);
  }

  for (const rec of addresses) {
    if (isBlockedIp(rec.address)) {
      throw new Error(
        `Blocked URL "${host}" resolving to private/internal IP ${rec.address} (SSRF protection).`
      );
    }
  }

  return parsed;
}

/**
 * Performs an SSRF-safe fetch with manual redirect re-validation and a strict byte limit.
 */
export async function safeWebFetch(
  rawUrl: string,
  options: {
    signal?: AbortSignal;
    maxBytes?: number;
    maxRedirects?: number;
    timeoutMs?: number;
    userAgent?: string;
  } = {}
): Promise<{ status: number; statusText: string; contentType: string; body: string; truncated: boolean }> {
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024; // 2 MB hard cap
  const maxRedirects = options.maxRedirects ?? 5;
  const timeoutMs = options.timeoutMs ?? 20_000;

  let currentUrl = rawUrl;
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  const onParentAbort = () => timeoutController.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const safeUrl = await assertSafePublicUrl(currentUrl);
      const res = await fetch(safeUrl.toString(), {
        headers: { "user-agent": options.userAgent ?? "Anvil-Code/0.3" },
        redirect: "manual",
        signal: timeoutController.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) {
          throw new Error(`Redirect response (${res.status}) missing Location header`);
        }
        currentUrl = new URL(location, safeUrl).toString();
        continue;
      }

      const contentType = res.headers.get("content-type") || "";
      if (!res.body) {
        return {
          status: res.status,
          statusText: res.statusText,
          contentType,
          body: "",
          truncated: false,
        };
      }

      // Stream-read with strict byte cap to prevent OOM
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      let truncated = false;

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          if (total + value.byteLength > maxBytes) {
            const allowed = Math.max(0, maxBytes - total);
            if (allowed > 0) chunks.push(value.slice(0, allowed));
            total = maxBytes;
            truncated = true;
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(value);
          total += value.byteLength;
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }

      const combined = Buffer.concat(chunks.map((c) => Buffer.from(c)));
      return {
        status: res.status,
        statusText: res.statusText,
        contentType,
        body: combined.toString("utf8"),
        truncated,
      };
    }

    throw new Error(`Too many redirects (max ${maxRedirects})`);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}
