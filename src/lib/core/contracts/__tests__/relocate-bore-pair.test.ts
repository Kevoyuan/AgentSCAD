import { expect, test } from "bun:test";
import { stepEditPlan } from "../operations";

const first = {featureId: 4, axis: "X", centerMm: [0, 2, -11],
  expectedDiameterMm: 6, expectedStartMm: -1, expectedEndMm: 20};
const second = {...first, featureId: 7, centerMm: [0, 2, 11]};
const operation = {kind: "relocateBorePair", spacingAxis: "Z",
  expectedSpacingMm: 22, targetSpacingMm: 31, members: [first, second]};
const envelope = {version: 1, sourceSha256: "a".repeat(64), operation};

test("relocation requires a measured pair, transverse spacing and a new positive distance", () => {
  expect(stepEditPlan.safeParse(envelope).success).toBe(true);
  for (const change of [
    {members: [first, first]}, {spacingAxis: "X"}, {spacingAxis: "Y"},
    {members: [first, {...second, expectedDiameterMm: 5}]},
    {members: [first, {...second, expectedStartMm: -2}]},
    {members: [first, {...second, centerMm: [0, 7, 11]}]},
    {expectedSpacingMm: 20}, {targetSpacingMm: 22}, {targetSpacingMm: 6},
    {targetSpacingMm: Infinity}, {keepFirstFixed: true},
  ]) expect(stepEditPlan.safeParse({...envelope, operation: {...operation, ...change}}).success).toBe(false);
});

test("a fixed datum must identify a measured member, independent of order", () => {
  for (const members of [[first, second], [second, first]]) {
    for (const fixedFeatureId of [first.featureId, second.featureId]) {
      expect(stepEditPlan.safeParse({
        ...envelope, operation: { ...operation, members, fixedFeatureId },
      }).success).toBe(true);
    }
    for (const fixedFeatureId of [0, -1, 8, 4.1, "4", false, null]) {
      expect(stepEditPlan.safeParse({
        ...envelope, operation: { ...operation, members, fixedFeatureId },
      }).success).toBe(false);
    }
  }
});
