import { describe, expect, test } from "bun:test";
import type { ValidationResult } from "@/lib/mesh-validator";
import {
  applyValidationProfile,
  resolveValidationProfile,
  type ValidationProfile,
} from "../validation-profile";
import { promoteActionableCompileWarnings } from "@/lib/tools/validation-tool";
import { validateAssemblyArtifact } from "../assembly-validation";
import { expectProperty, integer, pick, runProperty, text } from "@/lib/testing/property";

const ruleIds = [
  "C001", "C002", "R001", "R002", "R003", "B001", "B002",
  "H001", "A001", "M001", "M002", "S001", "S002", "V001", "X999",
];
const statuses = ["PASS", "WARN", "FAIL", "SKIP", "ERROR", "NOT_RUN"] as const;
const profiles: ValidationProfile[] = ["standard", "printable", "functional", "cadam-visual"];
const skippedByCadamVisual = new Set(["R001", "R002", "A001", "M001", "M002"]);

function row(rng: () => number): ValidationResult {
  const status = pick(rng, statuses);
  return {
    rule_id: pick(rng, ruleIds),
    rule_name: "generated rule",
    level: pick(rng, ["ENGINEERING", "MANUFACTURING", "SEMANTIC", "INFO"] as const),
    passed: status === "PASS" || status === "WARN" || status === "SKIP",
    status,
    is_critical: rng() < 0.4,
    message: `${text(rng, integer(rng, 0, 40))} ${status}`,
  };
}

function rows(rng: () => number): ValidationResult[] {
  return Array.from({ length: integer(rng, 0, 12) }, () => row(rng));
}

describe("validation profile properties", () => {
  test("standard preserves every row byte-for-byte", () => {
    runProperty("standard profile identity", 400, rows, (input) => {
      expectProperty(JSON.stringify(applyValidationProfile(input, "standard")) === JSON.stringify(input), "standard must be identity");
      expectProperty(JSON.stringify(applyValidationProfile(input, "printable")) === JSON.stringify(input), "printable currently preserves rows");
      expectProperty(JSON.stringify(applyValidationProfile(input, "functional")) === JSON.stringify(input), "functional currently preserves rows");
    });
  });

  test("CADAM visual skips only the declared rule set and never turns a non-skipped row into a different row", () => {
    runProperty("cadam-visual profile", 500, rows, (input) => {
      const output = applyValidationProfile(input, "cadam-visual");
      expectProperty(output.length === input.length, "profile cannot add or remove rows");
      for (let index = 0; index < input.length; index += 1) {
        const before = input[index]!;
        const after = output[index]!;
        if (skippedByCadamVisual.has(before.rule_id ?? "")) {
          expectProperty(after.status === "SKIP", `${before.rule_id} must become SKIP`);
          expectProperty(after.passed === true, `${before.rule_id} SKIP must be non-blocking`);
          expectProperty(after.is_critical === false, `${before.rule_id} SKIP cannot be critical`);
          expectProperty(after.message.includes("not applicable to the CADAM visual profile"), "SKIP must explain why");
        } else {
          expectProperty(JSON.stringify(after) === JSON.stringify(before), `${before.rule_id} must be preserved`);
        }
      }
      const again = applyValidationProfile(output, "cadam-visual");
      expectProperty(JSON.stringify(again) === JSON.stringify(output), "profile application must be idempotent");
      expectProperty(
        output.filter((item) => item.status === "FAIL").length <= input.filter((item) => item.status === "FAIL").length,
        "profile cannot introduce a FAIL",
      );
    });
  });

  test("env resolution accepts only the named profiles and falls back to standard", () => {
    runProperty("profile resolution", 300, (rng) => ({
      value: pick(rng, [
        "standard", "printable", "functional", "cadam-visual",
        "CADAM-VISUAL", " cadam-visual ", "visual", "print", "", "x",
      ]),
    }), ({ value }) => {
      const resolved = resolveValidationProfile({ AGENTSCAD_VALIDATION_PROFILE: value });
      expectProperty(profiles.includes(resolved), "resolved profile must be known");
      if (value.trim().toLowerCase() === "cadam-visual") expectProperty(resolved === "cadam-visual", "cadam-visual must resolve");
      if (value.trim().toLowerCase() === "printable") expectProperty(resolved === "printable", "printable must resolve");
      if (value.trim().toLowerCase() === "functional") expectProperty(resolved === "functional", "functional must resolve");
      if (value.trim().toLowerCase() === "standard") expectProperty(resolved === "standard", "standard must resolve");
      if (!["standard", "printable", "functional", "cadam-visual"].includes(value.trim().toLowerCase())) {
        expectProperty(resolved === "standard", "unknown values must fall back to standard");
      }
    });
  });

  test("cadam-visual keeps an explicit A001 SKIP row for arbitrary inputs", async () => {
    const previous = process.env.AGENTSCAD_VALIDATION_PROFILE;
    process.env.AGENTSCAD_VALIDATION_PROFILE = "cadam-visual";
    try {
      for (let index = 0; index < 50; index += 1) {
        const rows = await validateAssemblyArtifact({
          inputRequest: `generated request ${index}`,
          scadSource: `cube(${index});`,
        });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          rule_id: "A001",
          status: "SKIP",
          passed: true,
          is_critical: false,
        });
        expect(rows[0]?.message).toContain("CADAM visual profile");
      }
    } finally {
      if (previous === undefined) delete process.env.AGENTSCAD_VALIDATION_PROFILE;
      else process.env.AGENTSCAD_VALIDATION_PROFILE = previous;
    }
  });

  test("only an actionable C001 WARN is promoted, and promotion is idempotent", () => {
    const messages = [
      "Compiled with 1 warning(s): ERROR: The given mesh is not closed! Unable to convert to CGAL_Nef_Polyhedron.",
      "Compiled with 1 warning(s): CGAL error in conversion",
      "Compiled with 1 warning(s): ERROR: Unable to convert points[0] to a vec2 of numbers.",
      "Compiled with 1 warning(s): Object may not be a valid 2-manifold.",
      "Compiled with 1 warning(s): something benign",
      "Compiled successfully",
    ];
    runProperty("actionable compile warnings", 500, (rng) => ({
      ruleId: pick(rng, ["C001", "R003", "X001"] as const),
      status: pick(rng, statuses),
      message: pick(rng, messages),
      critical: rng() < 0.5,
    }), ({ ruleId, status, message, critical }) => {
      const input: ValidationResult = {
        rule_id: ruleId,
        rule_name: "compile",
        level: "ENGINEERING",
        passed: status !== "FAIL" && status !== "ERROR",
        status,
        is_critical: critical,
        message,
      };
      const [output] = promoteActionableCompileWarnings([input]);
      const actionable = ruleId === "C001" && status === "WARN"
        && /not closed|CGAL error|assertion violation|parser error|unable to convert points/i.test(message);
      if (actionable) {
        expectProperty(output?.status === "FAIL", "actionable warning must become FAIL");
        expectProperty(output?.passed === false, "actionable warning must be non-passing");
        expectProperty(output?.is_critical === true, "actionable warning must be critical");
        expectProperty(output?.message.includes("measured mesh defect"), "promotion must retain the reason");
        const [again] = promoteActionableCompileWarnings([output!]);
        expectProperty(JSON.stringify(again) === JSON.stringify(output), "promotion must be idempotent");
      } else {
        expectProperty(JSON.stringify(output) === JSON.stringify(input), "other rows must be unchanged");
      }
    });
  });
});
