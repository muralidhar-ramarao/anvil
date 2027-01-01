import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import { executeSlashCommand } from "../src/core/commands.js";
import { AnvilRuntime } from "../src/core/runtime.js";
import {
  buildVerifierUserMessage,
  parseVerifierResponse,
  verifyToolBackedResponse,
} from "../src/core/verifier.js";
import { ModelRouter } from "../src/providers/router.js";
import type {
  AnvilConfig,
  ModelCallParams,
  ModelProvider,
  ProviderConfig,
  StreamEvent,
} from "../src/types.js";

describe("Post-Tool Generate -> Audit Verifier", () => {
  it("parses strict and fenced JSON verdicts and fails open on malformed output", () => {
    expect(parseVerifierResponse('{"verdict":"ok"}')).toEqual({ verdict: "ok" });
    expect(
      parseVerifierResponse(
        '```json\n{"verdict":"fix","issue":"Seattle (44°F) is warmer than Sammamish (39°F).","correctedResponse":"Seattle is warmer at 44°F compared to Sammamish at 39°F."}\n```'
      )
    ).toEqual({
      verdict: "fix",
      issue: "Seattle (44°F) is warmer than Sammamish (39°F).",
      correctedResponse: "Seattle is warmer at 44°F compared to Sammamish at 39°F.",
    });
    expect(parseVerifierResponse("not valid json")).toEqual({ verdict: "ok" });
    expect(parseVerifierResponse('{"verdict":"fix","correctedResponse":""}')).toEqual({
      verdict: "ok",
    });
  });

  it("catches and fixes an inverted temperature comparison (Seattle 44°F vs Sammamish 39°F)", async () => {
    const cfg: AnvilConfig = {
      ...DEFAULT_CONFIG,
      providers: {
        ...DEFAULT_CONFIG.providers,
        mockprov: {
          id: "mockprov",
          name: "Mock Provider",
          api: "custom",
        },
      },
    };
    const router = new ModelRouter(cfg);
    let capturedTemp: number | undefined;
    const mockProvider: ModelProvider = {
      id: "mockprov",
      name: "Mock Provider",
      api: "custom",
      async *stream(params: ModelCallParams, _config: ProviderConfig): AsyncGenerator<StreamEvent> {
        capturedTemp = params.temperature;
        yield {
          type: "text_delta",
          text: JSON.stringify({
            verdict: "fix",
            issue: "44°F > 39°F, so Seattle is warmer than Sammamish, not vice versa.",
            correctedResponse:
              "Seattle is currently warmer at 44°F compared to Sammamish at 39°F (a 5°F difference).",
          }),
        };
        yield { type: "done", stopReason: "end_turn" };
      },
    };
    router.registerProvider(mockProvider);

    const auditPrompt = buildVerifierUserMessage(
      "Which is warmer, Seattle or Sammamish?",
      [{ tool: "web_search", target: "Seattle Sammamish weather", output: "Seattle: 44°F; Sammamish: 39°F" }],
      "Sammamish (39°F) is warmer than Seattle (44°F)."
    );
    expect(auditPrompt).toContain("Seattle: 44°F; Sammamish: 39°F");

    const res = await verifyToolBackedResponse({
      userPrompt: "Which is warmer, Seattle or Sammamish?",
      toolObservations: [
        {
          tool: "web_search",
          target: "Seattle Sammamish weather",
          output: "Seattle: 44°F; Sammamish: 39°F",
        },
      ],
      draftResponse: "Sammamish (39°F) is warmer than Seattle (44°F).",
      modelSpec: "mockprov/test-model",
      router,
    });

    expect(capturedTemp).toBe(0);
    expect(res.verified).toBe(true);
    expect(res.corrected).toBe(true);
    expect(res.issue).toContain("44°F > 39°F");
    expect(res.correctedResponse).toContain("Seattle is currently warmer at 44°F");
  });

  it("toggles verification via /verify slash command", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-verify-cmd-"));
    try {
      const runtime = new AnvilRuntime({ cwd: tmp, skipMcp: true, lazySession: true });
      await runtime.initialize();
      try {
        expect(runtime.getVerifyToolResponses()).toBe(true);
        const offRes = await executeSlashCommand("/verify off", runtime, () => {});
        expect(offRes.output).toContain("OFF");
        expect(runtime.getVerifyToolResponses()).toBe(false);

        const onRes = await executeSlashCommand("/verify on", runtime, () => {});
        expect(onRes.output).toContain("ON");
        expect(runtime.getVerifyToolResponses()).toBe(true);
      } finally {
        await runtime.shutdown();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
