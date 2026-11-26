import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";

describe("visual repair route contract", () => {
  test("claims eligible jobs atomically before paid repair work and commits only while leased", async () => {
    const source = await fs.readFile(
      path.join(process.cwd(), "src/app/api/jobs/[id]/visual-repair/route.ts"),
      "utf8",
    );

    expect(source).toContain("const claim = await db.job.updateMany");
    expect(source).toContain("loadJobVisualReviewPacket(job)");
    expect(source).toContain("buildVisualReviewPacket");
    expect(source).toContain("reviewPacket,");
    expect(source).toContain("reviewPacket: repairedReviewPacket");
    expect(source).not.toContain("previewImagePath: preview.filePath");
    expect(source).toContain("visualRepairReportJson: JSON.stringify(finalVisualReport)");
    expect(source).toContain('state: { in: ["HUMAN_REVIEW", "DELIVERED"] }');
    expect(source).toContain("if (claim.count !== 1)");
    expect(source).toContain('where: { id, state: "REPAIRING", executionLogs: repairClaimLog }');
    expect(source).toContain("if (committed.count !== 1)");
    // A VLM repair rewrites the artifact; the editable parameter contract must be
    // re-derived from the repaired source rather than kept from generation.
    expect(source).toContain("buildScadParameterPersistence(repairedScad)");
    expect(source).toContain("parameterSchema: repairedParameterPersistence.parameterSchema");
    expect(source).toContain("parameterValues: repairedParameterPersistence.parameterValues");
  });
});
