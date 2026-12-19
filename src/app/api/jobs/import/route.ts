import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { runOperation } from "@/lib/core/run-operation";
import { getJobAccessScope, jobAccessFilter } from "@/lib/job-session";
import { toPublicJob } from "@/lib/public-job";
import {
  ensureJobArtifactsDir,
  importDirectory,
} from "@/lib/tools/artifact-store";

const python =
  process.env.AGENTSCAD_CAD_PYTHON ||
  path.join(os.homedir(), ".local/share/agentscad/.agentscad/python/bin/python");
const fail = (error: string, status = 400) =>
  NextResponse.json({ error }, { status });
const active = new Set<string>();

function local(request: NextRequest) {
  return (
    !process.env.VERCEL &&
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(
      request.headers.get("host") || "",
    )
  );
}

export async function GET(request: NextRequest) {
  const access = await getJobAccessScope(request);
  if (!access || !local(request)) return fail("Local workspace required", 403);
  const id = request.nextUrl.searchParams.get("job");
  if (!id)
    return NextResponse.json({
      available: await fs.access(python).then(
        () => true,
        () => false,
      ),
    });
  const job = await db.job.findFirst({
    where: { id, ...jobAccessFilter(access) },
  });
  if (!job || !job.generationPath?.startsWith("import-"))
    return fail("Import unavailable", 404);
  const report = request.nextUrl.searchParams.get("file") === "report";
  const name = report ? "import.json" : "import.step";
  const data = await fs
    .readFile(path.join(importDirectory(id), name))
    .catch(() => null);
  if (!data) return fail("Import unavailable", 404);
  return new Response(new Uint8Array(data), {
    headers: {
      "Content-Type": report ? "application/json" : "model/step",
      "Content-Disposition": 'attachment; filename="' + name + '"',
      "Cache-Control": "private, no-store",
    },
  });
}

export async function POST(request: NextRequest) {
  const access = await getJobAccessScope(request);
  if (
    !access ||
    !local(request) ||
    (request.headers.get("origin") !==
      "http://" + request.headers.get("host") &&
      request.headers.get("origin") !==
        "https://" + request.headers.get("host"))
  )
    return fail("Local workspace required", 403);
  const max = 32 * 1024 * 1024;
  if (Number(request.headers.get("content-length")) > max + 65536)
    return fail("32 MB maximum", 413);
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File) || !file.size || file.size > max)
    return fail("Choose a file up to 32 MB");
  const ext = path.extname(file.name).toLowerCase();
  if (![".png", ".jpg", ".jpeg", ".webp", ".step", ".stp"].includes(ext))
    return fail("Unsupported file");
  const editing = ext === ".step" || ext === ".stp";
  const text = String(form.get("text") || "").trim();
  const model = String(form.get("model") || "");
  const planText = form.get("plan");
  let plan: unknown;
  if (planText !== null) {
    if (!editing || typeof planText !== "string" || planText.length > 32_768
        || text || model || form.get("vision") === "true")
      return fail("Choose either an instruction or an offline structured STEP plan");
    try { plan = JSON.parse(planText); } catch { return fail("Invalid structured STEP plan"); }
    if (plan === null || typeof plan !== "object") return fail("Invalid structured STEP plan");
  }
  if (text.length > 4000 || (editing && !text && !plan))
    return fail("Enter an edit instruction up to 4000 characters");
  if ((!editing && !model) || model.length > 200 || model.startsWith("-"))
    return fail("Choose a vision model");
  const owner = access.kind === "browser" ? access.browserSessionId : "admin";
  const key = createHash("sha256")
    .update(JSON.stringify(plan ? [owner, model, text, plan] : [owner, model, text]))
    .digest("hex");
  if (active.has(key)) return fail("Import in progress", 409);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-import-"));
  active.add(key);
  let cleanup: string | undefined;
  let snapshot: string | undefined;
  try {
    const inputPath = "source" + ext;
    await fs.writeFile(path.join(root, inputPath), new Uint8Array(await file.arrayBuffer()));
    const common = { path: inputPath, outputDirectory: "result", ...(model ? {model} : {}) };
    const response = await runOperation<Record<string, unknown>>(editing ? "step.edit" : "drawing.build",
      editing ? (plan ? {...common, plan} : {...common, instruction: text, vision: Boolean(model) && form.get("vision") === "true"})
        : {...common, hint: text, repair: form.get("repair") === "true"},
      {workspace: root, signal: request.signal, timeoutMs: 600000,
        env: {AGENTSCAD_BROWSER_IMPORT_CACHE_KEY: key,
          AGENTSCAD_BROWSER_IMPORT_OWNER: createHash("sha256").update(owner).digest("hex")}});
    if (!response.success || !response.result) {
      const error = response.errors?.[0];
      const status = error?.code === "MISSING_DEPENDENCY" ? 503 : 422;
      return NextResponse.json({error: error?.message ?? "CAD import failed",
        errors: response.errors ?? [], status: response.status}, {status});
    }
    const output = path.join(root, "result");
    const report = await fs.readFile(path.join(output, "summary.json"), "utf8");
    const result = JSON.parse(report);
    const scadSource = editing ? null : await fs.readFile(path.join(output, "model.scad"), "utf8");
    const id = randomUUID();
    const paths = await ensureJobArtifactsDir(id);
    cleanup = paths.artifactsDir;
    snapshot = importDirectory(id);
    await fs.mkdir(snapshot, { recursive: true });
    const previewStatus = result.diagnostics?.stepReadbackGate?.previewMeshing?.status;
    const stepWithoutPreview = editing &&
      (previewStatus === "unavailable" || previewStatus === "not_requested");
    if (!stepWithoutPreview)
      await fs.copyFile(path.join(output, "model.stl"), paths.stlFilePath);
    await fs.copyFile(
      path.join(output, "model.step"),
      path.join(snapshot, "import.step"),
    );
    await fs.writeFile(path.join(snapshot, "import.json"), report);
    const job = await db.job.create({
      data: {
        id,
        browserSessionId: access.kind === "browser" ? owner : null,
        inputRequest: text || file.name,
        state: result.reviewRequired ? "HUMAN_REVIEW" : "DELIVERED",
        generationPath: editing ? "import-step" : "import-drawing",
        builderName: editing ? "OpenCascade" : "OpenSCAD",
        modelId: model || null,
        scadSource,
        stlPath: stepWithoutPreview ? null : paths.stlPublicPath,
        executionLogs: JSON.stringify([
          {
            timestamp: new Date().toISOString(),
            event: "CAD_IMPORT",
            message: file.name,
          },
        ]),
      },
    });
    cleanup = undefined;
    snapshot = undefined;
    return NextResponse.json({ job: toPublicJob(job), report: result });
  } catch {
    return fail(editing ? "STEP edit failed. Check the target, units and direction."
      : "Drawing reconstruction failed. Check the vision model and drawing.", 422);
  } finally {
    active.delete(key);
    if (snapshot) await fs.rm(snapshot, { recursive: true, force: true });
    if (cleanup) await fs.rm(cleanup, { recursive: true, force: true });
    await fs.rm(root, { recursive: true, force: true });
  }
}
