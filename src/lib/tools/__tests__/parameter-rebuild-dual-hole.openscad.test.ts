import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { measureCircularSections } from "@/lib/geometry/circular-section";
import { observeSectionFeatureRole } from "@/lib/geometry/section-feature-role";
import { meshBounds, readBinaryStl } from "@/lib/geometry/stl-mesh";
import { prepareIsolatedSqliteDb } from "./isolated-sqlite-db";

const dualHoleVariants = "parameter PATCH rebuilds the target bore across dual-hole variants";
const dualHoleDecoys = "parameter PATCH exposes hardcoded and wrongly resized holes";

if (!process.env.AGENTSCAD_REBUILD_TEST_DIR) {
  async function runIsolatedRebuildTest(name: string) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agentscad-rebuild-"));
    const env = { ...process.env, DATABASE_URL: `file:${dir}/test.db`, AGENTSCAD_REBUILD_TEST_DIR: dir,
      AGENTSCAD_ARTIFACT_WORK_DIR: dir, AGENTSCAD_OPENSCAD_BACKEND: "native" };
    try {
      await prepareIsolatedSqliteDb(path.join(dir, "test.db"));
      await $`${process.execPath} test ${import.meta.path} --test-name-pattern ${name}`.env(env);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Each fixture performs a job rebuild plus two native part renders.
  test(dualHoleVariants, () => runIsolatedRebuildTest(dualHoleVariants), 120000);
  test(dualHoleDecoys, () => runIsolatedRebuildTest(dualHoleDecoys), 80000);
} else {
  const { buildScadParameterPersistence } = await import("@/lib/tools/scad-parameter-persistence");
  const { db } = await import("@/lib/db");
  const { PATCH } = await import("@/app/api/jobs/[id]/parameters/route");
  const { GET: downloadPart } = await import("@/app/api/jobs/[id]/assembly/parts/[partId]/route");
  const { AssemblySpecSchema } = await import("@/lib/assembly/assembly-spec");
  const { assemblySpecificationHash } = await import("@/lib/assembly/spec-hash");
  const { getJobArtifactPaths } = await import("@/lib/tools/artifact-store");
  afterAll(() => db.$disconnect());

  async function checkDualHoleFixtures(negativeControls: boolean) {
    const token = randomUUID();
    const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
    const browserSessionId = hash(`agentscad-job-session:v1:${token}`);
    const cookie = `agentscad-job-session=${token}`;
    const fixture = await readFile("benchmarks/assembly/parameter_rebuild_dual_hole.scad", "utf8");
    const partIds = ["holder", "shaft"];
    const spec = AssemblySpecSchema.parse({
      schemaVersion: 1, units: "mm", coordinateSystem: "right-handed",
      parts: partIds.map(id => ({ id, name: id, selector: id, source: "generated", material: null })),
      instances: partIds.map(id => ({ id, partId: id, subassemblyId: null,
        transform: [1, 0, 0, id === "shaft" ? 28 : 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] })),
      groundedInstanceId: "holder", connections: [], motions: [], operations: [],
      subassemblies: [], manufacturing: null, assumptions: [], unknowns: [],
    });
    const specSha256 = assemblySpecificationHash(spec);
    const declaration = `/* AGENTSCAD_ASSEMBLY_V1\n${JSON.stringify(spec)}\nEND_AGENTSCAD_ASSEMBLY */\n`;
    const hardcoded = fixture.replace("target_bore = shaft_diameter + diametral_clearance;", "target_bore = 6.3;");
    const wrongHole = hardcoded.replace("locator_bore = 6.3;", "locator_bore = shaft_diameter + diametral_clearance;");
    expect(hardcoded).not.toBe(fixture);
    expect(wrongHole).not.toBe(hardcoded);

    // Independent nominal diameters and body heights in millimetres.
    const cases = [
      { name: "default", source: fixture, diameter: 6, height: 6, target: 6.3, locator: 6.3, fit: true, locatorStable: true },
      { name: "edited", source: fixture, diameter: 8, height: 6, target: 8.3, locator: 6.3, fit: true, locatorStable: true },
      { name: "lower bounds", source: fixture, diameter: 4, height: 5, target: 4.3, locator: 6.3, fit: true, locatorStable: true },
      { name: "upper bounds", source: fixture, diameter: 10, height: 9, target: 10.3, locator: 6.3, fit: true, locatorStable: true },
      { name: "hardcoded target", source: hardcoded, diameter: 8, height: 6, target: 6.3, locator: 6.3, fit: false, locatorStable: true },
      { name: "wrong hole", source: wrongHole, diameter: 8, height: 6, target: 6.3, locator: 8.3, fit: false, locatorStable: false },
    ];
    const stationsMm = [2, 4];
    // At 96 facets, the largest polygon diameter deficit is under 0.006 mm.
    const toleranceMm = 0.01;

    for (const row of cases.filter(row => row.fit !== negativeControls)) {
      const scadSource = declaration + row.source;
      const { parameterSchema, parameterValues } = buildScadParameterPersistence(scadSource);
      const job = await db.job.create({ data: {
        browserSessionId, state: "DELIVERED", scadSource, parameterSchema, parameterValues,
        inputRequest: "A two-part hinge fixture with a shaft and two through holes",
      } });
      const url = `http://localhost/api/jobs/${job.id}`;
      const response = await PATCH(new NextRequest(`${url}/parameters`, {
        method: "PATCH", headers: { cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ parameters: { shaft_diameter: row.diameter, body_height: row.height } }),
      }), { params: Promise.resolve({ id: job.id }) });
      const result = await response.json();
      expect(response.status, `${row.name}: ${JSON.stringify(result.error)}`).toBe(200);
      expect(result.rendered).toBe(true);
      const saved = await db.job.findUniqueOrThrow({ where: { id: job.id } });
      const savedSource = await readFile(getJobArtifactPaths(job.id).scadFilePath, "utf8");
      expect(saved.scadSource).toBe(savedSource);
      // The fixture request does not state a hinge-fit tolerance, so A001 stays
      // NOT_RUN and the unified delivery gate pauses the rebuilt job for review.
      expect(saved.state, row.name).toBe("HUMAN_REVIEW");
      expect(saved.completedAt, row.name).toBeNull();
      const sourceSha256 = hash(savedSource);
      const fetchPartUrl = `${url}/assembly/parts/`;
      const fetchPartWithCookie = async (partId: string) => downloadPart(new NextRequest(
        `${fetchPartUrl}${partId}?sourceSha256=${sourceSha256}&specSha256=${specSha256}&download=1`,
        { headers: { cookie } },
      ), { params: Promise.resolve({ id: job.id, partId }) });
      const blockedExport = await fetchPartWithCookie("shaft");
      expect(blockedExport.status, row.name).toBe(409);
      // A reviewer accepting the job is the only way past that pause. The checks
      // below inspect the rebuilt geometry; the gate itself is covered by the
      // delivery-decision and update-job-parameters tests.
      await db.job.update({ where: { id: job.id }, data: { state: "DELIVERED", completedAt: new Date() } });
      const fetchPart = async (partId: string) => {
        const response = await fetchPartWithCookie(partId);
        expect(response.status, response.ok ? row.name : `${row.name}: ${await response.text()}`).toBe(200);
        const stl = Buffer.from(await response.arrayBuffer());
        expect(response.headers.get("X-AgentSCAD-Source-SHA256")).toBe(sourceSha256);
        expect(response.headers.get("X-AgentSCAD-Spec-SHA256")).toBe(specSha256);
        expect(response.headers.get("X-AgentSCAD-Part-SHA256")).toBe(hash(stl));
        return stl;
      };
      const pin = await fetchPart("shaft");
      const holder = await fetchPart("holder");
      for (const [stl, height] of [[pin, 6], [holder, row.height]] as const) {
        const bounds = meshBounds(readBinaryStl(stl));
        expect(bounds.max[2] - bounds.min[2], row.name).toBe(height);
      }
      const measure = (stl: Buffer, x: number, role: "bore" | "shaft", nominal: number) => {
        const observed = observeSectionFeatureRole({
          stl, axis: { origin: [x, 0, 0], direction: [0, 0, 1] }, stationsMm,
        });
        expect(observed.observedRole, `${row.name}, x=${x}: ${observed.reason}`).toBe(role);
        return stationsMm.map(z => {
          const { circles } = measureCircularSections({
            stl, origin: [0, 0, z], normal: [0, 0, 1], radiusMm: { min: 1, max: 6 },
          });
          expect(circles, `${row.name}, z=${z}`).toHaveLength(role === "shaft" ? 1 : 2);
          const matches = circles.filter(({ center }) => Math.hypot(center[0] - x, center[1]) < toleranceMm);
          expect(matches, `${row.name}, x=${x}, z=${z}`).toHaveLength(1);
          const { min, max } = matches[0].radiusMm;
          for (const bound of [2 * min, 2 * max]) {
            expect(Math.abs(bound - nominal), row.name).toBeLessThan(toleranceMm);
          }
          return { min: 2 * min, max: 2 * max };
        });
      };
      const shaft = measure(pin, 0, "shaft", row.diameter);
      const target = measure(holder, -7, "bore", row.target);
      const locator = measure(holder, 7, "bore", row.locator);
      const clearance = target.map((bore, index) => ({
        min: bore.min - shaft[index].max, max: bore.max - shaft[index].min,
      }));
      expect(clearance.every(({ min, max }) => min >= 0.28 && max <= 0.32), row.name).toBe(row.fit);
      expect(locator.every(({ min, max }) => min >= 6.29 && max <= 6.31), row.name).toBe(row.locatorStable);
      if (process.env.AGENTSCAD_REBUILD_TEST_EVIDENCE === "1") {
        console.log(JSON.stringify({ case: row.name, sourceSha256, specSha256,
          holderSha256: hash(holder), shaftSha256: hash(pin), stationsMm, shaft, target, locator, clearance }));
      }
    }
  }

  test(dualHoleVariants, () => checkDualHoleFixtures(false), 110000);
  test(dualHoleDecoys, () => checkDualHoleFixtures(true), 70000);
}
