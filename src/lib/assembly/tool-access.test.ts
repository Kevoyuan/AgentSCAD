import { describe, expect, test } from "bun:test";
import { boxStl } from "../geometry/__tests__/solids";
import { validateAssemblySpec } from "./assembly-spec";
import { checkSampledToolAccess, type ToolAccessMeshInstance } from "./tool-access";

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const declaration = {
  toolRadiusMm: 0.4,
  toolLengthMm: 0.1,
  segments: 12,
  fromMm: 3,
  contactMm: 0.2,
  contactToleranceMm: 0.25,
  samples: 12,
  approaches: [{ id: "top", instanceId: "target1", direction: [0, 0, 1] as [number, number, number] }],
};
const baseInstances: ToolAccessMeshInstance[] = [
  { instanceId: "target1", partId: "target", transform: identity, stl: boxStl([0, 0, 0], [2, 2, 1]) },
  { instanceId: "obstacle1", partId: "obstacle", transform: identity, stl: boxStl([5, 0, 0], [6, 2, 1]) },
];

describe("sampled cylindrical tool access", () => {
  test("passes only sampled separation and final target clearance", () => {
    const report = checkSampledToolAccess({ declaration, instances: baseInstances });
    expect(report.status).toBe("PASS");
    expect(report.sampled).toBe(13);
    expect(report.approaches[0]).toMatchObject({
      status: "PASS",
      direction: [0, 0, 1],
      gapMm: 0.2,
      firstFailure: null,
    });
    expect(report.reason).toContain("separated");
  });

  test("a witnessed obstacle collision is FAIL, not continuous or physical approval", () => {
    const blocked = [
      baseInstances[0],
      { instanceId: "obstacle1", partId: "obstacle", transform: identity, stl: boxStl([0, 0, 1.8], [2, 2, 2.8]) },
    ];
    const report = checkSampledToolAccess({ declaration, instances: blocked });
    expect(report.status).toBe("FAIL");
    expect(report.approaches[0].status).toBe("FAIL");
    expect(report.approaches[0].firstFailure).toContain("tool intersects obstacle1");
    expect(report.coverage).toContain("not a continuous sweep");
  });

  test("budget exhaustion remains NOT_RUN", () => {
    const report = checkSampledToolAccess({
      declaration,
      instances: [
        baseInstances[0],
        { instanceId: "obstacle1", partId: "obstacle", transform: identity, stl: boxStl([-5, -5, -5], [5, 5, 5]) },
      ],
      maxPairTests: 1,
    });
    expect(report.status).toBe("NOT_RUN");
    expect(report.approaches[0].status).toBe("NOT_RUN");
    expect(report.testedPairs).toBeLessThanOrEqual(2);
  });

  test("unknown targets, non-rigid matrices and invalid tool declarations fail closed", () => {
    expect(checkSampledToolAccess({
      declaration: {
        ...declaration,
        approaches: [{ id: "bad", instanceId: "missing", direction: [0, 0, 1] }],
      },
      instances: baseInstances,
    }).status).toBe("ERROR");
    const nonRigid = [{ ...baseInstances[0], transform: [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }, baseInstances[1]];
    expect(checkSampledToolAccess({ declaration, instances: nonRigid }).status).toBe("ERROR");
    expect(validateAssemblySpec({
      schemaVersion: 1, units: "mm", coordinateSystem: "right-handed",
      parts: [{ id: "p", name: "Part", selector: "p", source: "generated", material: null }],
      instances: [{ id: "p1", partId: "p", subassemblyId: null, transform: identity }],
      subassemblies: [], connections: [], groundedInstanceId: "p1", motions: [], operations: [],
      toolAccess: { ...declaration, fromMm: 0.2, contactMm: 0.2 },
      manufacturing: null, assumptions: [], unknowns: [],
    }).success).toBe(false);
  });
});
