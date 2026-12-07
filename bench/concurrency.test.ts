import { describe, expect, test } from "bun:test";
import { mapCasesWithConcurrency, mapWithConcurrency, resolveCaseConcurrency } from "./concurrency";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("mapWithConcurrency", () => {
  test("preserves input order even when tasks finish out of order", async () => {
    const items = [3, 1, 2, 0];
    const results = await mapWithConcurrency(items, 4, async (ms, index) => {
      await sleep(ms);
      return `${index}:${ms}`;
    });
    expect(results).toEqual(["0:3", "1:1", "2:2", "3:0"]);
  });

  test("never runs more than the requested number of tasks at once", async () => {
    let inFlight = 0;
    let peak = 0;
    await mapWithConcurrency(Array.from({ length: 10 }, (_, index) => index), 3, async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await sleep(5);
      inFlight -= 1;
      return null;
    });
    expect(peak).toBe(3);
  });

  test("handles an empty input and a concurrency larger than the input", async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
    expect(await mapWithConcurrency([1, 2], 8, async (value) => value * 2)).toEqual([2, 4]);
  });

  test("rejects a non-positive concurrency instead of silently serialising", async () => {
    await expect(mapWithConcurrency([1], 0, async () => 1)).rejects.toThrow(
      "concurrency must be a positive number"
    );
  });
});

describe("mapCasesWithConcurrency", () => {
  test("defaults to one in-flight case and preserves the report order", async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await mapCasesWithConcurrency([3, 1, 2], async (ms, index) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await sleep(ms);
      inFlight -= 1;
      return `${index}:${ms}`;
    }, {});
    expect(peak).toBe(1);
    expect(results).toEqual(["0:3", "1:1", "2:2"]);
  });

  test("runs cases concurrently when the env override is set", async () => {
    let inFlight = 0;
    let peak = 0;
    await mapCasesWithConcurrency(
      Array.from({ length: 6 }, (_, index) => index),
      async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await sleep(5);
        inFlight -= 1;
        return null;
      },
      { AGENTSCAD_BENCH_CONCURRENCY: "3", AGENTSCAD_RENDER_CONCURRENCY: "1" },
    );
    expect(peak).toBe(3);
  });

  test("warns when case concurrency is not paired with a render bound", async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      await mapCasesWithConcurrency([1, 2], async (value) => value, { AGENTSCAD_BENCH_CONCURRENCY: "2" });
    } finally {
      console.warn = original;
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("without AGENTSCAD_RENDER_CONCURRENCY");
  });

  test("does not warn when the render bound is set", async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      await mapCasesWithConcurrency([1], async (value) => value, {
        AGENTSCAD_BENCH_CONCURRENCY: "2",
        AGENTSCAD_RENDER_CONCURRENCY: "1",
      });
    } finally {
      console.warn = original;
    }
    expect(warnings).toEqual([]);
  });
});

describe("resolveCaseConcurrency", () => {
  test("defaults to serial so a gate run keeps its scheduling", () => {
    expect(resolveCaseConcurrency({})).toBe(1);
    expect(resolveCaseConcurrency({ AGENTSCAD_BENCH_CONCURRENCY: "" })).toBe(1);
  });

  test("parses an explicit override", () => {
    expect(resolveCaseConcurrency({ AGENTSCAD_BENCH_CONCURRENCY: "6" })).toBe(6);
    expect(resolveCaseConcurrency({ AGENTSCAD_BENCH_CONCURRENCY: "2.9" })).toBe(2);
  });

  test("rejects a malformed override rather than falling back to serial", () => {
    expect(() => resolveCaseConcurrency({ AGENTSCAD_BENCH_CONCURRENCY: "many" })).toThrow(
      "AGENTSCAD_BENCH_CONCURRENCY must be a positive number"
    );
    expect(() => resolveCaseConcurrency({ AGENTSCAD_BENCH_CONCURRENCY: "0" })).toThrow(
      "AGENTSCAD_BENCH_CONCURRENCY must be a positive number"
    );
  });
});
