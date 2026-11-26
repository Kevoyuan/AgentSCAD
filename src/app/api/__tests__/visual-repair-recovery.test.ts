import { afterAll, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

if (process.env.AGENTSCAD_VISUAL_CLAIM_CHILD !== "1") {
  test("visual repair recovery only updates its own claimed job", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "agentscad-requirements-route-"));
    writeFileSync(path.join(dir, "test.db"), "");
    const env = { ...process.env, DATABASE_URL: `file:${dir}/test.db`, AGENTSCAD_VISUAL_CLAIM_CHILD: "1", API_SECRET: "requirements-test-secret" };
    try {
      const setup = spawnSync("node", ["node_modules/prisma/build/index.js", "db", "push", "--skip-generate"], { env, encoding: "utf8", timeout: 20000 });
      expect(setup.status, setup.stdout + setup.stderr).toBe(0);
      const run = spawnSync(process.execPath, ["test", import.meta.path], { env, encoding: "utf8", timeout: 40000 });
      expect(run.status, run.stdout + run.stderr).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
} else {
  const {countLlmCall} = await import("@/lib/model-runtime");
  let previewFails = true;
  let reviewPacketFails = false;
  let replaceClaim: (() => Promise<void>) | null = null;
  let visualRequirementContext: string | undefined;
  let receivedReviewPacket = false;
  const artifactStore = await import("@/lib/tools/artifact-store");
  mock.module("@/lib/tools/artifact-store", () => ({
    ...artifactStore,
    materializeStoredArtifact: async () => previewFails
      ? null
      : {filePath:path.join(process.cwd(),"package.json"),temporary:false},
    cleanupArtifactWorkspace: async () => {},
  }));
  mock.module("@/lib/repair/visual-review-packet", () => ({
    buildVisualReviewPacket: async () => {
      if (reviewPacketFails) throw new Error("Injected review packet failure");
      return {
        png: Buffer.from("review-sheet"),
        evidence: {
          schemaVersion: 1,
          packetVersion: "visual-review-contact-sheet/v1",
          rendererVersion: "stl-review-views/v1",
          inputMode: "tiled",
          sourceSha256: "a".repeat(64),
          stlSha256: "b".repeat(64),
          viewSha256: { isometric: "c".repeat(64), front: "d".repeat(64), right: "e".repeat(64), top: "f".repeat(64) },
          sheetSha256: "1".repeat(64),
          sheetWidth: 768,
          sheetHeight: 768,
          quadrants: ["isometric", "front", "right", "top"],
          triangleCount: 12,
          evidenceSha256: "2".repeat(64),
        },
      };
    },
  }));
  mock.module("@/lib/repair/visual-repair-controller", () => ({
    runVisualRepair: async (input: {confirmedRequirementsContext?: string; reviewPacket?: unknown}) => {
      receivedReviewPacket = Boolean(input.reviewPacket);
      visualRequirementContext=input.confirmedRequirementsContext;
      countLlmCall();
      countLlmCall();
      if (replaceClaim) await replaceClaim();
      throw new Error("Injected assembly rejection");
    },
    runVisualAnalysis: async () => {},
    resolvePostRepairOutcome: () => {},
    visualRepairReportToValidationResult: () => {},
  }));
  const {db} = await import("@/lib/db");
  const {POST} = await import("@/app/api/jobs/[id]/visual-repair/route");
  afterAll(async () => db.$disconnect());
  test("preflight errors preserve another repair and claimed failures retain source", async () => {
    for (const state of ["REPAIRING", "DELIVERED"]) {
      previewFails = state === "REPAIRING";
      const job = await db.job.create({data:{inputRequest:"hinge",state,scadSource:"cube(1);",llmCallCount:7,executionLogs:"original"}});
      const response = await POST(new Request("http://localhost/api/jobs/x/visual-repair",{method:"POST",headers:{authorization:"Bearer requirements-test-secret"}}),{params:Promise.resolve({id:job.id})});
      expect(response.status).toBe(previewFails ? 409 : 500);
      const saved = await db.job.findUniqueOrThrow({where:{id:job.id}});
      expect(saved.state).toBe(previewFails ? "REPAIRING" : "HUMAN_REVIEW");
      expect(saved.scadSource).toBe(job.scadSource);
      expect(saved.llmCallCount).toBe(previewFails ? 7 : 9);
      if (previewFails) expect(saved.executionLogs).toBe("original");
      if (!previewFails) expect(receivedReviewPacket).toBe(true);
    }
  });

  test("an older failure cannot recover a replaced repair claim", async () => {
    previewFails = false;
    const job = await db.job.create({data:{inputRequest:"hinge",state:"DELIVERED",scadSource:"cube(1);",llmCallCount:7}});
    replaceClaim = async () => {
      await db.job.update({where:{id:job.id},data:{executionLogs:"new owner",scadSource:"cube(2);"}});
    };
    try {
      await POST(new Request("http://localhost/api/jobs/x/visual-repair",{method:"POST",headers:{authorization:"Bearer requirements-test-secret"}}),{params:Promise.resolve({id:job.id})});
      const saved = await db.job.findUniqueOrThrow({where:{id:job.id}});
      expect(saved.state).toBe("REPAIRING");
      expect(saved.executionLogs).toBe("new owner");
      expect(saved.scadSource).toBe("cube(2);");
      expect(saved.llmCallCount).toBe(9);
    } finally {replaceClaim = null;}
  });
  test("review packet failure stops before a paid call or job claim", async () => {
    previewFails = false;
    reviewPacketFails = true;
    const job = await db.job.create({data:{inputRequest:"hinge",state:"DELIVERED",scadSource:"cube(1);",llmCallCount:7}});
    try {
      const response = await POST(new Request("http://localhost/api/jobs/x/visual-repair",{method:"POST",headers:{authorization:"Bearer requirements-test-secret"}}),{params:Promise.resolve({id:job.id})});
      expect(response.status).toBe(409);
      const saved = await db.job.findUniqueOrThrow({where:{id:job.id}});
      expect(saved.state).toBe("DELIVERED");
      expect(saved.llmCallCount).toBe(7);
      expect(saved.executionLogs).toBeNull();
    } finally {
      reviewPacketFails = false;
    }
  });
  test("shared execution lock rejects requirement changes and concurrent visual repairs", async () => {
    previewFails = false;
    const job = await db.job.create({data:{inputRequest:"两件式铰链，可拆",state:"DELIVERED",scadSource:"cube(1);",llmCallCount:7}});
    const {deriveRequirementContract} = await import("@/lib/requirements/extract-requirements");
    const {saveRequirementContract} = await import("@/lib/requirements/requirement-contract-record");
    const request = () => new Request("http://localhost/api/jobs/x/visual-repair",{method:"POST",headers:{authorization:"Bearer requirements-test-secret"}});
    let blockedConfirmation = false;
    let concurrentStatus = 0;
    replaceClaim = async () => {
      const current = await db.job.findUniqueOrThrow({where:{id:job.id}});
      await expect(saveRequirementContract({job:current,contract:deriveRequirementContract({request:current.inputRequest}),expectedContractSha256:null})).rejects.toThrow("processing");
      blockedConfirmation = true;
      concurrentStatus = (await POST(request(),{params:Promise.resolve({id:job.id})})).status;
    };
    try {
      await POST(request(),{params:Promise.resolve({id:job.id})});
      expect(blockedConfirmation).toBe(true);
      expect(concurrentStatus).toBe(409);
      expect(await db.jobVersion.count({where:{jobId:job.id,field:"__execution_lock"}})).toBe(0);
      const current = await db.job.findUniqueOrThrow({where:{id:job.id}});
      expect(current.llmCallCount).toBe(9);
      const confirmed = await saveRequirementContract({job:current,contract:deriveRequirementContract({request:current.inputRequest}),expectedContractSha256:null});
      expect(confirmed).toBeTruthy();
    } finally {replaceClaim = null;}
  });

  test("visual repair receives the current confirmed retention condition under the shared lock", async () => {
    previewFails = false;
    visualRequirementContext = undefined;
    const {deriveRequirementContract} = await import("@/lib/requirements/extract-requirements");
    const {setAxialRetention} = await import("@/lib/requirements/retention-input");
    const {saveRequirementContract} = await import("@/lib/requirements/requirement-contract-record");
    const job = await db.job.create({data:{inputRequest:"两件式铰链，可拆",state:"DELIVERED",scadSource:"cube(1);",llmCallCount:0}});
    const derived = deriveRequirementContract({request:job.inputRequest});
    const contract = setAxialRetention(derived, derived, {kind:"require", condition:"轴向保持10N，按压后拆卸"});
    await saveRequirementContract({job,contract,expectedContractSha256:null});
    await POST(new Request("http://localhost/api/jobs/x/visual-repair",{method:"POST",headers:{authorization:"Bearer requirements-test-secret"}}),{params:Promise.resolve({id:job.id})});
    expect(String(visualRequirementContext)).toContain("轴向保持10N，按压后拆卸");
  });

}
