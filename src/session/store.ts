import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "../config/loader.js";
import type {
  FileSnapshot,
  Message,
  SessionNode,
  SessionSummary,
  TodoItem,
  TokenUsage,
} from "../types.js";

function projectHash(cwd: string): string {
  const hash = crypto.createHash("sha256").update(path.resolve(cwd)).digest("hex").slice(0, 12);
  const slug = path
    .basename(path.resolve(cwd))
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 24);
  return `${slug}-${hash}`;
}

export function generateId(prefix = "n"): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

export function generateSessionUuid(): string {
  return crypto.randomUUID();
}

export class SessionStore {
  readonly id: string;
  readonly cwd: string;
  readonly filePath: string;
  private nodes = new Map<string, SessionNode>();
  private orderedIds: string[] = [];
  private headId: string | null = null;
  private undoStack: FileSnapshot[][] = [];
  private redoStack: FileSnapshot[][] = [];
  private todos: TodoItem[] = [];
  private totalUsage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };
  private title = "New Session";
  private createdAt = Date.now();
  private updatedAt = Date.now();

  constructor(cwd: string, sessionId?: string, customDir?: string) {
    this.cwd = path.resolve(cwd);
    this.id = sessionId || generateSessionUuid();
    const sessionsDir =
      customDir || path.join(getDataDir(), "sessions", projectHash(this.cwd));
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    this.filePath = path.join(sessionsDir, `${this.id}.jsonl`);

    if (fs.existsSync(this.filePath)) {
      this.loadFromDisk();
    } else {
      this.appendNode({
        id: generateId("meta"),
        parentId: null,
        timestamp: this.createdAt,
        type: "metadata",
        metadata: {
          sessionId: this.id,
          cwd: this.cwd,
          title: this.title,
        },
      });
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {
        // ignore on non-POSIX filesystems
      }
    }
  }

  private loadFromDisk(): void {
    const raw = fs.readFileSync(this.filePath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (const line of lines) {
      try {
        const node = JSON.parse(line) as SessionNode;
        this.nodes.set(node.id, node);
        this.orderedIds.push(node.id);
        this.headId = node.id;
        this.updatedAt = Math.max(this.updatedAt, node.timestamp);
        if (node.type === "metadata") {
          this.createdAt = node.timestamp;
          if (typeof node.metadata?.title === "string") {
            this.title = node.metadata.title;
          }
        }
        if (node.type === "message" && node.message?.usage) {
          this.accumulateUsage(node.message.usage);
        }
        if (node.type === "checkpoint" && node.snapshots?.length) {
          this.undoStack.push(node.snapshots);
        }
      } catch {
        // skip corrupted JSONL line
      }
    }
  }

  private appendNode(node: SessionNode): SessionNode {
    this.nodes.set(node.id, node);
    this.orderedIds.push(node.id);
    this.headId = node.id;
    this.updatedAt = node.timestamp;
    fs.appendFileSync(this.filePath, `${JSON.stringify(node)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return node;
  }

  private accumulateUsage(u: TokenUsage): void {
    this.totalUsage.inputTokens += u.inputTokens ?? 0;
    this.totalUsage.outputTokens += u.outputTokens ?? 0;
    this.totalUsage.cacheReadTokens =
      (this.totalUsage.cacheReadTokens ?? 0) + (u.cacheReadTokens ?? 0);
    this.totalUsage.cacheWriteTokens =
      (this.totalUsage.cacheWriteTokens ?? 0) + (u.cacheWriteTokens ?? 0);
    this.totalUsage.costUsd = Number(
      ((this.totalUsage.costUsd ?? 0) + (u.costUsd ?? 0)).toFixed(6)
    );
  }

  addMessage(message: Message): SessionNode {
    if (message.role === "user" && this.title === "New Session") {
      const firstText = message.content.find((p) => p.type === "text")?.text?.trim();
      if (firstText) {
        this.title = firstText.slice(0, 72).replace(/\s+/g, " ");
      }
    }
    if (message.usage) {
      this.accumulateUsage(message.usage);
    }
    return this.appendNode({
      id: message.id || generateId("msg"),
      parentId: this.headId,
      timestamp: message.timestamp || Date.now(),
      type: "message",
      message,
    });
  }

  addCompaction(summary: string): SessionNode {
    return this.appendNode({
      id: generateId("cmp"),
      parentId: this.headId,
      timestamp: Date.now(),
      type: "compaction",
      summary,
      compactedUpToId: this.headId ?? undefined,
    });
  }

  recordCheckpoint(snapshots: FileSnapshot[]): SessionNode | null {
    if (snapshots.length === 0) return null;
    // Deduplicate by file path, keeping the earliest snapshot in this turn
    const byPath = new Map<string, FileSnapshot>();
    for (const snap of snapshots) {
      if (!byPath.has(snap.path)) byPath.set(snap.path, snap);
    }
    const deduped = Array.from(byPath.values());
    this.undoStack.push(deduped);
    this.redoStack = [];
    return this.appendNode({
      id: generateId("chk"),
      parentId: this.headId,
      timestamp: Date.now(),
      type: "checkpoint",
      snapshots: deduped,
    });
  }

  /**
   * Reverts file changes from the most recent turn checkpoint.
   */
  undo(): { restored: string[]; deleted: string[] } | null {
    const snapshots = this.undoStack.pop();
    if (!snapshots || snapshots.length === 0) return null;

    const redoSnaps: FileSnapshot[] = [];
    const restored: string[] = [];
    const deleted: string[] = [];

    for (const snap of snapshots) {
      const currentlyExists = fs.existsSync(snap.path);
      const currentContent = currentlyExists ? fs.readFileSync(snap.path, "utf8") : null;
      redoSnaps.push({
        path: snap.path,
        existed: currentlyExists,
        content: currentContent,
      });

      if (snap.existed && snap.content !== null) {
        fs.mkdirSync(path.dirname(snap.path), { recursive: true });
        fs.writeFileSync(snap.path, snap.content, "utf8");
        restored.push(snap.path);
      } else if (!snap.existed && currentlyExists) {
        fs.unlinkSync(snap.path);
        deleted.push(snap.path);
      }
    }

    this.redoStack.push(redoSnaps);
    return { restored, deleted };
  }

  redo(): { restored: string[]; deleted: string[] } | null {
    const snapshots = this.redoStack.pop();
    if (!snapshots || snapshots.length === 0) return null;

    const undoSnaps: FileSnapshot[] = [];
    const restored: string[] = [];
    const deleted: string[] = [];

    for (const snap of snapshots) {
      const currentlyExists = fs.existsSync(snap.path);
      const currentContent = currentlyExists ? fs.readFileSync(snap.path, "utf8") : null;
      undoSnaps.push({
        path: snap.path,
        existed: currentlyExists,
        content: currentContent,
      });

      if (snap.existed && snap.content !== null) {
        fs.mkdirSync(path.dirname(snap.path), { recursive: true });
        fs.writeFileSync(snap.path, snap.content, "utf8");
        restored.push(snap.path);
      } else if (!snap.existed && currentlyExists) {
        fs.unlinkSync(snap.path);
        deleted.push(snap.path);
      }
    }

    this.undoStack.push(undoSnaps);
    return { restored, deleted };
  }

  /**
   * Creates a named branch point at the current head (or a specified parent node).
   */
  fork(label?: string, fromNodeId?: string): SessionNode {
    const parentId = fromNodeId ?? this.headId;
    if (fromNodeId && !this.nodes.has(fromNodeId)) {
      throw new Error(`Node "${fromNodeId}" not found in session tree`);
    }
    const branchLabel = label || `branch-${new Date().toISOString().slice(11, 19)}`;
    return this.appendNode({
      id: generateId("br"),
      parentId,
      timestamp: Date.now(),
      type: "branch_label",
      label: branchLabel,
    });
  }

  checkout(nodeId: string): boolean {
    if (!this.nodes.has(nodeId)) return false;
    this.headId = nodeId;
    return true;
  }

  getHeadId(): string | null {
    return this.headId;
  }

  /**
   * Walks from headId back to root to get the linear chain of nodes on the active branch.
   */
  getActivePath(): SessionNode[] {
    const chain: SessionNode[] = [];
    let cursor = this.headId;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const node = this.nodes.get(cursor);
      if (!node) break;
      chain.push(node);
      cursor = node.parentId;
    }
    return chain.reverse();
  }

  /**
   * Builds the effective message list for LLM calls, respecting the latest compaction boundary.
   */
  getContextMessages(): Message[] {
    const pathNodes = this.getActivePath();
    let lastCompactionIdx = -1;
    for (let i = pathNodes.length - 1; i >= 0; i--) {
      if (pathNodes[i].type === "compaction") {
        lastCompactionIdx = i;
        break;
      }
    }

    const messages: Message[] = [];
    if (lastCompactionIdx !== -1) {
      const compNode = pathNodes[lastCompactionIdx];
      messages.push({
        id: compNode.id,
        role: "user",
        content: [
          {
            type: "text",
            text: `[Earlier conversation compacted]\n\n${compNode.summary ?? ""}`,
          },
        ],
        timestamp: compNode.timestamp,
      });
    }

    const startIdx = lastCompactionIdx === -1 ? 0 : lastCompactionIdx + 1;
    for (let i = startIdx; i < pathNodes.length; i++) {
      const node = pathNodes[i];
      if (node.type === "message" && node.message) {
        messages.push(node.message);
      }
    }
    return messages;
  }

  /**
   * Returns all displayable messages on the active branch (including pre-compaction for UI history).
   */
  getAllActiveMessages(): Message[] {
    return this.getActivePath()
      .filter((n) => n.type === "message" && n.message)
      .map((n) => n.message!);
  }

  /**
   * Returns true if the active branch contains at least one compaction boundary.
   */
  hasCompaction(): boolean {
    return this.getActivePath().some((n) => n.type === "compaction");
  }

  /**
   * Extracts searchable text documents from all pre-compaction messages on the active branch
   * for BM25 post-compaction `session_recall`.
   */
  getPreCompactionDocs(): Array<{ id: string; text: string }> {
    const pathNodes = this.getActivePath();
    let lastCompIdx = -1;
    for (let i = pathNodes.length - 1; i >= 0; i--) {
      if (pathNodes[i].type === "compaction") {
        lastCompIdx = i;
        break;
      }
    }
    const targetNodes = lastCompIdx === -1 ? pathNodes : pathNodes.slice(0, lastCompIdx);
    const docs: Array<{ id: string; text: string }> = [];

    for (const node of targetNodes) {
      if (node.type !== "message" || !node.message) continue;
      const msg = node.message;
      const parts = msg.content
        .map((p) => {
          if (p.type === "text") return p.text;
          if (p.type === "tool_use") return `[call ${p.name}] ${JSON.stringify(p.input)}`;
          if (p.type === "tool_result") return `[result ${p.toolName}] ${p.content}`;
          return "";
        })
        .filter(Boolean)
        .join("\n");
      if (parts.trim()) {
        docs.push({
          id: `${node.id} (${msg.role})`,
          text: parts,
        });
      }
    }
    return docs;
  }

  /**
   * Lists all branch leaves and labeled branch nodes for `/tree`.
   */
  getBranches(): Array<{
    nodeId: string;
    label: string;
    timestamp: number;
    isHead: boolean;
    preview: string;
  }> {
    const parentSet = new Set<string>();
    for (const node of this.nodes.values()) {
      if (node.parentId) parentSet.add(node.parentId);
    }

    const branches: Array<{
      nodeId: string;
      label: string;
      timestamp: number;
      isHead: boolean;
      preview: string;
    }> = [];

    for (const id of this.orderedIds) {
      const node = this.nodes.get(id)!;
      const isLeaf = !parentSet.has(id);
      if (node.type === "branch_label" || isLeaf) {
        let preview = node.label ?? "";
        if (!preview && node.type === "message" && node.message) {
          preview =
            node.message.content
              .find((p) => p.type === "text")
              ?.text.slice(0, 60)
              .replace(/\s+/g, " ") || node.message.role;
        }
        branches.push({
          nodeId: node.id,
          label: node.label || (isLeaf ? "leaf" : node.type),
          timestamp: node.timestamp,
          isHead: node.id === this.headId,
          preview,
        });
      }
    }
    return branches;
  }

  getTodos(): TodoItem[] {
    return this.todos;
  }

  setTodos(todos: TodoItem[]): void {
    this.todos = todos;
  }

  getTotalUsage(): TokenUsage {
    return { ...this.totalUsage };
  }

  estimateContextTokens(): number {
    const msgs = this.getContextMessages();
    let chars = 0;
    for (const m of msgs) {
      for (const p of m.content) {
        if (p.type === "text") chars += p.text.length;
        else if (p.type === "thinking") chars += p.thinking.length;
        else if (p.type === "tool_use") chars += JSON.stringify(p.input).length + p.name.length;
        else if (p.type === "tool_result") chars += p.content.length;
      }
    }
    return Math.ceil(chars / 4);
  }

  getSummary(): SessionSummary {
    return {
      id: this.id,
      title: this.title,
      cwd: this.cwd,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      messageCount: this.getAllActiveMessages().length,
      headId: this.headId,
      filePath: this.filePath,
    };
  }

  static listSessions(cwd: string, customDir?: string): SessionSummary[] {
    const dir = customDir || path.join(getDataDir(), "sessions", projectHash(cwd));
    if (!fs.existsSync(dir)) return [];
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => path.join(dir, f));

    const summaries: SessionSummary[] = [];
    for (const file of files) {
      try {
        const raw = fs.readFileSync(file, "utf8");
        const lines = raw.split(/\r?\n/).filter(Boolean);
        let id = path.basename(file, ".jsonl");
        let title = "Session";
        let createdAt = fs.statSync(file).birthtimeMs;
        let updatedAt = fs.statSync(file).mtimeMs;
        let messageCount = 0;
        let headId: string | null = null;

        for (const line of lines) {
          const node = JSON.parse(line) as SessionNode;
          headId = node.id;
          updatedAt = Math.max(updatedAt, node.timestamp);
          if (node.type === "metadata") {
            if (typeof node.metadata?.sessionId === "string") id = node.metadata.sessionId;
            if (typeof node.metadata?.title === "string") title = node.metadata.title;
            createdAt = node.timestamp;
          } else if (node.type === "message" && node.message) {
            messageCount++;
            if (title === "New Session" || title === "Session") {
              const t = node.message.content.find((p) => p.type === "text")?.text?.trim();
              if (t && node.message.role === "user") {
                title = t.slice(0, 72).replace(/\s+/g, " ");
              }
            }
          }
        }
        summaries.push({
          id,
          title,
          cwd,
          createdAt,
          updatedAt,
          messageCount,
          headId,
          filePath: file,
        });
      } catch {
        // skip unreadable session
      }
    }

    return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  static deleteSession(cwd: string, sessionId: string, customDir?: string): boolean {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) {
      throw new Error(`Invalid session ID "${sessionId}"`);
    }
    const dir = customDir || path.join(getDataDir(), "sessions", projectHash(path.resolve(cwd)));
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    if (!fs.existsSync(filePath)) return false;
    fs.unlinkSync(filePath);
    return true;
  }
}
