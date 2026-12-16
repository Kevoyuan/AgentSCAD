import { expect, test } from "bun:test";
import { parseOperationInput } from "../operations";

const operation = {
  kind: "filletFlangePerimeter", referenceFrame: "flange-relative",
  requestedAxis: "Y", requestedDirection: 1, boltCount: 7, radiusMm: 1.25,
} as const;
const plan = { version: 1, sourceSha256: "a".repeat(64), operation } as const;

test("source-bound flange plans occupy the existing offline inspect/edit interfaces", () => {
  for (const name of ["step.inspect", "step.edit"] as const) {
    for (const referenceFrame of ["native", "flange-relative"] as const) {
      const sealed = { ...plan, operation: { ...operation, referenceFrame } };
      expect(parseOperationInput(name, { path: "part.step", plan: sealed }).plan).toEqual(sealed);
    }
    for (const fields of [
      { referenceFrame: undefined }, { referenceFrame: "guess" }, { requestedAxis: "y" },
      { requestedDirection: 0 }, { requestedDirection: true }, { boltCount: 2 },
      { boltCount: 3.5 }, { boltCount: 65 }, { radiusMm: 0.0001 }, { radiusMm: Infinity },
      { allowOtherEdits: true },
    ]) {
      expect(() => parseOperationInput(name, { path: "part.step",
        plan: { ...plan, operation: { ...operation, ...fields } } })).toThrow();
    }
  }
  for (const fields of [{ vision: true }, { featureIds: [0] }, { model: "test" }, { instruction: "other edit" }]) {
    expect(() => parseOperationInput("step.edit", { path: "part.step", plan, ...fields })).toThrow();
  }
});
