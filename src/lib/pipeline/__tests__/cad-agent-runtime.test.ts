import { expect, test } from "bun:test";
import { analyzeCadRequest } from "@/lib/intake/request-intelligence";
import { approvePersistedCadRequestInterpretation } from "@/lib/intake/request-approval";
import { revisedPrimitiveBounds } from "@/lib/intake/primitive-request";
import { ClarificationRequired, readCombinedBrief, planRepair, routeCadRequest, runCombinedCoding } from "../cad-agent-runtime";

const route = (text: string, overrides = false) => routeCadRequest(analyzeCadRequest(text), overrides);

test("explicit primitives, combined solids, sensitive assemblies and unclear jobs use different routes", () => {
  expect(route("20 mm cube")).toMatchObject({ mode: "primitive", research: false });
  expect(route("20 mm cube", true).mode).toBe("staged");
  expect(route("做一个宽80mm带四个安装孔的支架")).toMatchObject({ mode: "combined", research: false });
  expect(route("A 40mm bracket with two M5 holes").mode).toBe("combined");
  expect(route("50mm slider crank assembly").mode).toBe("staged");
  expect(route("轴承配合间隙 0.2mm").mode).toBe("staged");
  expect(route("行星发动机模型").mode).toBe("clarify");
  expect(route("20mm or 40mm cube").mode).toBe("staged");
  expect(route("iPhone 17 stand").research).toBe(true);
  expect(route("不要联网，设计适配 iPhone 的支架")).toMatchObject({ research: false, allowSearch: false });
});

test("combined generation normally takes one turn, with at most one optional lookup", async () => {
  const request = "40mm slotted plate";
  let calls = 0;
  let searches = 0;
  const research = async () => { searches++; return "reference dimensions"; };
  const code = { content: "cube(40);" };
  expect(await runCombinedCoding({ request, research }, async () => { calls++; return code; })).toBe(code);
  expect([calls, searches]).toEqual([1, 0]);
  const lookup = { content: '{"tool":"research"}' };
  const answer = await runCombinedCoding({ request, research }, async (_, evidence) => {
    if (!evidence) return lookup;
    expect(evidence).toBe("reference dimensions");
    return code;
  });
  expect(answer).toBe(code);
  expect(searches).toBe(1);
  await expect(runCombinedCoding({ request }, async () => lookup)).rejects.toThrow();
  await expect(runCombinedCoding({ request, research }, async () => lookup)).rejects.toThrow();
  expect(searches).toBe(2);
  for (const content of ['{"tool":"research","url":"other"}', '{"tool":"clarify","choices":["a","a"]}', '{"tool":"unknown"}']) {
    await expect(runCombinedCoding({ request, research }, async () => ({ content }))).rejects.toThrow();
  }
  expect(searches).toBe(2);
});

test("combined clarification round trips through the existing approval contract", async () => {
  const request = "40mm slotted plate";
  const result = await runCombinedCoding({ request }, async () => ({
    content: JSON.stringify({ tool: "clarify", question: "Which side?", choices: ["Front", "Back"] }),
  })).catch(error => error);
  expect(result).toBeInstanceOf(ClarificationRequired);
  const approved = approvePersistedCadRequestInterpretation(request, JSON.stringify(result.intelligence), "option_2");
  expect(approved.interpretations[0].label).toBe("Back");
  expect(routeCadRequest(approved, false).mode).toBe("resolved");
});

test("cancellation prevents a follow-up call and repeated failures revise the strategy", async () => {
  const controller = new AbortController();
  let calls = 0;
  await expect(runCombinedCoding({
    request: "bracket", signal: controller.signal,
    research: async () => { controller.abort(); return "data"; },
  }, async () => { calls++; return { content: '{"tool":"research"}' }; })).rejects.toThrow();
  expect(calls).toBe(1);
  expect(planRepair([], ["A001"]).mode).toBe("patch");
  expect(planRepair(["A001"], ["B001"]).mode).toBe("patch");
  expect(planRepair(["A001"], ["A001", "B001"]).instruction).toContain("A001");
});

test("rebuild dimensions follow explicit parameter edits without adapting to measured geometry", () => {
  expect(revisedPrimitiveBounds("cylinder", [50,50,20], {diameter:50}, {diameter:60})).toEqual([60,60,20]);
  expect(revisedPrimitiveBounds("sphere", [20,20,20], {radius:10}, {radius:13})).toEqual([26,26,26]);
  expect(revisedPrimitiveBounds("cube", [20,20,20], {side:20}, {side:15})).toEqual([15,15,15]);
  expect(revisedPrimitiveBounds("cuboid", [10,20,30], {width:20}, {width:25})).toEqual([10,25,30]);
  expect(revisedPrimitiveBounds("cylinder", [50,50,20], {diameter:40}, {diameter:60})).toBeNull();
  expect(revisedPrimitiveBounds("cuboid", [10,10,30], {width:10}, {width:25})).toBeNull();
});


test("the combined brief retains quoted requirements without accepting invented constraints", () => {
  const request = "40mm slotted plate";
  const result = readCombinedBrief(request,
    '// CAD_BRIEF {"features":["slotted plate","gear"],"constraints":["40mm","display-only"]}\ncube(40);');
  expect(result?.brief?.requiredFeatures).toEqual(["slotted plate"]);
  expect(result?.brief?.explicitConstraints).toEqual(["40mm"]);
  expect(readCombinedBrief(request, "// CAD_BRIEF {invalid}")).toBeNull();
  expect(readCombinedBrief(request, "cube(40);")).toBeNull();
});
