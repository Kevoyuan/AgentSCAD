import { z } from "zod";
import { sha256Hex } from "@/lib/canonical-json";
import type { MimoMessage, MimoContentPart } from "@/lib/mimo";
import { composeStlReviewSheet } from "@/lib/tools/stl-review-views";
import { VIEW_IDS, type VisualPacketInput } from "./visual-review-packet";

export const TRIAL_OUTPUT_TOKENS = 800;
export const TRIAL_TIMEOUT_MS = 60_000;
const MAX_REPLY_BYTES = 16_384;
const SYSTEM_PROMPT = [
  "Inspect only the supplied CAD views. Each image is preceded by its camera name.",
  "Front looks from negative Y; right looks from positive X; top looks from positive Z.",
  "Report each requested feature as present, absent or not_visible. Use not_visible when the evidence is insufficient.",
  "For present or absent, cite one supplied view and the visible location. For not_visible, set view and location to null.",
  'Return JSON only, with a "features" array of objects containing exactly id, status, view, location and reason.',
  'Complete JSON shape example: {"features":[{"id":"opening","status":"present","view":"front","location":"center of the front wall","reason":"The recessed opening is visible."},{"id":"handle","status":"absent","view":"right","location":"right outer wall","reason":"The inspected wall has no protruding loop."}]}',
].join("\n");

const observationSchema = z.strictObject({
  id: z.string().min(1).max(40),
  status: z.enum(["present", "absent", "not_visible"]),
  view: z.enum(VIEW_IDS).nullable(),
  location: z.string().trim().min(1).max(180).nullable(),
  reason: z.string().trim().min(1).max(300),
});
const responseSchema = z.strictObject({ features: z.array(observationSchema).min(1).max(3) });
type Observation = z.infer<typeof observationSchema>;
type Arm = "single" | "multi" | "tiled";
type Image = VisualPacketInput["cases"][number]["images"][number];
type Sheet = Awaited<ReturnType<typeof composeStlReviewSheet>>;
type Usage = { input: number | null; output: number | null; total: number | null };
type Reply = { text: string; model: string | null; usage: Usage | null; finishReason?: string | null };
type Transport =
  | { kind: "separate"; imageSha256: string[] }
  | { kind: "sheet"; imageSha256: string; width: number; height: number; quadrants: readonly Image["id"][] };
type Attempt = {
  sequence: number;
  caseId: string;
  arm: Arm;
  images: Array<{ id: Image["id"]; sha256: string }>;
  transport: Transport;
};
type Finished = Attempt & {
  outcome: "SCORED" | "INVALID_REPLY" | "REQUEST_ERROR";
  returnedModel: string | null;
  providerFinishReason: string | null;
  usage: Usage | null;
  elapsedMs: number;
  responseSha256: string | null;
  responseBytes: number | null;
  invalidResponseText: string | null;
  findings: Observation[];
  correctFeatures: number;
  expectedFeatures: number;
  notVisibleFeatures: number;
  error: string | null;
};
type TrialEvent = { event: "started"; attempt: Attempt } | { event: "finished"; result: Finished };
type TrialOptions = {
  packet: VisualPacketInput;
  record?: (event: TrialEvent) => Promise<void>;
} & ({ mode: "preflight" } | {
  mode: "live";
  provider?: "MiMo" | "DeepSeek";
  model: string;
  maxCalls: number;
  caseIds?: readonly string[];
  comparison?: "multi" | "tiled";
  composeSheet?: (images: readonly Image[]) => Promise<Sheet>;
  request: (messages: MimoMessage[]) => Promise<Reply>;
});

function buildMessages(
  fixture: VisualPacketInput["cases"][number]["fixture"],
  images: readonly Image[],
  sheet?: Sheet,
): MimoMessage[] {
  const content: MimoContentPart[] = [{ type: "text", text: [
    `Request: ${fixture.request}`,
    "Inspect these features:",
    ...Object.entries(fixture.features).map(([id, name]) => `- ${id}: ${name}`),
  ].join("\n") }];
  if (sheet) {
    content.push({
      type: "text",
      text: "Camera labels for the 2x2 contact sheet, left to right and top to bottom: "
        + sheet.quadrants.join(", ") + ".",
    });
    content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${sheet.png.toString("base64")}` } });
  } else {
    for (const image of images) {
      content.push({ type: "text", text: `Camera: ${image.id}` });
      content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${image.png.toString("base64")}` } });
    }
  }
  return [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content }];
}

function parseFindings(text: string, byteLength: number, expectedIds: string[], images: Image[]): Observation[] {
  if (!byteLength) throw new Error("The critic response is empty.");
  if (byteLength > MAX_REPLY_BYTES) throw new Error("The critic response exceeds the byte limit.");
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    throw new Error("The critic response is not valid JSON.");
  }
  const parsed = responseSchema.safeParse(decoded);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join(".") || "root"} (${issue.code})`);
    throw new Error(`Invalid critic response fields: ${issues.join(", ")}.`);
  }
  const { features } = parsed.data;
  if (features.length !== expectedIds.length || new Set(features.map(item => item.id)).size !== expectedIds.length ||
      features.some(item => !expectedIds.includes(item.id))) throw new Error("Critic did not report each expected feature exactly once.");
  for (const item of features) {
    const unavailable = item.status === "not_visible";
    if (unavailable ? item.view !== null || item.location !== null :
        item.location === null || !images.some(image => image.id === item.view)) {
      throw new Error("A critic finding cited an unavailable view or omitted its location.");
    }
  }
  return features;
}

export function visualTrialPlan(options: TrialOptions) {
  const maxCalls = options.mode === "live" ? options.maxCalls : 0;
  const caseIds = options.mode === "live" ? options.caseIds : undefined;
  const comparisonArm: "multi" | "tiled" | null = options.mode === "live" ? options.comparison ?? "multi" : null;
  const selected = caseIds ? new Set(caseIds) : new Set(options.packet.cases.map(item => item.fixture.id));
  if (!selected.size || (caseIds && caseIds.length !== selected.size) ||
      [...selected].some(id => !options.packet.cases.some(item => item.fixture.id === id))) {
    throw new Error("The selected visual cases must be distinct frozen fixture IDs.");
  }
  if (options.mode === "live" &&
      (!options.model.trim() || !Number.isInteger(maxCalls) || maxCalls < 2 || maxCalls > 2 * selected.size || maxCalls % 2 !== 0)) {
    throw new Error(`Live comparison requires a model and an even call ceiling from 2 to ${2 * selected.size}.`);
  }
  let selectedIndex = 0;
  return {
    schemaVersion: 1, mode: options.mode, packetSha256: options.packet.packetSha256,
    promptSha256: sha256Hex(SYSTEM_PROMPT), systemPrompt: SYSTEM_PROMPT,
    requestedModel: options.mode === "live" ? options.model : null,
    provider: options.mode === "live" ? options.provider ?? "MiMo" : null, maxCalls,
    comparisonArm,
    maxOutputTokensPerCall: TRIAL_OUTPUT_TOKENS, requestTimeoutMs: TRIAL_TIMEOUT_MS,
    cases: options.packet.cases.map(({ fixture, binding }) => {
      const enabled = selected.has(fixture.id);
      const armOrder: Arm[] = options.mode === "live" && enabled
        ? (selectedIndex++ % 2 === 0 ? ["single", comparisonArm!] : [comparisonArm!, "single"])
        : [];
      return {
        id: fixture.id, request: fixture.request, features: fixture.features, expected: fixture.expected,
        binding, selected: enabled, armOrder,
      };
    }),
  };
}

export async function runVisualTrial(options: TrialOptions) {
  const plan = visualTrialPlan(options);
  const results: Finished[] = [];
  const cases: Array<{
    id: string;
    status: "COMPARED" | "NOT_RUN";
    reason: string | null;
    additionalCorrectFeatures: number | null;
    attempts: number[];
    adoption: "REVIEW_NOT_RUN";
  }> = [];
  let stopReason = options.mode === "preflight" ? "PREFLIGHT_ONLY" : "CALL_CEILING";
  for (const [index, item] of options.packet.cases.entries()) {
    const firstResult = results.length;
    const selected = plan.cases[index].selected;
    if (options.mode === "live" && selected && stopReason !== "REQUEST_ERROR" && results.length + 2 <= plan.maxCalls) {
      for (const arm of plan.cases[index].armOrder) {
        const images = arm === "single" ? item.images.slice(0, 1) : item.images;
        const sheet = arm === "tiled"
          ? await (options.composeSheet ?? composeStlReviewSheet)(item.images)
          : undefined;
        const transport: Transport = sheet
          ? {
            kind: "sheet", imageSha256: sheet.pngSha256, width: sheet.width, height: sheet.height,
            quadrants: sheet.quadrants,
          }
          : { kind: "separate", imageSha256: images.map(image => image.sha256) };
        const attempt: Attempt = {
          sequence: results.length + 1, caseId: item.fixture.id, arm,
          images: images.map(({ id, sha256 }) => ({ id, sha256 })),
          transport,
        };
        await options.record?.({ event: "started", attempt });
        const started = performance.now();
        let reply: Reply | undefined;
        let findings: Observation[] = [];
        let outcome: Finished["outcome"] = "SCORED";
        let error: string | null = null;
        try {
          reply = await options.request(buildMessages(item.fixture, images, sheet));
        } catch (failure) {
          error = failure instanceof Error ? failure.message.slice(0, 300) : "Visual critic request failed.";
          outcome = "REQUEST_ERROR";
          stopReason = "REQUEST_ERROR";
        }
        const responseBytes = reply ? Buffer.byteLength(reply.text) : null;
        if (reply?.finishReason === "length" || reply?.finishReason === "content_filter") {
          error = "The provider reported an incomplete critic response.";
          outcome = "INVALID_REPLY";
        } else if (reply && responseBytes !== null) {
          try {
            findings = parseFindings(reply.text, responseBytes, Object.keys(item.fixture.expected), images);
          } catch (failure) {
            error = failure instanceof Error ? failure.message.slice(0, 300) : "The critic response could not be validated.";
            outcome = "INVALID_REPLY";
          }
        }
        const result: Finished = {
          ...attempt, outcome, returnedModel: reply?.model ?? null,
          providerFinishReason: reply?.finishReason ?? null, usage: reply?.usage ?? null,
          elapsedMs: Math.round(performance.now() - started),
          responseSha256: reply ? sha256Hex(reply.text) : null,
          responseBytes,
          invalidResponseText: outcome === "INVALID_REPLY" && reply && responseBytes !== null && responseBytes <= MAX_REPLY_BYTES
            ? reply.text : null,
          findings,
          correctFeatures: findings.filter(itemFinding => item.fixture.expected[itemFinding.id] === itemFinding.status).length,
          expectedFeatures: Object.keys(item.fixture.expected).length,
          notVisibleFeatures: findings.filter(finding => finding.status === "not_visible").length,
          error,
        };
        results.push(result);
        await options.record?.({ event: "finished", result });
        if (outcome === "REQUEST_ERROR") break;
      }
    }
    const pair = results.slice(firstResult);
    const single = pair.find(result => result.arm === "single");
    const comparison = pair.find(result => result.arm === plan.comparisonArm);
    const comparable = single?.outcome === "SCORED" && comparison?.outcome === "SCORED" &&
      !!single.returnedModel && single.returnedModel === comparison.returnedModel;
    cases.push({
      id: item.fixture.id,
      status: comparable ? "COMPARED" : "NOT_RUN",
      reason: comparable ? null : pair.length === 0 ? (selected ? stopReason : "CASE_NOT_SELECTED") : "MISSING_VALID_SAME_MODEL_PAIR",
      additionalCorrectFeatures: comparable ? comparison.correctFeatures - single.correctFeatures : null,
      attempts: pair.map(result => result.sequence),
      adoption: "REVIEW_NOT_RUN",
    });
  }
  if (stopReason !== "REQUEST_ERROR" && results.length === 2 * plan.cases.filter(item => item.selected).length) {
    stopReason = "ALL_SELECTED_CASES_ATTEMPTED";
  }
  const compared = cases.filter(item => item.status === "COMPARED");
  const comparableIds = new Set(compared.map(item => item.id));
  const summarise = (arm: Arm) => {
    const attempts = results.filter(result => result.arm === arm && comparableIds.has(result.caseId));
    const sum = (value: (result: Finished) => number) => attempts.reduce((total, result) => total + value(result), 0);
    return {
      correctFeatures: sum(result => result.correctFeatures),
      expectedFeatures: sum(result => result.expectedFeatures),
      notVisibleFeatures: sum(result => result.notVisibleFeatures),
      elapsedMs: sum(result => result.elapsedMs),
      reportedTokens: attempts.every(result => result.usage?.total != null) ? sum(result => result.usage!.total!) : null,
    };
  };
  return {
    ...plan, stopReason, callsAttempted: results.length, comparedCases: compared.length,
    pairedTotals: compared.length > 0 ? {
      single: summarise("single"),
      multi: plan.comparisonArm === "multi" ? summarise("multi") : null,
      tiled: plan.comparisonArm === "tiled" ? summarise("tiled") : null,
    } : null,
    reportedCostUsd: null, cases, results,
  };
}
