import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VerifyInputError, verifyAssembly, verifyExitCode } from "./verify-assembly";

type V3 = [number, number, number];

function tetrahedronStl(): Buffer {
  const a: V3 = [0, 0, 0];
  const b: V3 = [10, 0, 0];
  const c: V3 = [0, 10, 0];
  const d: V3 = [0, 0, 10];
  const faces: Array<[V3, V3, V3]> = [
    [a, c, b],
    [a, b, d],
    [a, d, c],
    [b, c, d],
  ];
  const buffer = Buffer.alloc(84 + 50 * faces.length);
  buffer.writeUInt32LE(faces.length, 80);
  faces.forEach((face, index) => {
    const offset = 84 + 50 * index;
    face.forEach((vertex, vertexIndex) => {
      const start = offset + 12 + vertexIndex * 12;
      buffer.writeFloatLE(vertex[0], start);
      buffer.writeFloatLE(vertex[1], start + 4);
      buffer.writeFloatLE(vertex[2], start + 8);
    });
  });
  return buffer;
}

function onePartSpec() {
  return {
    schemaVersion: 1,
    units: "mm",
    coordinateSystem: "right-handed",
    parts: [{ id: "tetra", name: "Tetrahedron", selector: "tetra", source: "generated", material: null }],
    instances: [{
      id: "tetra1",
      partId: "tetra",
      subassemblyId: null,
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    }],
    subassemblies: [],
    connections: [],
    groundedInstanceId: "tetra1",
    motions: [],
    operations: [],
    manufacturing: null,
    assumptions: [],
    unknowns: [],
  };
}

describe("verifyAssembly", () => {
  test("binds supplied STL bytes and runs the deterministic assembly checks", async () => {
    const stl = tetrahedronStl();
    const report = await verifyAssembly({ spec: onePartSpec(), meshes: { tetra: stl } });
    expect(report.schemaVersion).toBe("agentscad.verify.report.v1");
    expect(report.parts).toHaveLength(1);
    expect(report.parts[0].partId).toBe("tetra");
    expect(report.parts[0].triangleCount).toBe(4);
    expect(report.parts[0].sha256).toHaveLength(64);
    expect(report.specSha256).toHaveLength(64);
    expect(report.evidence.topology?.status).toBe("PASS");
    expect(report.summary.pass).toBeGreaterThan(0);
  });

  test("rejects a missing generated-part mesh before running checks", async () => {
    await expect(verifyAssembly({ spec: onePartSpec(), meshes: {} })).rejects.toBeInstanceOf(VerifyInputError);
  });

  test("rejects an invalid binary STL before running checks", async () => {
    await expect(verifyAssembly({ spec: onePartSpec(), meshes: { tetra: Buffer.from("not an stl") } }))
      .rejects.toBeInstanceOf(VerifyInputError);
  });

  test("rejects an invalid assembly specification before running checks", async () => {
    await expect(verifyAssembly({ spec: { schemaVersion: 1 }, meshes: {} })).rejects.toBeInstanceOf(VerifyInputError);
  });

  test("rejects STL bytes for an unknown part", async () => {
    await expect(verifyAssembly({ spec: onePartSpec(), meshes: { tetra: tetrahedronStl(), ghost: tetrahedronStl() } }))
      .rejects.toBeInstanceOf(VerifyInputError);
  });

  test("rejects malformed fitRequirements before the checker runs", async () => {
    await expect(verifyAssembly({
      spec: onePartSpec(),
      meshes: { tetra: tetrahedronStl() },
      fitRequirements: "bad" as never,
    })).rejects.toBeInstanceOf(VerifyInputError);
  });

  test("rejects malformed kinematics before the checker runs", async () => {
    await expect(verifyAssembly({
      spec: onePartSpec(),
      meshes: { tetra: tetrahedronStl() },
      kinematics: { connectionId: 1 } as never,
    })).rejects.toBeInstanceOf(VerifyInputError);
  });

  test("strict exit code fails when NOT_RUN remains", async () => {
    const report = await verifyAssembly({ spec: onePartSpec(), meshes: { tetra: tetrahedronStl() } });
    expect(report.summary.notRun).toBeGreaterThan(0);
    expect(verifyExitCode(report)).toBe(0);
    expect(verifyExitCode(report, { strict: true })).toBe(1);
  });

  test("the checked-in two-part example measures fit, identity and disassembly", async () => {
    const reportPath = path.join(os.tmpdir(), `agentscad-two-part-${Date.now()}.json`);
    try {
      const proc = Bun.spawn(
        ["bun", "scripts/agentscad-verify.ts", "--spec", "examples/verify/two-part-hinge/verify.json", "--out", reportPath],
        { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
      );
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(exitCode, stderr).toBe(0);
      const report = JSON.parse(await readFile(reportPath, "utf8")) as {
        evidence: Record<string, { status?: string }>;
        fits?: Array<{ status?: string }>;
        summary: { fail: number; error: number };
      };
      for (const layer of ["identity", "topology", "reconstruction", "jointFrames", "disassembly", "rigidMotion"]) {
        expect(report.evidence[layer]?.status, layer).toBe("PASS");
      }
      expect(report.fits?.[0]?.status).toBe("PASS");
      expect(report.summary.fail).toBe(0);
      expect(report.summary.error).toBe(0);
    } finally {
      await rm(reportPath, { force: true });
    }
  });

  test("the CLI writes a report and exits 0 for a measured topology", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agentscad-verify-"));
    try {
      await writeFile(path.join(root, "tetra.stl"), tetrahedronStl());
      await writeFile(path.join(root, "bundle.json"), JSON.stringify({
        schemaVersion: "agentscad.verify.v1",
        spec: onePartSpec(),
        parts: { tetra: "tetra.stl" },
      }));
      const reportPath = path.join(root, "report.json");
      const proc = Bun.spawn(
        ["bun", "scripts/agentscad-verify.ts", "--spec", path.join(root, "bundle.json"), "--out", reportPath],
        { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
      );
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(exitCode, stderr).toBe(0);
      const report = JSON.parse(await readFile(reportPath, "utf8")) as {
        schemaVersion: string;
        parts: Array<{ partId: string; triangleCount: number }>;
        evidence: { topology?: { status?: string } };
      };
      expect(report.schemaVersion).toBe("agentscad.verify.report.v1");
      expect(report.parts[0].triangleCount).toBe(4);
      expect(report.evidence.topology?.status).toBe("PASS");

      const strictProc = Bun.spawn(
        ["bun", "scripts/agentscad-verify.ts", "--spec", path.join(root, "bundle.json"), "--strict"],
        { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
      );
      const strictExit = await strictProc.exited;
      expect(strictExit).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
