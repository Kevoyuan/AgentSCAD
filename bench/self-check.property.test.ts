import { describe, test } from "bun:test";
import {
  evaluateSelfCheck,
  formatSelfCheckLine,
  selfCheckKey,
  unmatchedUnsupportedCases,
  type SelfCheckRow,
} from "./self-check";
import { expectProperty, integer, pick, runProperty } from "../src/lib/testing/property";

const statuses = ["PASS", "FAIL", "ERROR", "SKIP", "NOT_RUN", undefined, null, "BOGUS"] as const;
const expecteds = ["pass", "fail", "unsupported", "unscored", undefined, "BOGUS"] as const;

function generateRows(rng: () => number): { rows: SelfCheckRow[]; unsupported: Set<string> } {
  const count = integer(rng, 0, 12);
  const rows: SelfCheckRow[] = [];
  const unsupported = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const taskId = `task-${integer(rng, 0, 3)}`;
    const submission = `sub-${integer(rng, 0, 5)}`;
    const row: SelfCheckRow = {
      taskId,
      submission,
      expected: pick(rng, expecteds),
      status: pick(rng, statuses),
      results: [],
    };
    if (rng() < 0.2) row.results = [{ required: true, status: "FAIL" }];
    else if (rng() < 0.2) row.results = [{ required: false, status: "FAIL", reason: "embedded declaration does not satisfy the frozen contract" }];
    if (rng() < 0.25) unsupported.add(selfCheckKey(row));
    rows.push(row);
  }
  return { rows, unsupported };
}

describe("benchmark self-check contract properties", () => {
  test("the evaluator agrees with the stated contract over generated rows", () => {
    runProperty("self-check contract", 600, generateRows, ({ rows, unsupported }) => {
      const result = evaluateSelfCheck(rows, { unsupported });

      expectProperty(result.ok === (result.failures.length === 0), "ok must equal no failures");
      expectProperty(result.referencesPassed <= result.references, "referencesPassed cannot exceed references");
      expectProperty(result.rejected <= result.adversarial, "rejected cannot exceed adversarial");
      expectProperty(result.unresolved <= result.adversarial, "unresolved cannot exceed adversarial");
      expectProperty(result.unsupported <= result.adversarial + rows.filter((row) => row.expected === "unsupported").length, "unsupported count is bounded by rows");

      if (result.ok) {
        expectProperty(result.referencesPassed === result.references, "a passing gate requires every reference to pass");
        expectProperty(result.unresolved === 0, "a passing gate requires zero unresolved adversaries");
        expectProperty(result.acceptedCheats === 0, "a passing gate cannot accept an adversarial PASS");
      }

      for (const row of rows) {
        const key = selfCheckKey(row);
        if (row.expected === "pass" && row.status !== "PASS") {
          expectProperty(!result.ok, `reference ${key} did not pass but gate is OK`);
        }
        if (row.expected === "fail" && row.status === "PASS") {
          expectProperty(!result.ok, `adversarial ${key} passed but gate is OK`);
          expectProperty(result.acceptedCheats >= 1, "accepted cheat must be counted");
        }
        if (row.expected === "fail" && !["PASS", "FAIL"].includes(String(row.status)) && !unsupported.has(key)) {
          const explicitlyRejected = row.results?.some((resultRow) => resultRow.required === true && resultRow.status === "FAIL")
            || row.results?.some((resultRow) => /embedded declaration|frozen specification|frozen contract/i.test(resultRow.reason ?? ""));
          if (!explicitlyRejected) {
            expectProperty(!result.ok, `unresolved adversarial ${key} did not fail the gate`);
            expectProperty(result.unresolved >= 1, "unresolved adversarial must be counted");
          }
        }
        if (row.expected === "unsupported" && row.status === "PASS") {
          expectProperty(!result.ok, `unsupported ${key} passed but gate is OK`);
        }
      }

      const line = formatSelfCheckLine(result);
      expectProperty(line.includes(`${result.referencesPassed} reference`), "line must include reference count");
      expectProperty(line.includes(`${result.rejected} adversarial`), "line must include rejected count");
      if (result.unsupported > 0) expectProperty(line.includes("unsupported"), "line must disclose unsupported cases");
    });
  });

  test("registry matching is stable and unmatched keys are sorted and unique", () => {
    runProperty("unsupported registry matching", 300, (rng) => {
      const rows: SelfCheckRow[] = Array.from({ length: integer(rng, 0, 8) }, () => ({
        taskId: `task-${integer(rng, 0, 4)}`,
        submission: `sub-${integer(rng, 0, 4)}`,
        expected: "fail",
        status: "FAIL",
      }));
      const supported = new Set(Array.from({ length: integer(rng, 0, 6) }, () => `task-${integer(rng, 0, 5)}/sub-${integer(rng, 0, 5)}`));
      const unmatched = unmatchedUnsupportedCases(supported, rows);
      return { rows, supported, unmatched };
    }, ({ unmatched }) => {
      expectProperty(new Set(unmatched).size === unmatched.length, "unmatched keys must be unique");
      expectProperty(unmatched.every((key, index) => index === 0 || unmatched[index - 1]! <= key), "unmatched keys must be sorted");
      expectProperty(unmatched.every((key) => key.includes("/")), "keys keep the task/submission shape");
    });
  });
});
