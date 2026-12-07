import { describe, expect, test } from "bun:test";

import {
  buildVisualFeedbackMessage,
  independentViewReviewReason,
  normalizeVisualRepairReport,
  resolvePostRepairOutcome,
  runVisualAnalysis,
  visualRepairReportToValidationResult,
} from "./visual-repair-controller";
import type { VisualReviewPacket } from "./visual-review-packet";
import { hasImageInput } from "@/lib/tools/model-router";

describe("visual repair evidence", () => {
  test("rejects malformed or non-actionable failed evaluations", () => {
    expect(() => normalizeVisualRepairReport("not json")).toThrow();
    expect(() => normalizeVisualRepairReport(JSON.stringify({
      passed: false,
      confidence: 0.2,
      issues: [],
      missing_features: [],
    }))).toThrow("without an actionable visual issue");
  });

  test("accepts a passed response with an empty issues array or omitted issues", () => {
    const withEmpty = normalizeVisualRepairReport(JSON.stringify({
      passed: true, confidence: 0.9, summary: "matches", issues: [], missing_features: [],
    }));
    expect(withEmpty.visual_issues).toEqual([]);
    expect(withEmpty.overall_visual_match).toBe(0.9);

    const omitted = normalizeVisualRepairReport(JSON.stringify({
      passed: true, confidence: 0.8, summary: "matches",
    }));
    expect(omitted.visual_issues).toEqual([]);
    expect(omitted.overall_visual_match).toBe(0.8);
  });

  test("derives a bounded visual score from issue severity when no explicit match is returned", () => {
    const medium = normalizeVisualRepairReport(JSON.stringify({
      passed: false,
      confidence: 0.9,
      issues: [{ severity: "warning", feature: "bore ratio", message: "bore is visibly oversized" }],
    }));
    expect(medium.overall_visual_match).toBe(0.5);

    const high = normalizeVisualRepairReport(JSON.stringify({
      passed: false,
      confidence: 0.9,
      issues: [{ severity: "critical", feature: "fan", message: "fan is missing" }],
    }));
    expect(high.overall_visual_match).toBe(0.2);
  });

  test("does not let model confidence masquerade as a high visual-match score", () => {
    const report = normalizeVisualRepairReport(JSON.stringify({
      passed: false,
      confidence: 0.98,
      summary: "the model is a box, not a V8",
      issues: [{ severity: "critical", feature: "V8 form", message: "box-like enclosure, not an engine" }],
      missing_features: ["cylinder banks", "crankshaft"],
    }));
    expect(report.overall_visual_match).toBeLessThanOrEqual(0.3);
    expect(report.visual_issues.some((issue) => issue.severity === "high")).toBe(true);
  });

  test("normalizes the blind visual-validation contract into repair issues", () => {
    const report = normalizeVisualRepairReport(JSON.stringify({
      passed: false,
      confidence: 0.35,
      summary: "mounting hole missing",
      issues: [{ severity: "critical", feature: "mounting hole", message: "not visible" }],
      missing_features: [],
    }));

    expect(report.visual_issues[0]).toMatchObject({
      requirement: "mounting hole",
      observed: "not visible",
      severity: "high",
      view: "unavailable",
      location: null,
      confidence: 0.5,
      ambiguous_location: false,
    });
    expect(report.repair_eligible).toBe(true);
    expect(visualRepairReportToValidationResult(report)).toMatchObject({
      status: "FAIL",
      passed: false,
      is_critical: true,
    });
  });

  test("requests independent views only for low-confidence or unlocalized contact-sheet findings", () => {
    const unlocalized = normalizeVisualRepairReport(JSON.stringify({
      confidence: 0.9,
      issues: [{ severity: "warning", feature: "opening", message: "appears misplaced" }],
    }));
    expect(independentViewReviewReason(unlocalized)).toBe("missing_view_or_location");

    const localized = normalizeVisualRepairReport(JSON.stringify({
      confidence: 0.9,
      overall_visual_match: 0.8,
      issues: [{
        severity: "warning", feature: "opening", message: "appears misplaced",
        view: "right", location: "center of the right wall", confidence: 0.9,
        ambiguous_location: false,
      }],
    }));
    expect(independentViewReviewReason(localized)).toBeNull();
    expect(independentViewReviewReason({ ...localized, overall_visual_match: 0.6 })).toBe("low_confidence");
  });

  test("keeps low-confidence issue-free evaluation as a warning", () => {
    const result = visualRepairReportToValidationResult({
      visual_issues: [],
      overall_visual_match: 0.6,
      repair_summary: "rear face is not visible",
      review_transport: "contact_sheet",
      repair_eligible: true,
    });
    expect(result).toMatchObject({ status: "WARN", passed: true, is_critical: false });
  });

  test("visual validation reports the contact-sheet scope without changing its verdict", () => {
    const result = visualRepairReportToValidationResult({
      visual_issues: [],
      overall_visual_match: 0.9,
      repair_summary: "Visible features match",
      review_packet: {} as never,
      review_transport: "contact_sheet",
      repair_eligible: true,
    });
    expect(result.status).toBe("PASS");
    expect(result.message).toContain("labelled 2x2 contact sheet");
  });

  test("an unresolved independent-view finding cannot pass or remain a deliverable warning", () => {
    const result = visualRepairReportToValidationResult({
      visual_issues: [{
        requirement: "port",
        observed: "side remains ambiguous",
        severity: "medium",
        repair_hint: "inspect both side walls",
        view: "unavailable",
        location: null,
        confidence: 0.8,
        ambiguous_location: true,
      }],
      overall_visual_match: 0.8,
      repair_summary: "The port may be misplaced",
      review_transport: "independent_views",
      repair_eligible: false,
    });
    expect(result).toMatchObject({ status: "FAIL", passed: false, is_critical: true });
    expect(result.message).toContain("manual review is required");
  });

  test("delivers PASS/WARN outcomes and routes FAIL/ERROR outcomes to review", () => {
    expect(resolvePostRepairOutcome([], "PASS")).toMatchObject({ nextState: "DELIVERED", repaired: true });
    expect(resolvePostRepairOutcome([], "WARN")).toMatchObject({ nextState: "DELIVERED", repaired: true });
    expect(resolvePostRepairOutcome(["V001"], "FAIL")).toEqual({
      nextState: "HUMAN_REVIEW",
      repaired: false,
      reviewReasons: ["V001"],
    });
    expect(resolvePostRepairOutcome([], "ERROR")).toEqual({
      nextState: "HUMAN_REVIEW",
      repaired: false,
      reviewReasons: ["V001_ERROR"],
    });
  });

  test("marks multimodal requests so they cannot fall back to a text-only model", () => {
    expect(hasImageInput([{ role: "user", content: [
      { type: "text", text: "inspect" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
    ] }])).toBe(true);
    expect(hasImageInput([{ role: "user", content: "text only" }])).toBe(false);
  });

  test("visual feedback carries issue text and the exact contact sheet", () => {
    const report = normalizeVisualRepairReport(JSON.stringify({
      passed: false,
      confidence: 0.9,
      issues: [{ severity: "critical", feature: "fan", message: "front fan is missing", view: "isometric" }],
    }));
    const packet = {
      png: Buffer.from("sheet bytes"),
      evidence: {
        sheetSha256: "a".repeat(64),
        quadrants: ["isometric", "front", "right", "top"],
      },
    } as unknown as VisualReviewPacket;
    const message = buildVisualFeedbackMessage(report, packet);
    expect(Array.isArray(message.content)).toBe(true);
    const parts = message.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(parts.find((part) => part.type === "text")?.text).toContain("front fan is missing");
    expect(parts.find((part) => part.type === "image_url")?.image_url?.url)
      .toBe(`data:image/png;base64,${Buffer.from("sheet bytes").toString("base64")}`);
    expect(parts.find((part) => part.type === "text")?.text).toContain("a".repeat(64));
  });

  test("visual feedback falls back to the single preview when no contact sheet exists", () => {
    const report = normalizeVisualRepairReport(JSON.stringify({
      passed: false,
      confidence: 0.9,
      issues: [{ severity: "critical", feature: "ring", message: "ring hides the planets" }],
    }));
    const message = buildVisualFeedbackMessage(report, undefined, Buffer.from("preview bytes"));
    const parts = message.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(parts.find((part) => part.type === "text")?.text).toContain("single preview");
    expect(parts.find((part) => part.type === "image_url")?.image_url?.url)
      .toBe(`data:image/png;base64,${Buffer.from("preview bytes").toString("base64")}`);
  });

  test("advisory visual findings inform repair without blocking delivery", () => {
    const report = normalizeVisualRepairReport(JSON.stringify({
      passed: false,
      confidence: 0.9,
      issues: [{ severity: "critical", feature: "fan", message: "front fan is missing" }],
    }));
    const gate = visualRepairReportToValidationResult(report);
    const advisory = visualRepairReportToValidationResult(report, { advisory: true });
    expect(gate.is_critical).toBe(true);
    expect(advisory.status).toBe("FAIL");
    expect(advisory.is_critical).toBe(false);
    expect(advisory.message).toContain("Advisory only");
  });

  test("visual analysis fails closed unless exactly one bounded image source is supplied", async () => {
    const base = { originalRequest: "cup", partFamily: null };
    await expect(runVisualAnalysis(base)).rejects.toThrow("exactly one preview image or review packet");
    await expect(runVisualAnalysis({
      ...base,
      previewImagePath: "/tmp/preview.png",
      reviewPacket: { png: Buffer.from("sheet"), evidence: {} as never },
    })).rejects.toThrow("exactly one preview image or review packet");
  });
});


test("a visually passing repair still requires unresolved assembly evidence review", () => {
  const result = resolvePostRepairOutcome([], "PASS", true);
  expect(result.nextState).toBe("HUMAN_REVIEW");
  expect(result.repaired).toBe(false);
  expect(result.reviewReasons).toContain("A001_UNRESOLVED");
});
