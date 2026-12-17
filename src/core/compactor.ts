import type { ModelRouter } from "../providers/router.js";
import { generateId, type SessionStore } from "../session/store.js";

/**
 * Compacts the active conversation branch using the configured compaction/smol model
 * into a crisp summary node, falling back to deterministic summarization if offline.
 */
export async function compactConversation(params: {
  session: SessionStore;
  router: ModelRouter;
  compactModel: string;
  focus?: string;
}): Promise<string> {
  const { session, router, compactModel, focus } = params;
  const messages = session.getContextMessages();
  if (messages.length < 3) {
    return "Not enough conversation history to compact.";
  }

  const transcript = messages
    .map((m) => {
      const body = m.content
        .map((p) => {
          if (p.type === "text") return p.text;
          if (p.type === "tool_use") {
            return `[Tool call: ${p.name}(${JSON.stringify(p.input).slice(0, 200)})]`;
          }
          if (p.type === "tool_result") {
            return `[Tool result (${p.toolName}): ${p.content.slice(0, 400)}]`;
          }
          return "";
        })
        .filter(Boolean)
        .join("\n");
      return `${m.role.toUpperCase()}: ${body}`;
    })
    .join("\n\n")
    .slice(0, 60_000);

  const compactPrompt = `Summarize this coding session concisely so work can continue seamlessly.
Include:
1. User's goals & constraints
2. Key files read, created, or modified
3. Important decisions, findings, and errors resolved
4. Pending next steps
${focus ? `\nExtra focus: ${focus}` : ""}

Conversation:
${transcript}`;

  let summary = "";
  try {
    for await (const ev of router.streamWithFallback(compactModel, {
      systemPrompt: "You are a precise technical summarizer.",
      messages: [
        {
          id: generateId("cmp_req"),
          role: "user",
          content: [{ type: "text", text: compactPrompt }],
          timestamp: Date.now(),
        },
      ],
      tools: [],
      maxTokens: 2048,
    })) {
      if (ev.type === "text_delta") summary += ev.text;
    }
  } catch {
    const lastUserText =
      messages
        .filter((m) => m.role === "user")
        .slice(-1)[0]
        ?.content.find((p) => p.type === "text")?.text ?? "";
    summary = `Compacted ${messages.length} messages. Last user request: ${lastUserText}`;
  }

  if (!summary.trim()) {
    summary = `Compacted ${messages.length} earlier messages.`;
  }

  session.addCompaction(summary.trim());
  return summary.trim();
}
