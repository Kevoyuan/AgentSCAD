import { describe, test } from "bun:test";
import { buildDeliveryReadiness, type DeliveryValidationResult } from "../delivery-readiness";
import { expectProperty, integer, pick, runProperty } from "@/lib/testing/property";

const statuses = ["PASS", "WARN", "FAIL", "SKIP", "ERROR", "NOT_RUN"] as const;
const states = ["NEW", "DELIVERED", "HUMAN_REVIEW", "VALIDATED", "REPAIRING", "VALIDATION_FAILED"] as const;

function result(rng: () => number): DeliveryValidationResult {
  return {
    rule_id: pick(rng, ["C001", "R003", "R001", "V001", "A001"] as const),
    rule_name: "generated rule",
    level: "ENGINEERING",
    passed: rng() < 0.6,
    is_critical: rng() < 0.4,
    status: pick(rng, statuses),
    message: "generated message",
  };
}

describe("delivery readiness properties", () => {
  test("counts, blockers and terminal statuses obey the evidence algebra", () => {
    runProperty("delivery readiness", 600, (rng) => {
      const validationResults = Array.from({ length: integer(rng, 0, 10) }, () => result(rng));
      const hasScad = rng() < 0.8;
      const hasStl = rng() < 0.8;
      const hasPng = rng() < 0.8;
      const state = pick(rng, states);
      return { validationResults, hasScad, hasStl, hasPng, state };
    }, ({ validationResults, hasScad, hasStl, hasPng, state }) => {
      const report = buildDeliveryReadiness({
        state,
        scadSource: hasScad ? "generated_part();" : null,
        stlPath: hasStl ? "/tmp/model.stl" : null,
        pngPath: hasPng ? "/tmp/model.png" : null,
        validationResults,
      });
      const statusOf = (item: DeliveryValidationResult) => item.status!;
      const failed = validationResults.filter((item) => statusOf(item) === "FAIL");
      const critical = failed.filter((item) => item.is_critical);
      const unresolved = validationResults.filter((item) => ["SKIP", "ERROR", "NOT_RUN"].includes(statusOf(item)));
      const warnings = validationResults.filter((item) => statusOf(item) === "WARN");
      const missingArtifacts = Number(!hasScad) + Number(!hasStl) + Number(!hasPng);

      expectProperty(report.counts.total === validationResults.length, "total must equal rows");
      expectProperty(report.counts.failed === failed.length, "failed count must equal FAIL rows");
      expectProperty(report.counts.warnings === warnings.length, "warning count must equal WARN rows");
      expectProperty(report.counts.skipped === validationResults.filter((item) => statusOf(item) === "SKIP").length, "skip count");
      expectProperty(report.counts.errors === validationResults.filter((item) => statusOf(item) === "ERROR").length, "error count");
      expectProperty(report.counts.notRun === validationResults.filter((item) => statusOf(item) === "NOT_RUN").length, "not-run count");
      expectProperty(report.counts.criticalFailures === critical.length, "critical count must equal critical FAIL rows");
      expectProperty(report.counts.artifactsReady === 3 - missingArtifacts, "artifact count");
      expectProperty(report.score >= 0 && report.score <= 1, "score must be bounded");

      if (report.status === "ready") {
        expectProperty(critical.length === 0 && failed.length === 0, "ready cannot have a failure");
        expectProperty(warnings.length === 0 && unresolved.length === 0, "ready cannot have warnings or unresolved evidence");
        expectProperty(missingArtifacts === 0, "ready needs all artifacts");
        expectProperty(report.nextAction === "export", "ready must export");
      }
      const pendingStates = new Set(["NEW", "SCAD_GENERATED", "RENDERED", "DEBUGGING", "REPAIRING"]);
      if (critical.length > 0 || state === "VALIDATION_FAILED") {
        expectProperty(report.status !== "ready" && report.nextAction !== "export", "a critical failure can never be ready/export");
        if (report.status === "blocked") {
          for (const row of critical) {
            expectProperty(report.blockers.some((blocker) => blocker.includes(row.rule_id)), "each critical failure must be a blocker");
          }
          expectProperty(report.nextAction === "auto_repair" || report.nextAction === "reprocess", "blocked action");
        } else {
          expectProperty(
            report.status === "pending" && pendingStates.has(state),
            "only an in-flight state may hide a critical failure as pending",
          );
          expectProperty(report.nextAction === "wait" || report.nextAction === "process", "in-flight action");
          expectProperty(report.blockers.length === 0, "in-flight pending has no blockers");
        }
      }
      if (missingArtifacts > 0 && critical.length === 0 && state !== "VALIDATION_FAILED" && !pendingStates.has(state)) {
        expectProperty(report.status === "unverified", "missing artifacts outside an in-flight state must be unverified");
      }
      if (report.blockers.length > 0) {
        expectProperty(report.status === "blocked" || report.status === "unverified", "blockers imply blocked or unverified");
      }
      expectProperty(
        ["process", "wait", "reprocess", "auto_repair", "visual_repair", "inspect_validation", "export"].includes(report.nextAction),
        "nextAction must be from the declared set",
      );
    });
  });
});
