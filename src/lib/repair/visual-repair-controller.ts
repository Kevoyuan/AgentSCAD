import { assertAssemblySourcePreserved } from "./assembly-preservation";
// ---------------------------------------------------------------------------
// Visual Repair Controller — user-triggered VLM-based repair
//
// Runs only when the user explicitly clicks "Visual Repair" after seeing
// the preview. The visual evaluator receives only rendered pixels plus the
// original request; current SCAD is supplied later to the repair model.
// ---------------------------------------------------------------------------

import { readFile } from "node:fs/promises";
import { loadSkill, skillInstructions } from "@/lib/skill-resolver";
import { createChatCompletionWithFallback } from "@/lib/tools/model-router";
import { createMimoChatCompletion, type MimoMessage } from "@/lib/mimo";
import { normalizeGenerationResult } from "@/lib/harness/structured-output";
import { parseJsonObject } from "@/lib/harness/structured-output";
import { sanitizeGeneratedScadSource } from "@/lib/tools/scad-sanitizer";
import type { ValidationResult } from "@/lib/mesh-validator";
import { evaluateDeliveryDecision } from "@/lib/validation/delivery-decision";
import {
  buildVisualReviewPacket,
  type VisualReviewPacket,
  type VisualReviewPacketEvidence,
} from "./visual-review-packet";

export interface VisualIssue {
  requirement: string;
  observed: string;
  severity: "high" | "medium" | "low";
  repair_hint: string;
  view: "isometric" | "front" | "right" | "top" | "unavailable";
  location: string | null;
  confidence: number;
  ambiguous_location: boolean;
}

export type VisualReviewTransport = "preview" | "contact_sheet" | "independent_views";
export type VisualReviewEscalationReason =
  | "low_confidence"
  | "ambiguous_location"
  | "missing_view_or_location";

export interface VisualReviewAttempt {
  review_transport: VisualReviewTransport;
  visual_issues: VisualIssue[];
  overall_visual_match: number;
  repair_summary: string;
  repair_eligible: boolean;
}

export interface VisualRepairReport {
  visual_issues: VisualIssue[];
  overall_visual_match: number; // 0–1
  repair_summary: string;
  review_packet?: VisualReviewPacketEvidence;
  review_transport: VisualReviewTransport;
  repair_eligible: boolean;
  review_escalation?: {
    reason: VisualReviewEscalationReason;
    initial_review: VisualReviewAttempt;
  };
}

const REVIEW_VIEWS = new Set(["isometric", "front", "right", "top"]);
export const VISUAL_REVIEW_ESCALATION_CONFIDENCE = 0.65;

function boundedText(value: unknown, maxChars = 500): string {
  return typeof value === "string"
    ? value.normalize("NFKC").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxChars)
    : "";
}

function normalizeSeverity(value: unknown): VisualIssue["severity"] {
  const severity = boundedText(value, 32).toLowerCase();
  if (severity === "critical" || severity === "high") return "high";
  if (severity === "warning" || severity === "medium") return "medium";
  return "low";
}

function normalizeView(value: unknown): VisualIssue["view"] {
  const view = boundedText(value, 32).toLowerCase();
  return REVIEW_VIEWS.has(view) ? view as VisualIssue["view"] : "unavailable";
}

function normalizeConfidence(value: unknown): number {
  const confidence = typeof value === "number" && Number.isFinite(value) ? value : 0.5;
  return Math.max(0, Math.min(1, confidence));
}

export function normalizeVisualRepairReport(rawContent: string): VisualRepairReport {
  const parsed = parseJsonObject<Record<string, unknown>>(rawContent);
  const rawIssues = Array.isArray(parsed.visual_issues)
    ? parsed.visual_issues
    : Array.isArray(parsed.issues)
      ? parsed.issues
      : parsed.passed === true
        || (Array.isArray(parsed.missing_features) && parsed.missing_features.length > 0)
        ? []
        : null;
  if (!rawIssues) throw new Error("Vision response is missing an issues array");

  const visualIssues = rawIssues.slice(0, 12).flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const issue = value as Record<string, unknown>;
    const requirement = boundedText(issue.requirement ?? issue.feature, 240);
    const observed = boundedText(issue.observed ?? issue.message, 400);
    if (!requirement && !observed) return [];
    return [{
      requirement: requirement || "visible design intent",
      observed: observed || "visible discrepancy reported",
      severity: normalizeSeverity(issue.severity),
      repair_hint: boundedText(issue.repair_hint, 400)
        || `Inspect and correct the ${requirement || "reported visual discrepancy"}.`,
      view: normalizeView(issue.view ?? issue.camera),
      location: boundedText(issue.location, 240) || null,
      confidence: normalizeConfidence(issue.confidence),
      ambiguous_location: issue.ambiguous_location === true,
    }];
  });

  const missingFeatures = Array.isArray(parsed.missing_features)
    ? parsed.missing_features.map((value) => boundedText(value, 200)).filter(Boolean).slice(0, 8)
    : [];
  for (const feature of missingFeatures) {
    visualIssues.push({
      requirement: feature,
      observed: "The required feature is not visible in the supplied render.",
      severity: "high",
      repair_hint: `Add or expose the required ${feature} in the generated geometry.`,
      view: "unavailable",
      location: null,
      confidence: 0.5,
      ambiguous_location: false,
    });
  }

  // `confidence` is the model's confidence in its review, not the visual match
  // score. A high-confidence report can still describe a completely wrong
  // model, so never let confidence override `passed` or severe issues.
  const explicitMatch = typeof parsed.overall_visual_match === "number"
    ? parsed.overall_visual_match
    : undefined;
  const passed = typeof parsed.passed === "boolean" ? parsed.passed : undefined;
  const confidence = typeof parsed.confidence === "number" ? parsed.confidence : undefined;
  // When the model does not return an explicit visual-match score, derive a
  // bounded score from the most severe observed issue instead of treating its
  // review confidence as the match score. Confidence says "I am sure about this
  // review", not "the model matches the request".
  const derivedMatch = visualIssues.some((issue) => issue.severity === "high")
    ? 0.2
    : visualIssues.some((issue) => issue.severity === "medium")
      ? 0.5
      : visualIssues.length > 0
        ? 0.7
        : passed === false
          ? 0.4
          : 0.8;
  const rawMatch = explicitMatch
    ?? (passed === true ? (confidence ?? derivedMatch) : derivedMatch);
  if (typeof rawMatch !== "number" || !Number.isFinite(rawMatch)) {
    throw new Error("Vision response is missing a confidence score");
  }
  let overallVisualMatch = Math.max(0, Math.min(1, rawMatch));
  if (visualIssues.some((issue) => issue.severity === "high")) {
    overallVisualMatch = Math.min(overallVisualMatch, 0.3);
  } else if (visualIssues.length > 0) {
    overallVisualMatch = Math.min(overallVisualMatch, 0.65);
  }
  if (parsed.passed === false && visualIssues.length === 0) {
    throw new Error("Vision response failed the render without an actionable visual issue");
  }

  return {
    visual_issues: visualIssues,
    overall_visual_match: overallVisualMatch,
    repair_summary: visualIssues.length > 0
      ? `Found ${visualIssues.length} visual issue(s): ${visualIssues.map((issue) => issue.requirement).join("; ")}`
      : boundedText(parsed.summary, 400) || "No visual discrepancies detected",
    review_transport: "contact_sheet",
    repair_eligible: true,
  };
}

export function hasUnresolvedVisualLocation(report: VisualReviewAttempt): boolean {
  return report.visual_issues.some((issue) =>
    issue.ambiguous_location
    || issue.view === "unavailable"
    || !issue.location
  );
}

export function independentViewReviewReason(report: VisualRepairReport): VisualReviewEscalationReason | null {
  if (report.review_transport !== "contact_sheet") return null;
  if (report.visual_issues.some((issue) => issue.ambiguous_location)) return "ambiguous_location";
  if (report.visual_issues.some((issue) =>
    issue.view === "unavailable"
    || !issue.location
    || issue.confidence < VISUAL_REVIEW_ESCALATION_CONFIDENCE
  )) return "missing_view_or_location";
  if (report.overall_visual_match < VISUAL_REVIEW_ESCALATION_CONFIDENCE) return "low_confidence";
  return null;
}

export function visualRepairReportToValidationResult(
  report: VisualRepairReport,
  options: { advisory?: boolean } = {},
): ValidationResult {
  const hasHighIssue = report.visual_issues.some((issue) => issue.severity === "high");
  const hasWarning = report.visual_issues.length > 0 || report.overall_visual_match < 0.75;
  const requiresManualReview = report.repair_eligible === false && report.visual_issues.length > 0;
  const status = hasHighIssue || requiresManualReview ? "FAIL" : hasWarning ? "WARN" : "PASS";
  const reviewScope = report.review_transport === "independent_views"
    ? " Review input: independent fixed orthographic views from the exact STL."
    : report.review_packet
      ? " Review input: labelled 2x2 contact sheet from the exact STL."
    : "";
  return {
    rule_id: "V001",
    rule_name: "Visual Design Intent Match",
    level: "SEMANTIC",
    passed: status !== "FAIL",
    status,
    // An advisory review may inform the next repair attempt, but it cannot
    // block delivery by itself. Only deterministic geometry rules gate.
    is_critical: options.advisory ? false : status === "FAIL",
    message: `${report.repair_summary} Visual match: ${Math.round(report.overall_visual_match * 100)}%.${reviewScope}`
      + (requiresManualReview ? " Independent views did not localize the finding; manual review is required." : "")
      + (options.advisory ? " Advisory only: this finding informs repair but does not block delivery by itself." : ""),
  };
}

/**
 * Build one bounded feedback turn for the repair model. The contact sheet is
 * the same image the reviewer saw, so the repair prompt can refer to the
 * actual pixels instead of a prose description of them.
 */
export function buildVisualFeedbackMessage(
  report: VisualRepairReport,
  packet?: VisualReviewPacket,
  previewImage?: Buffer,
): MimoMessage {
  const image = packet?.png ?? previewImage;
  const imageKind = packet ? "contact sheet" : previewImage ? "single preview" : null;
  const issueLines = report.visual_issues.length > 0
    ? report.visual_issues.map((issue, index) =>
        `${index + 1}. [${issue.severity}] ${issue.requirement}: ${issue.observed}`
        + ` (view: ${issue.view}; location: ${issue.location ?? "unavailable"}; hint: ${issue.repair_hint})`)
    : ["No visual issues were reported."];
  const text = [
    "## Visual Review of the Current Render",
    `Overall visual match: ${Math.round(report.overall_visual_match * 100)}%.`,
    `Repair eligible: ${report.repair_eligible ? "yes" : "no"}.`,
    ...(packet
      ? [
          `Contact sheet SHA-256: ${packet.evidence.sheetSha256}.`,
          `Quadrants: ${packet.evidence.quadrants.join(", ")}.`,
        ]
      : previewImage
        ? ["The attached image is the exact rendered preview; a four-view contact sheet was not available for this mesh."]
        : []),
    "",
    "### Issues",
    ...issueLines,
    "",
    imageKind
      ? `Use the attached ${imageKind} and these findings to correct the visible geometry.`
      : "Use these findings to correct the visible geometry; no image was available.",
    "Make the smallest change that addresses these findings, and change only the modules responsible for them.",
    "Do not delete or simplify features that are already correct, such as gear teeth, tooth counts, bores, or component colors.",
    "Do not claim a visual fix without a new render; a later deterministic and visual check will verify it.",
  ].join("\n");
  const content: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [
    { type: "text", text },
  ];
  if (image) {
    content.push({
      type: "image_url",
      image_url: { url: `data:image/png;base64,${image.toString("base64")}` },
    });
  }
  return { role: "user", content };
}

/**
 * Build a deterministic contact sheet from the exact STL and ask the VLM for
 * one bounded review. This is the automatic counterpart of the user-triggered
 * visual route; it makes one VLM call and no repair decision by itself.
 */
export async function runVisualProbe(input: {
  originalRequest: string;
  partFamily: string | null;
  scadSource: string;
  stl: Buffer;
  /** Fallback image when the four-view contact sheet is not available. */
  previewImagePath?: string;
  requestedModel?: string | null;
  signal?: AbortSignal;
}): Promise<{
  visualReport: VisualRepairReport;
  packet?: VisualReviewPacket;
  previewImage?: Buffer;
}> {
  let packet: VisualReviewPacket | undefined;
  try {
    packet = await buildVisualReviewPacket({
      scadSource: input.scadSource,
      stl: input.stl,
    });
  } catch (error) {
    // Large meshes exceed the deterministic contact-sheet triangle budget.
    // Do not silently skip visual feedback: fall back to the exact preview that
    // the user already sees, and label the weaker evidence in the report.
    if (!input.previewImagePath) throw error;
    const previewImage = await readFile(input.previewImagePath);
    const { visualReport } = await runVisualAnalysis({
      originalRequest: input.originalRequest,
      partFamily: input.partFamily,
      previewImagePath: input.previewImagePath,
      requestedModel: input.requestedModel,
      signal: input.signal,
    });
    return { visualReport, previewImage };
  }
  const { visualReport } = await runVisualAnalysis({
    originalRequest: input.originalRequest,
    partFamily: input.partFamily,
    reviewPacket: packet,
    reviewTransport: "contact_sheet",
    requestedModel: input.requestedModel,
    signal: input.signal,
  });
  return { visualReport, packet };
}

export function resolvePostRepairOutcome(
  criticalFailureRuleIds: string[],
  visualStatus: ValidationResult["status"],
  assemblyUnresolved = false,
): { nextState: "DELIVERED" | "HUMAN_REVIEW"; repaired: boolean; reviewReasons: string[] } {
  const syntheticResults: ValidationResult[] = [
    ...criticalFailureRuleIds.map((rule_id) => ({
      rule_id,
      rule_name: rule_id,
      level: "ENGINEERING",
      passed: false,
      status: "FAIL" as const,
      is_critical: true,
      message: `${rule_id} failed`,
    })),
    ...(assemblyUnresolved
      ? [{
          rule_id: "A001",
          rule_name: "Assembly contract evidence",
          level: "ENGINEERING",
          passed: false,
          status: "NOT_RUN" as const,
          is_critical: true,
          message: "Assembly evidence unresolved",
        }]
      : []),
  ];
  const decision = evaluateDeliveryDecision({
    validationResults: syntheticResults,
    visualStatus,
  });
  return {
    nextState: decision.state,
    repaired: decision.deliverable,
    reviewReasons: decision.reviewReasons,
  };
}

async function readImageAsBase64(imagePath: string): Promise<string | null> {
  try {
    const fs = await import("fs/promises");
    const data = await fs.readFile(imagePath);
    const ext = imagePath.split(".").pop()?.toLowerCase() || "png";
    const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png";
    return `data:${mime};base64,${data.toString("base64")}`;
  } catch {
    return null;
  }
}

/**
 * Run a VLM-based visual analysis of the rendered preview against the
 * original user request. Returns structured visual issues.
 */
export async function runVisualAnalysis(input: {
  originalRequest: string;
  partFamily: string | null;
  previewImagePath?: string;
  reviewPacket?: VisualReviewPacket;
  reviewTransport?: "contact_sheet" | "independent_views";
  requestedModel?: string | null;
  signal?: AbortSignal;
}): Promise<{ visualReport: VisualRepairReport; rawAnalysis: string }> {
  if (Boolean(input.previewImagePath) === Boolean(input.reviewPacket)) {
    throw new Error("Visual analysis requires exactly one preview image or review packet");
  }
  const reviewTransport = input.previewImagePath
    ? "preview"
    : input.reviewTransport ?? "contact_sheet";

  const skillContent = await loadSkill("scad-visual-validate");
  const systemPrompt = skillContent
    ? skillInstructions(skillContent)
    : "You are a CAD visual inspector. Compare the rendered preview image against the user's request and identify visual discrepancies.";

  const userPrompt = [
    "## Original Request",
    input.originalRequest,
    "",
    "## Part Family",
    input.partFamily || "unknown",
    "",
    "## Task",
    input.reviewPacket
      ? reviewTransport === "independent_views"
        ? [
          "Examine the supplied independent fixed views of the exact rendered STL.",
          "Each image is preceded by its camera name.",
          "Cite the relevant camera name and visible location for each finding.",
        ].join("\n")
        : [
        "Examine one labelled 2x2 contact sheet derived from the exact rendered STL.",
        `Camera quadrants, left to right and top to bottom: ${input.reviewPacket.evidence.quadrants.join(", ")}.`,
        "Cite the relevant camera name and visible location for each finding.",
      ].join("\n")
      : "Examine the rendered preview image.",
    "Compare only visible pixels against the original request.",
    "Do not infer a feature from source code or generation rationale; neither is provided.",
    "Identify any visual discrepancies between what was requested and what was generated.",
    "Return strict JSON according to the visual-validation skill contract.",
  ].join("\n");

  const imageContent: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [];
  if (input.reviewPacket && reviewTransport === "independent_views") {
    if (!input.reviewPacket.views?.length) {
      throw new Error("Independent visual review requires the four fixed view images");
    }
    for (const view of input.reviewPacket.views) {
      imageContent.push({ type: "text", text: `Camera: ${view.id}` });
      imageContent.push({
        type: "image_url",
        image_url: { url: `data:image/png;base64,${view.png.toString("base64")}` },
      });
    }
  } else {
    const imageBase64 = input.reviewPacket
      ? `data:image/png;base64,${input.reviewPacket.png.toString("base64")}`
      : await readImageAsBase64(input.previewImagePath!);
    if (!imageBase64) {
      throw new Error(`Cannot read preview image: ${input.previewImagePath}`);
    }
    imageContent.push({ type: "image_url", image_url: { url: imageBase64 } });
  }

  const baseMessages = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        { type: "text", text: userPrompt },
        ...imageContent,
      ],
    } as unknown as { role: string; content: string },
  ];
  const correction = [
    "Your previous response did not satisfy the visual validation JSON contract.",
    "Return ONLY one JSON object, with no markdown fence and no prose, using this shape:",
    '{"passed":true|false,"confidence":0.0,"summary":"short summary","issues":[{"severity":"critical|warning","feature":"short feature name","message":"what is visibly wrong","view":"isometric|front|right|top|unavailable","location":null,"confidence":0.0,"ambiguous_location":false}],"missing_features":["feature name"]}',
    'If there are no issues, use "issues": []. Do not return prose.',
  ].join("\n");

  let rawContent = "";
  let normalizedReport: VisualRepairReport | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const messages = attempt === 0
      ? baseMessages
      : [
          ...baseMessages,
          { role: "assistant", content: rawContent },
          { role: "user", content: correction },
        ];
    rawContent = await createChatCompletionWithFallback({
      messages: messages as never,
      model: input.requestedModel?.trim() || undefined,
      stream: false,
      signal: input.signal,
    });
    try {
      normalizedReport = normalizeVisualRepairReport(rawContent);
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!normalizedReport) {
    throw lastError instanceof Error
      ? lastError
      : new Error("Vision response was not valid after one correction retry");
  }
  const visualReport: VisualRepairReport = {
    ...normalizedReport,
    review_transport: reviewTransport,
    repair_eligible: reviewTransport !== "independent_views"
      || !hasUnresolvedVisualLocation(normalizedReport),
    ...(input.reviewPacket ? { review_packet: input.reviewPacket.evidence } : {}),
  };

  return { visualReport, rawAnalysis: rawContent };
}

export async function runVisualAnalysisWithEscalation(
  input: Parameters<typeof runVisualAnalysis>[0],
): Promise<{ visualReport: VisualRepairReport; rawAnalysis: string }> {
  const initial = await runVisualAnalysis(input.reviewPacket
    ? { ...input, reviewTransport: input.reviewTransport ?? "contact_sheet" }
    : input);
  const escalationReason = independentViewReviewReason(initial.visualReport);
  if (!input.reviewPacket || !escalationReason) return initial;

  const escalated = await runVisualAnalysis({
    ...input,
    previewImagePath: undefined,
    reviewTransport: "independent_views",
  });
  return {
    rawAnalysis: escalated.rawAnalysis,
    visualReport: {
      ...escalated.visualReport,
      review_escalation: {
        reason: escalationReason,
        initial_review: {
          review_transport: initial.visualReport.review_transport,
          visual_issues: initial.visualReport.visual_issues,
          overall_visual_match: initial.visualReport.overall_visual_match,
          repair_summary: initial.visualReport.repair_summary,
          repair_eligible: initial.visualReport.repair_eligible,
        },
      },
    },
  };
}

/**
 * Run a full visual repair: VLM analysis → LLM repair → updated SCAD.
 */
export async function runVisualRepair(input: {
  originalRequest: string;
  confirmedRequirementsContext?: string;
  partFamily: string | null;
  scadSource: string;
  previewImagePath?: string;
  reviewPacket?: VisualReviewPacket;
  requestedModel?: string | null;
  signal?: AbortSignal;
}): Promise<{
  repairedScad: string;
  visualReport: VisualRepairReport;
  repairSummary: string;
}> {
  // Step 1: VLM analysis
  const visualReport = (await runVisualAnalysisWithEscalation({
    originalRequest: input.originalRequest,
    partFamily: input.partFamily,
    previewImagePath: input.previewImagePath,
    reviewPacket: input.reviewPacket,
    requestedModel: input.requestedModel,
    signal: input.signal,
  })).visualReport;

  if (visualReport.visual_issues.length === 0) {
    return {
      repairedScad: input.scadSource,
      visualReport,
      repairSummary: "No visual issues detected — SCAD unchanged",
    };
  }

  if (!visualReport.repair_eligible) {
    return {
      repairedScad: input.scadSource,
      visualReport,
      repairSummary: "Independent views did not localize the visual issue; SCAD unchanged",
    };
  }

  // Step 2: LLM repair using visual feedback
  const repairPrompt = [
    "## Original Request",
    input.originalRequest,
    "",
    ...(input.reviewPacket ? [
      "## Visual Review Input",
      visualReport.review_transport === "independent_views"
        ? "Four independent fixed views from the exact STL."
        : "One labelled 2x2 contact sheet from the exact STL.",
      `Quadrants: ${input.reviewPacket.evidence.quadrants.join(", ")}.`,
      `Contact sheet SHA-256: ${input.reviewPacket.evidence.sheetSha256}.`,
      `View SHA-256: ${Object.entries(input.reviewPacket.evidence.viewSha256)
        .map(([view, hash]) => `${view}=${hash}`)
        .join(", ")}.`,
      ...(visualReport.review_escalation
        ? [`Review escalation: ${visualReport.review_escalation.reason}.`]
        : []),
      "",
    ] : []),
    ...(input.confirmedRequirementsContext ? [input.confirmedRequirementsContext, ""] : []),
    "## Current SCAD Code",
    "```scad",
    input.scadSource,
    "```",
    "",
    "## Visual Issues Found",
    ...visualReport.visual_issues.map(
      (issue, i) =>
        `${i + 1}. **${issue.requirement}** (${issue.severity})` +
        `\n   Observed: ${issue.observed}` +
        `\n   View: ${issue.view}` +
        `\n   Location: ${issue.location ?? "unavailable"}` +
        `\n   Confidence: ${Math.round(issue.confidence * 100)}%` +
        `\n   Repair hint: ${issue.repair_hint}`
    ),
    "",
    "## Task",
    "Fix the SCAD code to address ALL visual issues listed above.",
    "Preserve user-confirmed requirements, including nonvisual requirements; visual inspection does not verify them.",
    "Preserve features and dimensions that are visually correct.",
    "Use AgentSCAD standard library modules when possible.",
    "Return structured JSON with updated scad_source, then the SCAD code in a fence.",
  ].join("\n");

  const rawContent = await createChatCompletionWithFallback({
    messages: [
      {
        role: "system",
        content:
          "You are a CAD repair engineer. Fix OpenSCAD code to address specific visual issues identified by a vision model. " +
          "Make minimal, targeted fixes. Do not change dimensions or features that are visually correct.",
      },
      { role: "user", content: repairPrompt },
    ],
    model: input.requestedModel?.trim() || undefined,
    stream: false,
    signal: input.signal,
  });

  const generationResult = normalizeGenerationResult(
    rawContent,
    [],
    `Visually repaired ${input.partFamily || "part"}`
  );

  const repairedScad = sanitizeGeneratedScadSource(generationResult.scad_source);
  assertAssemblySourcePreserved({
    originalSource: input.scadSource,
    proposedSource: repairedScad,
    originalRequest: input.originalRequest,
  });

  return {
    repairedScad,
    visualReport,
    repairSummary:
      generationResult.summary ||
      `Repaired ${visualReport.visual_issues.length} visual issue(s)`,
  };
}
