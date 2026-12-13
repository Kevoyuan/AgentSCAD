import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runOperation } from "@/lib/core/run-operation";
import type { AgentScadResponse } from "@/lib/core/contracts";

/**
 * Managed jobs, versions, outcome and evidence against an isolated database.
 *
 * The database is a temporary SQLite file created by this test, never the
 * development or production database. The schema is the one in
 * prisma/schema.prisma; the tables are created here because no Prisma schema
 * engine is available in this environment.
 */

const DDL = `
CREATE TABLE "Job" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "browserSessionId" TEXT,
  "state" TEXT NOT NULL DEFAULT 'NEW',
  "inputRequest" TEXT NOT NULL,
  "customerId" TEXT,
  "modelId" TEXT,
  "partFamily" TEXT,
  "builderName" TEXT,
  "generationPath" TEXT,
  "scadSource" TEXT,
  "parameterSchema" TEXT,
  "parameterValues" TEXT,
  "researchResult" TEXT,
  "intentResult" TEXT,
  "designResult" TEXT,
  "cadIntentJson" TEXT,
  "modelingPlanJson" TEXT,
  "validationTargetsJson" TEXT,
  "stlPath" TEXT,
  "pngPath" TEXT,
  "renderLog" TEXT,
  "reportPath" TEXT,
  "validationResults" TEXT,
  "repairHistory" TEXT,
  "executionLogs" TEXT,
  "retryCount" INTEGER NOT NULL DEFAULT 0,
  "maxRetries" INTEGER NOT NULL DEFAULT 3,
  "repairRound" INTEGER NOT NULL DEFAULT 0,
  "llmCallCount" INTEGER NOT NULL DEFAULT 0,
  "latencyMs" INTEGER,
  "qualityScore" REAL,
  "visualRepairReportJson" TEXT,
  "validationReportJson" TEXT,
  "notes" TEXT,
  "parentId" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" DATETIME,
  CONSTRAINT "Job_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Job" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "Job_createdAt_idx" ON "Job"("createdAt");
CREATE INDEX "Job_browserSessionId_createdAt_idx" ON "Job"("browserSessionId", "createdAt");
CREATE INDEX "Job_state_createdAt_idx" ON "Job"("state", "createdAt");
CREATE INDEX "Job_parentId_idx" ON "Job"("parentId");

CREATE TABLE "JobArtifactVersion" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "jobId" TEXT NOT NULL,
  "scadHash" TEXT NOT NULL,
  "scadSource" TEXT NOT NULL,
  "stlPath" TEXT,
  "pngPath" TEXT,
  "validationResults" TEXT,
  "instructionFingerprint" TEXT,
  "modelExecution" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobArtifactVersion_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "JobArtifactVersion_jobId_createdAt_idx" ON "JobArtifactVersion"("jobId", "createdAt");

CREATE TABLE "JobOutcome" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "jobId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "source" TEXT NOT NULL DEFAULT 'user',
  "detail" TEXT,
  "artifactVersionId" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobOutcome_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "JobOutcome_artifactVersionId_fkey" FOREIGN KEY ("artifactVersionId") REFERENCES "JobArtifactVersion" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "JobOutcome_jobId_createdAt_idx" ON "JobOutcome"("jobId", "createdAt");
CREATE INDEX "JobOutcome_kind_createdAt_idx" ON "JobOutcome"("kind", "createdAt");
CREATE INDEX "JobOutcome_artifactVersionId_idx" ON "JobOutcome"("artifactVersionId");

CREATE TABLE "JobVersion" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "jobId" TEXT NOT NULL,
  "field" TEXT NOT NULL,
  "oldValue" TEXT,
  "newValue" TEXT,
  "changedBy" TEXT NOT NULL DEFAULT 'user',
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobVersion_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
`;

let workspace: string;
let databaseFile: string;

function run<T = unknown>(
  operation: string,
  input: unknown,
  options: { env?: Record<string, string | undefined> } = {},
): Promise<AgentScadResponse<T>> {
  return runOperation<T>(operation, input, { workspace, ...options });
}

function result<T>(response: AgentScadResponse<T>): T {
  if (!response.success) {
    throw new Error("Expected success, got " + JSON.stringify(response.errors));
  }
  return response.result as T;
}

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-jobs-"));
  databaseFile = path.join(workspace, "jobs.db");
  const bootstrap = new Database(databaseFile, { create: true });
  bootstrap.exec(DDL);
  bootstrap.close();
  process.env.DATABASE_URL = "file:" + databaseFile;
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

describe("managed jobs on an isolated database", () => {
  let jobId: string;

  test("job.create writes a NEW job without a model call", async () => {
    const response = await run<{ job: { id: string; state: string; maxRetries: number }; owner: string }>(
      "job.create",
      { request: "Design a parametric mounting bracket", model: "test-model", maxRepairs: 2 },
    );
    const created = result(response);
    expect(created.job.state).toBe("NEW");
    expect(created.job.maxRetries).toBe(2);
    expect(created.owner).toBe("headless:default");
    expect(response.execution.llmCalls).toBe(0);
    jobId = created.job.id;
  });

  test("job.get, job.list and job.logs read the same job", async () => {
    const single = result<{ job: { id: string } }>(await run("job.get", { jobId }));
    expect(single.job.id).toBe(jobId);

    const listed = result<{ jobs: Array<{ id: string }>; count: number }>(await run("job.list", {}));
    expect(listed.jobs.map((job) => job.id)).toContain(jobId);
    expect(listed.count).toBe(1);

    const logs = result<{ events: Array<{ event: string }> }>(await run("job.logs", { jobId }));
    expect(logs.events[0]?.event).toBe("JOB_CREATED");
  });

  test("a job owned by another caller is invisible", async () => {
    const response = await run("job.get", { jobId }, { env: { AGENTSCAD_HEADLESS_OWNER: "other-agent" } });
    expect(response.success).toBe(false);
    expect(response.errors[0]?.code).toBe("INVALID_INPUT");
  });

  test("job.events reports a snapshot, not a stream", async () => {
    const events = result<{ progress: unknown; note: string }>(await run("job.events", { jobId }));
    expect(events.progress).toBeNull();
    expect(events.note).toContain("snapshot");
  });

  test("job.cancel moves a NEW job to CANCELLED and refuses a second time", async () => {
    const cancelled = result<{ job: { state: string } }>(await run("job.cancel", { jobId }));
    expect(cancelled.job.state).toBe("CANCELLED");
    const again = await run("job.cancel", { jobId });
    expect(again.errors[0]?.code).toBe("CONFLICT");
  });

  test("job.artifacts reports what exists without inventing paths", async () => {
    const artifacts = result<{ artifacts: Array<{ type: string; available: boolean }> }>(
      await run("job.artifacts", { jobId }),
    );
    expect(artifacts.artifacts.map((artifact) => artifact.type)).toEqual(["scad", "stl", "png"]);
    expect(artifacts.artifacts.every((artifact) => artifact.available === false)).toBe(true);
  });

  test("job.clarify, job.repair and job.visualRepair are advertised as implemented", async () => {
    const report = result<{ tools: Array<{ name: string; implemented: boolean }> }>(
      await run("capabilities", {}),
    );
    const byName = new Map(report.tools.map((tool) => [tool.name, tool.implemented]));
    expect(byName.get("job.clarify")).toBe(true);
    expect(byName.get("job.repair")).toBe(true);
    expect(byName.get("job.visualRepair")).toBe(true);
    expect(byName.get("job.create")).toBe(true);
  });
});

describe("versions", () => {
  let jobId: string;

  beforeAll(async () => {
    const created = result<{ job: { id: string } }>(
      await run("job.create", { request: "A plate with two holes" }),
    );
    jobId = created.job.id;
    const { db } = await import("@/lib/db");
    await db.job.update({
      where: { id: jobId },
      data: { scadSource: "cube([10, 10, 2]);", state: "DELIVERED" },
    });
    await db.jobVersion.createMany({
      data: [
        { jobId, field: "scadSource", oldValue: "cube([8, 8, 2]);", newValue: "cube([10, 10, 2]);", changedBy: "user" },
        { jobId, field: "__execution_lock", oldValue: null, newValue: "lock", changedBy: "system" },
      ],
    });
  });

  test("version.list hides the internal execution rows", async () => {
    const listed = result<{ versions: Array<{ field: string }> }>(await run("version.list", { jobId }));
    expect(listed.versions.map((version) => version.field)).toEqual(["scadSource"]);
  });

  test("version.get and version.compare read the recorded change", async () => {
    const listed = result<{ versions: Array<{ id: string }> }>(await run("version.list", { jobId }));
    const versionId = listed.versions[0].id;
    const single = result<{ version: { id: string; field: string } }>(
      await run("version.get", { jobId, versionId }),
    );
    expect(single.version.field).toBe("scadSource");

    const compared = result<{ valuesEqual: boolean; removed: number; added: number }>(
      await run("version.compare", { jobId, a: versionId, b: versionId }),
    );
    expect(compared.valuesEqual).toBe(true);
    expect(compared.added).toBe(0);
    expect(compared.removed).toBe(0);
  });

  test("version.restore writes new history, clears stale evidence and keeps the job reviewable", async () => {
    const { db } = await import("@/lib/db");
    await db.job.update({
      where: { id: jobId },
      data: {
        scadSource: "cube([12, 12, 2]);",
        validationResults: JSON.stringify([{ rule_id: "B001", level: "GEOMETRY", passed: true, message: "bbox" }]),
      },
    });
    const listed = result<{ versions: Array<{ id: string }> }>(await run("version.list", { jobId }));
    const versionId = listed.versions[0].id;

    const restored = result<{ job: { state: string }; staleEvidence: boolean }>(
      await run("version.restore", { jobId, versionId }),
    );
    expect(restored.staleEvidence).toBe(true);
    expect(restored.job.state).toBe("HUMAN_REVIEW");

    const after = await db.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(after.scadSource).toBe("cube([10, 10, 2]);");
    expect(after.validationResults).toBeNull();
    const history = await db.jobVersion.findMany({ where: { jobId, field: "scadSource" } });
    expect(history.length).toBe(2);
    expect(history.some((row) => row.changedBy === "agent:restore")).toBe(true);
  });
});

describe("outcome and evidence", () => {
  let jobId: string;

  beforeAll(async () => {
    const created = result<{ job: { id: string } }>(await run("job.create", { request: "A bracket" }));
    jobId = created.job.id;
    const { db } = await import("@/lib/db");
    await db.job.update({
      where: { id: jobId },
      data: {
        state: "DELIVERED",
        scadSource: "cube([10, 10, 2]);",
        validationResults: JSON.stringify([
          { rule_id: "B001", level: "GEOMETRY", passed: true, status: "PASS", message: "bbox matches" },
          { rule_id: "M001", level: "MANUFACTURING", status: "SKIP", message: "no mesh validator" },
        ]),
      },
    });
  });

  test("acceptance requires an explicit confirmation", async () => {
    const refused = await run("outcome.accept", { jobId });
    expect(refused.errors[0]?.code).toBe("INVALID_INPUT");

    const accepted = result<{ outcome: { kind: string; detail: string | null } }>(
      await run("outcome.accept", { jobId, confirm: true, detail: "fits the printer" }),
    );
    expect(accepted.outcome.kind).toBe("accepted");
    expect(accepted.outcome.detail).toContain("external-agent");
  });

  test("evidence.get preserves the stored states and marks nothing as passed that was not", async () => {
    const evidence = await run<{ evidence: Array<{ id: string; status: string }> }>("evidence.get", { jobId });
    const rows = result(evidence);
    expect(rows.evidence.map((row) => [row.id, row.status])).toEqual([
      ["B001", "PASS"],
      ["M001", "SKIP"],
    ]);
    expect(evidence.evidence.map((row) => row.status)).toEqual(["PASS", "SKIP"]);
  });

  test("evidence.export writes a bundle and refuses to replace it", async () => {
    const exported = result<{ path: string; bytes: number; evidenceCount: number }>(
      await run("evidence.export", { jobId, outputPath: "evidence.json" }),
    );
    expect(exported.evidenceCount).toBe(2);
    expect(exported.bytes).toBeGreaterThan(0);
    const text = await fs.readFile(path.join(workspace, exported.path), "utf8");
    expect(JSON.parse(text).evidence).toHaveLength(2);

    const again = await run("evidence.export", { jobId, outputPath: "evidence.json" });
    expect(again.errors[0]?.code).toBe("CONFLICT");
    const allowed = await run("evidence.export", { jobId, outputPath: "evidence.json", overwrite: true });
    expect(allowed.success).toBe(true);
  });
});

test("remote MCP isolates managed jobs even for two tokens with the same subject", async () => {
  const { issueToken, MemoryTokenStore, MemoryAuditSink } = await import("@/lib/core/auth");
  const { createRemoteMcpApp } = await import("@/mcp/remote");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const store = new MemoryTokenStore();
  const app = createRemoteMcpApp({ enabled: true, store, audit: new MemoryAuditSink(), profile: "full", allowManaged: true });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => app.fetch(req) });
  const clients: InstanceType<typeof Client>[] = [];
  try {
    for (const label of ["first", "second"]) {
      const { token } = await issueToken(store, { label, subject: "same", workspace, scopes: ["jobs:read", "jobs:write"] });
      const client = new Client({ name: label, version: "1" });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + server.port + "/mcp"), {
        requestInit: { headers: { authorization: "Bearer " + token } },
      }));
    }
    const created = await clients[0].callTool({ name: "cad_create", arguments: { request: "Cube 20 mm" } });
    const data = JSON.parse((created.content as { text: string }[])[0].text);
    expect(data.success).toBe(true);
    const status = { name: "cad_job_status", arguments: { jobId: data.result.job.id } };
    expect((await clients[0].callTool(status)).isError).not.toBe(true);
    const denied = await clients[1].callTool(status);
    expect(denied.isError).toBe(true);
    expect(JSON.parse((denied.content as { text: string }[])[0].text).errors[0].code).toBe("INVALID_INPUT");
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    server.stop(true);
  }
});
