export interface SSEEvent {
  event?: string;
  data: string;
}

/**
 * Parses a Fetch Response body as Server-Sent Events (SSE).
 */
export async function* parseSSEStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<SSEEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (line === "") {
          if (dataLines.length > 0) {
            yield { event: currentEvent, data: dataLines.join("\n") };
            currentEvent = undefined;
            dataLines = [];
          }
          continue;
        }
        if (line.startsWith(":")) {
          // SSE comment / keepalive
          continue;
        }
        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let val = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
        if (val.startsWith(" ")) val = val.slice(1);

        if (field === "event") {
          currentEvent = val;
        } else if (field === "data") {
          dataLines.push(val);
        }
      }
    }

    // Flush trailing event if any
    if (dataLines.length > 0) {
      yield { event: currentEvent, data: dataLines.join("\n") };
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529;
}

import { getProviderCredential } from "./auth-store.js";

export function resolveApiKey(config: { id?: string; apiKey?: string; apiKeyEnv?: string }): string | undefined {
  if (config.id) {
    const stored = getProviderCredential(config.id);
    if (stored?.apiKey && stored.apiKey.trim() !== "") return stored.apiKey.trim();
    if (stored?.accessToken && stored.accessToken.trim() !== "") return stored.accessToken.trim();
  }
  if (config.apiKey && config.apiKey.trim() !== "") return config.apiKey;
  if (config.apiKeyEnv) {
    const val = process.env[config.apiKeyEnv];
    if (val && val.trim() !== "") return val;
  }
  return undefined;
}
