import { describe, test } from "bun:test";
import { sha256Hex } from "@/lib/canonical-json";
import { summarizeEvidence, verifyExitCode, type VerifyAssemblyReport } from "./verify-assembly";
import { expectProperty, integer, pick, runProperty } from "@/lib/testing/property";

const statuses = ["PASS", "FAIL", "ERROR", "NOT_RUN", "SKIP", "BOGUS", undefined] as const;

function summary(): VerifyAssemblyReport["summary"] {
  return { pass: 0, fail: 0, error: 0, notRun: 0, skip: 0 };
}

describe("verifier evidence properties", () => {
  test("evidence summary counts every recognized row exactly once", () => {
    runProperty("evidence summary", 500, (rng) => {
      const entries = Array.from({ length: integer(rng, 0, 12) }, (_, index) => [
        `layer_${index}`,
        rng() < 0.1 ? null : { status: pick(rng, statuses) },
      ] as const);
      return Object.fromEntries(entries);
    }, (evidence) => {
      const counts = summarizeEvidence(evidence);
      const rows = Object.values(evidence) as Array<{ status?: string } | null>;
      const expected = {
        pass: rows.filter((row) => row?.status === "PASS").length,
        fail: rows.filter((row) => row?.status === "FAIL").length,
        error: rows.filter((row) => row?.status === "ERROR").length,
        notRun: rows.filter((row) => row?.status === "NOT_RUN").length,
        skip: rows.filter((row) => row?.status === "SKIP").length,
      };
      expectProperty(JSON.stringify(counts) === JSON.stringify(expected), "summary must match the evidence rows");
      expectProperty(
        counts.pass + counts.fail + counts.error + counts.notRun + counts.skip <= rows.length,
        "recognized counts cannot exceed rows",
      );
    });
  });

  test("exit code is a function of fail/error and the strict not-run policy", () => {
    runProperty("verifier exit code", 500, (rng) => ({
      fail: integer(rng, 0, 3),
      error: integer(rng, 0, 3),
      notRun: integer(rng, 0, 5),
      strict: rng() < 0.5,
    }), ({ fail, error, notRun, strict }) => {
      const report = { summary: { ...summary(), fail, error, notRun } } as VerifyAssemblyReport;
      const expected = fail > 0 || error > 0 || (strict && notRun > 0) ? 1 : 0;
      expectProperty(verifyExitCode(report, { strict }) === expected, "exit code must follow the contract");
      expectProperty(verifyExitCode(report) === (fail > 0 || error > 0 ? 1 : 0), "non-strict mode ignores not-run");
    });
  });

  test("content binding is deterministic and changes when one byte changes", () => {
    runProperty("stl content binding", 200, (rng) => {
      const length = integer(rng, 1, 96);
      const bytes = Buffer.alloc(length);
      for (let index = 0; index < length; index += 1) bytes[index] = integer(rng, 0, 255);
      return { bytes };
    }, ({ bytes }) => {
      const copy = Buffer.from(bytes);
      const changed = Buffer.from(bytes);
      changed[0] = changed[0]! ^ 0xff;
      expectProperty(sha256Hex(bytes) === sha256Hex(copy), "same bytes must hash the same");
      expectProperty(sha256Hex(bytes) !== sha256Hex(changed), "a changed byte must change the content binding");
    });
  });
});
