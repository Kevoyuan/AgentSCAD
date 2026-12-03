import { expect, test } from "bun:test";
import { assertPublicFreeze, verifyPublicFreeze } from "./public-freeze";

test("the public task definitions match the checked-in A14 freeze", async () => {
  const manifest = await verifyPublicFreeze();
  expect(manifest.taskCount).toBeGreaterThanOrEqual(24);
});

test("the freeze identifies changed, removed, and added tasks", async () => {
  const manifest = await verifyPublicFreeze();
  const modified = structuredClone(manifest);
  const tasks = modified.families[0].tasks;
  const removed = tasks.shift()!;
  const changed = tasks[0];
  changed.sha256 = "0".repeat(64);
  tasks.push({ id: "new-task", sha256: removed.sha256 });

  expect(() => assertPublicFreeze(manifest, modified)).toThrow(
    `removed assembly/${removed.id}, changed assembly/${changed.id}, added assembly/new-task`,
  );
});
