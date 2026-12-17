import { minimatch } from "minimatch";
import {
  hasShellMetacharacters,
  isPathInsideWorkspace,
  isSensitiveHostPath,
} from "../security/paths.js";
import type {
  AgentProfile,
  PermissionAction,
  PermissionDecision,
  PermissionRequest,
  PermissionRule,
} from "../types.js";

export type PermissionPrompter = (
  request: PermissionRequest
) => Promise<PermissionDecision>;

function normalizeToolPattern(tool: string): string {
  if (tool.startsWith("mcp__")) {
    const rest = tool.slice(5);
    const sep = rest.indexOf("__");
    if (sep !== -1) {
      return `mcp:${rest.slice(0, sep)}:${rest.slice(sep + 2)}`;
    }
  }
  return tool;
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexStr = "^" + escaped.replace(/\*/g, ".*").replace(/\?/g, ".") + "$";
  return new RegExp(regexStr);
}

function matchesGlob(value: string, pattern: string, pathMode = false): boolean {
  if (pattern === "*") return true;
  if (value === pattern) return true;
  if (pathMode) {
    return minimatch(value, pattern, { nocase: false, dot: true, matchBase: false });
  }
  return wildcardToRegex(pattern).test(value);
}

const FILE_PATH_TOOLS = new Set(["read", "write", "edit", "hash_edit", "ls", "glob", "grep"]);

function matchesRule(
  toolName: string,
  target: string,
  rule: PermissionRule
): boolean {
  const normalizedTool = normalizeToolPattern(toolName);
  const normalizedRuleTool = normalizeToolPattern(rule.tool);

  const toolMatch =
    matchesGlob(toolName, rule.tool, false) ||
    matchesGlob(normalizedTool, normalizedRuleTool, false);

  if (!toolMatch) return false;
  if (!rule.pattern) return true;

  // SECURITY: Never let a bash command-prefix allow rule (e.g. `git status*`, `ls*`)
  // match a command containing shell chaining, subshells, or redirections!
  if (
    toolName === "bash" &&
    rule.action === "allow" &&
    hasShellMetacharacters(target)
  ) {
    return false;
  }

  return matchesGlob(target, rule.pattern, FILE_PATH_TOOLS.has(toolName));
}

export class PermissionEngine {
  private sessionRules: PermissionRule[] = [];
  private persistAllowHandler?: (rule: PermissionRule) => void;
  private yolo: boolean;
  private cwd?: string;

  constructor(
    private configRules: PermissionRule[],
    yolo = false,
    cwd?: string
  ) {
    this.yolo = yolo;
    this.cwd = cwd;
  }

  setCwd(cwd: string): void {
    this.cwd = cwd;
  }

  setYolo(enabled: boolean): void {
    this.yolo = enabled;
  }

  isYolo(): boolean {
    return this.yolo;
  }

  updateConfigRules(rules: PermissionRule[]): void {
    this.configRules = rules;
  }

  addSessionRule(rule: PermissionRule): void {
    this.sessionRules.unshift(rule);
  }

  clearSessionRules(): void {
    this.sessionRules = [];
  }

  getSessionRules(): PermissionRule[] {
    return [...this.sessionRules];
  }

  setPersistAllowHandler(handler: (rule: PermissionRule) => void): void {
    this.persistAllowHandler = handler;
  }

  /**
   * Evaluates static + agent + session rules + path confinement + shell metacharacter guards.
   */
  evaluate(
    toolName: string,
    target: string,
    agent?: AgentProfile
  ): { action: PermissionAction; matchedRule?: PermissionRule } {
    // 0. Hard-deny sensitive host credential/config paths for file tools (even in YOLO mode!)
    if (FILE_PATH_TOOLS.has(toolName) && target && target !== "." && toolName !== "glob" && toolName !== "grep") {
      const sensitiveReason = isSensitiveHostPath(target, this.cwd);
      if (sensitiveReason) {
        return {
          action: "deny",
          matchedRule: { tool: toolName, pattern: target, action: "deny", reason: sensitiveReason },
        };
      }
    }

    // 1. Agent-level rules evaluated top-to-bottom (first match wins, BEFORE YOLO/config!)
    //    So PLAN's specific safe read-only allows (`git status*`) work (when free of shell metacharacters),
    //    while chained commands and mutating tools hit PLAN's deny rules even under YOLO!
    for (const rule of agent?.permissions ?? []) {
      if (matchesRule(toolName, target, rule)) {
        // Still block global hard-denies (e.g. rm -rf /) even if an agent rule matched allow
        if (rule.action === "allow") {
          const hardDeny = this.configRules.find(
            (r) => r.action === "deny" && matchesRule(toolName, target, r)
          );
          if (hardDeny) return { action: "deny", matchedRule: hardDeny };
        }
        return { action: rule.action, matchedRule: rule };
      }
    }

    // 2. Global/project explicit hard denies
    for (const rule of this.configRules) {
      if (rule.action === "deny" && matchesRule(toolName, target, rule)) {
        return { action: "deny", matchedRule: rule };
      }
    }

    // 3. Session-scoped rules (explicit user approvals during this session)
    for (const rule of this.sessionRules) {
      if (matchesRule(toolName, target, rule)) {
        return { action: rule.action, matchedRule: rule };
      }
    }

    // 4. Workspace confinement: accessing files outside cwd requires explicit approval (`ask`)
    if (
      this.cwd &&
      FILE_PATH_TOOLS.has(toolName) &&
      target &&
      toolName !== "glob" &&
      toolName !== "grep" &&
      !isPathInsideWorkspace(this.cwd, target)
    ) {
      if (!this.yolo) {
        return {
          action: "ask",
          matchedRule: {
            tool: toolName,
            pattern: target,
            action: "ask",
            reason: `Target "${target}" is outside workspace "${this.cwd}"`,
          },
        };
      }
    }

    // 5. YOLO mode auto-allows everything not explicitly denied above
    if (this.yolo) {
      return { action: "allow" };
    }

    // 6. Config rules (project -> global -> defaults)
    for (const rule of this.configRules) {
      if (matchesRule(toolName, target, rule)) {
        return { action: rule.action, matchedRule: rule };
      }
    }

    return { action: "ask" };
  }

  /**
   * Full permission check including optional interactive user approval.
   */
  async check(
    request: PermissionRequest,
    agent: AgentProfile | undefined,
    prompter?: PermissionPrompter,
    autoApproveHint = false
  ): Promise<PermissionDecision> {
    const evalResult = this.evaluate(request.tool, request.target, agent);

    if (evalResult.action === "deny") {
      return {
        allowed: false,
        feedback:
          evalResult.matchedRule?.reason ??
          `Denied by permission rule (${evalResult.matchedRule?.tool ?? request.tool})`,
      };
    }

    if (evalResult.action === "allow" || autoApproveHint) {
      return { allowed: true, scope: "once" };
    }

    if (!prompter) {
      return {
        allowed: false,
        feedback:
          "Permission required (running non-interactively; re-run with --yolo or add an allow rule in anvil.json)",
      };
    }

    const decision = await prompter({
      ...request,
      matchedRule: evalResult.matchedRule,
    });

    if (decision.allowed) {
      if (decision.scope === "session") {
        this.addSessionRule({ tool: request.tool, action: "allow" });
      } else if (decision.scope === "always") {
        const rule: PermissionRule = decision.pattern
          ? { tool: request.tool, pattern: decision.pattern, action: "allow" }
          : { tool: request.tool, action: "allow" };
        this.addSessionRule(rule);
        this.configRules = [rule, ...this.configRules];
        this.persistAllowHandler?.(rule);
      } else if (decision.scope === "pattern") {
        this.addSessionRule({
          tool: request.tool,
          pattern: decision.pattern || request.target,
          action: "allow",
        });
      }
    }

    return decision;
  }
}
