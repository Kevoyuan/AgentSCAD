import { describe, expect, test } from "bun:test";
import { loadThreadTasks, measureThreadCoaxiality, observeThreadCoaxiality } from "./bench";
import { evaluateRequirement } from "../../scripts/eval/assembly-evidence";
import { boxStl, mergeStl, translateStl, tubeStl } from "../../src/lib/geometry/__tests__/solids";
describe("thread task", () => {
  test("freezes two parts, pitch and turn plan", async () => {
    const tasks = await loadThreadTasks();
    expect(tasks).toHaveLength(2);
    const task = tasks.find((entry) => entry.id === "threaded-fastener-1-5")!;
    expect(task.selectors.bolt).toBe("bolt");
    expect(task.selectors.nut).toBe("nut");
    expect(task.geometry.external.pitchMm).toBe(1.5);
    expect(task.turns.length).toBe(9);
    expect(task.exit).toBeUndefined();
    const exitTask = tasks.find((entry) => entry.id === "threaded-fastener-exit-1-5")!;
    expect(exitTask.turns.length).toBe(49);
    expect(exitTask.exit?.minTurns).toBe(12);
    expect(exitTask.requirements.some((r) => r.id === "disassembly-path")).toBe(true);
    expect(task.coaxiality?.toleranceMm).toBe(0.05);
    expect(task.requirements.some((r) => r.id === "thread-coaxiality")).toBe(true);
    expect(exitTask.requirements.some((r) => r.id === "thread-coaxiality")).toBe(true);
  });

  test("scores a measured offset as a failure and retains an inconclusive section as NOT_RUN", async () => {
    const tasks = await loadThreadTasks();
    const requirement = tasks[0].requirements.find(item => item.id === "thread-coaxiality")!;
    const binding = ["a".repeat(64), "thread-bench/3"] as const;
    const offset = {
      status: "FAIL", reason: "Measured nut offset exceeds the limit.",
      boltOffsetMm: 0, nutOffsetMm: 0.4, toleranceMm: 0.05,
    };
    const observation = observeThreadCoaxiality(offset, ...binding);
    expect(observation).toMatchObject({ status: "MEASURED", value: false, artifactSha256: binding[0] });
    expect(observation.coverage).toContain("nut 0.400 mm");
    expect(evaluateRequirement(requirement, observation).status).toBe("FAIL");
    expect(evaluateRequirement(requirement, observeThreadCoaxiality({
      ...offset, status: "NOT_RUN", nutOffsetMm: null,
    }, ...binding)).status).toBe("NOT_RUN");
  });

  test("requires two measurable bands to pass and preserves a witnessed distal offset", async () => {
    const task = (await loadThreadTasks()).find(item => item.id === "threaded-fastener-1-5")!;
    const bolt = mergeStl(
      boxStl([-8, -8, -3], [8, 8, -1]),
      boxStl([-3, -3, 1], [3, 3, 2]),
      boxStl([-3, -3, 15], [3, 3, 16]),
    );
    const body = tubeStl({ outerRadius: 9, innerRadius: 8, height: 6, segments: 16 });
    const near = boxStl([-3, -3, 1], [3, 3, 2]);
    const far = boxStl([-3, -3, 4], [3, 3, 5]);
    const part = (partId: string, stl: Buffer) => ({
      partId, stl, triangleCount: stl.readUInt32LE(80), sha256: "", diagnostics: "",
    });
    const measure = (nut: Buffer) => measureThreadCoaxiality(task, [part("bolt", bolt), part("nut", nut)], true)!;
    expect(measure(mergeStl(body, near)).status).toBe("NOT_RUN");
    expect(measure(mergeStl(body, translateStl(near, 0.1, 0))).status).toBe("FAIL");
    const nominal = measure(mergeStl(body, near, far));
    expect(nominal.status).toBe("PASS");
    expect(nominal.bands?.nut.map(band => band.offsetMm)).toEqual([0, 0]);
    const offset = measure(mergeStl(body, near, translateStl(far, 0.1, 0)));
    expect(offset.status).toBe("FAIL");
    expect(offset.bands?.nut[0].offsetMm).toBe(0);
    expect(offset.bands?.nut[1].offsetMm).toBeCloseTo(0.1, 5);
  });
});
