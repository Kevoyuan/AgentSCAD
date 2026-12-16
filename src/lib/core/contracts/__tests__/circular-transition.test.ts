import { expect, test } from "bun:test";
import { parseOperationInput } from "../operations";

const member = { axisCenterMm: [4, 12, 0], supportRadiusMm: 44,
  from: { kind: "chamfer", radialMm: 2, axialMm: 1.5 },
  to: { kind: "fillet", radiusMm: 3 } } as const;
const op = { kind: "replaceCircularTransitions", axis: "Z",
  normalDirection: -1, planePositionMm: 22, transitions: [member] } as const;
const plan = { version: 1, sourceSha256: "a".repeat(64), operation: op } as const;

test("measured circular transitions work in the existing offline inspect and edit contracts", () => {
  for (const name of ["step.inspect", "step.edit"] as const) {
    const input = parseOperationInput(name, { path: "part.step", plan });
    expect(input.plan?.operation.kind).toBe("replaceCircularTransitions");
    for (const transitions of [
      [], [member, member], [{ ...member, axisCenterMm: [4, 12, 7] }],
      [{ ...member, from: { kind: "chamfer", radialMm: 1, axialMm: 0 } }],
      [{ ...member, to: { kind: "sharp", radiusMm: 0 } }],
      [{ ...member, from: { kind: "fillet", radiusMm: 3 } }],
      [member, { ...member, axisCenterMm: [4, 11, 0], supportRadiusMm: 20 }],
    ]) {
      expect(() => parseOperationInput(name, { path: "part.step",
        plan: { ...plan, operation: { ...op, transitions } } })).toThrow();
    }
  }
  expect(() => parseOperationInput("step.edit", { path: "part.step", plan, vision: true })).toThrow();
});
