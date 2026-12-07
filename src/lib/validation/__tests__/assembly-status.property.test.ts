import { describe, test } from "bun:test";
import { composeAssemblyStatus } from "../assembly-status";
import { expectProperty, integer, pick, runProperty } from "@/lib/testing/property";

const statuses = ["PASS", "FAIL", "ERROR", "SKIP", "NOT_RUN", "BOGUS"] as const;

function input(rng: () => number) {
  const expectedLayerCount = integer(rng, 0, 8);
  const selectedCount = integer(rng, 0, 8);
  const assertionCount = integer(rng, 0, 6);
  return {
    selectedStatuses: Array.from({ length: selectedCount }, () => pick(rng, statuses)),
    expectedLayerCount,
    disconnectedCount: integer(rng, 0, 2),
    unresolvedPartCount: integer(rng, 0, 3),
    unresolvedRequirementCount: integer(rng, 0, 3),
    uncheckedRequirementCount: integer(rng, 0, 3),
    assertionStatuses: Array.from({ length: assertionCount }, () => pick(rng, statuses)),
  };
}

describe("assembly evidence status algebra", () => {
  test("FAIL dominates, then ERROR, then incomplete evidence, then PASS", () => {
    runProperty("assembly status composition", 800, input, (value) => {
      const status = composeAssemblyStatus(value);
      const hasFail = value.selectedStatuses.includes("FAIL")
        || value.disconnectedCount > 0
        || value.assertionStatuses.includes("FAIL");
      const hasError = value.selectedStatuses.includes("ERROR")
        || value.assertionStatuses.includes("ERROR");
      const incomplete = value.selectedStatuses.length !== value.expectedLayerCount
        || value.selectedStatuses.some((item) => item !== "PASS")
        || value.assertionStatuses.some((item) => item !== "PASS")
        || value.unresolvedPartCount > 0
        || value.unresolvedRequirementCount > 0
        || value.uncheckedRequirementCount > 0;

      if (hasFail) expectProperty(status === "FAIL", "a measured failure must dominate");
      else if (hasError) expectProperty(status === "ERROR", "an unavailable measurement must dominate incomplete evidence");
      else if (incomplete) expectProperty(status === "NOT_RUN", "incomplete evidence must remain NOT_RUN");
      else expectProperty(status === "PASS", "complete passing evidence must be PASS");

      if (status === "PASS") {
        expectProperty(value.selectedStatuses.length === value.expectedLayerCount, "PASS needs every expected layer");
        expectProperty(value.selectedStatuses.every((item) => item === "PASS"), "PASS needs every selected layer to pass");
        expectProperty(value.assertionStatuses.every((item) => item === "PASS"), "PASS needs every assertion to pass");
        expectProperty(value.disconnectedCount === 0, "PASS has no disconnected part");
        expectProperty(value.unresolvedPartCount === 0, "PASS has no unresolved part");
        expectProperty(value.unresolvedRequirementCount === 0, "PASS has no unresolved requirement");
        expectProperty(value.uncheckedRequirementCount === 0, "PASS has no unchecked requirement");
      }
      if (status !== "PASS") {
        expectProperty(
          hasFail || hasError || incomplete,
          "a non-PASS status must have a concrete FAIL, ERROR or incomplete reason",
        );
      }
    });
  });
});
