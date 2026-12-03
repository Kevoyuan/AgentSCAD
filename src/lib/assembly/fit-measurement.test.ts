import { describe, expect, test } from "bun:test";
import { boxStl, mergeStl, translateStl, tubeStl } from "../geometry/__tests__/solids";
import { prismStl } from "../geometry/__tests__/prism";
import { assessFit, measureRevoluteFit } from "./fit-measurement";
import { validateAssemblySpec } from "./assembly-spec";

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const axisFrame = { origin: [0, 0, 0] as [number, number, number], direction: [0, 0, 1] as [number, number, number] };

function spec(options: {
  shaftTransform?: number[];
  frameB?: typeof axisFrame | null;
  boreIdentityToleranceMm?: number;
  boreContinuityMaxGapMm?: number;
  boreContinuityRadialSamples?: number;
  boreContinuousClearanceRadiusFactor?: number;
} = {}) {
  return {
    schemaVersion: 1, units: "mm", coordinateSystem: "right-handed",
    parts: [
      { id: "bore", name: "Bore part", selector: "bore", source: "generated", material: null },
      { id: "shaft", name: "Shaft part", selector: "shaft", source: "generated", material: null },
    ],
    instances: [
      { id: "bore-instance", partId: "bore", subassemblyId: null, transform: identity },
      { id: "shaft-instance", partId: "shaft", subassemblyId: null, transform: options.shaftTransform ?? identity },
    ],
    subassemblies: [], groundedInstanceId: "bore-instance",
    connections: [{
      id: "joint", type: "revolute", a: "bore-instance", b: "shaft-instance",
      frameA: axisFrame, frameB: options.frameB === undefined ? axisFrame : options.frameB,
      range: { min: -45, max: 45, unit: "deg" }, pitchMm: null, ratio: null, allowedContact: [],
      ...(options.boreIdentityToleranceMm !== undefined
        ? {
            boreInstanceId: "bore-instance",
            boreIdentityToleranceMm: options.boreIdentityToleranceMm,
          }
        : {}),
      ...(options.boreContinuityMaxGapMm !== undefined
        ? {
            boreInstanceId: "bore-instance",
            boreContinuityMaxGapMm: options.boreContinuityMaxGapMm,
          }
        : {}),
      ...(options.boreContinuityRadialSamples !== undefined
        ? {
            boreInstanceId: "bore-instance",
            boreContinuityMaxGapMm: options.boreContinuityMaxGapMm ?? 0.25,
            boreContinuityRadialSamples: options.boreContinuityRadialSamples,
          }
        : {}),
      ...(options.boreContinuousClearanceRadiusFactor !== undefined
        ? {
            boreInstanceId: "bore-instance",
            boreContinuousClearanceRadiusFactor: options.boreContinuousClearanceRadiusFactor,
          }
        : {}),
    }],
    motions: [], operations: [], manufacturing: null, assumptions: [], unknowns: [],
  };
}

const meshes = {
  bore: tubeStl({innerRadius:3.2,outerRadius:5,height:10,segments:64}),
  shaft: prismStl({ radius: 3, height: 12, segments: 64, z0: -1 }),
};

const inradius = (radius: number, segments: number) => radius * Math.cos(Math.PI / segments);

describe("revolute fit measurement", () => {
  test("uses declared feature stations and preserves legacy default selection", () => {
    const legacy = validateAssemblySpec(spec());
    expect(legacy.success).toBe(true);
    if (!legacy.success) throw new Error("Invalid legacy fixture");
    expect(Object.hasOwn(legacy.data.connections[0], "fitStationsMm")).toBe(false);
    expect(Object.hasOwn(legacy.data.connections[0], "boreIdentityToleranceMm")).toBe(false);
    const base = spec();
    const declared = { ...base, connections: base.connections.map(connection => ({ ...connection, fitStationsMm: [1,3,9] })) };
    const result = measureRevoluteFit({ spec: declared, connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    expect(result.status).toBe("MEASURED");
    expect(result.stationsMm).toEqual([1,3,9]);
    expect(result.stationSource).toBe("declaration");
    const fallback = measureRevoluteFit({ spec: base, connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    expect(fallback.stationSource).toBe("overlap-default");
    expect(fallback.stationsMm).toEqual([2,5,8]);
    const override = measureRevoluteFit({ spec: declared, connectionId: "joint", meshes, boreInstanceId: "bore-instance", stationsMm: [2,4,6] });
    expect(override.status).toBe("MEASURED");
    expect(override.stationsMm).toEqual([2,4,6]);
    expect(override.stationSource).toBe("caller");
  });

  test("declared offsets follow frameA and map into a displaced frameB", () => {
    const base = spec({ frameB: { origin: [0,0,20], direction: [0,0,1] } });
    const declared = { ...base, connections: base.connections.map(connection => ({
      ...connection, frameA: { origin: [0,0,2], direction: [0,0,1] }, fitStationsMm: [-1,0,1],
    })) };
    const result = measureRevoluteFit({ spec: declared, connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    expect(result.status).toBe("MEASURED");
    expect(result.bore!.measurement.stations.map(station => station.offsetMm)).toEqual([-1,0,1]);
    expect(result.stationFrame).toEqual({ instanceId: "bore-instance", origin: [0,0,2], direction: [0,0,1] });
    expect(result.shaft!.measurement.stations.map(station => station.offsetMm)).toEqual([-19,-18,-17]);
  });

  test("rejects malformed domains and cannot measure outside the actual axial overlap", () => {
    const base = spec();
    for (const fitStationsMm of [[], [1], [2,1], [1,1], [1,Infinity], Array.from({ length: 17 }, (_, i) => i)]) {
      const declared = { ...base, connections: base.connections.map(connection => ({ ...connection, fitStationsMm })) };
      expect(validateAssemblySpec(declared).success).toBe(false);
    }
    for (const boreIdentityToleranceMm of [0, -1, 5.01, Infinity]) {
      const declared = { ...base, connections: base.connections.map(connection => ({
        ...connection, boreInstanceId: "bore-instance", boreIdentityToleranceMm,
      })) };
      expect(validateAssemblySpec(declared).success).toBe(false);
    }
    for (const boreContinuityMaxGapMm of [0, -1, 5.01, Infinity]) {
      const declared = { ...base, connections: base.connections.map(connection => ({
        ...connection, boreInstanceId: "bore-instance", boreContinuityMaxGapMm,
      })) };
      expect(validateAssemblySpec(declared).success).toBe(false);
    }
    for (const boreContinuityRadialSamples of [-1, 65, 1.5]) {
      const declared = { ...base, connections: base.connections.map(connection => ({
        ...connection, boreInstanceId: "bore-instance", boreContinuityMaxGapMm: 0.25,
        boreContinuityRadialSamples,
      })) };
      expect(validateAssemblySpec(declared).success).toBe(false);
    }
    for (const boreContinuousClearanceRadiusFactor of [0.09, 0.99, Number.NaN]) {
      const declared = { ...base, connections: base.connections.map(connection => ({
        ...connection, boreInstanceId: "bore-instance", boreContinuousClearanceRadiusFactor,
      })) };
      expect(validateAssemblySpec(declared).success).toBe(false);
    }
    const missingRole = { ...base, connections: base.connections.map(connection => ({
      ...connection, boreIdentityToleranceMm: 0.25,
    })) };
    expect(validateAssemblySpec(missingRole).success).toBe(false);
    const missingRoleForGap = { ...base, connections: base.connections.map(connection => ({
      ...connection, boreContinuityMaxGapMm: 0.25,
    })) };
    expect(validateAssemblySpec(missingRoleForGap).success).toBe(false);
    const radialWithoutGap = { ...base, connections: base.connections.map(connection => ({
      ...connection, boreInstanceId: "bore-instance", boreContinuityRadialSamples: 16,
    })) };
    expect(validateAssemblySpec(radialWithoutGap).success).toBe(false);
    const factorWithoutRole = { ...base, connections: base.connections.map(connection => ({
      ...connection, boreContinuousClearanceRadiusFactor: 0.9,
    })) };
    expect(validateAssemblySpec(factorWithoutRole).success).toBe(false);
    const outside = { ...base, connections: base.connections.map(connection => ({ ...connection, fitStationsMm: [100,101] })) };
    const result = measureRevoluteFit({ spec: outside, connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    expect(result.status).toBe("ERROR");
    expect(result.stationSource).toBe("declaration");
    expect(result.reason).toContain("inside the axial overlap");
  });

  test("reports the diametral clearance interval implied by the tessellation", () => {
    const result = measureRevoluteFit({ spec: spec(), connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    expect(result.status).toBe("MEASURED");
    expect(result.bore!.measurement.segmentCount).toBe(64);
    expect(result.shaft!.measurement.segmentCount).toBe(64);
    // Bore circumradius 3.2, shaft circumradius 3.0.
    expect(result.clearanceMm!.min).toBeCloseTo(2 * inradius(3.2, 64) - 6, 4);
    expect(result.clearanceMm!.max).toBeCloseTo(6.4 - 2 * inradius(3, 64), 4);
    expect(result.axis!.offsetMm).toBeLessThan(1e-3);
    expect(result.axis!.angleDeg).toBeLessThan(1e-3);
    expect(result.bore!.seedOffsetMm).toBeLessThan(1e-3);
    expect(result.boreIdentity).toMatchObject({
      status: "NOT_RUN",
      targetToleranceMm: null,
      candidateCounts: [],
    });
    expect(result.boreContinuity).toMatchObject({
      status: "NOT_RUN",
      maxGapMm: null,
      probeCount: 0,
    });
    expect(result.continuousBoreClearance).toMatchObject({
      status: "NOT_RUN",
      radiusFactor: null,
      guardRadiusMm: null,
    });
  });

  test("binds the declared bore only when one circular void is independently found", () => {
    const bore = tubeStl({ innerRadius: 0.2, outerRadius: 0.5, height: 4, segments: 32 });
    const shaft = prismStl({ radius: 0.15, height: 4, segments: 32, z0: 0 });
    const result = measureRevoluteFit({
      spec: spec({ boreIdentityToleranceMm: 0.25 }),
      connectionId: "joint",
      meshes: { bore, shaft },
      boreInstanceId: "bore-instance",
    });
    expect(result.status).toBe("MEASURED");
    expect(result.boreIdentity).toMatchObject({
      status: "BOUND",
      candidateCounts: [1, 1, 1],
      stationsBound: 3,
    });
    expect(result.boreIdentity.candidateOffsetsMm).toHaveLength(3);
    expect(result.boreIdentity.candidateOffsetsMm.every(offsets => offsets.length === 1 && offsets[0] < 1e-4)).toBe(true);
    expect(result.boreIdentity.maximumCenterOffsetMm).toBeLessThan(1e-4);
    expect(result.bore!.roleCheck?.status).toBe("OBSERVED");
    expect(result.bore!.roleCheck?.observedRole).toBe("bore");
  });

  test("same-size circular voids inside the explicit target tolerance are ambiguous", () => {
    const target = tubeStl({ innerRadius: 0.2, outerRadius: 0.5, height: 4, segments: 32 });
    const decoy = translateStl(target, 1.5, 0);
    const bore = mergeStl(target, decoy);
    const shaft = prismStl({ radius: 0.15, height: 4, segments: 32, z0: 0 });
    const narrow = measureRevoluteFit({
      spec: spec({ boreIdentityToleranceMm: 0.25 }),
      connectionId: "joint",
      meshes: { bore, shaft },
      boreInstanceId: "bore-instance",
    });
    expect(narrow.status).toBe("MEASURED");
    expect(narrow.boreIdentity.status).toBe("BOUND");
    expect(narrow.boreIdentity.candidateCounts).toEqual([1, 1, 1]);

    const broad = measureRevoluteFit({
      spec: spec({ boreIdentityToleranceMm: 2 }),
      connectionId: "joint",
      meshes: { bore, shaft },
      boreInstanceId: "bore-instance",
    });
    expect(broad.status).toBe("MEASURED");
    expect(broad.boreIdentity.status).toBe("AMBIGUOUS");
    expect(broad.boreIdentity.candidateCounts).toEqual([2]);
    expect(broad.boreIdentity.candidateOffsetsMm[0][0]).toBeLessThan(1e-4);
    expect(broad.boreIdentity.candidateOffsetsMm[0][1]).toBeCloseTo(1.5, 4);
    expect(broad.boreIdentity.reason).toContain("2 circular void candidates");

    const boundaryDecoy = mergeStl(target, translateStl(target, 1.5001, 0));
    const nearBoundary = measureRevoluteFit({
      spec: spec({ boreIdentityToleranceMm: 1.5 }),
      connectionId: "joint",
      meshes: { bore: boundaryDecoy, shaft },
      boreInstanceId: "bore-instance",
    });
    expect(nearBoundary.status).toBe("MEASURED");
    expect(nearBoundary.boreIdentity.status).toBe("AMBIGUOUS");
    expect(nearBoundary.boreIdentity.reason).toContain("classification guard");

    const separatedDecoy = mergeStl(target, translateStl(target, 1.5003, 0));
    const separated = measureRevoluteFit({
      spec: spec({ boreIdentityToleranceMm: 1.5 }),
      connectionId: "joint",
      meshes: { bore: separatedDecoy, shaft },
      boreInstanceId: "bore-instance",
    });
    expect(separated.boreIdentity.status).toBe("BOUND");
    expect(separated.boreIdentity.nearestOutsideOffsetMm).toBeCloseTo(1.5003, 3);
    expect(separated.boreIdentity.minimumOutsideMarginMm).toBeGreaterThan(separated.boreIdentity.classificationGuardMm);
  });

  test("between-station centre sampling detects a solid bridge and never claims full continuity", () => {
    const bore = tubeStl({ innerRadius: 0.2, outerRadius: 0.5, height: 4, segments: 32 });
    const shaft = prismStl({ radius: 0.15, height: 4, segments: 32, z0: 0 });
    const clear = measureRevoluteFit({
      spec: spec({ boreContinuityMaxGapMm: 0.25 }),
      connectionId: "joint",
      meshes: { bore, shaft },
      boreInstanceId: "bore-instance",
    });
    expect(clear.status).toBe("MEASURED");
    expect(clear.boreContinuity.status).toBe("PASS");
    expect(clear.boreContinuity.probeCount).toBe(10);
    expect(clear.boreContinuity.maximumProbeSpacingMm).toBeLessThanOrEqual(0.25);
    expect(clear.boreContinuity.coverage).toContain("does not prove continuous");

    const bridge = boxStl([-0.1, -0.1, 1.3], [0.1, 0.1, 1.5]);
    const obstructed = measureRevoluteFit({
      spec: spec({ boreContinuityMaxGapMm: 0.25 }),
      connectionId: "joint",
      meshes: { bore: mergeStl(bore, bridge), shaft },
      boreInstanceId: "bore-instance",
    });
    expect(obstructed.status).toBe("MEASURED");
    expect(obstructed.boreContinuity.status).toBe("FAIL");
    expect(obstructed.boreContinuity.reason).toContain("enters solid material");
    expect(obstructed.boreContinuity.interruptedAtMm?.[2]).toBeCloseTo(1.4, 4);

    const overBudget = measureRevoluteFit({
      spec: spec({ boreContinuityMaxGapMm: 0.0005 }),
      connectionId: "joint",
      meshes: { bore, shaft },
      boreInstanceId: "bore-instance",
      stationsMm: [0.5, 3.5],
    });
    expect(overBudget.status).toBe("MEASURED");
    expect(overBudget.boreContinuity.status).toBe("NOT_RUN");
    expect(overBudget.boreContinuity.reason).toContain("4096-probe budget");
  });

  test("radial continuity probes detect an off-centre bridge missed by the axis", () => {
    const tube = tubeStl({ innerRadius: 0.2, outerRadius: 0.5, height: 4, segments: 32 });
    const shaft = prismStl({ radius: 0.15, height: 4, segments: 32, z0: 0 });
    const offCentreBridge = boxStl([0.05, -0.1, 1.35], [0.19, 0.1, 1.45]);
    const obstructed = mergeStl(tube, offCentreBridge);
    const centreOnly = measureRevoluteFit({
      spec: spec({ boreContinuityMaxGapMm: 0.25 }),
      connectionId: "joint",
      meshes: { bore: obstructed, shaft },
      boreInstanceId: "bore-instance",
    });
    expect(centreOnly.boreContinuity.status).toBe("PASS");

    const radial = measureRevoluteFit({
      spec: spec({ boreContinuityMaxGapMm: 0.25, boreContinuityRadialSamples: 16 }),
      connectionId: "joint",
      meshes: { bore: obstructed, shaft },
      boreInstanceId: "bore-instance",
    });
    expect(radial.status).toBe("MEASURED");
    expect(radial.boreContinuity.status).toBe("FAIL");
    expect(radial.boreContinuity.radialSamples).toBe(16);
    expect(radial.boreContinuity.maximumSampledRadiusMm).toBeCloseTo(0.1791, 3);
    expect(radial.boreContinuity.interruptedRingRadiusMm).toBeGreaterThan(0);
    expect(radial.boreContinuity.interruptedAtMm?.[2]).toBeCloseTo(1.4, 4);
    expect(radial.boreContinuity.reason).toContain("radial bore probe");
  });

  test("triangle-cylinder certificates cover a continuous inner channel and reject entering triangles", () => {
    const tube = tubeStl({ innerRadius: 0.2, outerRadius: 0.5, height: 8, segments: 64 });
    const shaft = prismStl({ radius: 0.15, height: 8, segments: 64, z0: 0 });
    const clear = measureRevoluteFit({
      spec: spec({ boreContinuousClearanceRadiusFactor: 0.9 }),
      connectionId: "joint",
      meshes: { bore: tube, shaft },
      boreInstanceId: "bore-instance",
      stationsMm: [1, 7],
    });
    expect(clear.status).toBe("MEASURED");
    expect(clear.continuousBoreClearance.status).toBe("PASS");
    expect(clear.continuousBoreClearance.intervalsCertified).toBe(1);
    expect(clear.continuousBoreClearance.triangleSlicesTested).toBeGreaterThan(0);
    expect(clear.continuousBoreClearance.guardRadiusMm).toBeGreaterThan(0.17);
    expect(clear.continuousBoreClearance.guardRadiusMm).toBeLessThan(0.18);

    const obstructed = mergeStl(tube, boxStl([0.05, -0.1, 3], [0.19, 0.1, 4]));
    const failed = measureRevoluteFit({
      spec: spec({ boreContinuousClearanceRadiusFactor: 0.9 }),
      connectionId: "joint",
      meshes: { bore: obstructed, shaft },
      boreInstanceId: "bore-instance",
      stationsMm: [1, 7],
    });
    expect(failed.status).toBe("MEASURED");
    expect(failed.continuousBoreClearance.status).toBe("FAIL");
    expect(failed.continuousBoreClearance.intersection?.triangleIndex).toBeGreaterThanOrEqual(0);
  });

  test("a frozen band that the geometry does not meet fails, and a wider documented band passes", () => {
    const result = measureRevoluteFit({ spec: spec(), connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    const strict = assessFit(result, { connectionId: "joint", diametralClearanceMm: { min: 0.1, max: 0.3 } });
    expect(strict.status).toBe("FAIL");
    expect(strict.reason).toContain("outside the frozen");
    const documented = assessFit(result, { connectionId: "joint", diametralClearanceMm: { min: 0.35, max: 0.45 } });
    expect(documented.status).toBe("PASS");
  });

  test("declaring the shaft as the bore rejects its material role", () => {
    const result = measureRevoluteFit({ spec: spec(), connectionId: "joint", meshes, boreInstanceId: "shaft-instance" });
    expect(result.status).toBe("ERROR");
    expect(result.clearanceMm).toBeNull();
  });

  test("a translated instance is measured in the assembly frame", () => {
    const offset = [1, 0, 0, 0.12, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const result = measureRevoluteFit({ spec: spec({ shaftTransform: offset }), connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    expect(result.status).toBe("MEASURED");
    // The shaft axis moved 0.12 mm in x; the clearance is unchanged by translation.
    expect(result.axis!.offsetMm).toBeCloseTo(0.12, 3);
    expect(result.clearanceMm!.min).toBeCloseTo(2 * inradius(3.2, 64) - 6, 4);
  });

  test("a frame origin elsewhere on the same axis does not change the measured fit", () => {
    // The line is identical; only its parameterisation moved, so the result
    // must be the same. Comparing raw local offsets would break here.
    const shifted = { origin: [0, 0, 20] as [number, number, number], direction: [0, 0, 1] as [number, number, number] };
    const result = measureRevoluteFit({ spec: spec({ frameB: shifted }), connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    expect(result.status).toBe("MEASURED");
    expect(result.clearanceMm!.min).toBeCloseTo(2 * inradius(3.2, 64) - 6, 4);
    expect(result.clearanceMm!.max).toBeCloseTo(6.4 - 2 * inradius(3, 64), 4);
  });

  test("frames that do not describe one axis are refused", () => {
    const perpendicular = { origin: [0, 0, 0] as [number, number, number], direction: [1, 0, 0] as [number, number, number] };
    const result = measureRevoluteFit({ spec: spec({ frameB: perpendicular }), connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    expect(result.status).toBe("ERROR");
    expect(result.reason).toContain("one axis");
  });

  test("a connection without frames cannot be measured", () => {
    const result = measureRevoluteFit({ spec: spec({ frameB: null }), connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    expect(result.status).toBe("ERROR");
    expect(result.reason).toContain("frame on both instances");
    expect(assessFit(result, { connectionId: "joint", diametralClearanceMm: { min: 0, max: 1 } }).status).toBe("ERROR");
  });

  test("a missing mesh is NOT_RUN, never a pass", () => {
    const result = measureRevoluteFit({ spec: spec(), connectionId: "joint", meshes: { bore: meshes.bore }, boreInstanceId: "bore-instance" });
    expect(result.status).toBe("NOT_RUN");
    expect(assessFit(result, { connectionId: "joint", diametralClearanceMm: { min: 0, max: 1 } }).status).toBe("NOT_RUN");
  });

  test("a requirement for a different connection is refused", () => {
    const result = measureRevoluteFit({ spec: spec(), connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    expect(assessFit(result, { connectionId: "other", diametralClearanceMm: { min: 0, max: 1 } }).status).toBe("ERROR");
  });

  test("axis limits are only asserted when they are supplied", () => {
    const offset = [1, 0, 0, 0.12, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const result = measureRevoluteFit({ spec: spec({ shaftTransform: offset }), connectionId: "joint", meshes, boreInstanceId: "bore-instance" });
    const loose = assessFit(result, { connectionId: "joint", diametralClearanceMm: { min: 0.35, max: 0.45 } });
    expect(loose.status).toBe("PASS");
    const tight = assessFit(result, { connectionId: "joint", diametralClearanceMm: { min: 0.35, max: 0.45 }, maxAxisOffsetMm: 0.05 });
    expect(tight.status).toBe("FAIL");
    expect(tight.reason).toContain("axis offset");
  });
});
