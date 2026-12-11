import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Resolves symlinks for existing paths, or resolves the nearest existing ancestor
 * directory for paths that do not yet exist (preventing symlink escape attacks).
 */
export function canonicalizePath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Walk up until we find an existing ancestor
    const tail: string[] = [];
    let cursor = abs;
    while (true) {
      const parent = path.dirname(cursor);
      tail.unshift(path.basename(cursor));
      if (parent === cursor) return abs;
      try {
        const realParent = fs.realpathSync(parent);
        return path.join(realParent, ...tail);
      } catch {
        cursor = parent;
      }
    }
  }
}

export function isPathInsideWorkspace(cwd: string, targetPath: string): boolean {
  const realRoot = canonicalizePath(cwd);
  const realTarget = canonicalizePath(
    path.isAbsolute(targetPath) ? targetPath : path.resolve(cwd, targetPath)
  );
  const rel = path.relative(realRoot, realTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Identifies high-sensitivity host credential/config paths that should never be
 * silently accessed by default tool allow rules.
 */
export function isSensitiveHostPath(targetPath: string, cwd?: string): string | null {
  const resolved = canonicalizePath(
    cwd && !path.isAbsolute(targetPath) ? path.resolve(cwd, targetPath) : targetPath
  );
  const home = canonicalizePath(os.homedir());

  const sensitiveHomePrefixes = [
    path.join(home, ".ssh"),
    path.join(home, ".aws"),
    path.join(home, ".gnupg"),
    path.join(home, ".kube"),
    path.join(home, ".docker", "config.json"),
    path.join(home, ".netrc"),
    path.join(home, ".npmrc"),
    path.join(home, ".pypirc"),
    path.join(home, ".git-credentials"),
    path.join(home, ".config", "gh"),
    path.join(home, ".config", "gcloud"),
    path.join(home, ".config", "anvil", "extensions"),
    path.join(home, ".config", "anvil", "anvil.json"),
    path.join(home, ".config", "anvil", "anvil.jsonc"),
    path.join(home, ".config", "anvil", "trusted-workspaces.json"),
  ];

  for (const prefix of sensitiveHomePrefixes) {
    const rel = path.relative(prefix, resolved);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return `Access to sensitive host path (${prefix}) is restricted`;
    }
  }

  const systemSensitive = ["/etc/shadow", "/etc/gshadow", "/etc/sudoers"];
  for (const sys of systemSensitive) {
    if (resolved === sys || resolved.startsWith(`${sys}/`)) {
      return `Access to sensitive system file (${sys}) is restricted`;
    }
  }

  return null;
}

/**
 * Detects shell chaining, subshells, command substitution, and redirections that
 * could bypass a benign command-prefix allowlist (e.g. `git status && ...`).
 */
export function hasShellMetacharacters(command: string): boolean {
  // Reject newlines, chaining (; && || |), subshells ($(...) or backticks), redirections (> <)
  if (/[\r\n]/.test(command)) return true;
  if (/(?:&&|\|\||[;|`<>])/.test(command)) return true;
  if (/\$\(|\$\{/.test(command)) return true;
  return false;
}
