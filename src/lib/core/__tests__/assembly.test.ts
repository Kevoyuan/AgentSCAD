import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  exitCodeForResponse,
  type AgentScadResponse,
} from "@/lib/core/contracts";
import type { EvidenceStatus } from "@/lib/core/contracts/evidence";
import type { AgentScadErrorCode } from "@/lib/core/contracts/errors";
import { runOperation } from "@/lib/core/run-operation";
import type { AssemblyInspectResult } from "@/lib/core/assembly/inspect";
import type { AssemblyVerifyResult } from "@/lib/core/assembly/verify";
import type {
  AssemblyClearanceResult,
  AssemblyCollisionResult,
  AssemblyMotionResult,
  AssemblyRemovalResult,
  AssemblyToolAccessResult,
} from "@/lib/core/assembly/checks";
import type { VerifiedAssemblyBundle } from "@/lib/assembly/verify-assembly-bundle";
import { buildAssemblyBundle } from "@/lib/assembly/assembly-bundle";

/**
 * Unit coverage for the eight assembly operations exposed through runOperation.
 *
 * Everything here is deterministic and local: the two-part-hinge fixture ships
 * prebuilt binary STLs, and the bundle test builds a real ZIP in memory from
 * stubbed renderer output. No OpenSCAD, network, model provider or database is
 * involved.
 */

const repoRoot = process.cwd();
const FIXTURE_DIR = path.join("examples", "verify", "two-part-hinge");
const FIXTURE_SPEC = path.join(FIXTURE_DIR, "verify.json");

function run<T>(
  operation: string,
  input: unknown,
  workspace: string,
): Promise<AgentScadResponse<T>> {
  return runOperation<T>(operation, input, { workspace });
}

function resultOf<T>(response: AgentScadResponse<T>): T {
  if (response.result === null) {
    throw new Error(
      "Expected a result, received none. Errors: " + JSON.stringify(response.errors),
    );
  }
  return response.result;
}

/** id -> status, ignoring ordering so assertions stay readable. */
function statusMap(response: AgentScadResponse<unknown>): Record<string, EvidenceStatus> {
  const map: Record<string, EvidenceStatus> = {};
  for (const entry of response.evidence) map[entry.id] = entry.status;
  return map;
}

function expectInputError(response: AgentScadResponse<unknown>, code: AgentScadErrorCode): void {
  expect(response.success).toBe(false);
  expect(response.status).toBe("FAILED");
  expect(response.errors[0]?.code).toBe(code);
}

/**
 * The statuses the two-part-hinge fixture actually produces. NOT_RUN rows stay
 * NOT_RUN: in particular the requirements layer is never promoted to PASS.
 */
const VERIFY_EVIDENCE: Record<string, EvidenceStatus> = {
  "verify:requirements": "NOT_RUN",
  "verify:identity": "PASS",
  "verify:geometry": "NOT_RUN",
  "verify:topology": "PASS",
  "verify:assembly": "NOT_RUN",
  "verify:assemblyPath": "NOT_RUN",
  "verify:reconstruction": "PASS",
  "verify:jointFrames": "PASS",
  "verify:disassembly": "PASS",
  "verify:motion": "NOT_RUN",
  "verify:rigidMotion": "PASS",
  "verify:sourceMotion": "NOT_RUN",
  "verify:physical": "NOT_RUN",
  "verify:fit:hinge": "PASS",
};

let tempRoot = "";
let fixtureWorkspace = "";

beforeAll(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-assembly-unit-"));
  fixtureWorkspace = path.join(tempRoot, "fixture");
  await fs.mkdir(fixtureWorkspace, { recursive: true });
  for (const file of ["verify.json", "base.stl", "pin.stl", "assembly.stl"]) {
    await fs.copyFile(
      path.join(repoRoot, FIXTURE_DIR, file),
      path.join(fixtureWorkspace, file),
    );
  }
  // A raw specification (no bundle "parts" map) so that a missing STL path is
  // observable, and a parts directory that resolves <partId>.stl.
  const bundle = JSON.parse(
    await fs.readFile(path.join(fixtureWorkspace, "verify.json"), "utf8"),
  ) as { spec: unknown };
  await fs.writeFile(
    path.join(fixtureWorkspace, "spec.json"),
    JSON.stringify(bundle.spec),
  );
  await fs.mkdir(path.join(fixtureWorkspace, "parts"));
  for (const file of ["base.stl", "pin.stl"]) {
    await fs.copyFile(
      path.join(fixtureWorkspace, file),
      path.join(fixtureWorkspace, "parts", file),
    );
  }
  await fs.writeFile(path.join(fixtureWorkspace, "not-an-stl.stl"), "not a binary STL\n");
});

afterAll(async () => {
  if (tempRoot.length > 0) {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

describe("assembly.inspect", () => {
  test("summarises parts, instances and connections without emitting evidence", async () => {
    const response = await run<AssemblyInspectResult>(
      "assembly.inspect",
      { specPath: FIXTURE_SPEC },
      repoRoot,
    );
    expect(response.success).toBe(true);
    expect(response.status).toBe("COMPLETED");
    expect(response.evidence).toHaveLength(0);

    const result = resultOf(response);
    expect(result.units).toBe("mm");
    expect(result.coordinateSystem).toBe("right-handed");
    expect(result.groundedInstanceId).toBe("base1");
    expect(result.counts.parts).toBe(2);
    expect(result.counts.instances).toBe(2);
    expect(result.counts.connections).toBe(1);
    expect(result.counts.subassemblies).toBe(0);
    expect(result.parts.map((part) => part.id)).toEqual(["base", "pin"]);
    expect(result.instances.map((instance) => instance.id)).toEqual(["base1", "pin1"]);
    expect(result.connections[0]).toMatchObject({
      id: "hinge",
      type: "revolute",
      a: "base1",
      b: "pin1",
      boreInstanceId: "base1",
      fitStationsMm: [-3, 0, 3],
    });
    expect(result.requirements.generatedPartIds).toEqual(["base", "pin"]);
    expect(result.requirements.measurableConnectionIds).toEqual(["hinge"]);
    expect(result.requirements.hasToolAccess).toBe(false);
  });

  test("reports file availability for each generated part mesh", async () => {
    const response = await run<AssemblyInspectResult>(
      "assembly.inspect",
      { specPath: FIXTURE_SPEC },
      repoRoot,
    );
    const result = resultOf(response);
    const base = result.parts.find((part) => part.id === "base");
    const pin = result.parts.find((part) => part.id === "pin");
    expect(base?.mesh).not.toBeNull();
    expect(pin?.mesh).not.toBeNull();
    expect(base?.mesh?.exists).toBe(true);
    expect(pin?.mesh?.exists).toBe(true);
    expect(base?.mesh?.path).toBe("examples/verify/two-part-hinge/base.stl");
    expect(pin?.mesh?.path).toBe("examples/verify/two-part-hinge/pin.stl");
    expect(base?.mesh?.bytes).toBeGreaterThan(0);
  });
});

describe("assembly.verify", () => {
  test("returns a summary by default and the internals on detail:full", async () => {
    const summary = await run<AssemblyVerifyResult>(
      "assembly.verify",
      { specPath: FIXTURE_SPEC },
      repoRoot,
    );
    expect(summary.success).toBe(true);
    const summaryResult = resultOf(summary);
    expect(summaryResult.detail).toBe("summary");
    expect(summaryResult).not.toHaveProperty("manifest");
    expect(summaryResult).not.toHaveProperty("identity");
    expect(summaryResult).not.toHaveProperty("kinematics");
    expect(summaryResult).not.toHaveProperty("reconstruction");
    expect(summaryResult).not.toHaveProperty("fitsFull");
    expect(summaryResult.fits).toHaveLength(1);

    const full = await run<AssemblyVerifyResult>(
      "assembly.verify",
      { specPath: FIXTURE_SPEC, detail: "full" },
      repoRoot,
    );
    expect(full.success).toBe(true);
    const fullResult = resultOf(full);
    expect(fullResult.detail).toBe("full");
    expect(fullResult).toHaveProperty("manifest");
    expect(fullResult).toHaveProperty("identity");
    expect(fullResult).toHaveProperty("kinematics");
    expect(fullResult).toHaveProperty("reconstruction");
    expect(fullResult.fitsFull).toHaveLength(1);
  });

  test("reports every measured evidence layer without promoting requirements", async () => {
    const response = await run<AssemblyVerifyResult>(
      "assembly.verify",
      { specPath: FIXTURE_SPEC },
      repoRoot,
    );
    expect(statusMap(response)).toEqual(VERIFY_EVIDENCE);
    const result = resultOf(response);
    expect(result.evidence["requirements"]?.status).toBe("NOT_RUN");
    expect(result.fits).toHaveLength(1);
    expect(result.fits[0]?.connectionId).toBe("hinge");
    expect(result.fits[0]?.status).toBe("PASS");
    expect(result.fits[0]?.measuredStatus).toBe("PASS");
  });

  test("warns that no user-confirmed requirement contract was supplied", async () => {
    const response = await run<AssemblyVerifyResult>(
      "assembly.verify",
      { specPath: FIXTURE_SPEC },
      repoRoot,
    );
    expect(
      response.warnings.some((warning) =>
        warning.includes("No user-confirmed requirement contract was supplied"),
      ),
    ).toBe(true);
    const result = resultOf(response);
    expect(result.contract.evidenceCurrent).toBeNull();
  });

  test("writes a verify-report artifact and refuses to overwrite it without overwrite:true", async () => {
    const input = { specPath: "verify.json", reportPath: "verify-report.json" };
    const first = await run<AssemblyVerifyResult>(
      "assembly.verify",
      input,
      fixtureWorkspace,
    );
    expect(first.success).toBe(true);
    expect(first.artifacts[0]?.type).toBe("verify-report");
    expect(first.artifacts[0]?.path).toBe("verify-report.json");
    const report = JSON.parse(
      await fs.readFile(path.join(fixtureWorkspace, "verify-report.json"), "utf8"),
    ) as { schemaVersion?: unknown };
    expect(typeof report.schemaVersion).toBe("string");

    const second = await run<AssemblyVerifyResult>(
      "assembly.verify",
      input,
      fixtureWorkspace,
    );
    expectInputError(second, "CONFLICT");

    const third = await run<AssemblyVerifyResult>(
      "assembly.verify",
      { ...input, overwrite: true },
      fixtureWorkspace,
    );
    expect(third.success).toBe(true);
    expect(third.artifacts[0]?.type).toBe("verify-report");
  });

  test("reflects strict mode in the result and the exit code", async () => {
    const loose = await run<AssemblyVerifyResult>(
      "assembly.verify",
      { specPath: FIXTURE_SPEC },
      repoRoot,
    );
    const strict = await run<AssemblyVerifyResult>(
      "assembly.verify",
      { specPath: FIXTURE_SPEC, strict: true },
      repoRoot,
    );
    expect(resultOf(loose).strict).toBe(false);
    expect(resultOf(strict).strict).toBe(true);
    expect(exitCodeForResponse(loose)).toBe(0);
    expect(exitCodeForResponse(strict, { strict: true })).toBe(6);
  });
});

describe("assembly.collision", () => {
  test("reports the declared-pose collision evidence", async () => {
    const response = await run<AssemblyCollisionResult>(
      "assembly.collision",
      { specPath: FIXTURE_SPEC },
      repoRoot,
    );
    expect(response.success).toBe(true);
    expect(statusMap(response)).toEqual({ "collision:declared-pose": "PASS" });
    const result = resultOf(response);
    expect(result.status).toBe("PASS");
  });

  test("rejects an STL path for an unknown part as INVALID_INPUT", async () => {
    const response = await run<AssemblyCollisionResult>(
      "assembly.collision",
      { specPath: FIXTURE_SPEC, parts: { mystery: "base.stl" } },
      repoRoot,
    );
    expectInputError(response, "INVALID_INPUT");
    expect(response.errors[0]?.message).toContain("mystery");
  });
});

describe("assembly.clearance", () => {
  test("measures the declared fit with bounds and stations", async () => {
    const response = await run<AssemblyClearanceResult>(
      "assembly.clearance",
      { specPath: FIXTURE_SPEC, connectionId: "hinge", minMm: 0.2, maxMm: 0.6, stationsMm: [-3, 0, 3] },
      repoRoot,
    );
    expect(response.success).toBe(true);
    expect(statusMap(response)).toEqual({
      "clearance:hinge": "PASS",
      "clearance:jointFrames:hinge": "PASS",
    });
    const result = resultOf(response);
    const fit = result.fits[0];
    expect(fit?.status).toBe("PASS");
    expect(fit?.measuredStatus).toBe("MEASURED");
    expect(fit?.requirement).toEqual({ diametralClearanceMm: { min: 0.2, max: 0.6 } });
    expect(fit?.stationsMm).toEqual([-3, 0, 3]);
  });

  test("reports a measurement without a verdict when no bounds are given", async () => {
    const response = await run<AssemblyClearanceResult>(
      "assembly.clearance",
      { specPath: FIXTURE_SPEC, connectionId: "hinge" },
      repoRoot,
    );
    expect(response.success).toBe(true);
    expect(statusMap(response)["clearance:hinge"]).toBe("NOT_RUN");
    const result = resultOf(response);
    const fit = result.fits[0];
    expect(fit?.status).toBe("NOT_RUN");
    expect(fit?.measuredStatus).toBe("MEASURED");
    expect(fit?.requirement).toBeNull();
    expect(fit?.reason).toContain("No acceptance bounds were supplied");
    const measurement = response.evidence.find((entry) => entry.id === "clearance:hinge");
    expect(measurement?.measurement?.unit).toBe("mm");
    expect(measurement?.measurement?.expected).toBeUndefined();
  });

  test("rejects boreInstanceId without connectionId", async () => {
    const response = await run<AssemblyClearanceResult>(
      "assembly.clearance",
      { specPath: FIXTURE_SPEC, boreInstanceId: "base1" },
      repoRoot,
    );
    expectInputError(response, "INVALID_INPUT");
  });

  test("rejects minMm without maxMm", async () => {
    const response = await run<AssemblyClearanceResult>(
      "assembly.clearance",
      { specPath: FIXTURE_SPEC, connectionId: "hinge", minMm: 0.2 },
      repoRoot,
    );
    expectInputError(response, "INVALID_INPUT");
  });

  test("rejects non-increasing stationsMm", async () => {
    const response = await run<AssemblyClearanceResult>(
      "assembly.clearance",
      { specPath: FIXTURE_SPEC, connectionId: "hinge", stationsMm: [3, 0, -3] },
      repoRoot,
    );
    expectInputError(response, "INVALID_INPUT");
    expect(response.errors[0]?.message).toContain("strictly increasing");
  });
});

describe("assembly.motion", () => {
  test("reports sampled joint motion evidence", async () => {
    const response = await run<AssemblyMotionResult>(
      "assembly.motion",
      { specPath: FIXTURE_SPEC, connectionId: "hinge", motionSteps: 9 },
      repoRoot,
    );
    expect(response.success).toBe(true);
    expect(statusMap(response)).toEqual({ "motion:hinge": "PASS" });
    const result = resultOf(response);
    expect(result.mode).toBe("joint");
    expect(result.connectionId).toBe("hinge");
  });

  test("rejects an unknown connection as INVALID_INPUT", async () => {
    const response = await run<AssemblyMotionResult>(
      "assembly.motion",
      { specPath: FIXTURE_SPEC, connectionId: "does-not-exist" },
      repoRoot,
    );
    expectInputError(response, "INVALID_INPUT");
    expect(response.errors[0]?.message).toContain("does-not-exist");
  });
});

describe("assembly.removal", () => {
  test("reports the declared removal sequence without connectionId", async () => {
    const response = await run<AssemblyRemovalResult>(
      "assembly.removal",
      { specPath: FIXTURE_SPEC },
      repoRoot,
    );
    expect(response.success).toBe(true);
    expect(statusMap(response)).toEqual({ "removal:declared-sequence": "PASS" });
    const result = resultOf(response);
    expect(result.mode).toBe("declared-sequence");
    expect((result.sequence as { status?: string }).status).toBe("PASS");
  });

  test("reports a joint removal path with connectionId and pathSteps", async () => {
    const response = await run<AssemblyRemovalResult>(
      "assembly.removal",
      { specPath: FIXTURE_SPEC, connectionId: "hinge", pathSteps: 9 },
      repoRoot,
    );
    expect(response.success).toBe(true);
    expect(statusMap(response)).toEqual({ "removal:hinge": "PASS" });
    const result = resultOf(response);
    expect(result.mode).toBe("joint-path");
    expect(result.connectionId).toBe("hinge");
    expect(result.path).toBeDefined();
  });

  test("rejects pathSteps without connectionId", async () => {
    const response = await run<AssemblyRemovalResult>(
      "assembly.removal",
      { specPath: FIXTURE_SPEC, pathSteps: 9 },
      repoRoot,
    );
    expectInputError(response, "INVALID_INPUT");
    expect(response.errors[0]?.message).toContain("pathSteps requires connectionId");
  });
});

describe("assembly.toolAccess", () => {
  test("reports NOT_RUN with a reason when the specification declares no tool access", async () => {
    const response = await run<AssemblyToolAccessResult>(
      "assembly.toolAccess",
      { specPath: FIXTURE_SPEC },
      repoRoot,
    );
    expect(response.success).toBe(true);
    expect(statusMap(response)).toEqual({ "toolAccess:sampled": "NOT_RUN" });
    const result = resultOf(response);
    expect(result.report).toBeNull();
    expect(result.reason).toBe("The specification declares no tool access.");
    expect(response.evidence[0]?.reason).toBe("The specification declares no tool access.");
  });
});

describe("assembly.verifyBundle", () => {
  const pose = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

  /** A valid binary STL box: four triangles, so bounds and counts are real. */
  function boxStl(size: number[]): Buffer {
    const [x, y, z] = size;
    const p = (dx: number, dy: number, dz: number) => [dx, dy, dz] as [number, number, number];
    const triangles: Array<Array<[number, number, number]>> = [
      [p(0, 0, 0), p(x, 0, 0), p(x, y, 0)],
      [p(0, 0, 0), p(x, y, 0), p(0, y, 0)],
      [p(0, 0, z), p(x, y, z), p(x, 0, z)],
      [p(0, 0, z), p(0, y, z), p(x, y, z)],
    ];
    const buffer = Buffer.alloc(84 + 50 * triangles.length);
    buffer.writeUInt32LE(triangles.length, 80);
    triangles.forEach((triangle, index) => {
      const start = 84 + 50 * index + 12;
      triangle.forEach((vertex, v) => {
        vertex.forEach((value, k) => buffer.writeFloatLE(value, start + v * 12 + k * 4));
      });
    });
    return buffer;
  }

  function spec(parts: Array<{ id: string; source: "generated" }>) {
    return {
      schemaVersion: 1,
      units: "mm",
      coordinateSystem: "right-handed",
      parts: parts.map((part) => ({ ...part, name: part.id, selector: part.id, material: null })),
      instances: parts.map((part) => ({
        id: part.id + "-1",
        partId: part.id,
        subassemblyId: null,
        transform: pose,
      })),
      subassemblies: [],
      connections: [],
      groundedInstanceId: parts[0].id + "-1",
      motions: [],
      operations: [],
      manufacturing: null,
      assumptions: [],
      unknowns: [],
    };
  }

  const renderWith = (meshes: Record<string, Buffer>) => async () => ({
    parts: Object.entries(meshes).map(([partId, stl]) => ({
      partId,
      stl,
      sha256: createHash("sha256").update(stl).digest("hex"),
      triangleCount: stl.readUInt32LE(80),
      diagnostics: "",
    })),
    purchasedPartIds: [] as string[],
  });

  async function buildArchive(): Promise<Buffer> {
    const bundle = await buildAssemblyBundle({
      scadSource: "cube(1);",
      spec: spec([
        { id: "base", source: "generated" },
        { id: "lid", source: "generated" },
      ]),
      render: renderWith({ base: boxStl([10, 10, 2]), lid: boxStl([8, 8, 2]) }),
      modifiedAt: new Date("2020-01-01T00:00:00Z"),
    });
    return bundle.zip;
  }

  test("verifies an archive built by the exporter with a stub renderer, written into a temporary workspace", async () => {
    const archiveDir = path.join(tempRoot, "bundle");
    await fs.mkdir(archiveDir, { recursive: true });
    await fs.writeFile(path.join(archiveDir, "assembly.zip"), await buildArchive());

    const response = await run<VerifiedAssemblyBundle>(
      "assembly.verifyBundle",
      { archivePath: "assembly.zip" },
      archiveDir,
    );
    expect(response.success).toBe(true);
    expect(statusMap(response)).toEqual({
      "verify:bundle": "PASS",
      "verify:bundle:geometry": "NOT_RUN",
    });
    const result = resultOf(response);
    expect(result.status).toBe("PASS");
    expect(result.partCount).toBe(2);
    expect(result.bundleSchemaVersion).toBe(2);
    expect(result.sourceVerified).toBe(true);
  });

  test("rejects a corrupted archive as INVALID_INPUT with a bundle code", async () => {
    const archiveDir = path.join(tempRoot, "bundle-corrupt");
    await fs.mkdir(archiveDir, { recursive: true });
    const archive = await buildArchive();
    await fs.writeFile(
      path.join(archiveDir, "truncated.zip"),
      archive.subarray(0, archive.length - 100),
    );

    const response = await run<VerifiedAssemblyBundle>(
      "assembly.verifyBundle",
      { archivePath: "truncated.zip" },
      archiveDir,
    );
    expectInputError(response, "INVALID_INPUT");
    expect(response.errors[0]?.details?.bundleCode).toBeDefined();
    expect(typeof response.errors[0]?.details?.bundleCode).toBe("string");
  });
});

describe("assembly boundaries", () => {
  test("rejects a specPath outside the workspace", async () => {
    const outside = path.join(os.tmpdir(), "agentscad-outside-spec-" + Date.now() + ".json");
    const response = await run<AssemblyInspectResult>(
      "assembly.inspect",
      { specPath: outside },
      repoRoot,
    );
    expectInputError(response, "PATH_OUTSIDE_WORKSPACE");
  });

  test("rejects a generated part with no resolvable STL as INVALID_INPUT", async () => {
    const response = await run<AssemblyVerifyResult>(
      "assembly.verify",
      { specPath: "spec.json" },
      fixtureWorkspace,
    );
    expectInputError(response, "INVALID_INPUT");
    expect(response.errors[0]?.message).toContain("No STL path for part");
  });

  test("rejects a non-binary STL as INVALID_INPUT", async () => {
    const response = await run<AssemblyVerifyResult>(
      "assembly.verify",
      { specPath: "spec.json", parts: { base: "not-an-stl.stl", pin: "base.stl" } },
      fixtureWorkspace,
    );
    expectInputError(response, "INVALID_INPUT");
    expect(response.errors[0]?.message).toContain("Invalid binary STL");
  });

  test("resolves <partId>.stl from partsDir", async () => {
    const response = await run<AssemblyCollisionResult>(
      "assembly.collision",
      { specPath: "spec.json", partsDir: "parts" },
      fixtureWorkspace,
    );
    expect(response.success).toBe(true);
    expect(statusMap(response)).toEqual({ "collision:declared-pose": "PASS" });
  });
});
