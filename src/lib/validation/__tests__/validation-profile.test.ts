import { describe, expect, test } from "bun:test";
import type { ValidationResult } from "@/lib/mesh-validator";
import {
  applyValidationProfile,
  resolveValidationProfile,
} from "../validation-profile";
import { validateAssemblyArtifact } from "../assembly-validation";
import { promoteActionableCompileWarnings } from "@/lib/tools/validation-tool";

const ids = ["C001", "R001", "R002", "R003", "B001", "B002", "C002", "H001", "A001", "M001", "M002", "S001", "S002", "V001"];

function rows(): ValidationResult[] {
  return ids.map((id) => ({
    rule_id: id,
    rule_name: id,
    level: "ENGINEERING",
    passed: false,
    status: "FAIL",
    is_critical: true,
    message: `${id} failed`,
  }));
}

describe("validation profiles", () => {
  test("CADAM visual profile makes manufacturing and functional rules not applicable", () => {
    const output = applyValidationProfile(rows(), "cadam-visual");
    for (const id of ["R001", "R002", "A001", "M001", "M002"]) {
      const row = output.find((item) => item.rule_id === id)!;
      expect(row.status, id).toBe("SKIP");
      expect(row.passed, id).toBe(true);
      expect(row.is_critical, id).toBe(false);
      expect(row.message, id).toContain("not applicable to the CADAM visual profile");
    }
    for (const id of ["C001", "R003", "B001", "B002", "C002", "H001", "S001", "S002", "V001"]) {
      const row = output.find((item) => item.rule_id === id)!;
      expect(row.status, id).toBe("FAIL");
      expect(row.passed, id).toBe(false);
    }
  });

  test("standard profile preserves every measured row", () => {
    const input = rows();
    const output = applyValidationProfile(input, "standard");
    expect(output).toEqual(input);
  });

  test("a measured non-closed mesh warning becomes a critical compile failure", () => {
    const [promoted, benign, malformed] = promoteActionableCompileWarnings([
      {
        rule_id: "C001",
        rule_name: "OpenSCAD Compile",
        level: "MANUFACTURING",
        passed: true,
        status: "WARN",
        is_critical: false,
        message: "Compiled with 1 warning(s): ERROR: The given mesh is not closed! Unable to convert to CGAL_Nef_Polyhedron.",
      },
      {
        rule_id: "C001",
        rule_name: "OpenSCAD Compile",
        level: "MANUFACTURING",
        passed: true,
        status: "WARN",
        is_critical: false,
        message: "Compiled with 1 warning(s): Object may not be a valid 2-manifold.",
      },
      {
        rule_id: "C001",
        rule_name: "OpenSCAD Compile",
        level: "MANUFACTURING",
        passed: true,
        status: "WARN",
        is_critical: false,
        message: "Compiled with 1 warning(s): ERROR: Unable to convert points[0] to a vec2 of numbers.",
      },
    ]);
    expect(promoted).toMatchObject({
      status: "FAIL",
      passed: false,
      is_critical: true,
      level: "ENGINEERING",
    });
    expect(promoted?.message).toContain("measured mesh defect");
    expect(benign).toMatchObject({ status: "WARN", passed: true, is_critical: false });
    expect(malformed).toMatchObject({ status: "FAIL", passed: false, is_critical: true });
  });

  test("CADAM visual profile keeps an explicit A001 SKIP row", async () => {
    const previous = process.env.AGENTSCAD_VALIDATION_PROFILE;
    process.env.AGENTSCAD_VALIDATION_PROFILE = "cadam-visual";
    try {
      const rows = await validateAssemblyArtifact({
        inputRequest: "Design a two-part fixture with a removable lid.",
        scadSource: "",
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        rule_id: "A001",
        status: "SKIP",
        passed: true,
        is_critical: false,
      });
      expect(rows[0].message).toContain("CADAM visual profile");
    } finally {
      if (previous === undefined) delete process.env.AGENTSCAD_VALIDATION_PROFILE;
      else process.env.AGENTSCAD_VALIDATION_PROFILE = previous;
    }
  });

  test("env resolution only enables the named profiles", () => {
    expect(resolveValidationProfile({})).toBe("standard");
    expect(resolveValidationProfile({ AGENTSCAD_VALIDATION_PROFILE: "cadam-visual" })).toBe("cadam-visual");
    expect(resolveValidationProfile({ AGENTSCAD_VALIDATION_PROFILE: "printable" })).toBe("printable");
    expect(resolveValidationProfile({ AGENTSCAD_VALIDATION_PROFILE: "functional" })).toBe("functional");
    expect(resolveValidationProfile({ AGENTSCAD_VALIDATION_PROFILE: "nope" })).toBe("standard");
  });
});
