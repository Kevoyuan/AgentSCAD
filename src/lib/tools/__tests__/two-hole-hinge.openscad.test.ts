import { readFile } from "node:fs/promises";
import { expect, test } from "bun:test";
import { renderAssemblyParts } from "../assembly-part-renderer";
import { writeScadParameters } from "../scad-parameter-writer";
import { measureCylindricalFeature } from "../../geometry/cylindrical-feature";
import { measureRevoluteFit } from "../../assembly/fit-measurement";
import { meshBounds, readBinaryStl } from "../../geometry/stl-mesh";
import { checkAssemblyReconstruction } from "../assembly-reconstruction";

const sourcePath = "benchmarks/assembly/two_hole_hinge_parameterized.scad";
const identity = [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];

const cases = [
  {
    id: "default",
    parameters: {},
    pinDiameterMm: 6,
    targetHoleMm: 6.3,
    locatingHoleMm: 6.3,
  },
  {
    id: "normal-edit",
    parameters: { pin_diameter: 8 },
    pinDiameterMm: 8,
    targetHoleMm: 8.3,
    locatingHoleMm: 6.3,
  },
  {
    id: "lower-bound-combination",
    parameters: { pin_diameter: 4, hinge_thickness: 4 },
    pinDiameterMm: 4,
    targetHoleMm: 4.3,
    locatingHoleMm: 6.3,
    bodyThicknessMm: 4,
    pinLengthMm: 8,
  },
  {
    id: "upper-bound-combination",
    parameters: { pin_diameter: 10, hinge_thickness: 10 },
    pinDiameterMm: 10,
    targetHoleMm: 10.3,
    locatingHoleMm: 6.3,
    bodyThicknessMm: 10,
    pinLengthMm: 14,
  },
  {
    id: "target-hole-hardcoded",
    parameters: { pin_diameter: 8, target_hole_diameter: 6.3 },
    pinDiameterMm: 8,
    targetHoleMm: 6.3,
    locatingHoleMm: 6.3,
  },
  {
    id: "locating-hole-enlarged",
    parameters: { pin_diameter: 8, locating_hole_diameter: 8.3 },
    pinDiameterMm: 8,
    targetHoleMm: 8.3,
    locatingHoleMm: 8.3,
  },
] as const;

function spec() {
  return {
    schemaVersion: 1,
    units: "mm",
    coordinateSystem: "right-handed",
    parts: [
      { id: "body", name: "Hinge body", selector: "body", source: "generated", material: null },
      { id: "pin", name: "Hinge pin", selector: "pin", source: "generated", material: null },
    ],
    instances: [
      { id: "body1", partId: "body", subassemblyId: null, transform: identity },
      { id: "pin1", partId: "pin", subassemblyId: null, transform: [1,0,0,-15,0,1,0,0,0,0,1,0,0,0,0,1] },
    ],
    subassemblies: [],
    groundedInstanceId: "body1",
    connections: [{
      id: "hinge",
      type: "revolute",
      a: "body1",
      b: "pin1",
      frameA: { origin: [-15,0,0], direction: [0,0,1] },
      frameB: { origin: [0,0,0], direction: [0,0,1] },
      range: { min: -45, max: 45, unit: "deg" },
      pitchMm: null,
      ratio: null,
      boreInstanceId: "body1",
      boreIdentityToleranceMm: 0.25,
      fitStationsMm: [-1,1],
      boreContinuityMaxGapMm: 0.5,
      boreContinuityRadialSamples: 16,
      boreContinuousClearanceRadiusFactor: 0.9,
      allowedContact: [],
    }],
    motions: [],
    operations: [],
    manufacturing: null,
    assumptions: [],
    unknowns: [],
  };
}

test("parameterized two-hole hinge follows its independent target and locating-hole oracle", async () => {
  const scadSource = await readFile(sourcePath, "utf8");

  for (const testCase of cases) {
    const parameterizedSource = writeScadParameters(scadSource, testCase.parameters);
    const rendered = await renderAssemblyParts({
      scadSource: parameterizedSource,
      parts: [{ partId: "body", selector: "body" }, { partId: "pin", selector: "pin" }],
    });
    const body = rendered.find(part => part.partId === "body")!;
    const pin = rendered.find(part => part.partId === "pin")!;
    const target = measureCylindricalFeature({
      stl: body.stl,
      axis: { origin: [-15,0,0], direction: [0,0,1] },
      role: "bore",
      stationsMm: [-1,1],
      rays: 720,
      maxRadiusMm: 10,
    });
    const locating = measureCylindricalFeature({
      stl: body.stl,
      axis: { origin: [15,0,0], direction: [0,0,1] },
      role: "bore",
      stationsMm: [-1,1],
      rays: 720,
      maxRadiusMm: 10,
    });
    const measuredPin = measureCylindricalFeature({
      stl: pin.stl,
      axis: { origin: [0,0,0], direction: [0,0,1] },
      role: "shaft",
      stationsMm: [-1,1],
      rays: 720,
      maxRadiusMm: 10,
    });

    expect(target.status, testCase.id).toBe("MEASURED");
    expect(locating.status, testCase.id).toBe("MEASURED");
    expect(measuredPin.status, testCase.id).toBe("MEASURED");
    expect(target.diameterMm!.max, testCase.id).toBeCloseTo(testCase.targetHoleMm, 3);
    expect(locating.diameterMm!.max, testCase.id).toBeCloseTo(testCase.locatingHoleMm, 3);
    expect(measuredPin.diameterMm!.max, testCase.id).toBeCloseTo(testCase.pinDiameterMm, 3);
    if ("bodyThicknessMm" in testCase) {
      const bodyBounds = meshBounds(readBinaryStl(body.stl));
      const pinBounds = meshBounds(readBinaryStl(pin.stl));
      expect(bodyBounds.max[2] - bodyBounds.min[2], testCase.id).toBeCloseTo(testCase.bodyThicknessMm, 3);
      expect(pinBounds.max[2] - pinBounds.min[2], testCase.id).toBeCloseTo(testCase.pinLengthMm, 3);
    }

    const fit = measureRevoluteFit({
      spec: spec(),
      connectionId: "hinge",
      meshes: { body: body.stl, pin: pin.stl },
      boreInstanceId: "body1",
    });
    expect(fit.status, testCase.id).toBe("MEASURED");
    expect(fit.boreIdentity.status, testCase.id).toBe("BOUND");
    expect(fit.boreContinuity.status, testCase.id).toBe("PASS");
    expect(fit.continuousBoreClearance.status, testCase.id).toBe("PASS");

    const nominalClearance = testCase.targetHoleMm - testCase.pinDiameterMm;
    expect(nominalClearance, testCase.id).toBeGreaterThan(-1.7001);
    if (testCase.id !== "target-hole-hardcoded") {
      // The fit reports the inscribed/circumscribed tessellation interval.
      // Freeze a 0.02 mm oracle band around the independent nominal value.
      expect(fit.clearanceMm!.min, testCase.id).toBeGreaterThan(nominalClearance - 0.02);
      expect(fit.clearanceMm!.max, testCase.id).toBeLessThan(nominalClearance + 0.02);
    } else {
      expect(fit.clearanceMm!.max, testCase.id).toBeLessThan(0);
    }

    if (testCase.id === "locating-hole-enlarged") {
      expect(locating.diameterMm!.max, testCase.id).toBeCloseTo(8.3, 3);
      expect(target.diameterMm!.max, testCase.id).toBeCloseTo(8.3, 3);
    }
  }
}, 300000);

test("two-hole hinge keeps a decoy bore ambiguous beyond the declared target window", async () => {
  const scadSource = await readFile(sourcePath, "utf8");
  const rendered = await renderAssemblyParts({
    scadSource: writeScadParameters(scadSource, {
      pin_diameter: 8,
      identity_decoy: true,
    }),
    parts: [{ partId: "body", selector: "body" }, { partId: "pin", selector: "pin" }],
  });
  const body = rendered.find(part => part.partId === "body")!;
  const pin = rendered.find(part => part.partId === "pin")!;

  const narrow = measureRevoluteFit({
    spec: spec(),
    connectionId: "hinge",
    meshes: { body: body.stl, pin: pin.stl },
    boreInstanceId: "body1",
  });
  expect(narrow.status).toBe("MEASURED");
  expect(narrow.boreIdentity.status).toBe("BOUND");
  expect(narrow.boreIdentity.candidateCounts).toEqual([1, 1]);

  const broadSpec = spec();
  broadSpec.connections[0].boreIdentityToleranceMm = 5;
  const broad = measureRevoluteFit({
    spec: broadSpec,
    connectionId: "hinge",
    meshes: { body: body.stl, pin: pin.stl },
    boreInstanceId: "body1",
  });
  expect(broad.status).toBe("MEASURED");
  expect(broad.boreIdentity.status).toBe("AMBIGUOUS");
  expect(broad.boreIdentity.candidateCounts).toEqual([2]);
  expect(broad.boreIdentity.candidateOffsetsMm[0][0]).toBeLessThan(1e-4);
  expect(broad.boreIdentity.candidateOffsetsMm[0][1]).toBeCloseTo(4.9, 2);
  expect(broad.boreIdentity.reason).toContain("2 circular void candidates");
}, 300000);

test("reconstructs both 8 mm hinge variants from independently rendered part meshes", async () => {
  const source = await readFile(sourcePath, "utf8");
  for (const identity_decoy of [false, true]) {
    const [body, pin, whole] = await renderAssemblyParts({
      scadSource: writeScadParameters(source, { pin_diameter: 8, identity_decoy }),
      parts: [{ partId: "body", selector: "body" }, { partId: "pin", selector: "pin" }, { partId: "whole", selector: "all" }],
    });
    const result = await checkAssemblyReconstruction({
      spec: spec(), meshes: { body: body.stl, pin: pin.stl }, assemblyMesh: whole.stl,
    });
    expect(result.status, result.reason).toBe("PASS");
    if (result.comparison === "bounded-oriented-vertex-correspondence") {
      expect(result.maxVertexErrorMm!).toBeLessThanOrEqual(1e-5);
      expect(result.residualVolumeMm3).toBeNull();
    }
  }
}, 60000);
