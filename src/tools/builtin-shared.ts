import path from "node:path";

export const MAX_OUTPUT_CHARS = 30_000;

export function truncateOutput(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.65);
  const tail = limit - head;
  const omitted = text.length - limit;
  return `${text.slice(0, head)}\n\n... [${omitted} characters omitted] ...\n\n${text.slice(-tail)}`;
}

export function resolvePath(cwd: string, filePath: string): string {
  if (path.isAbsolute(filePath)) return filePath;
  return path.resolve(cwd, filePath);
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}
