import { afterAll, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

if (process.env.AGENTSCAD_PARAM_DELIVERY_CHILD !== "1") {
  test("updateJobParameters enforces unified delivery gate and repair route forwards jobId", async () => {
    const repairRouteSource = readFileSync(
      path.join(process.cwd(), "src", "app", "api", "jobs", "[id]", "repair", "route.ts"),
      "utf8",
    );
    expect(repairRouteSource).toContain("await repairJob(id, jobAccessFilter(access)");
    const repairService = readFileSync(
      path.join(process.cwd(), "src", "lib", "pipeline", "job-agent-services.ts"), "utf8",
    ).split("export async function repairJob(")[1].split("export async function visualRepairJob(")[0];
    expect(repairService).toMatch(/validateRenderedArtifacts\(\{\s*jobId,/);
    expect(repairService).toContain("evaluateDeliveryDecision(");

    const directory = mkdtempSync(path.join(os.tmpdir(), "agentscad-param-delivery-"));
    writeFileSync(path.join(directory, "test.db"), "");
    const env = {
      ...process.env,
      DATABASE_URL: `file:${directory}/test.db`,
      AGENTSCAD_PARAM_DELIVERY_CHILD: "1",
    };
    try {
      const setup = spawnSync(
        "node",
        ["node_modules/prisma/build/index.js", "db", "push", "--skip-generate"],
        { env, encoding: "utf8", timeout: 20000 },
      );
      expect(setup.status, setup.stdout + setup.stderr).toBe(0);
      const run = spawnSync(process.execPath, ["test", import.meta.path], {
        env,
        encoding: "utf8",
        timeout: 30000,
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60000);
} else {
  let nextValidationResults: Array<{
    rule_id: string;
    rule_name: string;
    level: string;
    passed: boolean;
    is_critical: boolean;
    message: string;
    status?: "PASS" | "WARN" | "FAIL" | "SKIP" | "ERROR" | "NOT_RUN";
  }> = [];

  mock.module("@/lib/tools/scad-renderer", () => ({
    buildRenderFailureLog: (_renderTime = 0, warnings: string[] = []) => ({
      openscad_version: "error",
      render_time_ms: 0,
      stl_triangles: 0,
      stl_vertices: 0,
      png_resolution: null,
      warnings,
    }),
    renderScadArtifacts: mock(async (jobId: string) => ({
      artifactsDir: `/tmp/${jobId}`,
      scadFilePath: `/tmp/${jobId}/model.scad`,
      stlFilePath: `/tmp/${jobId}/model.stl`,
      pngFilePath: `/tmp/${jobId}/preview.png`,
      stlPath: `/artifacts/${jobId}/model.stl`,
      pngPath: `/artifacts/${jobId}/preview.png`,
      renderLog: {
        openscad_version: "test",
        render_time_ms: 10,
        stl_triangles: 12,
        stl_vertices: 8,
        png_resolution: "800x600",
        warnings: [],
      },
    })),
  }));

  mock.module("@/lib/tools/validation-tool", () => ({
    buildValidationReport: (results: Array<{ passed: boolean; is_critical: boolean; message: string }>) => ({
      ok: results.every((result) => result.passed),
      score: results.length ? results.filter((result) => result.passed).length / results.length : 0,
      checks: results,
      summary: {
        total: results.length,
        passed: results.filter((result) => result.passed).length,
        failed: results.filter((result) => !result.passed).length,
        skipped: results.filter((result) => result.message.toLowerCase().startsWith("skipped")).length,
        critical_failures: results.filter((result) => !result.passed && result.is_critical).length,
      },
    }),
    clearValidationCache: mock(() => undefined),
    invalidateValidationCacheEntry: mock(() => undefined),
    getCriticalValidationFailures: mock(() => []),
    promoteActionableCompileWarnings: mock((results: unknown[]) => results),
    validateRenderedArtifacts: mock(async () => nextValidationResults),
  }));

  const { db } = await import("@/lib/db");
  const { updateJobParameters } = await import("@/lib/pipeline/update-job-parameters");
  afterAll(async () => db.$disconnect());

  test("parameter rebuild blocks delivery on A001 NOT_RUN/ERROR and delivers on A001 PASS", async () => {
    const schema = [
      {
        key: "width",
        label: "Width",
        kind: "float",
        unit: "mm",
        value: 10,
        min: 5,
        max: 100,
        step: 1,
        source: "artifact",
        editable: true,
        description: "Width",
        group: "geometry",
      },
    ];
    const job = await db.job.create({
      data: {
        state: "DELIVERED",
        completedAt: new Date("2026-12-08T00:00:00Z"),
        inputRequest: "Two-part hinge assembly",
        scadSource: "width = 10;\ncube(width);",
        parameterSchema: JSON.stringify(schema),
        parameterValues: JSON.stringify({ width: 10 }),
      },
    });

    for (const status of ["NOT_RUN", "ERROR"] as const) {
      nextValidationResults = [
        {
          rule_id: "R001",
          rule_name: "Wall Thickness",
          level: "ENGINEERING",
          passed: true,
          status: "PASS",
          is_critical: true,
          message: "ok",
        },
        {
          rule_id: "A001",
          rule_name: "Assembly contract evidence",
          level: "ENGINEERING",
          passed: false,
          status,
          is_critical: false,
          message: `Assembly evidence ${status}`,
        },
      ];
      const current = await db.job.findUniqueOrThrow({ where: { id: job.id } });
      const result = await updateJobParameters(current, { width: 12 });
      expect(result.rendered).toBe(true);
      expect(result.job.state).toBe("HUMAN_REVIEW");
      expect(result.job.completedAt).toBeNull();
    }

    nextValidationResults = [
      {
        rule_id: "R001",
        rule_name: "Wall Thickness",
        level: "ENGINEERING",
        passed: true,
        status: "PASS",
        is_critical: true,
        message: "ok",
      },
      {
        rule_id: "A001",
        rule_name: "Assembly contract evidence",
        level: "ENGINEERING",
        passed: true,
        status: "PASS",
        is_critical: true,
        message: "Assembly evidence verified",
      },
    ];
    const beforePass = await db.job.findUniqueOrThrow({ where: { id: job.id } });
    const passResult = await updateJobParameters(beforePass, { width: 14 });
    expect(passResult.rendered).toBe(true);
    expect(passResult.job.state).toBe("DELIVERED");
    expect(passResult.job.completedAt).not.toBeNull();
  });
}
