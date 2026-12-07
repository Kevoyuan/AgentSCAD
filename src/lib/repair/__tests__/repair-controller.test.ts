import { describe, expect, test } from "bun:test";
import { assertRepairCompletionUsable, buildRepairPrompt, runRepair } from "@/lib/repair/repair-controller";
import type { ModelCompletionResponse } from "@/lib/tools/model-router";
import type { MimoMessage } from "@/lib/mimo";

function completion(overrides: Partial<ModelCompletionResponse> = {}): ModelCompletionResponse {
  return {
    content: "// repaired\nbody_length = 158;\ngenerated_part();\n",
    model: "deepseek-flash",
    provider: "DeepSeek",
    finishReason: "stop",
    responseLength: 0,
    rawSnippet: "",
    ...overrides,
  };
}

test("repair prompt separates failed geometry from unavailable evidence and retains constraints", () => {
  const prompt = buildRepairPrompt({
    originalRequest: "two-part hinge",
    partFamily: "unknown",
    currentScadCode: "generated_part();",
    cadIntent: { constraints: { explicit_constraints: ["two separate moving parts"] } },
    validationResults: [
      { rule_id: "C001", rule_name: "Compile", level: "ENGINEERING", passed: false, is_critical: true, message: "syntax error", status: "FAIL" },
      { rule_id: "R001", rule_name: "Wall", level: "ENGINEERING", passed: false, is_critical: true, message: "Skipped: validator unavailable", status: "SKIP" },
      { rule_id: "C002", rule_name: "Components", level: "ENGINEERING", passed: false, is_critical: true, message: "tool error", status: "ERROR" },
    ],
  });
  const failed = prompt.split("### Failed Rules")[1].split("### Passing and Warning Rules")[0];
  expect(failed).toContain("C001 Compile");
  expect(failed).not.toContain("R001 Wall");
  expect(failed).not.toContain("C002 Components");
  expect(prompt).toContain("SKIP R001 Wall");
  expect(prompt).toContain("ERROR C002 Components");
  expect(prompt).toContain("two separate moving parts");
});

test("repair receives the current confirmed condition without claiming it passed", () => {
  const prompt = buildRepairPrompt({ originalRequest: "hinge", partFamily: "unknown", currentScadCode: "cube(1);", validationResults: [],
    confirmedRequirementsContext: "## User-confirmed requirement contract\n{\"statement\":\"resist 10 N\"}" });
  expect(prompt).toContain("resist 10 N");
  expect(prompt).toContain("never claim they passed without evidence");
});

describe("repair completion guard", () => {
  test("wall repair feedback retains the measured location and mesh binding", () => {
    const prompt = buildRepairPrompt({ originalRequest: "hinge", partFamily: "unknown", currentScadCode: "cube(1);",
      validationResults: [{ rule_id: "R001", rule_name: "Wall", level: "ENGINEERING", passed: false,
        is_critical: true, status: "FAIL", message: "Width 0.69 mm",
        details: { meshSha256: "a".repeat(64), minWallWitness: { origin: [4.177, 5.987, 3.933], distanceMm: 0.69 } } }] });
    expect(prompt).toContain("a".repeat(64));
    expect(prompt).toContain('"origin":[4.177,5.987,3.933]');
    expect(prompt).toContain('"distanceMm":0.69');
  });
  test("accepts a complete repair reply", () => {
    expect(() => assertRepairCompletionUsable(completion())).not.toThrow();
  });

  test("rejects a repair reply cut off mid-file by the output budget", () => {
    // Regression: a truncated reply (source ending mid-assignment) used to be
    // persisted as valid SCAD and only failed later inside the OpenSCAD renderer.
    expect(() =>
      assertRepairCompletionUsable(
        completion({
          content: "// iPhone 18 Duo\nbody_length = 158;\nbutton_chamfer",
          finishReason: "length",
          responseLength: 1325,
        })
      )
    ).toThrow("cut off before it finished");
  });

  test("rejects an empty reply and reports the truncation code", () => {
    try {
      assertRepairCompletionUsable(
        completion({ content: "", finishReason: "length", responseLength: 0 })
      );
      throw new Error("expected the guard to throw");
    } catch (error) {
      const failure = error as { code?: string; evidence?: { responseLength?: number } };
      expect(failure.code).toBe("LLM_OUTPUT_TRUNCATED");
      expect(failure.evidence?.responseLength).toBe(0);
    }
  });

  test("rejects an empty reply without a length finish reason", () => {
    expect(() =>
      assertRepairCompletionUsable(completion({ content: "   ", finishReason: "stop" }))
    ).toThrow("returned no content");
  });
});

 test("complexity repair reduces boolean geometry while preserving functional constraints", () => {
  const prompt = buildRepairPrompt({
    originalRequest: "V8 assembly", partFamily: "unknown", currentScadCode: "cube(10);",
    repairStrategy: "simplify", validationResults: [],
  });
  expect(prompt).toContain("Reduce repeated hull()/minkowski()");
  expect(prompt).toContain("functional features, fitting surfaces");
  expect(prompt).toContain("syntax and geometry are not yet verified");
  expect(prompt).toContain("Never merge, omit, or replace any explicitly required parts");
 });

describe("measured assembly failures in the repair prompt", () => {
  const finding = {
    kind: "motion" as const, layer: "motion" as const,
    connectionId: "hinge", instanceIds: ["leaf-b", "leaf-a"],
    measured: "blocked at 137.50°", required: "-180.00–180.00 deg",
    atMm: null, atDeg: 137.5,
    message: "Rotating through the declared range is blocked at 137.50°: leaf-b interferes with leaf-a.",
  };

  test("a measured failure is carried into the prompt with its numbers and the invariants", () => {
    const prompt = buildRepairPrompt({
      originalRequest: "a hinge that opens 180 degrees", partFamily: "unknown",
      currentScadCode: "generated_part();", validationResults: [],
      assemblyFindings: [finding],
    });
    const block = prompt.split("## Measured Assembly Failures")[1].split("## Repair Goal")[0];
    expect(block).toContain("blocked at 137.50°");
    expect(block).toContain("required: -180.00–180.00 deg");
    expect(block).toContain("instances: leaf-b, leaf-a");
    expect(block).toContain("connection: hinge");
    expect(block).toContain("measured on the rendered geometry");
    expect(block).toContain("Do not change the declared motion range to a smaller one.");
    expect(block).toContain("Do not change which instance carries the bore.");
  });

  test("without measured failures the prompt is unchanged", () => {
    const prompt = buildRepairPrompt({
      originalRequest: "a hinge", partFamily: "unknown", currentScadCode: "cube(1);", validationResults: [],
    });
    expect(prompt).not.toContain("## Measured Assembly Failures");
    expect(prompt).not.toContain("Do not change which instance carries the bore.");
    // The existing goal wording is still there, so the block is additive.
    expect(prompt).toContain("Fix ONLY the failed validation checks listed above.");
  });
});

test("repair inserts visual feedback before the repair prompt without dropping the system message", async () => {
  const feedback: MimoMessage = {
    role: "user",
    content: [
      { type: "text", text: "Visual feedback: the front fan is missing." },
      { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
    ],
  };
  let seen: MimoMessage[] = [];
  const result = await runRepair({
    originalRequest: "make a turbofan",
    partFamily: "unknown",
    currentScadCode: "wall = 1;\nmodule generated_part() { cube([10,10,wall]); }\ngenerated_part();\n",
    validationResults: [{
      rule_id: "V001", rule_name: "Visual Design Intent Match", level: "SEMANTIC",
      passed: false, status: "FAIL", is_critical: false, message: "front fan is missing",
    }],
    visualFeedback: feedback,
  }, {
    complete: (async (request: { messages: MimoMessage[] }) => {
      seen = request.messages;
      return completion({ content: "// repaired\nwall = 1;\nmodule generated_part() { cube([10,10,wall]); }\ngenerated_part();\n" });
    }) as never,
  });

  expect(seen[0]?.role).toBe("system");
  expect(seen[1]).toEqual(feedback);
  expect(seen[2]?.role).toBe("user");
  expect(String(seen[2]?.content)).toContain("Visual Evidence");
  expect(String(seen[2]?.content)).toContain("V001");
  // The image is used for this attempt only; later repair turns keep the text
  // findings but not the base64 contact sheet.
  expect(JSON.stringify(result.repairMeta.conversation)).not.toContain("image_url");
});

test("repair continues the same conversation instead of starting a fresh thread", async () => {
  const history: MimoMessage[] = [
    { role: "system", content: "repair system" },
    { role: "user", content: "original request and first source" },
    { role: "assistant", content: "first candidate" },
  ];
  let seen: MimoMessage[] = [];
  const result = await runRepair({
    originalRequest: "make a 10 mm cube with a 2 mm wall",
    partFamily: "unknown",
    currentScadCode: "wall = 1;\nmodule generated_part() { cube([10,10,wall]); }\ngenerated_part();\n",
    validationResults: [{
      rule_id: "R001", rule_name: "Minimum Wall Thickness", level: "ENGINEERING",
      passed: false, status: "FAIL", is_critical: true, message: "wall is too thin",
    }],
    conversation: history,
  }, {
    complete: (async (request: { messages: MimoMessage[] }) => {
      seen = request.messages;
      return completion({ content: "// repaired\nwall = 2;\nmodule generated_part() { cube([10,10,wall]); }\ngenerated_part();\n" });
    }) as never,
  });

  expect(seen.slice(0, 3)).toEqual(history);
  expect(seen).toHaveLength(4);
  expect(seen[3]?.role).toBe("user");
  expect(result.repairMeta.conversation?.slice(0, 3)).toEqual(history);
  expect(result.repairMeta.conversation?.at(-1)?.role).toBe("assistant");
  expect(result.repairMeta.assistantResponse).toContain("wall = 2;");
});
