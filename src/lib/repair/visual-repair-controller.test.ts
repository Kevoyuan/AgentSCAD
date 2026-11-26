import { describe, expect, test } from "bun:test";

import {
  independentViewReviewReason,
  normalizeVisualRepairReport,
  resolvePostRepairOutcome,
  runVisualAnalysis,
  visualRepairReportToValidationResult,
} from "./visual-repair-controller";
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
