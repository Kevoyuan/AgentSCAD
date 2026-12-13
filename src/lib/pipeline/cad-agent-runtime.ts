import type { CadGenerationPlan } from "@/lib/harness/types";
import { primitiveIntake } from "@/lib/intake/primitive-request";
import type { RequestIntelligenceV1 } from "@/lib/intake/request-intelligence";
import { normalizeModelRequestIntelligence } from "@/lib/intake/model-request-intelligence";
import { deriveRequirementContract } from "@/lib/requirements/extract-requirements";

// External evidence is useful for a named product or a standard. Dimensions,
// hole counts and fastener sizes alone are not reasons to send text to search.
const external = /https?:\/\/|\b(?:research|search|datasheet|look up|official|specifications?|wikipedia|iphone|ipad|macbook|pixel|galaxy|raspberry pi|arduino|gopro|din\s*\d+|iso\s*\d+|[a-z]{2,}[-_]\d+[a-z0-9-]*)\b|查找|检索|联网|搜索|官网|规格书|参考资料|国标|标准尺寸|适配|兼容|真实尺寸|原厂|小米|华为|苹果手机/i;
const privateRequest = /不要(?:搜索|联网)|禁止联网|仅离线|不联网|\b(?:offline|no web|do not search|don't search)\b/i;
const assembly = /装配|机构|组件|配合|间隙|公差|齿轮|连杆|铰链|轴承|运动|多个零件|分体|\b(?:parts|assembly|mechanism|linkage|gear|hinge|clearance|tolerance|bearing|motion|fit|mating)\b/i;
const dimensioned = /\d\s*(?:毫米|厘米|(?:mm|cm)(?![a-z]))/i;
const uncertain = /[?？]|还是|或者|可能|不确定|\b(?:or|either|unsure|maybe)\b/i;

export function routeCadRequest(local: RequestIntelligenceV1, hasOverrides: boolean) {
  const request = local.rawRequest;
  const primitive = hasOverrides ? null : primitiveIntake(local);
  const allowSearch = !primitive && !privateRequest.test(request);
  const research = allowSearch && external.test(request);
  const guarded = assembly.test(request) || uncertain.test(request) || research || hasOverrides
    || deriveRequirementContract({ request }).requirements.some(r =>
      r.id === "assembly-path" || r.id === "disassembly-path" ||
      (r.id === "distinct-exported-parts" && r.expected.kind === "equals" && Number(r.expected.value) > 1));
  const combined = !primitive && local.status === "UNKNOWN" && !guarded && dimensioned.test(request);
  const mode = primitive ? "primitive" : local.status === "AMBIGUOUS" ? "clarify" : local.status === "MATCHED" ? "resolved"
    : combined ? "combined" : "staged";
  return { mode, research, allowSearch, primitive } as const;
}

export class CadToolError extends Error {}

export class ClarificationRequired extends Error {
  constructor(readonly intelligence: RequestIntelligenceV1) {
    super("A design decision is required before coding");
  }
}

export interface CodingTools {
  request: string;
  recordBrief?: (analysis: RequestIntelligenceV1) => CadGenerationPlan;
  research?: () => Promise<string>;
  signal?: AbortSignal;
}

// A combined turn may attach an evidence-only brief to its source. Use exact
// excerpts so a model cannot silently introduce new requirements or change mode.
export function readCombinedBrief(request: string, source: string) {
  const header = /^\s*\/\/ CAD_BRIEF (\{[^\r\n]{1,2048}\})\s*$/m.exec(source);
  if (!header) return null;
  let fields;
  try { fields = JSON.parse(header[1]); } catch { return null; }
  const quoted = (items: unknown): string[] => Array.isArray(items)
    ? items.filter((s): s is string => typeof s === "string" && s.trim().length > 0
      && s.length <= 160 && request.includes(s)).slice(0, 12) : [];
  const features = quoted(fields.features);
  const constraints = quoted(fields.constraints);
  if (!features.length) return null;
  return normalizeModelRequestIntelligence(request, {
    status: "MATCHED",
    interpretations: [{ id: "combined_part", label: features[0], objectKind: "freeform_part",
      domain: "geometry", evidence: features }],
    brief: { summary: request, requiredFeatures: features, explicitConstraints: constraints, acceptanceCriteria: constraints },
  });
}

// No model-supplied URLs, queries or executable arguments. A single research
// round is allowed. Only source reaches the normal compile/validation boundary.
export async function runCombinedCoding<T extends { content: string }>(
  tools: CodingTools,
  complete: (instructions: string, evidence: string) => Promise<T>,
): Promise<T> {
  let evidence = "";
  for (let round = 0; round < 2; round++) {
    tools.signal?.throwIfAborted();
    const search = round === 0 && tools.research;
    const result = await complete([
      "Interpret the original request and plan the features in this same turn. Preserve every stated dimension and constraint.",
      'If clear, return the complete fenced SCAD. Include one line inside the fence: // CAD_BRIEF {"features":["..."],"constraints":["..."]}. Use only verbatim excerpts of the original request.',
      "Before coding, these exceptions override the code-only format:",
      'If a material ambiguity changes the geometry, return only {"tool":"clarify","question":"...","choices":["first design","second design"]}.',
      search ? 'If external dimensions are essential, return only {"tool":"research"}.' : "Search is unavailable. Never invent retrieved facts.",
    ].join("\n"), evidence);
    tools.signal?.throwIfAborted();
    const text = result.content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    if (!text.startsWith("{")) return result;
    let call;
    try { call = JSON.parse(text); } catch {
      if (/"tool"\s*:/.test(text)) throw new CadToolError("Malformed CAD tool request");
      return result;
    }
    if (!Object.hasOwn(call, "tool")) return result;
    if (call.tool === "research" && search && Object.keys(call).length === 1) {
      evidence = await search();
      continue;
    }
    if (call.tool === "clarify" && Array.isArray(call.choices)) {
      const labels = call.choices.map((item: unknown) => typeof item === "string" ? item.trim().slice(0, 160) : "");
      if (labels.length >= 2 && labels.length <= 4 && labels.every(Boolean) && new Set(labels).size === labels.length) {
        const analysis = normalizeModelRequestIntelligence(tools.request, {
          status: "AMBIGUOUS", clarificationQuestion: call.question,
          interpretations: labels.map((label: string, i: number) => ({ id: `option_${i + 1}`, label })),
        });
        if (analysis.status === "AMBIGUOUS") throw new ClarificationRequired(analysis);
      }
    }
    throw new CadToolError("Invalid or repeated CAD tool request");
  }
  throw new CadToolError("CAD tool budget exhausted");
}

export function planRepair(previous: string[], current: string[]) {
  const repeated = current.filter(id => previous.includes(id));
  const guidance = new Map([
    ["B001", "Recompute the outer envelope from the target dimensions and correct the driving parameters, not the measured mesh."],
    ["C002", "Revisit the boolean operations and part boundaries. Preserve intentional separate parts."],
    ["H001", "Check subtractive cutters against both face planes and the required through-hole count."],
    ["A001", "Revisit part placement, interfaces and assembly constraints. Keep all required parts independently identifiable."],
  ]);
  const actions = current.map(id => guidance.get(id)).filter(Boolean);
  if (!repeated.length) return { mode: "patch" as const, instruction: actions.join(" ") || undefined };
  return {
    mode: "full" as const,
    instruction: [
      `Rules ${repeated.join(", ")} still fail after repair. Reconsider the construction strategy for the affected geometry.`,
      ...actions, "Preserve all requirements, interfaces and passing features. Do not relax validation targets.",
    ].join(" "),
  };
}

export function createCadRuntime(
  registry: typeof import("./cad-tool-registry").cadTools,
  assertActive: () => Promise<void>,
  emit: (event: Record<string, unknown>) => void,
) {
  type Registry = typeof registry;
  const calls = new Map<keyof Registry, number>();
  async function invoke<K extends keyof Registry>(name: K, ...args: Parameters<Registry[K]>): Promise<Awaited<ReturnType<Registry[K]>>> {
    await assertActive();
    const count = (calls.get(name) ?? 0) + 1;
    if (count > 1 && ["research", "intake", "generate", "visual"].includes(name)) {
      throw new CadToolError(`Repeated tool request: ${name}`);
    }
    calls.set(name, count);
    const started = Date.now();
    const report = (status: string) => emit({ tool: name, attempt: count, toolStatus: status, elapsedMs: Date.now() - started });
    report("running");
    try {
      const tool = registry[name] as unknown as (...input: Parameters<Registry[K]>) => ReturnType<Registry[K]>;
      const result = await tool(...args);
      await assertActive();
      report("completed");
      return result;
    } catch (error) {
      report(error instanceof ClarificationRequired ? "paused" : "failed");
      throw error;
    }
  }
  return { invoke, route: routeCadRequest, planRepair };
}
