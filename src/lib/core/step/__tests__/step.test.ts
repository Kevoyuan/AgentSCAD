import { describe, expect, test } from "bun:test";
import { boxStl, mergeStl, tubeStl } from "@/lib/geometry/__tests__/solids";
import { formatReal, parseReal } from "../format";
import {
  StepInputError,
  StepWriteError,
  analyzeShells,
  compareStepToMesh,
  parseStep,
  parseStl,
  weldMesh,
  writeStepFromStl,
} from "../index";

function stlFrom(triangles: number[][][]): Buffer {
  const buffer = Buffer.alloc(84 + 50 * triangles.length);
  buffer.writeUInt32LE(triangles.length, 80);
  triangles.forEach((triangle, index) => {
    const start = 84 + 50 * index + 12;
    triangle.forEach((vertex, v) => vertex.forEach((value, k) => buffer.writeFloatLE(value, start + v * 12 + k * 4)));
  });
  return buffer;
}

function flipWinding(stl: Buffer): Buffer {
  const copy = Buffer.from(stl);
  for (let triangle = 0; triangle < copy.readUInt32LE(80); triangle += 1) {
    const base = 84 + triangle * 50 + 12;
    const second = Buffer.from(copy.subarray(base + 12, base + 24));
    const third = Buffer.from(copy.subarray(base + 24, base + 36));
    third.copy(copy, base + 12);
    second.copy(copy, base + 24);
  }
  return copy;
}

const CUBE = boxStl([0, 0, 0], [10, 20, 30]);
const OPEN_QUAD = stlFrom([
  [[0, 0, 0], [10, 0, 0], [10, 10, 0]],
  [[0, 0, 0], [10, 10, 0], [0, 10, 0]],
]);

describe("ISO 10303-21 real formatting", () => {
  test("always writes a decimal point and an uppercase exponent", () => {
    expect(formatReal(0)).toBe("0.");
    expect(formatReal(5)).toBe("5.");
    expect(formatReal(1.5)).toBe("1.5");
    expect(formatReal(-0.25)).toBe("-0.25");
    expect(formatReal(1e-7)).toBe("1.E-7");
    expect(formatReal(123456789)).toBe("123456789.");
    expect(formatReal(1.5e21)).toBe("1.5E21");
  });

  test("round-trips through the reader", () => {
    for (const value of [0, 5, 1.5, -0.25, 1e-7, 123456789, 1.5e21, 0.1, -1234.5678]) {
      expect(parseReal(formatReal(value))).toBeCloseTo(value, 6);
    }
  });
});

describe("STL input", () => {
  test("reads binary STL", () => {
    const mesh = parseStl(CUBE);
    expect(mesh.triangleCount).toBe(12);
  });

  test("reads ASCII STL", () => {
    const ascii = [
      "solid part",
      "  facet normal 0 0 -1",
      "    outer loop",
      "      vertex 0 0 0",
      "      vertex 0 1 0",
      "      vertex 1 1 0",
      "    endloop",
      "  endfacet",
      "  facet normal 0 0 1",
      "    outer loop",
      "      vertex 1.5e+01 -2.5E-03 4",
      "      vertex 0 1 0",
      "      vertex 0 0 0",
      "    endloop",
      "  endfacet",
      "endsolid part",
      "",
    ].join("\n");
    const mesh = parseStl(Buffer.from(ascii, "utf8"));
    expect(mesh.triangleCount).toBe(2);
    expect(mesh.coordinates[9]).toBeCloseTo(15, 6);
    expect(mesh.coordinates[10]).toBeCloseTo(-0.0025, 9);
  });

  test("rejects input that is neither layout", () => {
    expect(() => parseStl(Buffer.alloc(0))).toThrow(StepInputError);
    expect(() => parseStl(Buffer.from("hello world", "utf8"))).toThrow(StepInputError);
    expect(() => parseStl(Buffer.from("solid empty\nendsolid empty\n", "utf8"))).toThrow(StepInputError);
  });
});

describe("welding and topology", () => {
  test("a box welds to eight vertices and twelve triangles", () => {
    const welded = weldMesh(parseStl(CUBE));
    expect(welded.vertexCount).toBe(8);
    expect(welded.triangleCount).toBe(12);
    expect(welded.droppedDegenerate).toBe(0);
  });

  test("collapsed triangles are dropped", () => {
    const stl = mergeStl(CUBE, stlFrom([[[0, 0, 0], [0, 0, 0], [1, 1, 1]]]));
    const welded = weldMesh(parseStl(stl));
    expect(welded.triangleCount).toBe(12);
    expect(welded.droppedDegenerate).toBe(1);
  });

  test("vertices that differ only by float32 rounding weld", () => {
    const welded = weldMesh(parseStl(CUBE), 1e-3);
    expect(welded.vertexCount).toBe(8);
  });

  test("a box is one closed outward shell with the expected volume", () => {
    const topology = analyzeShells(weldMesh(parseStl(CUBE)));
    expect(topology.closedShellCount).toBe(1);
    expect(topology.openShellCount).toBe(0);
    expect(topology.boundaryEdgeCount).toBe(0);
    expect(topology.shells[0].orientation).toBe("outward");
    expect(topology.shells[0].signedVolumeMm3).toBeCloseTo(6000, 3);
  });

  test("separate solids stay separate shells", () => {
    const stl = mergeStl(CUBE, boxStl([100, 0, 0], [110, 10, 10]));
    const topology = analyzeShells(weldMesh(parseStl(stl)));
    expect(topology.closedShellCount).toBe(2);
  });

  test("a quad is an open shell with four boundary edges", () => {
    const topology = analyzeShells(weldMesh(parseStl(OPEN_QUAD)));
    expect(topology.closedShellCount).toBe(0);
    expect(topology.openShellCount).toBe(1);
    expect(topology.boundaryEdgeCount).toBe(4);
    expect(topology.shells[0].orientation).toBe("not_applicable");
    expect(topology.shells[0].signedVolumeMm3).toBeNull();
  });

  test("three triangles on one edge are non-manifold", () => {
    const stl = stlFrom([
      [[0, 0, 0], [10, 0, 0], [0, 10, 0]],
      [[0, 0, 0], [10, 0, 0], [0, 0, 10]],
      [[0, 0, 0], [10, 0, 0], [0, -10, 0]],
    ]);
    const topology = analyzeShells(weldMesh(parseStl(stl)));
    expect(topology.openShellCount).toBe(1);
    expect(topology.nonManifoldEdgeCount).toBe(1);
  });

  test("a tube is one closed shell", () => {
    const topology = analyzeShells(weldMesh(parseStl(tubeStl({ outerRadius: 10, innerRadius: 5, height: 8, segments: 24 }))));
    expect(topology.closedShellCount).toBe(1);
  });
});

describe("STEP writer", () => {
  test("a box becomes one faceted B-rep solid that reads back", () => {
    const result = writeStepFromStl(CUBE, { timestamp: "2026-01-01T00:00:00", productName: "test-box" });
    expect(result.representation).toBe("faceted_brep");
    expect(result.closedShellCount).toBe(1);
    expect(result.faceCount).toBe(12);
    expect(result.vertexCount).toBe(8);
    expect(result.units).toBe("mm");
    expect(result.limitations.join(" ")).toContain("faceted B-rep");
    expect(result.step).toContain("FACETED_BREP");
    expect(result.step).toContain("CLOSED_SHELL");
    expect(result.step).toContain("FACE_SURFACE");
    expect(result.step).toContain("POLY_LOOP");
    expect(result.step).toContain("SI_UNIT(.MILLI.,.METRE.)");

    const parsed = parseStep(result.step);
    expect(parsed.errors).toEqual([]);
    expect(parsed.ok).toBe(true);
    expect(parsed.schema).toBe("AP214");
    expect(parsed.units).toBe("mm");
    expect(parsed.representation).toBe("faceted_brep");
    expect(parsed.faceCount).toBe(12);
    expect(parsed.closedShellCount).toBe(1);
    expect(parsed.bounds?.min).toEqual([0, 0, 0]);
    expect(parsed.bounds?.max).toEqual([10, 20, 30]);
    expect(parsed.shells[0].orientation).toBe("outward");
    expect(parsed.shells[0].signedVolumeMm3).toBeCloseTo(6000, 3);
    expect(compareStepToMesh(parsed, weldMesh(parseStl(CUBE)))).toEqual([]);
  });

  test("coplanar faces share one plane", () => {
    const result = writeStepFromStl(CUBE, { timestamp: "2026-01-01T00:00:00" });
    const planeLines = result.step.split("\n").filter((line) => / = PLANE\(/.test(line));
    expect(planeLines).toHaveLength(6);
  });

  test("oblique float32 facets remain coplanar after STEP serialization", () => {
    const triangle = [
      [370.5086975097656, 277.9921875, 259.13897705078125],
      [191.2300262451172, 455.1278076171875, 118.93641662597656],
      [327.8424072265625, 370.1540222167969, 304.9630126953125],
    ];
    const stl = stlFrom([triangle]);
    const parsed = parseStep(writeStepFromStl(stl).step);
    expect(parsed.errors).toEqual([]);
    expect(parsed.shells[0].offPlaneCount).toBe(0);
    expect(compareStepToMesh(parsed, weldMesh(parseStl(stl)))).toEqual([]);
  });

  test("the reader still rejects a point actually displaced from its declared plane", () => {
    const { step } = writeStepFromStl(OPEN_QUAD);
    const modified = step.replace("CARTESIAN_POINT('',(10.,10.,0.))", "CARTESIAN_POINT('',(10.,10.,0.01))");
    expect(modified).not.toBe(step);
    expect(parseStep(modified).errors.join(" ")).toContain("vertex off the declared plane");
  });

  test("AP203 is selectable", () => {
    const result = writeStepFromStl(CUBE, { schema: "AP203", timestamp: "2026-01-01T00:00:00" });
    expect(result.step).toContain("CONFIG_CONTROL_DESIGN");
    expect(parseStep(result.step).schema).toBe("AP203");
  });

  test("the same input and timestamp produce the same bytes", () => {
    const options = { timestamp: "2026-01-01T00:00:00" };
    expect(writeStepFromStl(CUBE, options).sha256).toBe(writeStepFromStl(CUBE, options).sha256);
  });

  test("an open mesh is exported as a surface model, never as a solid", () => {
    const result = writeStepFromStl(OPEN_QUAD, { timestamp: "2026-01-01T00:00:00" });
    expect(result.representation).toBe("shell_based_surface_model");
    expect(result.openShellCount).toBe(1);
    expect(result.step).toContain("OPEN_SHELL");
    expect(result.step).toContain("SHELL_BASED_SURFACE_MODEL");
    expect(result.step).not.toContain("FACETED_BREP(");
    expect(result.limitations.join(" ")).toContain("not closed 2-manifolds");
    const parsed = parseStep(result.step);
    expect(parsed.ok).toBe(true);
    expect(parsed.openShellCount).toBe(1);
    expect(parsed.shells[0].boundaryEdgeCount).toBe(4);
  });

  test("a quad that shares an edge with the box joins its shell and makes it open", () => {
    // The quad uses the box edge from (0,0,0) to (10,0,0), so the two are one
    // edge-connected shell. A solid cannot be claimed for the result.
    const result = writeStepFromStl(mergeStl(CUBE, OPEN_QUAD), { timestamp: "2026-01-01T00:00:00" });
    expect(result.representation).toBe("shell_based_surface_model");
    expect(result.closedShellCount).toBe(0);
    expect(result.openShellCount).toBe(1);
  });

  test("a closed and a detached open shell in one mesh are reported as mixed", () => {
    const detached = stlFrom([
      [[0, 0, 100], [10, 0, 100], [10, 10, 100]],
      [[0, 0, 100], [10, 10, 100], [0, 10, 100]],
    ]);
    const result = writeStepFromStl(mergeStl(CUBE, detached), { timestamp: "2026-01-01T00:00:00" });
    expect(result.representation).toBe("mixed");
    const parsed = parseStep(result.step);
    expect(parsed.ok).toBe(true);
    expect(parsed.closedShellCount).toBe(1);
    expect(parsed.openShellCount).toBe(1);
  });

  test("preserves a 992 mm³ body with one oriented inner shell, including whole-body inversion", () => {
    const outer = boxStl([0, 0, 0], [10, 10, 10]);
    const cavity = boxStl([4, 4, 4], [6, 6, 6]);
    const hollow = mergeStl(outer, flipWinding(cavity));
    const topology = analyzeShells(weldMesh(parseStl(hollow)));
    expect(topology.shells.map(shell => shell.signedVolumeMm3)).toEqual([1000, -8]);
    for (const mesh of [hollow, flipWinding(hollow)]) {
      for (const compactPlanarPairs of [false, true]) {
        const out = writeStepFromStl(mesh, { compactPlanarPairs });
        expect(out.representation).toBe("advanced_brep");
        expect(out.step).toContain("EDGE_LOOP");
        expect(out.step).toContain("ADVANCED_FACE");
        expect(out.step).toContain("BREP_WITH_VOIDS");
        expect(out).toMatchObject({ solidCount: 1, closedShellCount: 2, voidCount: 1, materialVolumeMm3: 992 });
        const parsed = parseStep(out.step);
        expect(parsed.errors).toEqual([]);
        expect(parsed.solids[0].materialVolumeMm3).toBeCloseTo(992, 10);
        expect(compareStepToMesh(parsed, weldMesh(parseStl(mesh)))).toEqual([]);
      }
    }
  });

  test("supports separated rectangular voids off origin and preserves other solids", () => {
    const offset = (a: [number, number, number], b: [number, number, number]) =>
      boxStl([a[0] + 1e6, a[1] - 2e6, a[2] + 3e6], [b[0] + 1e6, b[1] - 2e6, b[2] + 3e6]);
    const outer = offset([0, 0, 0], [30, 20, 10]);
    const v1 = offset([2, 2, 2], [7, 5, 6]);
    const v2 = offset([9, 3, 2], [15, 7, 6]);
    const detached = offset([40, 0, 0], [42, 4, 1]);
    const input = mergeStl(outer, flipWinding(v1), flipWinding(v2), detached);
    const out = writeStepFromStl(input);
    expect(out).toMatchObject({ solidCount: 2, closedShellCount: 4, voidCount: 2, materialVolumeMm3: 5852 });
    const parsed = parseStep(out.step);
    expect(parsed.errors).toEqual([]);
    expect(parsed.solids.map(solid => solid.materialVolumeMm3)).toEqual([5844, 8]);
    expect(compareStepToMesh(parsed, weldMesh(parseStl(input)))).toEqual([]);
  });

  test("refuses ambiguous, touching, overlapping and non-box cavities", () => {
    const outer = boxStl([0, 0, 0], [10, 10, 10]);
    const v1 = flipWinding(boxStl([1, 1, 1], [5, 5, 5]));
    const otherVoids = [
      flipWinding(boxStl([5, 2, 2], [8, 8, 8])),
      flipWinding(boxStl([4, 2, 2], [8, 8, 8])),
      flipWinding(boxStl([8, 2, 2], [12, 8, 8])),
    ];
    for (const v2 of otherVoids) expect(() => writeStepFromStl(mergeStl(outer, v1, v2))).toThrow(/STEP_NESTED_SHELL_UNSUPPORTED/);
    const cavityInCurvedContainer = mergeStl(
      tubeStl({ outerRadius: 10, innerRadius: 3, height: 8, segments: 24 }),
      flipWinding(boxStl([5, 1, 2], [7, 3, 4])),
    );
    expect(() => writeStepFromStl(cavityInCurvedContainer)).toThrow(/STEP_NESTED_SHELL_UNSUPPORTED/);
    // Material island inside a void is a second nesting level, not a separate
    // disjoint box. This deliberately does not infer a third boundary parity.
    expect(() => writeStepFromStl(mergeStl(outer, v1, boxStl([2, 2, 2], [3, 3, 3]))))
      .toThrow(/STEP_NESTED_SHELL_UNSUPPORTED/);
  });

  test("readback rejects altered void orientation or an omitted void link", () => {
    const outer = boxStl([0, 0, 0], [10, 10, 10]);
    const cavity = flipWinding(boxStl([4, 4, 4], [6, 6, 6]));
    const { step } = writeStepFromStl(mergeStl(outer, cavity));
    const inverted = step.replace(/(ORIENTED_CLOSED_SHELL[^;]*),\.F\.\);/, "$1,.T.);");
    expect(inverted).not.toBe(step);
    expect(parseStep(inverted).errors.join(" ")).toContain("orientation FALSE");
    const omitted = step.replace(/BREP_WITH_VOIDS\(([^,]+),(#\d+),\(#\d+\)\);/, "MANIFOLD_SOLID_BREP($1,$2);");
    expect(omitted).not.toBe(step);
    expect(parseStep(omitted).errors.join(" ")).toContain("not bound to a solid");
  });

  test("an independent inward component can still be re-oriented without discarding either body", () => {
    const detached = flipWinding(boxStl([21, 21, 31], [23, 23, 33]));
    const out = writeStepFromStl(mergeStl(CUBE, detached));
    expect(out.closedShellCount).toBe(2);
    expect(out.reorientedShellCount).toBe(1);
    expect(parseStep(out.step).shells.map(shell => shell.signedVolumeMm3)).toEqual([6000, 8]);
  });

  test("an inward shell is re-oriented outward and the change is recorded", () => {
    const result = writeStepFromStl(flipWinding(CUBE), { timestamp: "2026-01-01T00:00:00" });
    expect(result.reorientedShellCount).toBe(1);
    expect(result.limitations.join(" ")).toContain("re-oriented outward");
    const parsed = parseStep(result.step);
    expect(parsed.ok).toBe(true);
    expect(parsed.shells[0].orientation).toBe("outward");
    expect(parsed.shells[0].signedVolumeMm3).toBeCloseTo(6000, 3);
  });

  test("degenerate triangles are dropped and reported", () => {
    const stl = mergeStl(CUBE, stlFrom([[[0, 0, 0], [0, 0, 0], [1, 1, 1]]]));
    const result = writeStepFromStl(stl, { timestamp: "2026-01-01T00:00:00" });
    expect(result.droppedDegenerateTriangles).toBe(1);
    expect(result.faceCount).toBe(12);
    expect(result.limitations.join(" ")).toContain("degenerate");
  });

  test("drops an exactly collinear facet without rejecting an intact solid", () => {
    const collinear = stlFrom([[[0, 0, 0], [5, 0, 0], [10, 0, 0]]]);
    const result = writeStepFromStl(mergeStl(CUBE, collinear));
    expect(result.droppedDegenerateTriangles).toBe(1);
    expect(result.faceCount).toBe(12);
    const parsed = parseStep(result.step);
    expect(parsed.ok).toBe(true);
    expect(parsed.closedShellCount).toBe(1);
  });

  test("does not discard a narrow but nonzero triangular face", () => {
    const thin = stlFrom([[[0, 0, 0], [5, 0.00001, 0], [10, 0, 0]]]);
    const result = writeStepFromStl(thin);
    expect(result.droppedDegenerateTriangles).toBe(0);
    expect(result.faceCount).toBe(1);
    expect(result.openShellCount).toBe(1);
  });

  test("subdivides only a collinear seam with exact opposed boundary evidence", () => {
    const raw = parseStl(CUBE).coordinates;
    const faces = Array.from({ length: raw.length / 9 }, (_, i) =>
      [0, 3, 6].map(offset => Array.from(raw.slice(9 * i + offset, 9 * i + offset + 3))),
    );
    const [a, b, c] = faces.shift()!;
    const middle = a.map((value, i) => (value + b[i]) / 2);
    const split = [...faces, [a, middle, c], [middle, b, c]];
    const unwitnessed = writeStepFromStl(stlFrom(split));
    expect(unwitnessed.closedShellCount).toBe(0);
    const repaired = writeStepFromStl(stlFrom([...split, [a, b, middle]]));
    expect(repaired.closedShellCount).toBe(1);
    expect(repaired.openShellCount).toBe(0);
    expect(repaired.limitations.join(" ")).toContain("exact edge subdivision");
    const parsed = parseStep(repaired.step);
    expect(parsed.ok).toBe(true);
    expect(parsed.shells[0].signedVolumeMm3).toBeCloseTo(6000, 5);
  });

  test("the triangle budget is enforced", () => {
    expect(() => writeStepFromStl(CUBE, { maxTriangles: 5 })).toThrow(StepWriteError);
  });

  test("an empty mesh is refused", () => {
    const collapsed = stlFrom([[[0, 0, 0], [0, 0, 0], [0, 0, 0]]]);
    expect(() => writeStepFromStl(collapsed)).toThrow(StepInputError);
  });
});

describe("STEP reader", () => {
  const step = writeStepFromStl(CUBE, { timestamp: "2026-01-01T00:00:00" }).step;

  test("a missing entity is reported as an unresolved reference", () => {
    const lines = step.split("\n");
    const index = lines.findIndex((line) => / = POLY_LOOP\(/.test(line));
    expect(index).toBeGreaterThan(-1);
    lines.splice(index, 1);
    const parsed = parseStep(lines.join("\n"));
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/does not resolve|missing loop/);
  });

  test("a reversed loop breaks the shell", () => {
    const reversed = step.replace(/(#\d+ = POLY_LOOP\('',\()(#\d+),(#\d+),(#\d+)(\)\);)/, "$1$4,$3,$2$5");
    expect(reversed).not.toBe(step);
    const parsed = parseStep(reversed);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.length).toBeGreaterThan(0);
  });

  test("a truncated file is rejected", () => {
    const parsed = parseStep(step.slice(0, Math.floor(step.length / 2)));
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toContain("END-ISO-10303-21");
  });

  test("a file without the exchange header is rejected", () => {
    expect(parseStep("not a step file").ok).toBe(false);
  });

  test("the reader refuses to promote an open shell to a solid", () => {
    const open = parseStep(writeStepFromStl(OPEN_QUAD, { timestamp: "2026-01-01T00:00:00" }).step);
    expect(open.closedShellCount).toBe(0);
    expect(open.representation).toBe("shell_based_surface_model");
  });
});

describe("drawing STEP preflight", () => {
  const separate = mergeStl(CUBE, boxStl([20, 0, 0], [22, 3, 5]));
  const options = { timestamp: "2026-01-01T00:00:00", closedSolids: 1 };

  test("single solid includes proven voids without changing STEP bytes", () => {
    const hollow = mergeStl(CUBE, flipWinding(boxStl([2, 2, 2], [4, 4, 4])));
    const checked = writeStepFromStl(hollow, options);
    expect(checked.step).toBe(writeStepFromStl(hollow, { timestamp: options.timestamp }).step);
    expect(checked.preflight).toMatchObject({ status: "PASS", closedShells: 2, solidCount: 1, voidCount: 1 });
  });

  test("explicit and unspecified multi-solid counts stay distinct", () => {
    expect(writeStepFromStl(separate, { closedSolids: "any" }).solidCount).toBe(2);
    expect(writeStepFromStl(separate, { closedSolids: 2 }).solidCount).toBe(2);
    // The topology refusal must happen before the writer's byte budget.
    expect(() => writeStepFromStl(separate, { ...options, maxBytes: 1 })).toThrow(/STEP_SOLID_COUNT_MISMATCH/);
    expect(() => writeStepFromStl(CUBE, { closedSolids: 2 })).toThrow(/STEP_SOLID_COUNT_MISMATCH/);
  });

  test("mixed and wrongly wound shells supply bounded witnesses instead of a surface export", () => {
    const mixed = mergeStl(CUBE, ...Array.from({ length: 20 }, (_, i) =>
      stlFrom([[[0,0,i+50], [10,0,i+50], [0,5,i+50]]])));
    const flipped = Buffer.from(CUBE);
    const start = 84 + 12;
    const second = Buffer.from(flipped.subarray(start+12, start+24));
    flipped.copy(flipped, start+12, start+24, start+36);
    second.copy(flipped, start+24);
    for (const [mesh, code, kind] of [
      [mixed, "STEP_OPEN_SHELL", "boundary"],
      [flipped, "STEP_NO_SOLID", "winding"],
    ] as const) {
      expect(writeStepFromStl(mesh).openShellCount).toBeGreaterThan(0);
      let refusal;
      try { writeStepFromStl(mesh, options); } catch (error) {
        if (!(error instanceof StepWriteError)) throw error;
        refusal = error.preflight;
      }
      expect(refusal).toMatchObject({ status: "MISMATCH", failure: code, solidCount: null });
      expect(refusal?.edgeSamples[0].kind).toBe(kind);
      expect(refusal?.edgeSamples.length).toBeLessThanOrEqual(6);
      expect(refusal?.shellSamples.length).toBeLessThanOrEqual(8);
      if (mesh === mixed) expect(refusal?.truncated).toBe(true);
    }
  });

  test("an unproven cavity is not reported as disconnected material", () => {
    const nested = mergeStl(tubeStl({ outerRadius: 10, innerRadius: 3, height: 8, segments: 24 }),
      flipWinding(boxStl([5, 1, 2], [7, 3, 4])));
    let refusal;
    try { writeStepFromStl(nested, options); } catch (error) {
      if (!(error instanceof StepWriteError)) throw error;
      refusal = error.preflight;
    }
    expect(refusal).toMatchObject({ status: "INCONCLUSIVE", failure: "STEP_NESTED_SHELL_UNSUPPORTED",
      closedShells: 2, solidCount: null, voidCount: null });
  });
});
