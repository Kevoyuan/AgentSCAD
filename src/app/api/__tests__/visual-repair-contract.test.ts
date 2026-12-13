import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";

const read = (relative: string) => fs.readFile(path.join(process.cwd(), relative), "utf8");

/**
 * The visual repair contract now lives in the shared service
 * (src/lib/pipeline/job-agent-services.ts); the HTTP route is a thin adapter.
 * These assertions were re-pointed at the service when the route was rewired,
 * and they are not weaker: every claim, commit and recovery invariant is still
 * asserted, against the file that now owns the behaviour.
 */
describe("visual repair contract", () => {
  test("claims eligible jobs atomically before paid repair work and commits only while leased", async () => {
    const source = await read("src/lib/pipeline/job-agent-services.ts");

    expect(source).toContain("const claim = await db.job.updateMany");
    expect(source).toContain("loadJobVisualReviewPacket(job)");
    expect(source).toContain("buildVisualReviewPacket");
    expect(source).toContain("reviewPacket,");
    expect(source).toContain("reviewPacket: repairedPacket");
    expect(source).not.toContain("previewImagePath: preview.filePath");
    expect(source).toContain("visualRepairReportJson: JSON.stringify(finalReport)");
    expect(source).toContain('state: { in: ["HUMAN_REVIEW", "DELIVERED"] }');
    expect(source).toContain("if (claim.count !== 1)");
    expect(source).toContain('where: { id: jobId, state: "REPAIRING", executionLogs: claimLog }');
    expect(source).toContain("if (committed.count !== 1)");
    // A VLM repair rewrites the artifact; the editable parameter contract must be
    // re-derived from the repaired source rather than kept from generation.
    expect(source).toContain("buildScadParameterPersistence(repairedScad)");
    expect(source).toContain("parameterSchema: persistence.parameterSchema");
    expect(source).toContain("parameterValues: persistence.parameterValues");
  });

  test("every write after the claim is scoped to the claim log", async () => {
    const source = await read("src/lib/pipeline/job-agent-services.ts");
    const scoped = source.split('where: { id: jobId, state: "REPAIRING", executionLogs: claimLog }').length - 1;
    // Render failure, final commit and failure recovery.
    expect(scoped).toBeGreaterThanOrEqual(3);
    // A claim log without a unique token could match another run's claim.
    expect(source).toContain('"User triggered visual repair [" + randomUUID() + "]"');
  });

  test("the review packet is built before the claim and a packet failure is a conflict", async () => {
    const source = await read("src/lib/pipeline/job-agent-services.ts");
    const packet = source.indexOf("reviewPacket = await loadJobVisualReviewPacket(job)");
    const claim = source.indexOf("const claim = await db.job.updateMany");

    expect(packet).toBeGreaterThan(-1);
    expect(claim).toBeGreaterThan(packet);
    expect(source).toContain('"Rendered STL cannot produce a bounded four-view visual review"');
    // Call accounting is only billed to a run that actually claimed the job.
    expect(source).toContain("if (claimed && calls > 0)");
  });

  test("the HTTP route delegates to the shared service and keeps only HTTP concerns", async () => {
    const route = await read("src/app/api/jobs/[id]/visual-repair/route.ts");

    expect(route).toContain("visualRepairJob(id, jobAccessFilter(access))");
    expect(route).toContain("isModelMultimodal");
    expect(route).not.toContain("runVisualRepair(");
    expect(route).not.toContain("db.job.updateMany");
    expect(route).not.toContain("buildVisualReviewPacket");
  });
});
