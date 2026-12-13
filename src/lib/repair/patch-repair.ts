import { createHash } from "crypto";
import {
  createChatCompletionDetailed,
  type ModelCompletionResponse,
} from "@/lib/tools/model-router";
import { sanitizeGeneratedScadSource } from "@/lib/tools/scad-sanitizer";
import { ModelRequestError, type ModelErrorEvidence } from "@/lib/model-runtime";
import { extractJsonObjectText } from "@/lib/harness/structured-output";
import { getValidationEvidenceStatus } from "@/lib/validation/evidence-status";
import type { MimoMessage } from "@/lib/mimo";
import { assertAssemblySourcePreserved } from "./assembly-preservation";
import type { RepairInput, RepairResult } from "./repair-controller";

const MAX_EDITS = 24;
const MAX_FIND_CHARS = 20_000;
const MAX_REPLACE_CHARS = 40_000;
const MAX_TOTAL_REPLACE_CHARS = 80_000;
const MAX_SUMMARY_CHARS = 2_000;
const PATCH_OUTPUT_TOKENS = 16_384;
const FULL_REPAIR_SOURCE_THRESHOLD = 4_000;
const ASSEMBLY_START = "AGENTSCAD_ASSEMBLY_V1";
const ASSEMBLY_END = "END_AGENTSCAD_ASSEMBLY";

export interface ScadPatchEdit {
  find: string;
  replace: string;
}

export interface ScadPatch {
  summary: string;
  edits: ScadPatchEdit[];
}

interface PatchDependencies {
  complete?: typeof createChatCompletionDetailed;
}

function evidence(completion: ModelCompletionResponse): ModelErrorEvidence {
  return {
    model: completion.model,
    provider: completion.provider,
    finishReason: completion.finishReason,
    responseLength: completion.responseLength,
    rawSnippet: completion.rawSnippet,
    usage: completion.usage,
  };
}

function invalidPatch(message: string, completion?: ModelCompletionResponse): ModelRequestError {
  return new ModelRequestError(
    "LLM_FORMAT_INVALID",
    message,
    true,
    completion ? { evidence: evidence(completion) } : undefined,
  );
}

/**
 * Parse a minimal find/replace patch. The patch is deliberately strict: every
 * `find` must be an exact, unique substring of the current source. That makes
 * application deterministic and refuses a "patch" that is secretly a full
 * rewrite with a missing or ambiguous anchor.
 */
export function parseScadPatch(raw: string, source: string, completion?: ModelCompletionResponse): ScadPatch {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonObjectText(raw));
  } catch (error) {
    throw invalidPatch(
      `The repair model did not return a valid JSON patch (length: ${raw.length} chars).`,
      completion,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidPatch("The repair patch must be a JSON object.", completion);
  }
  const candidate = parsed as { summary?: unknown; edits?: unknown };
  const editsRaw = candidate.edits;
  if (!Array.isArray(editsRaw) || editsRaw.length === 0) {
    throw invalidPatch("The repair patch must contain at least one edit.", completion);
  }
  if (editsRaw.length > MAX_EDITS) {
    throw invalidPatch(`The repair patch has ${editsRaw.length} edits; at most ${MAX_EDITS} are allowed.`, completion);
  }
  const summary = typeof candidate.summary === "string" ? candidate.summary.trim() : "";
  if (summary.length > MAX_SUMMARY_CHARS) {
    throw invalidPatch(`The repair summary is too long (${summary.length} chars).`, completion);
  }

  const edits: ScadPatchEdit[] = [];
  let totalReplaceChars = 0;
  for (const [index, rawEdit] of editsRaw.entries()) {
    if (!rawEdit || typeof rawEdit !== "object" || Array.isArray(rawEdit)) {
      throw invalidPatch(`Edit ${index + 1} must be an object.`, completion);
    }
    const edit = rawEdit as { find?: unknown; replace?: unknown };
    if (typeof edit.find !== "string" || edit.find.length === 0) {
      throw invalidPatch(`Edit ${index + 1} has no non-empty find string.`, completion);
    }
    if (typeof edit.replace !== "string") {
      throw invalidPatch(`Edit ${index + 1} has no replace string.`, completion);
    }
    if (edit.find.length > MAX_FIND_CHARS) {
      throw invalidPatch(`Edit ${index + 1} find text is too large (${edit.find.length} chars).`, completion);
    }
    if (edit.replace.length > MAX_REPLACE_CHARS) {
      throw invalidPatch(`Edit ${index + 1} replace text is too large (${edit.replace.length} chars).`, completion);
    }
    if (edit.find === edit.replace) {
      throw invalidPatch(`Edit ${index + 1} does not change anything.`, completion);
    }
    if (edit.find.includes(ASSEMBLY_START) || edit.find.includes(ASSEMBLY_END)) {
      throw invalidPatch(
        `Edit ${index + 1} targets the embedded assembly declaration; declaration changes need their own repair path.`,
        completion,
      );
    }
    totalReplaceChars += edit.replace.length;
    if (totalReplaceChars > MAX_TOTAL_REPLACE_CHARS) {
      throw invalidPatch(
        `The repair patch replaces ${totalReplaceChars} chars; at most ${MAX_TOTAL_REPLACE_CHARS} are allowed.`,
        completion,
      );
    }
    edits.push({ find: edit.find, replace: edit.replace });
  }

  resolvePatchEdits(source, edits, completion);
  return { summary, edits };
}

interface ResolvedPatchEdit extends ScadPatchEdit {
  start: number;
  end: number;
}

/**
 * Resolve every anchor against the **original** source and enforce the same
 * limits on both parse and apply. This rejects a second edit that only exists
 * after an earlier replacement, and rejects overlapping spans.
 */
function resolvePatchEdits(
  source: string,
  edits: readonly ScadPatchEdit[],
  completion?: ModelCompletionResponse,
): ResolvedPatchEdit[] {
  if (edits.length === 0) throw invalidPatch("The repair patch must contain at least one edit.", completion);
  if (edits.length > MAX_EDITS) {
    throw invalidPatch(`The repair patch has ${edits.length} edits; at most ${MAX_EDITS} are allowed.`, completion);
  }

  let totalReplaceChars = 0;
  const resolved: ResolvedPatchEdit[] = [];
  for (const [index, edit] of edits.entries()) {
    if (!edit.find) throw invalidPatch(`Edit ${index + 1} has no non-empty find string.`, completion);
    if (edit.find.length > MAX_FIND_CHARS) {
      throw invalidPatch(`Edit ${index + 1} find text is too large (${edit.find.length} chars).`, completion);
    }
    if (edit.replace.length > MAX_REPLACE_CHARS) {
      throw invalidPatch(`Edit ${index + 1} replace text is too large (${edit.replace.length} chars).`, completion);
    }
    if (edit.find === edit.replace) throw invalidPatch(`Edit ${index + 1} does not change anything.`, completion);
    if (edit.find.includes(ASSEMBLY_START) || edit.find.includes(ASSEMBLY_END)) {
      throw invalidPatch(
        `Edit ${index + 1} targets the embedded assembly declaration; declaration changes need their own repair path.`,
        completion,
      );
    }
    totalReplaceChars += edit.replace.length;
    if (totalReplaceChars > MAX_TOTAL_REPLACE_CHARS) {
      throw invalidPatch(
        `The repair patch replaces ${totalReplaceChars} chars; at most ${MAX_TOTAL_REPLACE_CHARS} are allowed.`,
        completion,
      );
    }
    const first = source.indexOf(edit.find);
    if (first < 0) {
      throw invalidPatch(`Edit ${index + 1} find text does not occur in the original source.`, completion);
    }
    if (source.indexOf(edit.find, first + 1) >= 0) {
      throw invalidPatch(`Edit ${index + 1} find text occurs more than once; a patch anchor must be unique.`, completion);
    }
    resolved.push({ ...edit, start: first, end: first + edit.find.length });
  }

  resolved.sort((left, right) => left.start - right.start);
  for (let index = 1; index < resolved.length; index += 1) {
    if (resolved[index]!.start < resolved[index - 1]!.end) {
      throw invalidPatch(
        `Patch edits ${index} and ${index + 1} overlap; anchors must refer to disjoint original spans.`,
        completion,
      );
    }
  }
  return resolved;
}

export function applyScadPatch(source: string, patch: ScadPatch): string {
  const resolved = resolvePatchEdits(source, patch.edits);
  let applied = source;
  for (const edit of [...resolved].sort((left, right) => right.start - left.start)) {
    applied = applied.slice(0, edit.start) + edit.replace + applied.slice(edit.end);
  }
  return applied;
}

function failedRules(input: RepairInput): string {
  return input.validationResults
    .filter((result) => getValidationEvidenceStatus(result) === "FAIL")
    .map((result) => {
      const witness = result.rule_id === "R001" && result.details?.minWallWitness
        ? ` measured=${JSON.stringify(result.details.minWallWitness).slice(0, 1_000)}`
        : "";
      return `- ${result.rule_id} ${result.rule_name}: ${result.message}${witness}`;
    })
    .join("\n") || "- (no failed rule was supplied; make the smallest safe correction)";
}

export function buildPatchRepairPrompt(input: RepairInput): string {
  return [
    "## Task",
    "Repair the current OpenSCAD source with the smallest possible text patch.",
    "Do NOT rewrite the whole file. Change only the lines or blocks responsible for the failed checks listed at the end.",
    "Copy every `find` string exactly from the current source, including indentation and line breaks.",
    "Each `find` must occur exactly once. If you cannot make a safe minimal edit, return an empty edits array so the caller can fall back to a full repair.",
    "",
    ...(input.replanInstruction ? ["## Revised strategy", input.replanInstruction, ""] : []),
    "## Original Request",
    input.originalRequest,
    "",
    "## Part Family",
    input.partFamily,
    "",
    // Stable prefix first: DeepSeek's disk cache matches the longest identical
    // prefix, so the large current source must come before per-attempt failures.
    "## Current OpenSCAD Source",
    "```scad",
    input.currentScadCode,
    "```",
    "",
    ...(input.visualFeedback
      ? [
          "## Visual Evidence",
          "A labelled contact-sheet render of the current model is attached in the preceding user message.",
          "Use it together with the V001 visual findings below. The image shows the actual exported mesh, not a description.",
          "",
        ]
      : []),
    "## Constraints",
    "- Preserve every existing feature, parameter, assembly declaration, joint, motion and operation.",
    "- Do not edit the `AGENTSCAD_ASSEMBLY_V1` ... `END_AGENTSCAD_ASSEMBLY` block.",
    "- Do not change dimensions or features that already pass validation.",
    "- Keep parameters as top-level assignments.",
    "- Prefer 1-4 edits; never exceed 24 edits or 80,000 replacement characters.",
    "",
    "## Output",
    "Return ONLY a JSON object in this exact shape, with no markdown fence and no prose:",
    '{"summary":"one short sentence","edits":[{"find":"exact text from the current source","replace":"replacement text"}]}',
    "",
    // Variable content last: the failed checks change between attempts.
    "## Failed Validation (apply these edits)",
    failedRules(input),
  ].join("\n");
}

/**
 * One cheap repair call that returns a patch, not a full artifact. The caller
 * falls back to the existing full-source repair if this is malformed or cannot
 * be applied.
 */
export async function runPatchRepair(
  input: RepairInput,
  dependencies?: PatchDependencies,
): Promise<RepairResult> {
  const prompt = buildPatchRepairPrompt(input);
  const visualMessages = input.visualFeedback ? [input.visualFeedback] : [];
  const messages: MimoMessage[] = input.conversation?.length
    ? [...input.conversation, ...visualMessages, { role: "user", content: prompt }]
    : [
        {
          role: "system",
          content: "You are a precise CAD repair editor. Return a minimal JSON find/replace patch. Never rewrite the whole file.",
        },
        ...visualMessages,
        { role: "user", content: prompt },
      ];
  const startedAt = Date.now();
  const completion = await (dependencies?.complete ?? createChatCompletionDetailed)({
    messages,
    model: input.requestedModel?.trim() || undefined,
    stream: false,
    maxOutputTokens: PATCH_OUTPUT_TOKENS,
    reasoningEffort: "low",
    signal: input.signal,
  });

  if (!completion.content.trim()) {
    throw new ModelRequestError(
      "LLM_EMPTY_RESPONSE",
      `The patch repair model returned no content (length: ${completion.responseLength} chars).`,
      true,
      { evidence: evidence(completion) },
    );
  }
  if (completion.finishReason === "length") {
    throw new ModelRequestError(
      "LLM_OUTPUT_TRUNCATED",
      `The patch repair response was cut off before it finished (length: ${completion.responseLength} chars).`,
      true,
      { evidence: evidence(completion) },
    );
  }

  const patch = parseScadPatch(completion.content, input.currentScadCode, completion);
  if (patch.edits.length === 0) {
    throw invalidPatch("The repair model declined to produce a minimal patch.", completion);
  }
  const patched = applyScadPatch(input.currentScadCode, patch);
  const sanitizedScadSource = sanitizeGeneratedScadSource(patched);
  assertAssemblySourcePreserved({
    originalSource: input.currentScadCode,
    proposedSource: sanitizedScadSource,
    originalRequest: input.originalRequest,
  });

  return {
    scad_source: sanitizedScadSource,
    repair_summary: patch.summary || `Applied ${patch.edits.length} minimal patch edit(s).`,
    risk: "low",
    requires_rerender: true,
    assumptions: [],
    instruction_fingerprint: createHash("sha256").update(prompt).digest("hex"),
    model_execution: {
      model: completion.model,
      provider: completion.provider,
      usage: completion.usage,
      latency_ms: Date.now() - startedAt,
    },
    assistantResponse: completion.content,
    conversation: [
      ...messages.filter((message) =>
        !(Array.isArray(message.content)
          && message.content.some((part) => part.type === "image_url"))),
      { role: "assistant", content: completion.content },
    ],
  };
}

export function shouldTryPatchRepair(input: RepairInput): boolean {
  return input.repairMode !== "full"
    && input.repairStrategy !== "simplify"
    // Visual feedback is usually local ("open the carrier", "expose the sun"),
    // so try a minimal patch even when the whole source is short. A full
    // rewrite is the fallback, not the first move.
    && (Boolean(input.visualFeedback)
      || input.currentScadCode.length >= FULL_REPAIR_SOURCE_THRESHOLD);
}
