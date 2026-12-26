import { expect, test } from "bun:test";
import { runParameterBatch } from "../batch-parameters";

test("batch updates bound active work, deduplicate jobs and keep draining after failures", async () => {
  let active = 0;
  let peak = 0;
  const calls: string[] = [];
  const results = await runParameterBatch(["a", "b", "a", "c", "d"], async id => {
    calls.push(id);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (id === "b") throw new Error("unavailable");
  }, 2);
  expect(peak).toBe(2);
  expect(active).toBe(0);
  expect(calls).toEqual(["a", "b", "c", "d"]);
  expect(results.success.sort()).toEqual(["a", "c", "d"]);
  expect(results.failed).toEqual(["b"]);
});
