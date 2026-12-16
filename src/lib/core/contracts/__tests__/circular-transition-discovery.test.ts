import { expect, test } from "bun:test";
import { parseOperationInput } from "../operations";

test("circular-transition discovery is a distinct, strictly read-only mode", () => {
  const request = { path: "part.step", circularTransitions: true } as const;
  expect(parseOperationInput("step.inspect", request).circularTransitions).toBe(true);
  for (const other of [
    { instruction: "prepare an edit" }, { planPath: "existing.json" },
    { materialSelfCheck: true }, { circularTransitions: false },
    { vision: true }, { model: "test" },
  ]) {
    expect(() => parseOperationInput("step.inspect", { ...request, ...other })).toThrow();
  }
  expect(() => parseOperationInput("step.edit", { ...request, instruction: "edit" })).toThrow();
});
