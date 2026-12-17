import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function loadPackageVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, "..", "package.json");
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch {
    // Fallback below if package.json is unavailable
  }
  return "0.5.0";
}

export const APP_VERSION: string = loadPackageVersion();
