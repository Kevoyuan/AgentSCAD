import { describe, test } from "bun:test";
import type { MimoMessage } from "@/lib/mimo";
import { buildRepairPrompt, runRepair } from "../repair-controller";
import type { ModelCompletionResponse } from "@/lib/tools/model-router";
import { expectProperty, integer, mulberry32, runProperty, text } from "@/lib/testing/property";

function completion(content: string): ModelCompletionResponse {
  return {
    content,
    model: "mock",
    provider: "mock",
    finishReason: "stop",
    responseLength: content.length,
    rawSnippet: content.slice(0, 100),
  };
}

describe("repair message properties", () => {
  test("the full repair prompt keeps one source block and no JSON copy", () => {
    runProperty("repair prompt shape", 300, (rng) => {
      const lines = Array.from({ length: integer(rng, 1, 20) }, (_, index) => `v_${index} = ${integer(rng, 0, 99)};`);
      return {
        source: lines.join("\n"),
        request: text(rng, integer(rng, 0, 40)),
      };
    }, ({ source, request }) => {
      const prompt = buildRepairPrompt({
        originalRequest: request,
        partFamily: "unknown",
        currentScadCode: source,
        validationResults: [{
          rule_id: "C001",
          rule_name: "Compile",
          level: "ENGINEERING",
          passed: false,
          status: "FAIL",
          is_critical: true,
          message: "syntax error",
        }],
      });
      expectProperty(prompt.includes(source), "the current source must be present exactly");
      expectProperty(prompt.indexOf("## Current SCAD Code") < prompt.indexOf("## Validation Results"), "source must precede variable findings");
      expectProperty(!prompt.includes('"scad_source"'), "the prompt must not request a JSON source copy");
      expectProperty(prompt.includes("single ```scad code fence"), "the output must be one SCAD fence");
    });
  });

  test("a visual image is used for the current repair call but never stored in the durable conversation", async () => {
    await runPropertyAsync("visual conversation durability", 60, (rng) => {
      const lines = Array.from({ length: integer(rng, 1, 12) }, (_, index) => `v_${index} = ${integer(rng, 0, 99)};`);
      const source = `${lines.join("\n")}\nmodule generated_part() { cube([1,1,1]); }\ngenerated_part();\n`;
      const feedback: MimoMessage = {
        role: "user",
        content: [
          { type: "text", text: `visual finding ${integer(rng, 0, 99)}` },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
        ],
      };
      return { source, feedback };
    }, async ({ source, feedback }) => {
      let seen: MimoMessage[] = [];
      const result = await runRepair({
        originalRequest: "make a test part",
        partFamily: "unknown",
        currentScadCode: source,
        validationResults: [{
          rule_id: "V001",
          rule_name: "Visual Design Intent Match",
          level: "SEMANTIC",
          passed: false,
          status: "FAIL",
          is_critical: false,
          message: "visible mismatch",
        }],
        visualFeedback: feedback,
        repairMode: "full",
      }, {
        complete: (async (request: { messages: MimoMessage[] }) => {
          seen = request.messages;
          return completion(`${source}\n// repaired\n`);
        }) as never,
      });
      expectProperty(seen.some((message) => JSON.stringify(message).includes("image_url")), "the current call must carry the image");
      expectProperty(!JSON.stringify(result.repairMeta.conversation).includes("image_url"), "durable conversation must not replay the image");
      expectProperty((result.repairMeta.assistantResponse ?? "").length > 0, "the assistant response must be retained");
    });
  });
});

async function runPropertyAsync<T>(
  name: string,
  runs: number,
  generate: (rng: () => number) => T,
  check: (value: T) => Promise<void>,
  seed = 0xc0ffee,
): Promise<void> {
  for (let index = 0; index < runs; index += 1) {
    const attemptSeed = (seed + index) >>> 0;
    const value = generate(mulberry32(attemptSeed));
    try {
      await check(value);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${name} failed at seed ${attemptSeed}\ninput=${JSON.stringify(value)}\n${detail}`);
    }
  }
}
