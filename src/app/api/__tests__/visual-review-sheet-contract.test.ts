import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

test("the visual review sheet route is authenticated, read-only and evidence bound", async () => {
  const source = await readFile(
    path.join(process.cwd(), "src/app/api/jobs/[id]/visual-review/sheet/route.ts"),
    "utf8",
  );
  expect(source).toContain("getJobAccessScope(request)");
  expect(source).toContain("loadJobVisualReviewPacket(job)");
  expect(source).toContain('"Content-Type": "image/png"');
  expect(source).toContain('"Cache-Control": "private, no-store"');
  expect(source).toContain('"X-AgentSCAD-Source-SHA256"');
  expect(source).toContain('"X-AgentSCAD-STL-SHA256"');
  expect(source).toContain('"X-AgentSCAD-Sheet-SHA256"');
  expect(source).toContain('"X-AgentSCAD-Evidence-SHA256"');
  expect(source).not.toContain("db.job.update");
  expect(source).not.toContain("createChatCompletion");
});
