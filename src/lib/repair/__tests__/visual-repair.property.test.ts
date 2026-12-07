import { describe, test } from "bun:test";
import {
  buildVisualFeedbackMessage,
  normalizeVisualRepairReport,
  visualRepairReportToValidationResult,
} from "../visual-repair-controller";
import type { VisualReviewPacket } from "../visual-review-packet";
import { expectProperty, integer, pick, runProperty, text } from "@/lib/testing/property";

const severities = ["critical", "warning", "low", "medium", "high", "bogus"] as const;

function issue(rng: () => number) {
  return {
    severity: pick(rng, severities),
    feature: `feature_${integer(rng, 0, 8)}`,
    message: `observed_${integer(rng, 0, 30)}`,
    view: pick(rng, ["isometric", "front", "right", "top", "unavailable", "bogus"] as const),
    location: rng() < 0.5 ? null : `location_${integer(rng, 0, 5)}`,
    confidence: rng(),
    ambiguous_location: rng() < 0.5,
  };
}

function rawReport(rng: () => number) {
  const hasIssues = rng() < 0.75;
  const passed = pick(rng, [true, false, undefined] as const);
  return {
    passed,
    confidence: rng(),
    overall_visual_match: rng() < 0.4 ? rng() * 2 - 0.5 : undefined,
    summary: text(rng, integer(rng, 0, 30)),
    issues: hasIssues ? Array.from({ length: integer(rng, 0, 5) }, () => issue(rng)) : undefined,
    missing_features: Array.from({ length: integer(rng, 0, 3) }, () => `missing_${integer(rng, 0, 5)}`),
  };
}

describe("visual review normalization properties", () => {
  test("successful normalization is bounded, deterministic and never invents a visual PASS for a failed review", () => {
    runProperty("visual normalization", 600, rawReport, (raw) => {
      let report: ReturnType<typeof normalizeVisualRepairReport> | null = null;
      let error: Error | null = null;
      try {
        report = normalizeVisualRepairReport(JSON.stringify(raw));
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught));
      }
      if (error) {
        const noActionable = (raw.issues?.length ?? 0) === 0
          && (raw.missing_features?.length ?? 0) === 0;
        expectProperty(
          raw.passed !== true && noActionable,
          "normalization may only reject a response with no visual PASS and no actionable finding",
        );
        return;
      }
      expectProperty(report !== null, "successful normalization must return a report");
      const value = report!;
      expectProperty(value.overall_visual_match >= 0 && value.overall_visual_match <= 1, "match must be in [0,1]");
      expectProperty(value.visual_issues.length <= 12 + 8, "issue count must be bounded");
      for (const item of value.visual_issues) {
        expectProperty(["high", "medium", "low"].includes(item.severity), "severity must be normalized");
        expectProperty(item.confidence >= 0 && item.confidence <= 1, "issue confidence must be bounded");
      }
      if (value.visual_issues.some((item) => item.severity === "high")) {
        expectProperty(value.overall_visual_match <= 0.3, "a high issue caps the match at 0.3");
      } else if (value.visual_issues.length > 0) {
        expectProperty(value.overall_visual_match <= 0.65, "any issue caps the match at 0.65");
      }
      const again = normalizeVisualRepairReport(JSON.stringify(raw));
      expectProperty(JSON.stringify(again) === JSON.stringify(value), "normalization must be deterministic");
    });
  });

  test("model confidence cannot become a visual-match score for a failed review", () => {
    runProperty("confidence is not match", 300, (rng) => ({
      confidence: 0.9 + rng() * 0.1,
      severity: pick(rng, ["critical", "warning"] as const),
    }), ({ confidence, severity }) => {
      const report = normalizeVisualRepairReport(JSON.stringify({
        passed: false,
        confidence,
        issues: [{ severity, feature: "requested feature", message: "missing" }],
      }));
      expectProperty(report.overall_visual_match < confidence, "confidence cannot be reused as match");
      if (severity === "critical") expectProperty(report.overall_visual_match <= 0.3, "critical issue caps match");
    });
  });

  test("advisory V001 never blocks delivery, while an explicit visual gate can", () => {
    runProperty("visual criticality", 300, (rng) => {
      const raw = rawReport(rng);
      if ((raw.issues?.length ?? 0) === 0) raw.issues = [issue(rng)];
      raw.passed = false;
      return raw;
    }, (raw) => {
      const report = normalizeVisualRepairReport(JSON.stringify(raw));
      const advisory = visualRepairReportToValidationResult(report, { advisory: true });
      const gate = visualRepairReportToValidationResult(report);
      expectProperty(advisory.is_critical === false, "advisory review cannot be critical");
      expectProperty(gate.is_critical === (gate.status === "FAIL"), "explicit gate criticality follows FAIL");
    });
  });

  test("feedback attachment is bounded to the supplied image and lists the findings", () => {
    runProperty("visual feedback message", 300, (rng) => {
      const raw = rawReport(rng);
      if ((raw.issues?.length ?? 0) === 0) raw.issues = [issue(rng)];
      raw.passed = false;
      const report = normalizeVisualRepairReport(JSON.stringify(raw));
      const mode = pick(rng, ["packet", "preview", "none"] as const);
      const packet = mode === "packet"
        ? {
            png: Buffer.from(`sheet_${integer(rng, 0, 9)}`),
            evidence: { sheetSha256: "a".repeat(64), quadrants: ["isometric", "front", "right", "top"] },
          } as unknown as VisualReviewPacket
        : undefined;
      const preview = mode === "preview" ? Buffer.from(`preview_${integer(rng, 0, 9)}`) : undefined;
      return { report, mode, packet, preview };
    }, ({ report, mode, packet, preview }) => {
      const message = buildVisualFeedbackMessage(report, packet, preview);
      const parts = message.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
      const textPart = parts.find((part) => part.type === "text")?.text ?? "";
      const imagePart = parts.find((part) => part.type === "image_url");
      expectProperty(textPart.includes("Visual Review"), "message must identify the review");
      for (const item of report.visual_issues) {
        expectProperty(textPart.includes(item.requirement), "message must list each finding");
      }
      if (mode === "none") {
        expectProperty(imagePart === undefined, "no image must be attached without evidence");
      } else {
        expectProperty(imagePart !== undefined, "packet or preview must attach an image");
        expectProperty(imagePart!.image_url!.url.startsWith("data:image/png;base64,"), "image must be a PNG data URL");
      }
      if (mode === "packet") expectProperty(textPart.includes("Contact sheet SHA-256"), "packet must bind its digest");
      if (mode === "preview") expectProperty(textPart.includes("single preview"), "preview fallback must be labelled");
    });
  });
});
