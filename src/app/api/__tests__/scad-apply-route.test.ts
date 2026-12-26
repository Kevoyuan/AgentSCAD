import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { createRepairEvent } from "@/lib/assembly/repair-ledger";
import { canonicalJson } from "@/lib/canonical-json";

const updates: Array<{ where: { id: string }; data: Record<string, unknown> }> = [];
let currentJob: Record<string, unknown>;
let storedRepairEvent: string | null;
let lastValidateInput: Record<string, unknown> | null = null;
const defaultValidationResults = () => [
  {
    rule_id: "R001",
    rule_name: "Wall Thickness",
    level: "ENGINEERING",
    passed: true,
    is_critical: true,
    message: "ok",
  },
];
let nextValidationResults: Array<Record<string, unknown>> = defaultValidationResults();
const repairRunId = "cbd82405-b059-4867-a3f4-d8999ce46cd9";
const repairEventId = `assembly-repair:job-apply:${repairRunId}:2:fixture`;
const hash = (source: string) => createHash("sha256").update(source).digest("hex");

beforeAll(() => {
  mock.module("@/lib/db", () => ({
    db: {
      jobVersion: {
        findFirst: mock(async ({ where }: { where: { id: string; jobId: string } }) =>
          where.id === repairEventId && where.jobId === "job-apply" && storedRepairEvent
            ? { newValue: storedRepairEvent } : null),
      },
      job: {
        findUnique: mock(async () => currentJob),
        findFirst: mock(async () => currentJob),
        update: mock(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
          updates.push(args);
          currentJob = { ...currentJob, ...args.data };
          return currentJob;
        }),
      },
    },
  }));

  mock.module("@/lib/version-tracker", () => ({
    trackVersion: mock(async () => undefined),
  }));

  mock.module("@/lib/tools/scad-renderer", () => ({
    validateGeneratedScadSource: mock(async () => undefined),
    buildOpenScadDefineArgs: (definitions?: Record<string, unknown>) =>
      Object.entries(definitions ?? {})
        .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
        .map(([key, value]) => {
          const formatted =
            typeof value === "number" && Number.isFinite(value)
              ? String(value)
              : typeof value === "boolean"
                ? value ? "true" : "false"
                : typeof value === "string"
                  ? JSON.stringify(value)
                  : null;
          return formatted ? `-D "${`${key}=${formatted}`.replace(/(["\\$`])/g, "\\$1")}"` : null;
        })
        .filter(Boolean)
        .join(" "),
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
        render_time_ms: 12,
        stl_triangles: 0,
        stl_vertices: 0,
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
    validateRenderedArtifacts: mock(async (input: Record<string, unknown>) => {
      lastValidateInput = input;
      return nextValidationResults;
    }),
  }));
});

afterAll(() => {
  mock.restore();
});

async function readSseEvents(response: Response) {
  const body = await response.text();
  return body
    .trim()
    .split("\n\n")
    .filter(Boolean)
    .map((chunk) => JSON.parse(chunk.replace(/^data: /, "")));
}

beforeEach(() => {
  updates.length = 0;
  storedRepairEvent = null;
  lastValidateInput = null;
  nextValidationResults = defaultValidationResults();
  currentJob = {
    id: "job-apply",
    inputRequest: "phone case",
    partFamily: "phone_case",
    scadSource: "old_width = 1;",
    parameterSchema: JSON.stringify([
      {
        key: "wall_thickness",
        label: "Wall Thickness",
        kind: "float",
        unit: "mm",
        value: 2,
        min: 1,
        max: 6,
        step: 0.1,
        source: "user",
        editable: true,
        description: "Wall",
        group: "Dimensions",
      },
    ]),
    parameterValues: JSON.stringify({ wall_thickness: 2 }),
    executionLogs: null,
    stlPath: "/artifacts/job-apply/old.stl",
    pngPath: "/artifacts/job-apply/old.png",
    renderLog: "{\"openscad_version\":\"old\"}",
  };
});

describe("manual SCAD apply route", () => {
  test("a reviewed repair cannot replace a newer source or apply altered candidate bytes", async () => {
    const { POST } = await import("@/app/api/jobs/[id]/scad/apply/route");
    const original = "cube(1);";
    const candidate = "cube(2);";
    const event = createRepairEvent({
      jobId: "job-apply", runId: repairRunId, eventIndex: 2, state: "FINISHED",
      sourceSha256: hash(original), specificationSha256: hash("spec"),
      contractSha256: hash("contract"), requirementFingerprint: hash("requirements"),
      terminal: { stoppedBecause: "no-findings", reason: "Measured", finalScadSha256: hash(candidate),
        evidenceComplete: false, reviewCandidateScad: candidate },
    });
    storedRepairEvent = JSON.stringify(event);
    for (const [source, proposed] of [[original, "cube(3);"], ["cube(4);", candidate]]) {
      currentJob = { ...currentJob, state: "DELIVERED", scadSource: source };
      const request = new Request("http://localhost/api/jobs/job-apply/scad/apply", {
        method: "POST",
        headers: { "x-agentscad-job-session": "11111111-1111-4111-8111-111111111111" },
        body: JSON.stringify({ scadSource: proposed, repairEventId }),
      });
      const response = await POST(request as never, { params: Promise.resolve({ id: "job-apply" }) });
      expect(response.status).toBe(409);
      expect(currentJob.scadSource).toBe(source);
      expect(updates).toEqual([]);
    }
    const { eventSha256: _digest, ...payload } = event;
    const legacy = { ...payload, checkerVersion: "assembly-measured-repair/v1" };
    storedRepairEvent = JSON.stringify({ ...legacy, eventSha256: hash(canonicalJson(legacy)) });
    currentJob = { ...currentJob, state: "DELIVERED", scadSource: original };
    const response = await POST(new Request("http://localhost/api/jobs/job-apply/scad/apply", {
      method: "POST",
      headers: { "x-agentscad-job-session": "11111111-1111-4111-8111-111111111111" },
      body: JSON.stringify({ scadSource: candidate, repairEventId }),
    }) as never, { params: Promise.resolve({ id: "job-apply" }) });
    expect(response.status).toBe(409);
    expect(updates).toEqual([]);
  });

  test("streams render and validation states and delivers applied SCAD", async () => {
    const { POST } = await import("@/app/api/jobs/[id]/scad/apply/route");
    const request = new Request("http://localhost/api/jobs/job-apply/scad/apply", {
      method: "POST",
      headers: {
        "x-agentscad-job-session": "11111111-1111-4111-8111-111111111111",
      },
      body: JSON.stringify({
        scadSource: "wall_thickness = 3;\nmodule part() { cube([1,1,1]); }\npart();",
      }),
    });

    const response = await POST(request as never, { params: Promise.resolve({ id: "job-apply" }) });
    const events = await readSseEvents(response);

    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    expect(events.map((event) => event.step)).toContain("scad_applied");
    expect(events.map((event) => event.step)).toContain("rendered");
    expect(events.map((event) => event.step)).toContain("validated");
    expect(events.at(-1)).toMatchObject({ state: "DELIVERED", step: "delivered" });
    expect(updates[0]?.data).toMatchObject({
      stlPath: null,
      pngPath: null,
      renderLog: null,
    });
    expect(updates.map((update) => update.data.state)).toEqual([
      "SCAD_GENERATED",
      "RENDERED",
      "VALIDATED",
      "DELIVERED",
    ]);
    expect(lastValidateInput).toMatchObject({
      jobId: "job-apply",
      skipVisual: true,
    });
    expect(lastValidateInput?.renderLog).toBeDefined();
  });

  test("pauses in HUMAN_REVIEW when assembly evidence A001 is NOT_RUN or ERROR", async () => {
    const { POST } = await import("@/app/api/jobs/[id]/scad/apply/route");
    for (const status of ["NOT_RUN", "ERROR"] as const) {
      updates.length = 0;
      currentJob = {
        ...currentJob,
        state: "DELIVERED",
        completedAt: new Date("2026-12-08T00:00:00Z"),
      };
      nextValidationResults = [
        ...defaultValidationResults(),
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
      const request = new Request("http://localhost/api/jobs/job-apply/scad/apply", {
        method: "POST",
        headers: {
          "x-agentscad-job-session": "11111111-1111-4111-8111-111111111111",
        },
        body: JSON.stringify({
          scadSource: "wall_thickness = 3;\nmodule part() { cube([1,1,1]); }\npart();",
        }),
      });

      const response = await POST(request as never, { params: Promise.resolve({ id: "job-apply" }) });
      const events = await readSseEvents(response);

      expect(lastValidateInput?.jobId).toBe("job-apply");
      expect(currentJob.state).toBe("HUMAN_REVIEW");
      expect(currentJob.completedAt).toBeNull();
      expect(events.some((event) => event.step === "delivered")).toBe(false);
      expect(events.at(-1)).toMatchObject({ state: "HUMAN_REVIEW", step: "validated" });
    }
  });
});
