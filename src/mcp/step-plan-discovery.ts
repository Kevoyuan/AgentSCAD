import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { stepEditPlan } from "@/lib/core/contracts/operations";

// The operation catalogue is derived from the runtime discriminated union, never maintained twice.
const variants = stepEditPlan.shape.operation.options;
const kinds = variants.map(v => v.shape.kind.value);
const query = z.object({ kind: z.enum(kinds) }).strict();
const hint = "Request agentscad_step_plan_schema(kind) for the full selected plan shape. Inline plans are strictly validated; planPath uses a JSON file in the server workspace.";
const inline = stepEditPlan.meta({ description: hint, properties: {
  version: { const: stepEditPlan.shape.version.value, type: "number" },
  sourceSha256: { type: "string", pattern: stepEditPlan.shape.sourceSha256.toJSONSchema().pattern },
  operation: { type: "object", properties: {kind: {type:"string",enum:kinds}}, required:["kind"], description: hint },
}});

// .meta changes published JSON only. safeExtend retains outer refinements and the
// inline value still runs the original full shape and cross-field checks before dispatch.
export function thinStepInput(input: z.ZodType) {
  if (!(input instanceof z.ZodObject)) throw new Error("Expected STEP tool input object.");
  return input.safeExtend({plan: inline.optional()});
}

export function registerStepPlanDiscovery(server: McpServer) {
  server.registerTool("agentscad_step_plan_schema", {
    title: "Read a STEP plan contract",
    description: "Return the strict inline v1 plan shape for one operation kind. No filesystem, model, geometry or edit. Reuse it for that kind; JSON Schema describes structure, while native validation also checks semantic constraints.",
    inputSchema: query,
    annotations: {readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false},
  }, async ({kind}) => {
    const operation=variants.find(v=>v.shape.kind.value===kind)!;
    const plan=z.object({version:stepEditPlan.shape.version, sourceSha256:stepEditPlan.shape.sourceSha256, operation}).strict();
    return {content:[{type:"text",text: JSON.stringify(z.toJSONSchema(plan,{target:"draft-7",io:"input"}))}]};
  });
}
