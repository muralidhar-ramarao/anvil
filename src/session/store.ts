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
  private originalModel?: string;
  private stickyModel?: string;
  private stickyAgent?: string;
  private parentSessionId?: string;
  private isSubagent = false;
  private persistedToDisk = false;

  constructor(
    cwd: string,
    sessionId?: string,
    customDir?: string,
    initialMeta?: {
      model?: string;
      agent?: string;
      parentSessionId?: string;
      title?: string;
      isSubagent?: boolean;
      /** When true, keeps the empty session in memory until the first message is added. */
      lazy?: boolean;
    }
  ) {
    this.cwd = path.resolve(cwd);
    this.id = sessionId || generateSessionUuid();
    const sessionsDir =
      customDir || path.join(getDataDir(), "sessions", projectHash(this.cwd));
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    this.filePath = path.join(sessionsDir, `${this.id}.jsonl`);

    if (fs.existsSync(this.filePath)) {
      this.persistedToDisk = true;
      this.loadFromDisk();
    } else {
      this.originalModel = initialMeta?.model;
      this.stickyModel = initialMeta?.model;
      this.stickyAgent = initialMeta?.agent;
      this.parentSessionId = initialMeta?.parentSessionId;
      this.isSubagent = Boolean(initialMeta?.isSubagent || initialMeta?.parentSessionId);
      if (initialMeta?.title && initialMeta.title.trim()) {
        this.title = initialMeta.title.trim().slice(0, 72);
      }
      const shouldDeferDisk = Boolean(initialMeta?.lazy && !this.isSubagent);
      this.persistedToDisk = !shouldDeferDisk;
      this.appendNode({
        id: generateId("meta"),
        parentId: null,
        timestamp: this.createdAt,
        type: "metadata",
        metadata: {
          sessionId: this.id,
          cwd: this.cwd,
          title: this.title,
          ...(this.stickyModel ? { model: this.stickyModel, originalModel: this.originalModel } : {}),
          ...(this.stickyAgent ? { agent: this.stickyAgent } : {}),
          ...(this.parentSessionId ? { parentSessionId: this.parentSessionId } : {}),
          ...(this.isSubagent ? { isSubagent: true } : {}),
        },
      });
      if (this.persistedToDisk) {
        try {
          fs.chmodSync(this.filePath, 0o600);
        } catch {
          // ignore on non-POSIX filesystems
        }
      }
    }
  }

  private loadFromDisk(): void {
    const raw = fs.readFileSync(this.filePath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    let inferredAssistantModel: string | undefined;
    let firstAssistantModel: string | undefined;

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
          if (typeof node.metadata?.originalModel === "string") {
            this.originalModel = node.metadata.originalModel;
          }
          if (typeof node.metadata?.model === "string") {
            this.stickyModel = node.metadata.model;
            if (!this.originalModel) this.originalModel = node.metadata.model;
          }
          if (typeof node.metadata?.agent === "string") {
            this.stickyAgent = node.metadata.agent;
          }
          if (typeof node.metadata?.parentSessionId === "string") {
            this.parentSessionId = node.metadata.parentSessionId;
          }
          if (typeof node.metadata?.isSubagent === "boolean") {
            this.isSubagent = node.metadata.isSubagent;
          } else if (this.parentSessionId) {
            this.isSubagent = true;
          }
        }
        if (node.type === "model_change" && typeof node.model === "string" && node.model.trim()) {
          this.stickyModel = node.model;
          if (!this.originalModel) {
            this.originalModel = node.previousModel || node.model;
          }
        }
        if (node.type === "message" && node.message) {
          if (node.message.usage) {
            this.accumulateUsage(node.message.usage);
          }
          if (node.message.role === "assistant" && node.message.model) {
            const spec =
              node.message.provider && !node.message.model.includes("/")
                ? `${node.message.provider}/${node.message.model}`
                : node.message.model;
            if (!firstAssistantModel) firstAssistantModel = spec;
            inferredAssistantModel = spec;
          }
        }
        if (node.type === "checkpoint" && node.snapshots?.length) {
          this.undoStack.push(node.snapshots);
        }
      } catch {
        // skip corrupted JSONL line
      }
    }

    if (!this.stickyModel && inferredAssistantModel) {
      this.stickyModel = inferredAssistantModel;
    }
    if (!this.originalModel && (firstAssistantModel || this.stickyModel)) {
      this.originalModel = firstAssistantModel || this.stickyModel;
    }
  }

  private appendNode(node: SessionNode): SessionNode {
    this.nodes.set(node.id, node);
    this.orderedIds.push(node.id);
    this.headId = node.id;
    this.updatedAt = node.timestamp;
    if (this.persistedToDisk) {
      fs.appendFileSync(this.filePath, `${JSON.stringify(node)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    }
    return node;
  }

  private ensurePersisted(): void {
    if (this.persistedToDisk) return;
    // Sync metadata node with latest title/model/agent before first flush
    for (const id of this.orderedIds) {
      const node = this.nodes.get(id);
      if (node?.type === "metadata") {
        node.metadata = {
          ...(node.metadata ?? {}),
          sessionId: this.id,
          cwd: this.cwd,
          title: this.title,
          ...(this.stickyModel ? { model: this.stickyModel, originalModel: this.originalModel } : {}),
          ...(this.stickyAgent ? { agent: this.stickyAgent } : {}),
          ...(this.parentSessionId ? { parentSessionId: this.parentSessionId } : {}),
          ...(this.isSubagent ? { isSubagent: true } : {}),
        };
        break;
      }
    }
    const lines = this.orderedIds
      .map((id) => this.nodes.get(id))
      .filter((n): n is SessionNode => Boolean(n))
      .map((n) => JSON.stringify(n))
      .join("\n");
    fs.writeFileSync(this.filePath, lines ? `${lines}\n` : "", {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // ignore on non-POSIX filesystems
    }
    this.persistedToDisk = true;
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
    if (message.role === "assistant" && message.model) {
      const spec =
        message.provider && !message.model.includes("/")
          ? `${message.provider}/${message.model}`
          : message.model;
      if (!this.originalModel) this.originalModel = spec;
      this.stickyModel = spec;
    }
    if (message.usage) {
      this.accumulateUsage(message.usage);
    }
    const wasPersisted = this.persistedToDisk;
    const node = this.appendNode({
      id: message.id || generateId("msg"),
      parentId: this.headId,
      timestamp: message.timestamp || Date.now(),
      type: "message",
      message,
    });
    if (!wasPersisted) {
      this.ensurePersisted();
    }
    return node;
  }

  recordModelChange(model: string, previousModel?: string): SessionNode | null {
    const trimmed = model.trim();
    if (!trimmed) return null;
    if (this.stickyModel === trimmed) return null;
    const prev = previousModel ?? this.stickyModel;
    if (!this.originalModel) {
      this.originalModel = prev || trimmed;
    }
    this.stickyModel = trimmed;
    return this.appendNode({
      id: generateId("mdl"),
      parentId: this.headId,
      timestamp: Date.now(),
      type: "model_change",
      model: trimmed,
      ...(prev ? { previousModel: prev } : {}),
    });
  }

  getStickyModel(): string | undefined {
    return this.stickyModel;
  }

  getOriginalModel(): string | undefined {
    return this.originalModel;
  }

  /**
   * Clears all messages, checkpoints, and usage in the current session in-place
   * while keeping the same session ID and active model.
   */
  clearInPlace(activeModel?: string, activeAgent?: string): void {
    const now = Date.now();
    this.nodes.clear();
    this.orderedIds = [];
    this.headId = null;
    this.undoStack = [];
    this.redoStack = [];
    this.todos = [];
    this.totalUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    };
    this.title = "New Session";
    this.updatedAt = now;
    if (activeModel) {
      this.stickyModel = activeModel;
      this.originalModel = activeModel;
    }
    if (activeAgent) {
      this.stickyAgent = activeAgent;
    }

    const metaNode: SessionNode = {
      id: generateId("meta"),
      parentId: null,
      timestamp: this.createdAt,
      type: "metadata",
      metadata: {
        sessionId: this.id,
        cwd: this.cwd,
        title: this.title,
        ...(this.stickyModel ? { model: this.stickyModel, originalModel: this.originalModel } : {}),
        ...(this.stickyAgent ? { agent: this.stickyAgent } : {}),
      },
    };
    this.nodes.set(metaNode.id, metaNode);
    this.orderedIds.push(metaNode.id);
    this.headId = metaNode.id;
    if (this.persistedToDisk) {
      fs.writeFileSync(this.filePath, `${JSON.stringify(metaNode)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {
        // ignore on non-POSIX filesystems
      }
    }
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

  /**
   * Rewinds the active conversation branch to a target message node (non-destructively via a persistent
   * `branch_label` pointer so history remains intact in JSONL and survives restarts).
   *
   * - `includeMessage: false` (typical for rewinding to a user prompt): moves head to the node *before*
   *   the target message and returns `restoredPrompt` so the caller can pre-fill the composer.
   * - `includeMessage: true` (typical for rewinding to an assistant reply): keeps everything up through
   *   the target message and drops subsequent turns.
   * - `restoreFiles: true`: reverts file checkpoints recorded after the rewind point in reverse order.
   */
  rewindToMessage(
    messageId: string,
    opts?: { includeMessage?: boolean; restoreFiles?: boolean }
  ): {
    ok: boolean;
    headId: string | null;
    removedMessages: number;
    restoredPrompt?: string;
    restoredFiles: string[];
    deletedFiles: string[];
  } {
    const activePath = this.getActivePath();
    const targetIdx = activePath.findIndex(
      (n) => n.id === messageId || n.message?.id === messageId
    );
    if (targetIdx === -1) {
      return {
        ok: false,
        headId: this.headId,
        removedMessages: 0,
        restoredFiles: [],
        deletedFiles: [],
      };
    }

    const targetNode = activePath[targetIdx];
    const includeMessage = opts?.includeMessage ?? targetNode.message?.role !== "user";
    const keepEndIdx = includeMessage ? targetIdx : targetIdx - 1;
    const newParentId = keepEndIdx >= 0 ? activePath[keepEndIdx].id : null;

    const discardedNodes = activePath.slice(keepEndIdx + 1);
    const removedMessages = discardedNodes.filter((n) => n.type === "message").length;

    let restoredPrompt: string | undefined;
    if (!includeMessage && targetNode.message?.role === "user") {
      const text = targetNode.message.content
        .filter((p) => p.type === "text")
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("\n")
        .trim();
      if (text) restoredPrompt = text;
    }

    const restoredFiles: string[] = [];
    const deletedFiles: string[] = [];
    if (opts?.restoreFiles) {
      const checkpoints = discardedNodes.filter(
        (n) => n.type === "checkpoint" && Array.isArray(n.snapshots) && n.snapshots.length > 0
      );
      for (let i = checkpoints.length - 1; i >= 0; i--) {
        const snaps = checkpoints[i].snapshots ?? [];
        for (const snap of snaps) {
          if (snap.existed && snap.content !== null) {
            fs.mkdirSync(path.dirname(snap.path), { recursive: true });
            fs.writeFileSync(snap.path, snap.content, "utf8");
            if (!restoredFiles.includes(snap.path)) restoredFiles.push(snap.path);
          } else if (!snap.existed && fs.existsSync(snap.path)) {
            fs.unlinkSync(snap.path);
            if (!deletedFiles.includes(snap.path)) deletedFiles.push(snap.path);
          }
        }
      }
    }

    // Persist the rewind as a branch pointer so reloading/restarting opens at the rewound head
    this.appendNode({
      id: generateId("rwd"),
      parentId: newParentId,
      timestamp: Date.now(),
      type: "branch_label",
      label: `rewind:${messageId}`,
    });

    // Rebuild undoStack along the active rewound path
    this.undoStack = this.getActivePath()
      .filter((n) => n.type === "checkpoint" && n.snapshots?.length)
      .map((n) => n.snapshots!);
    this.redoStack = [];

    return {
      ok: true,
      headId: this.headId,
      removedMessages,
      restoredPrompt,
      restoredFiles,
      deletedFiles,
    };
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
      model: this.stickyModel,
      originalModel: this.originalModel,
      agent: this.stickyAgent,
      ...(this.parentSessionId ? { parentSessionId: this.parentSessionId } : {}),
      ...(this.isSubagent ? { isSubagent: true } : {}),
      filePath: this.filePath,
    };
  }

  getParentSessionId(): string | undefined {
    return this.parentSessionId;
  }

  isSubagentSession(): boolean {
    return this.isSubagent;
  }

  static listSessions(cwd: string, customDir?: string): SessionSummary[] {
    const dir = customDir || path.join(getDataDir(), "sessions", projectHash(cwd));
    if (!fs.existsSync(dir)) return [];

    const indexPath = path.join(dir, ".sessions-index.json");
    interface CachedIndexEntry {
      mtimeMs: number;
      size: number;
      summary: SessionSummary;
    }
    let cache: Record<string, CachedIndexEntry> = {};
    try {
      if (fs.existsSync(indexPath)) {
        const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8")) as {
          version?: number;
          entries?: Record<string, CachedIndexEntry>;
        };
        if (parsed.version === 2 && parsed.entries && typeof parsed.entries === "object") {
          cache = parsed.entries;
        }
      }
    } catch {
      cache = {};
    }

    const fileNames = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    const presentSet = new Set(fileNames);
    let cacheDirty = false;
    for (const key of Object.keys(cache)) {
      if (!presentSet.has(key)) {
        delete cache[key];
        cacheDirty = true;
      }
    }

    const summaries: SessionSummary[] = [];
    for (const fileName of fileNames) {
      const file = path.join(dir, fileName);
      try {
        const stat = fs.statSync(file);
        const cached = cache[fileName];
        if (
          cached &&
          cached.mtimeMs === stat.mtimeMs &&
          cached.size === stat.size &&
          cached.summary
        ) {
          summaries.push({ ...cached.summary, cwd, filePath: file });
          continue;
        }

        const raw = fs.readFileSync(file, "utf8");
        const lines = raw.split(/\r?\n/).filter(Boolean);
        let id = path.basename(file, ".jsonl");
        let title = "Session";
        let createdAt = stat.birthtimeMs;
        let updatedAt = stat.mtimeMs;
        let messageCount = 0;
        let headId: string | null = null;
        let stickyModel: string | undefined;
        let originalModel: string | undefined;
        let stickyAgent: string | undefined;
        let parentSessionId: string | undefined;
        let isSubagent = false;
        let firstAssistantModel: string | undefined;
        let lastAssistantModel: string | undefined;

        for (const line of lines) {
          const node = JSON.parse(line) as SessionNode;
          headId = node.id;
          updatedAt = Math.max(updatedAt, node.timestamp);
          if (node.type === "metadata") {
            if (typeof node.metadata?.sessionId === "string") id = node.metadata.sessionId;
            if (typeof node.metadata?.title === "string") title = node.metadata.title;
            if (typeof node.metadata?.originalModel === "string") {
              originalModel = node.metadata.originalModel;
            }
            if (typeof node.metadata?.model === "string") {
              stickyModel = node.metadata.model;
              if (!originalModel) originalModel = node.metadata.model;
            }
            if (typeof node.metadata?.agent === "string") {
              stickyAgent = node.metadata.agent;
            }
            if (typeof node.metadata?.parentSessionId === "string") {
              parentSessionId = node.metadata.parentSessionId;
            }
            if (typeof node.metadata?.isSubagent === "boolean") {
              isSubagent = node.metadata.isSubagent;
            } else if (parentSessionId) {
              isSubagent = true;
            }
            createdAt = node.timestamp;
          } else if (node.type === "model_change" && typeof node.model === "string") {
            stickyModel = node.model;
            if (!originalModel) originalModel = node.previousModel || node.model;
          } else if (node.type === "message" && node.message) {
            messageCount++;
            if (node.message.role === "assistant" && node.message.model) {
              const spec =
                node.message.provider && !node.message.model.includes("/")
                  ? `${node.message.provider}/${node.message.model}`
                  : node.message.model;
              if (!firstAssistantModel) firstAssistantModel = spec;
              lastAssistantModel = spec;
            }
            if (title === "New Session" || title === "Session") {
              const t = node.message.content.find((p) => p.type === "text")?.text?.trim();
              if (t && node.message.role === "user") {
                title = t.slice(0, 72).replace(/\s+/g, " ");
              }
            }
          }
        }
        const effectiveModel = stickyModel ?? lastAssistantModel;
        const effectiveOriginal = originalModel ?? firstAssistantModel ?? effectiveModel;
        const summary: SessionSummary = {
          id,
          title,
          cwd,
          createdAt,
          updatedAt,
          messageCount,
          headId,
          model: effectiveModel,
          originalModel: effectiveOriginal,
          agent: stickyAgent,
          ...(parentSessionId ? { parentSessionId } : {}),
          ...(isSubagent ? { isSubagent: true } : {}),
          filePath: file,
        };
        summaries.push(summary);
        cache[fileName] = { mtimeMs: stat.mtimeMs, size: stat.size, summary };
        cacheDirty = true;
      } catch {
        // skip unreadable session
      }
    }

    if (cacheDirty) {
      try {
        fs.writeFileSync(
          indexPath,
          JSON.stringify({ version: 2, entries: cache }),
          { encoding: "utf8", mode: 0o600 }
        );
      } catch {
        // ignore index cache write failures
      }
    }

    return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  static readSessionMessages(
    cwd: string,
    sessionId: string,
    customDir?: string
  ): {
    sessionId: string;
    title: string;
    agent?: string;
    model?: string;
    parentSessionId?: string;
    isSubagent: boolean;
    messages: Message[];
  } | null {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) {
      throw new Error(`Invalid session ID "${sessionId}"`);
    }
    const dir = customDir || path.join(getDataDir(), "sessions", projectHash(path.resolve(cwd)));
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    if (!fs.existsSync(filePath)) return null;
    const loaded = new SessionStore(cwd, sessionId, customDir);
    return {
      sessionId: loaded.id,
      title: loaded.title,
      agent: loaded.stickyAgent,
      model: loaded.stickyModel,
      parentSessionId: loaded.parentSessionId,
      isSubagent: loaded.isSubagent,
      messages: loaded.getAllActiveMessages(),
    };
  }

  static deleteSession(cwd: string, sessionId: string, customDir?: string): boolean {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) {
      throw new Error(`Invalid session ID "${sessionId}"`);
    }
    const dir = customDir || path.join(getDataDir(), "sessions", projectHash(path.resolve(cwd)));
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    if (!fs.existsSync(filePath)) return false;

    // Also clean up any child subagent sub-sessions belonging to this parent session
    const all = SessionStore.listSessions(cwd, customDir);
    for (const child of all) {
      if (child.parentSessionId === sessionId && child.id !== sessionId) {
        try {
          if (fs.existsSync(child.filePath)) fs.unlinkSync(child.filePath);
        } catch {
          // ignore child cleanup failure
        }
      }
    }

    fs.unlinkSync(filePath);
    return true;
  }
}
