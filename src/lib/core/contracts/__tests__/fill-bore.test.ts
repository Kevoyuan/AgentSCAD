import { expect, test } from "bun:test";
import { stepEditPlan } from "../operations";

const operation = {
  kind: "fillThroughBore",
  featureId: 0,
  axis: "Z",
  centerMm: [14, 3, 0],
  expectedDiameterMm: 10,
  expectedStartMm: 0,
  expectedEndMm: 22,
};
const envelope = {version: 1, sourceSha256: "a".repeat(64)};

test("fillThroughBore accepts exactly one measured source target and an increasing span", () => {
  expect(stepEditPlan.safeParse({...envelope, operation}).success).toBe(true);
  for (const bad of [
    {...operation, expectedEndMm: 0},
    {...operation, expectedDiameterMm: 0},
    {...operation, expectedStartMm: NaN},
    {...operation, targetDiameterMm: 0},
    {...operation, featureId: -1},
  ]) expect(stepEditPlan.safeParse({...envelope, operation: bad}).success).toBe(false);
  expect(stepEditPlan.safeParse({...envelope, sourceSha256: "", operation}).success).toBe(false);
});

test("fillThroughBorePair requires two distinct bound bores sharing a transverse coordinate", () => {
  const {kind: _, ...first} = operation;
  const second = {...first, featureId: 7, centerMm: [11, 3, 0]};
  const pair = {kind: "fillThroughBorePair", sharedCoordinateAxis: "Y", members: [first, second]};
  expect(stepEditPlan.safeParse({...envelope, operation: pair}).success).toBe(true);
  for (const bad of [
    {...pair, members: [first]},
    {...pair, members: [first, first]},
    {...pair, sharedCoordinateAxis: "Z"},
    {...pair, members: [first, {...second, centerMm: [11, 4, 0]}]},
    {...pair, members: [first, {...second, expectedEndMm: 0}]},
  ]) expect(stepEditPlan.safeParse({...envelope, operation: bad}).success).toBe(false);
});
