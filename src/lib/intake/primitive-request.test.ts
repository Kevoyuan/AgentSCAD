import { expect, test } from "bun:test";
import { buildGenerationPlan, restoreGenerationPlan } from "../planning/generation-plan";
import { restorePersistedRequestIntelligence } from "./request-approval";
import { analyzeCadRequest } from "./request-intelligence";
import { primitiveIntake } from "./primitive-request";

test("fully specified solids bypass UNKNOWN model intake and preserve explicit millimetres", () => {
  for (const [request, expected] of [
    ["创建一个直径 50mm、高 20mm 的圆柱体。", [50, 50, 20]],
    ["Create a cylinder with diameter 50mm and height 20mm", [50, 50, 20]],
    ["直径30毫米的球体", [30, 30, 30]],
    ["sphere diameter 12.5 mm", [12.5, 12.5, 12.5]],
    ["20 mm cube", [20, 20, 20]],
    ["生成一个边长10毫米的正方体", [10, 10, 10]],
    ["长方体 20×30×40mm", [20, 30, 40]],
    ["cuboid 10mm x 20mm x 30mm", [10, 20, 30]],
  ] as const) {
    const local = analyzeCadRequest(request);
    expect(local.status).toBe("UNKNOWN");
    const direct = primitiveIntake(local)!;
    expect(direct.bbox).toEqual([...expected]);
    expect(direct.intelligence.status).toBe("MATCHED");
    const restored = restorePersistedRequestIntelligence(request, JSON.stringify(direct.intelligence))!;
    expect(primitiveIntake(restored)?.bbox).toEqual([...expected]);
    const args = { request, family: "unknown" as const, parameterValues: {}, parameterSchema: [], intelligence: direct.intelligence };
    const plan = buildGenerationPlan({ ...args, primitiveBounds: direct.bbox });
    expect(plan.plan.validation_targets.expected_bbox).toEqual([...expected]);
    expect(restoreGenerationPlan(JSON.stringify({ generation_plan: plan }), buildGenerationPlan(args).fingerprint)).toBeNull();
  }
});

test("unknown units, missing dimensions, extra constraints and ambiguities keep normal intake", () => {
  for (const request of [
    "行星发动机模型", "20 cube", "20 cm cube", "0 mm cube", "-10mm cube",
    "直径50mm的圆柱", "直径50mm高20mm的圆柱体，中心打孔", "两个边长10毫米的正方体",
    "cube 20mm or 30mm", "cube 20mm with chamfers", "a hollow 20mm cube",
    "cuboid 10cm x 20 x 30mm", "iPhone 16 安装座", "将直径改成60mm",
  ]) expect(primitiveIntake(analyzeCadRequest(request))).toBeNull();
  const base = analyzeCadRequest("20mm cube");
  expect(primitiveIntake({ ...base, status: "AMBIGUOUS" })).toBeNull();
  expect(primitiveIntake({ ...base, status: "MATCHED" })).toBeNull();
});
