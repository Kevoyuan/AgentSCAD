import { describe, expect, test } from "bun:test";
import type { ModelCompletionResponse } from "@/lib/tools/model-router";
import type { MimoMessage } from "@/lib/mimo";
import type { ValidationResult } from "@/lib/mesh-validator";
import {
  applyScadPatch,
  buildPatchRepairPrompt,
  parseScadPatch,
  runPatchRepair,
  shouldTryPatchRepair,
} from "../patch-repair";
import type { RepairInput } from "../repair-controller";

const source = `include <agentscad_std.scad>;

wall = 1;
module generated_part() {
  cube([10, 10, wall]);
}
generated_part();
`;

const failure: ValidationResult = {
  rule_id: "R001",
  rule_name: "Minimum Wall Thickness",
  level: "ENGINEERING",
  passed: false,
  status: "FAIL",
  is_critical: true,
  message: "Min wall 0.8 mm is below threshold 1.2 mm",
};

function input(overrides: Partial<RepairInput> = {}): RepairInput {
  return {
    originalRequest: "Make a 10 mm cube with a 2 mm wall",
    partFamily: "unknown",
    currentScadCode: source,
    validationResults: [failure],
    ...overrides,
  };
}

const completion = (content: string): ModelCompletionResponse => ({
  content,
  model: "mock",
  provider: "mock",
  finishReason: "stop",
  responseLength: content.length,
  rawSnippet: content.slice(0, 100),
});

describe("minimal SCAD patch repair", () => {
  test("applies a unique find/replace edit", () => {
    const patch = parseScadPatch(
      JSON.stringify({ summary: "Increase wall", edits: [{ find: "wall = 1;", replace: "wall = 2;" }] }),
      source,
    );
    expect(patch.edits).toHaveLength(1);
    const patched = applyScadPatch(source, patch);
    expect(patched).toContain("wall = 2;");
    expect(patched).not.toContain("wall = 1;");
  });

  test("rejects missing and duplicate anchors", () => {
    expect(() => parseScadPatch(
      JSON.stringify({ edits: [{ find: "missing text", replace: "x" }] }),
      source,
    )).toThrow("does not occur");
    expect(() => parseScadPatch(
      JSON.stringify({ edits: [{ find: "generated_part();", replace: "generated_part();" }] }),
      source,
    )).toThrow("does not change");
    const duplicate = `${source}\nwall = 1;\n`;
    expect(() => parseScadPatch(
      JSON.stringify({ edits: [{ find: "wall = 1;", replace: "wall = 2;" }] }),
      duplicate,
    )).toThrow("more than once");
  });

  test("refuses to patch the embedded assembly declaration", () => {
    const withDeclaration = `/* AGENTSCAD_ASSEMBLY_V1\n{"parts":[]}\nEND_AGENTSCAD_ASSEMBLY */\n${source}`;
    expect(() => parseScadPatch(
      JSON.stringify({ edits: [{ find: "AGENTSCAD_ASSEMBLY_V1", replace: "AGENTSCAD_ASSEMBLY_V2" }] }),
      withDeclaration,
    )).toThrow("assembly declaration");
  });

  test("builds a focused prompt instead of asking for a full rewrite", () => {
    const prompt = buildPatchRepairPrompt(input());
    expect(prompt).toContain("Do NOT rewrite the whole file");
    expect(prompt).toContain("R001 Minimum Wall Thickness");
    expect(prompt).toContain("wall = 1;");
    expect(prompt).toContain('"edits"');
    expect(prompt.indexOf("## Current OpenSCAD Source")).toBeLessThan(prompt.indexOf("## Failed Validation"));
  });

  test("rejects a second anchor that only exists after the first edit", () => {
    expect(() => parseScadPatch(
      JSON.stringify({
        edits: [
          { find: "a = 1;", replace: "a = 2;" },
          { find: "a = 2;", replace: "a = 3;" },
        ],
      }),
      "a = 1;",
    )).toThrow("does not occur in the original source");
  });

  test("rejects overlapping original spans", () => {
    expect(() => parseScadPatch(
      JSON.stringify({
        edits: [
          { find: "ab", replace: "x" },
          { find: "bc", replace: "y" },
        ],
      }),
      "abc",
    )).toThrow("overlap");
  });

  test("applyScadPatch revalidates the edit limit instead of trusting the caller", () => {
    const edits = Array.from({ length: 25 }, (_, index) => ({ find: `x${index}`, replace: "y" }));
    expect(() => applyScadPatch("x0", { summary: "", edits })).toThrow("at most 24");
  });

  test("visual feedback prefers a minimal patch even for a short source", () => {
    const feedback: MimoMessage = { role: "user", content: "open the carrier" };
    expect(shouldTryPatchRepair(input())).toBe(false);
    expect(shouldTryPatchRepair(input({ visualFeedback: feedback }))).toBe(true);
    expect(shouldTryPatchRepair(input({ visualFeedback: feedback, repairMode: "full" }))).toBe(false);
    expect(shouldTryPatchRepair(input({ visualFeedback: feedback, repairStrategy: "simplify" }))).toBe(false);
  });

  test("runPatchRepair uses visual feedback for the current call but not the durable conversation", async () => {
    const feedback: MimoMessage = {
      role: "user",
      content: [
        { type: "text", text: "Visual feedback: the ring is a solid disc." },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
      ],
    };
    let seen: MimoMessage[] = [];
    const result = await runPatchRepair(input({ visualFeedback: feedback }), {
      complete: (async (request: { messages: MimoMessage[] }) => {
        seen = request.messages;
        return completion(JSON.stringify({
          summary: "Open the ring",
          edits: [{ find: "wall = 1;", replace: "wall = 2;" }],
        }));
      }) as never,
    });
    expect(seen[1]).toEqual(feedback);
    expect(JSON.stringify(result.conversation)).not.toContain("image_url");
  });

  test("runPatchRepair returns a patched source and repair metadata", async () => {
    const result = await runPatchRepair(input(), {
      complete: (async () => completion(JSON.stringify({
        summary: "Increase wall",
        edits: [{ find: "wall = 1;", replace: "wall = 2;" }],
      }))) as never,
    });
    expect(result.scad_source).toContain("wall = 2;");
    expect(result.repair_summary).toBe("Increase wall");
    expect(result.risk).toBe("low");
    expect(result.requires_rerender).toBe(true);
  });
});
