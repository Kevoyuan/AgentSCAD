import { afterAll, expect, test } from "bun:test";
import { $ } from "bun";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { AssemblySpecSchema } from "@/lib/assembly/assembly-spec";
import { canonicalJson, sha256Hex } from "@/lib/canonical-json";
import type { observeCircularFeature } from "@/lib/geometry/circular-feature-observation";

const caseName = "observes a native dual-hole part through its version-bound assembly instance";

if (!process.env.AGENTSCAD_FEATURE_OBSERVATION_TEST_DIR) {
  test(caseName, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agentscad-feature-observation-"));
    const env = {
      ...process.env,
      DATABASE_URL: `file:${dir}/test.db`,
      AGENTSCAD_FEATURE_OBSERVATION_TEST_DIR: dir,
      AGENTSCAD_ARTIFACT_WORK_DIR: dir,
      AGENTSCAD_OPENSCAD_BACKEND: "native",
    };
    try {
      await writeFile(path.join(dir, "test.db"), "");
      await $`node node_modules/prisma/build/index.js db push --skip-generate`.env(env).quiet();
      await $`${process.execPath} test ${import.meta.path}`.env(env);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 75000);
} else {
  const { db } = await import("@/lib/db");
  const { GET } = await import("@/app/api/jobs/[id]/assembly/feature-observation/route");
  const { assemblySpecificationHash } = await import("@/lib/pipeline/assembly-spec-record");
  afterAll(() => db.$disconnect());

  test(caseName, async () => {
    const token = randomUUID();
    const browserSessionId = createHash("sha256").update(`agentscad-job-session:v1:${token}`).digest("hex");
    const spec = AssemblySpecSchema.parse({
      schemaVersion: 1, units: "mm", coordinateSystem: "right-handed",
      parts: [{ id: "holder", name: "Holder", selector: "holder", source: "generated", material: null }],
      instances: [{ id: "hinge-side", partId: "holder", subassemblyId: null,
        transform: [1, 0, 0, 23, 0, 1, 0, 13, 0, 0, 1, 0, 0, 0, 0, 1] }],
      groundedInstanceId: "hinge-side", connections: [], motions: [], operations: [],
      subassemblies: [], manufacturing: null, assumptions: [], unknowns: [],
    });
    const source = (segments: number, targetX: number | null) => [
      "/* AGENTSCAD_ASSEMBLY_V1", JSON.stringify(spec), "END_AGENTSCAD_ASSEMBLY */",
      `$fn = ${segments};`,
      'agentscad_part = "all";',
      'if (agentscad_part == "holder" || agentscad_part == "all") difference() {',
      "translate([-15, -9, 0]) cube([30, 18, 6]);",
      "translate([7, 0, -1]) cylinder(h=8, d=6.3);",
      targetX === null ? "" : `translate([${targetX}, 0, -1]) cylinder(h=8, d=6.3);`,
      "}",
    ].join("\n");
    const original = source(96, -7);
    const job = await db.job.create({ data: {
      browserSessionId, state: "DELIVERED", scadSource: original, inputRequest: "A holder with two 6.3 mm holes",
    } });
    const specSha256 = assemblySpecificationHash(spec);
    const inspect = (scadSource: string, maxCenterOffsetMm = 0.25) => {
      const query = new URLSearchParams({
        sourceSha256: sha256Hex(scadSource),
        specSha256, instanceId: "hinge-side",
        datum: JSON.stringify({ origin: [-7, 0, 0], direction: [0, 0, 1], stationsMm: [2, 4], role: "bore", maxCenterOffsetMm }),
      });
      return GET(new NextRequest(`http://localhost/api/jobs/${job.id}/assembly/feature-observation?${query}`, {
        headers: { cookie: `agentscad-job-session=${token}` },
      }), { params: Promise.resolve({ id: job.id }) });
    };
    const readReport = async (scadSource: string, maxCenterOffsetMm?: number) => {
      const response = await inspect(scadSource, maxCenterOffsetMm);
      expect(response.status, response.ok ? "" : await response.text()).toBe(200);
      const report = await response.json() as {
        binding: Record<string, unknown>;
        bindingSha256: string;
        observation: ReturnType<typeof observeCircularFeature>;
      };
      expect(report.binding).toMatchObject({
        sourceSha256: sha256Hex(scadSource), specSha256, instanceId: "hinge-side", partId: "holder", rendererBackend: "native",
      });
      expect(report.bindingSha256).toBe(sha256Hex(canonicalJson(report.binding)));
      expect(report.observation.featureIdentityStatus).toBe("NOT_RUN");
      if (process.env.AGENTSCAD_FEATURE_OBSERVATION_EVIDENCE === "1") console.log(JSON.stringify(report));
      return report;
    };

    const clear = await readReport(original);
    expect(clear.observation.status, clear.observation.reason).toBe("OBSERVED");
    expect(clear.observation.diameterMm?.max).toBeCloseTo(6.3, 4);
    expect(clear.observation.diameterMm?.min).toBeCloseTo(6.3 * Math.cos(Math.PI / 96), 4);
    expect(clear.observation.samples[0].candidates).toHaveLength(2);
    expect(clear.observation.samples[0].candidates[0].center[0]).toBeCloseTo(-7, 4);

    const ambiguous = await readReport(original, 15);
    expect(ambiguous.observation.status).toBe("NOT_RUN");
    expect(ambiguous.observation.samples[0].association).toBe("AMBIGUOUS");

    const coarseAndOffset = source(32, -6.8);
    await db.job.update({ where: { id: job.id }, data: { scadSource: coarseAndOffset } });
    expect((await inspect(original)).status).toBe(409);
    const offset = await readReport(coarseAndOffset);
    expect(offset.observation.status, offset.observation.reason).toBe("OBSERVED");
    expect(offset.observation.maxObservedCenterOffsetMm).toBeCloseTo(0.2, 4);
    expect(offset.observation.diameterMm?.min).toBeCloseTo(6.3 * Math.cos(Math.PI / 32), 4);
    expect(offset.observation.calibratedUncertaintyMm).toBeNull();

    const removed = source(96, null);
    await db.job.update({ where: { id: job.id }, data: { scadSource: removed } });
    const missing = await readReport(removed);
    expect(missing.observation.status).toBe("NOT_RUN");
    expect(missing.observation.samples[0].association).toBe("MISSING");
    expect(missing.observation.samples[0].candidates[0].center[0]).toBeCloseTo(7, 4);
    expect(await db.jobOutcome.count({ where: { jobId: job.id } })).toBe(0);
  }, 65000);
}
