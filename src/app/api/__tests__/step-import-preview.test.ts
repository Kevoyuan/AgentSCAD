import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const rows: Array<Record<string, unknown> & { id: string }> = [];
let root: string;
const previous = {
  python: process.env.AGENTSCAD_CAD_PYTHON,
  artifacts: process.env.AGENTSCAD_ARTIFACT_WORK_DIR,
};
function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-step-import-test-"));
  const worker = path.join(root, "fixture-worker");
  await fs.writeFile(worker, `#!/bin/sh
set -eu
root="$2"
status=unavailable
if grep -q '"text":"ready"' "$root/settings.json"; then status=ready; fi
printf '{"reviewRequired":false,"diagnostics":{"stepReadbackGate":{"previewMeshing":{"status":"%s"}}}}' "$status" > "$root/summary.json"
echo fixture-verified-step > "$root/model.step"
`, {mode: 0o700});
  process.env.AGENTSCAD_CAD_PYTHON = worker;
  process.env.AGENTSCAD_ARTIFACT_WORK_DIR = path.join(root, "artifacts");
  mock.module("@/lib/db", () => ({db: {job: {create: async ({data}: {data: Record<string, unknown> & {id: string}}) => {
    rows.push(data); return data;
  }}}}));
});
afterAll(async () => {
  mock.restore();
  restore("AGENTSCAD_CAD_PYTHON", previous.python);
  restore("AGENTSCAD_ARTIFACT_WORK_DIR", previous.artifacts);
  for (const { id } of rows) await fs.rm(path.resolve(".agentscad", "imports", id), {recursive:true, force:true});
  if (root) await fs.rm(root, {recursive:true, force:true});
});
async function submit(text: string) {
  const { POST } = await import("@/app/api/jobs/import/route");
  const form = new FormData();
  form.set("file", new File(["fixture-input"], "part.step"));
  form.set("text", text);
  return POST(new Request("http://localhost/api/jobs/import", {
    method:"POST", body:form, headers: {
      host: "localhost", origin: "http://localhost",
      "x-agentscad-job-session":"11111111-1111-4111-8111-111111111111",
    },
  }) as never);
}

test("browser STEP import persists a verified STEP when optional meshing is unavailable", async () => {
  const response = await submit("unavailable");
  expect(response.status).toBe(200);
  const {job, report} = await response.json();
  expect(job.state).toBe("DELIVERED");
  expect(job.stlPath).toBeNull();
  expect(report.diagnostics.stepReadbackGate.previewMeshing.status).toBe("unavailable");
  expect(await fs.readFile(path.resolve(".agentscad", "imports", job.id, "import.step"), "utf8"))
    .toContain("fixture-verified-step");
});

test("a worker that claims the preview is ready must supply the actual STL", async () => {
  const count = rows.length;
  const response = await submit("ready");
  expect(response.status).not.toBe(200);
  expect(rows.length).toBe(count);
});
