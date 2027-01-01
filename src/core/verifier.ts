import type { ModelRouter } from "../providers/router.js";

export interface TurnToolObservation {
  tool: string;
  target: string;
  output: string;
  isError?: boolean;
}

export interface VerificationResult {
  verified: boolean;
  corrected: boolean;
  issue?: string;
  correctedResponse?: string;
  latencyMs: number;
}

export type ParsedVerifierVerdict =
  | { verdict: "ok" }
  | { verdict: "fix"; issue: string; correctedResponse: string };

const MAX_OBSERVATION_CHARS = 2_400;
const MAX_TOTAL_OBSERVATIONS_CHARS = 14_000;
const MAX_DRAFT_CHARS = 12_000;

const VERIFIER_SYSTEM_PROMPT = `You are a strict, fast factual and logical auditor for an AI assistant.
You will receive:
1. The user's original request
2. Raw tool observations collected during the turn
3. The assistant's drafted final response

Your ONLY job is to verify that every concrete claim in the drafted response strictly agrees with the raw tool observations:
- Numeric comparisons and polarity (>, <, warmer vs cooler, higher vs lower, faster vs slower, earlier vs later, more vs fewer)
- Arithmetic, deltas, counts, percentages, dates, and units (°F vs °C, ms vs s, KB vs MB, etc.)
- Direct factual claims about tool outcomes (test pass/fail, exit codes, file contents, search results)
- Alignment with what the user actually asked

Do NOT rewrite for style, wording, or formatting preferences. Only intervene when there is an actual factual, numeric, directional, or logical contradiction.

Respond with STRICT JSON ONLY (no markdown prose outside JSON):
- If accurate and consistent:
  {"verdict":"ok"}
- If there is a real contradiction or error:
  {"verdict":"fix","issue":"<concise 1-sentence summary of the error caught>","correctedResponse":"<the complete corrected response ready to show the user>"}`;

/**
 * Parses the verifier model's raw JSON response, tolerating optional markdown code fences.
 * Fails open to `{ verdict: "ok" }` on malformed output so a valid draft is never clobbered.
 */
export function parseVerifierResponse(raw: string): ParsedVerifierVerdict {
  const trimmed = raw.trim();
  if (!trimmed) return { verdict: "ok" };

  // Strip optional ```json ... ``` wrapper
  let candidate = trimmed;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    candidate = fenced[1].trim();
  }

  // Extract outermost JSON object if surrounded by stray text
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace <= firstBrace) {
    return { verdict: "ok" };
  }
  const jsonSlice = candidate.slice(firstBrace, lastBrace + 1);

  try {
    const parsed = JSON.parse(jsonSlice) as {
      verdict?: unknown;
      issue?: unknown;
      correctedResponse?: unknown;
    };
    if (
      parsed.verdict === "fix" &&
      typeof parsed.correctedResponse === "string" &&
      parsed.correctedResponse.trim().length > 0
    ) {
      return {
        verdict: "fix",
        issue:
          typeof parsed.issue === "string" && parsed.issue.trim()
            ? parsed.issue.trim()
            : "Detected contradiction between tool output and drafted response",
        correctedResponse: parsed.correctedResponse.trim(),
      };
    }
  } catch {
    return { verdict: "ok" };
  }

  return { verdict: "ok" };
}

export function buildVerifierUserMessage(
  userPrompt: string,
  toolObservations: TurnToolObservation[],
  draftResponse: string
): string {
  let obsBudget = MAX_TOTAL_OBSERVATIONS_CHARS;
  const obsBlocks: string[] = [];

  for (let i = 0; i < toolObservations.length && obsBudget > 200; i++) {
    const obs = toolObservations[i];
    const limit = Math.min(MAX_OBSERVATION_CHARS, obsBudget);
    const body =
      obs.output.length > limit ? `${obs.output.slice(0, limit)}\n...(truncated)` : obs.output;
    obsBudget -= body.length;
    obsBlocks.push(
      `[Tool #${i + 1}: ${obs.tool}${obs.target ? ` (${obs.target})` : ""}${obs.isError ? " ERROR" : ""}]\n${body}`
    );
  }

  const clippedDraft =
    draftResponse.length > MAX_DRAFT_CHARS
      ? `${draftResponse.slice(0, MAX_DRAFT_CHARS)}\n...(truncated)`
      : draftResponse;

  return [
    `<user_request>\n${userPrompt.trim()}\n</user_request>`,
    `<tool_observations>\n${obsBlocks.join("\n\n")}\n</tool_observations>`,
    `<draft_response>\n${clippedDraft}\n</draft_response>`,
    "Audit <draft_response> strictly against <tool_observations> and respond with strict JSON only.",
  ].join("\n\n");
}

/**
 * Runs an independent, low-temperature Generate -> Audit verification pass on tool-backed
 * responses to catch numeric inversions (e.g. 39°F > 44°F), unit errors, and factual slips
 * before finalizing the turn.
 */
export async function verifyToolBackedResponse(params: {
  userPrompt: string;
  toolObservations: TurnToolObservation[];
  draftResponse: string;
  modelSpec: string;
  router: ModelRouter;
  signal?: AbortSignal;
}): Promise<VerificationResult> {
  const started = Date.now();
  if (
    params.toolObservations.length === 0 ||
    !params.draftResponse.trim() ||
    params.signal?.aborted
  ) {
    return { verified: false, corrected: false, latencyMs: 0 };
  }

  const auditMessage = buildVerifierUserMessage(
    params.userPrompt,
    params.toolObservations,
    params.draftResponse
  );

  let rawOutput = "";
  try {
    for await (const ev of params.router.streamWithFallback(
      params.modelSpec,
      {
        systemPrompt: VERIFIER_SYSTEM_PROMPT,
        messages: [
          {
            id: `verify_${Date.now()}`,
            role: "user",
            content: [{ type: "text", text: auditMessage }],
            timestamp: Date.now(),
          },
        ],
        tools: [],
        temperature: 0,
        maxTokens: 2048,
        effort: "low",
        signal: params.signal,
      }
    )) {
      if (params.signal?.aborted) {
        return { verified: false, corrected: false, latencyMs: Date.now() - started };
      }
      if (ev.type === "text_delta") {
        rawOutput += ev.text;
      } else if (ev.type === "error") {
        return { verified: false, corrected: false, latencyMs: Date.now() - started };
      }
    }
  } catch {
    return { verified: false, corrected: false, latencyMs: Date.now() - started };
  }

  const parsed = parseVerifierResponse(rawOutput);
  const latencyMs = Date.now() - started;

  if (parsed.verdict === "fix") {
    return {
      verified: true,
      corrected: true,
      issue: parsed.issue,
      correctedResponse: parsed.correctedResponse,
      latencyMs,
    };
  }

  return {
    verified: true,
    corrected: false,
    latencyMs,
  };
}
