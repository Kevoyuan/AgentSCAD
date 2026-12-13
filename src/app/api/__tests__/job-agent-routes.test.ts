import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";

const read = (relative: string) => fs.readFile(path.join(process.cwd(), relative), "utf8");

/**
 * The three managed job routes must not carry their own copy of the behaviour:
 * they authorize the caller, hand the access scope to the shared service in
 * src/lib/pipeline/job-agent-services.ts and map its errors to HTTP status.
 */
describe("managed job routes delegate to the shared services", () => {
  test("the intent route keeps authorization and has no inline transition", async () => {
    const route = await read("src/app/api/jobs/[id]/intent/route.ts");

    expect(route).toContain("getJobAccessScope(request)");
    expect(route).toContain("resolveJobClarification(");
    expect(route).toContain("jobAccessFilter(access)");
    expect(route).not.toContain("db.job.updateMany");
    expect(route).not.toContain("approvePersistedCadRequestInterpretation");
  });

  test("the repair route keeps authorization and has no inline repair", async () => {
    const route = await read("src/app/api/jobs/[id]/repair/route.ts");

    expect(route).toContain("getJobAccessScope(request)");
    expect(route).toContain("repairJob(id, jobAccessFilter(access)");
    // The route never refused on budget; that guard stays a headless-core rule.
    expect(route).toContain("enforceBudget: false");
    expect(route).not.toContain("runRepair(");
    expect(route).not.toContain("renderScadArtifacts");
    expect(route).not.toContain("claimJobExecution");
  });

  test("the shared service recovers a failed repair to HUMAN_REVIEW", async () => {
    const service = await read("src/lib/pipeline/job-agent-services.ts");

    expect(service).toContain("A superseded or cancelled execution must never write");
    expect(service).toContain('state: "HUMAN_REVIEW",');
    expect(service).toContain("visualRepairReportJson: null,");
    // A cancelled or superseded execution is never written to.
    expect(service).toContain("if (!(error instanceof JobExecutionConflict || error instanceof JobExecutionStopped))");
  });
});
