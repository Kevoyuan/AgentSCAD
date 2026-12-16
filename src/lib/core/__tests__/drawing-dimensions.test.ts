import { expect, test } from "bun:test";
import { hostConstraints } from "../contracts/operations";

test("STEP dimensional acceptance is explicit and uses the existing XYZ nominals", () => {
  expect(hostConstraints.safeParse({size: [20, 12, null]}).success).toBe(true);
  expect(hostConstraints.safeParse({size: [20, null, 4], sizeToleranceMm: [0.125, null, 0.1]}).success).toBe(true);
});

test("rejects unconstrained axes, non-positive tolerances, and overflowing ranges", () => {
  for (const bad of [
    {sizeToleranceMm: [0.125, null, null]},
    {size: [null, null, null], sizeToleranceMm: [null, null, null]},
    {size: [20, 12, null], sizeToleranceMm: [0.125, null, null]},
    {size: [20, 12, null], sizeToleranceMm: [0.125, 0.25, 1]},
    {size: [20, null, null], sizeToleranceMm: [0, null, null]},
    {size: [20, null, null], sizeToleranceMm: [-0.125, null, null]},
    {size: [Number.MAX_VALUE, null, null], sizeToleranceMm: [Number.MAX_VALUE, null, null]},
  ]) {
    expect(hostConstraints.safeParse(bad).success).toBe(false);
  }
});
