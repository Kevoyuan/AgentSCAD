import { describe, expect, test } from "bun:test";
import { buildRepairPrompt, type RepairInput } from "../repair-controller";
import type { ValidationResult } from "@/lib/mesh-validator";

const failure: ValidationResult = {
  rule_id: "R001",
  rule_name: "Minimum Wall Thickness",
  level: "ENGINEERING",
  passed: false,
  status: "FAIL",
  is_critical: true,
  message: "wall is too thin",
};

const input: RepairInput = {
  originalRequest: "make a 10 mm cube with a 2 mm wall",
  partFamily: "unknown",
  currentScadCode: "wall = 1;\nmodule generated_part() { cube([10,10,wall]); }\ngenerated_part();\n",
  validationResults: [failure],
};

describe("full repair prompt contract", () => {
  test("asks for one SCAD artifact, not the old duplicated JSON + code shape", () => {
    const prompt = buildRepairPrompt(input);
    expect(prompt).toContain("Return only the complete corrected OpenSCAD source in a single ```scad code fence.");
    expect(prompt).toContain("Do not return JSON, prose, or a second copy of the source.");
    expect(prompt).not.toContain('"scad_source"');
  });

  test("keeps the large current source before the variable validation block", () => {
    const prompt = buildRepairPrompt(input);
    expect(prompt.indexOf("## Current SCAD Code")).toBeLessThan(prompt.indexOf("## Validation Results"));
  });
});
