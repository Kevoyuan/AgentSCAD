import { expect, test } from "bun:test";
import { sha256Hex } from "@/lib/canonical-json";
import type { MimoMessage } from "@/lib/mimo";
import { boxStl } from "@/lib/geometry/__tests__/solids";
import { STL_REVIEW_RENDERER_VERSION } from "@/lib/tools/stl-review-views";
import { measureVisualFixtureProbes, VIEW_IDS, VISUAL_FIXTURES, type VisualPacketInput } from "../visual-review-packet";
import { runVisualTrial, visualTrialPlan } from "../visual-review-trial";

function packet(): VisualPacketInput {
  const cases = VISUAL_FIXTURES.map(fixture => {
    const images = VIEW_IDS.map(id => {
      const png = Buffer.from(`${fixture.id}/${id}`);
      return { id, png, sha256: sha256Hex(png) };
    });
    const binding = {
      id: fixture.id, variant: fixture.variant, sourceSha256: "a".repeat(64), stlSha256: "b".repeat(64),
      probes: [], views: images.map(({ id, sha256 }) => ({ id, sha256 })),
    };
    return { fixture, binding, images };
  });
  return {
    packet: { schemaVersion: 2, rendererVersion: STL_REVIEW_RENDERER_VERSION, openScadBackend: "native", cases: cases.map(item => item.binding) },
    packetSha256: "c".repeat(64), cases,
  };
}

function content(messages: MimoMessage[]) {
  const parts = messages[1].content;
  if (typeof parts === "string") throw new Error("Expected vision input.");
  return parts;
}

const fixtureReply = (view = "isometric", model = "mimo-fixture", handle = "present") => ({
  model, usage: { input: 200, output: 40, total: 240 },
  text: JSON.stringify({ features: [
    { id: "cavity", status: "present", view, location: "Upper lip", reason: "A recess is visible." },
    { id: "handle", status: handle, view, location: "Side", reason: "The outline of the side is visible." },
  ] }),
});

test("preflight preserves all cases and attempts no calls", async () => {
  let events = 0;
  const result = await runVisualTrial({ mode: "preflight", packet: packet(), async record() { events++; } });
  expect(result.callsAttempted).toBe(0);
  expect(result.pairedTotals).toBeNull();
  expect(events).toBe(0);
  expect(result.cases).toHaveLength(6);
  expect(result.cases.every(item => item.status === "NOT_RUN" && item.reason === "PREFLIGHT_ONLY")).toBe(true);
});

test("counterbalances complete pairs under the cap and uses an identical request and isometric image", async () => {
  const requests: MimoMessage[][] = [];
  const events: string[] = [];
  const result = await runVisualTrial({
    mode: "live", packet: packet(), model: "alias", maxCalls: 4,
    async record(event) { events.push(event.event); },
    async request(messages) {
      expect(events.at(-1)).toBe("started");
      requests.push(messages);
      return fixtureReply("isometric", "mimo-fixture", requests.length === 3 ? "absent" : "present");
    },
  });
  expect(result.callsAttempted).toBe(4);
  expect(result.comparedCases).toBe(2);
  expect(result.pairedTotals?.single).toMatchObject({ correctFeatures: 3, expectedFeatures: 4, reportedTokens: 480 });
  expect(result.pairedTotals?.multi).toMatchObject({ correctFeatures: 4, expectedFeatures: 4, reportedTokens: 480 });
  expect(result.results.map(attempt => attempt.arm)).toEqual(["single", "multi", "multi", "single"]);
  expect(events).toEqual(["started", "finished", "started", "finished", "started", "finished", "started", "finished"]);
  expect(result.cases.map(item => item.additionalCorrectFeatures)).toEqual([0, 1, null, null, null, null]);
  expect(result.stopReason).toBe("CALL_CEILING");
  for (let index = 0; index < requests.length; index += 2) {
    expect(requests[index][0]).toEqual(requests[index + 1][0]);
    expect(content(requests[index]).slice(0, 3)).toEqual(content(requests[index + 1]).slice(0, 3));
  }
  expect(content(requests[0]).filter(part => part.type === "image_url")).toHaveLength(1);
  expect(content(requests[1]).filter(part => part.type === "image_url")).toHaveLength(4);
  expect(JSON.stringify(content(requests[2])[0])).not.toContain("missing-handle");
});

test("a tiled comparison sends one labelled contact sheet and records its exact transport digest", async () => {
  const requests: MimoMessage[][] = [];
  let sheets = 0;
  const result = await runVisualTrial({
    mode: "live", packet: packet(), model: "alias", maxCalls: 2, comparison: "tiled",
    async composeSheet(images) {
      sheets++;
      expect(images.map(image => image.id)).toEqual([...VIEW_IDS]);
      const png = Buffer.from("tiled-sheet");
      return {
        layout: "2x2", width: 768, height: 768, quadrants: VIEW_IDS,
        png, pngSha256: sha256Hex(png),
      };
    },
    async request(messages) {
      requests.push(messages);
      return fixtureReply();
    },
  });
  expect(sheets).toBe(1);
  expect(result.comparedCases).toBe(1);
  expect(result.results.map(attempt => attempt.arm)).toEqual(["single", "tiled"]);
  expect(result.results[1].transport).toEqual({
    kind: "sheet", imageSha256: sha256Hex(Buffer.from("tiled-sheet")),
    width: 768, height: 768, quadrants: VIEW_IDS,
  });
  expect(content(requests[0]).filter(part => part.type === "image_url")).toHaveLength(1);
  expect(content(requests[1]).filter(part => part.type === "image_url")).toHaveLength(1);
  expect(JSON.stringify(content(requests[1]))).toContain("2x2 contact sheet");
  expect(result.pairedTotals?.tiled).toMatchObject({ correctFeatures: 2 });
});

test("invalid camera claims and different model versions cannot count as comparable pairs", async () => {
  for (const invalidCamera of [true, false]) {
    let call = 0;
    const result = await runVisualTrial({
      mode: "live", packet: packet(), model: "alias", maxCalls: 2,
      async request() {
        call++;
        return fixtureReply(invalidCamera && call === 1 ? "front" : "isometric", `model-${call}`);
      },
    });
    expect(result.callsAttempted).toBe(2);
    expect(result.results[0].outcome).toBe(invalidCamera ? "INVALID_REPLY" : "SCORED");
    expect(result.comparedCases).toBe(0);
    expect(result.cases[0].additionalCorrectFeatures).toBeNull();
  }
});

test("invalid replies retain a diagnostic and exact response within the byte limit", async () => {
  const rejected = fixtureReply("front").text;
  const oversized = "藏".repeat(6_000);
  const responses = [rejected, oversized];
  const result = await runVisualTrial({
    mode: "live", packet: packet(), model: "alias", maxCalls: 2,
    async request() { return { ...fixtureReply(), text: responses.shift()! }; },
  });
  expect(result.comparedCases).toBe(0);
  expect(result.results[0]).toMatchObject({
    outcome: "INVALID_REPLY",
    error: "A critic finding cited an unavailable view or omitted its location.",
    responseSha256: sha256Hex(rejected), responseBytes: Buffer.byteLength(rejected), invalidResponseText: rejected,
  });
  expect(result.results[1]).toMatchObject({
    outcome: "INVALID_REPLY", error: "The critic response exceeds the byte limit.",
    responseSha256: sha256Hex(oversized), responseBytes: 18_000, invalidResponseText: null,
  });
});

test("provider failures stop without retrying, and invalid ceilings fail before the first request", async () => {
  let requests = 0;
  const request = async () => {
    requests++;
    throw new Error("MiMo returned HTTP 429.");
  };
  const result = await runVisualTrial({ mode: "live", packet: packet(), model: "alias", maxCalls: 12, request });
  expect(requests).toBe(1);
  expect(result.stopReason).toBe("REQUEST_ERROR");
  expect(result.cases[0].attempts).toEqual([1]);
  expect(result.comparedCases).toBe(0);
  await expect(runVisualTrial({ mode: "live", packet: packet(), model: "alias", maxCalls: 5, request }))
    .rejects.toThrow("even call ceiling");
  expect(requests).toBe(1);
});

test("an explicit low-budget pilot keeps the other fixture cases unexecuted", async () => {
  const result = await runVisualTrial({
    mode: "live", packet: packet(), model: "alias", maxCalls: 2,
    caseIds: ["handled-cup-missing-handle"],
    async request() { return fixtureReply("isometric", "fixture-model", "absent"); },
  });
  expect(result.stopReason).toBe("ALL_SELECTED_CASES_ATTEMPTED");
  expect(result.comparedCases).toBe(1);
  expect(result.results.map(attempt => attempt.caseId)).toEqual(["handled-cup-missing-handle", "handled-cup-missing-handle"]);
  expect(result.cases[0].reason).toBe("CASE_NOT_SELECTED");
});

test("unobservable features are counted separately from correct observations", async () => {
  let call = 0;
  const result = await runVisualTrial({
    mode: "live", packet: packet(), model: "alias", maxCalls: 2,
    async request() {
      call++;
      const reply = fixtureReply();
      const decoded = JSON.parse(reply.text);
      if (call === 1) decoded.features[1] = {
        id: "handle", status: "not_visible", view: null, location: null, reason: "The relevant side is occluded.",
      };
      return { ...reply, text: JSON.stringify(decoded) };
    },
  });
  expect(result.pairedTotals?.single).toMatchObject({ correctFeatures: 1, notVisibleFeatures: 1 });
  expect(result.pairedTotals?.multi).toMatchObject({ correctFeatures: 2, notVisibleFeatures: 0 });
});

test("a mesh with the right outer bounds and no cavity fails the enclosure fixture check", () => {
  const enclosure = VISUAL_FIXTURES.find(fixture => fixture.id === "open-enclosure-reference")!;
  expect(() => measureVisualFixtureProbes(enclosure, boxStl([0, 0, 0], [40, 30, 20])))
    .toThrow("failed its cavity material probe");
});

test("nonadjacent pilot fixtures alternate their arm order across the selected cases", () => {
  const plan = visualTrialPlan({
    mode: "live", packet: packet(), model: "alias", maxCalls: 4,
    caseIds: ["handled-cup-missing-handle", "open-enclosure-wrong-side"],
    async request() { return fixtureReply(); },
  });
  expect(plan.cases.filter(item => item.selected).map(item => item.armOrder)).toEqual([
    ["single", "multi"], ["multi", "single"],
  ]);
});

test("a provider-truncated response with complete-looking JSON remains unscored", async () => {
  const result = await runVisualTrial({
    mode: "live", packet: packet(), model: "alias", maxCalls: 2,
    async request() { return { ...fixtureReply(), finishReason: "length" }; },
  });
  expect(result.comparedCases).toBe(0);
  expect(result.results.every(attempt => attempt.outcome === "INVALID_REPLY" && attempt.providerFinishReason === "length"))
    .toBe(true);
});
