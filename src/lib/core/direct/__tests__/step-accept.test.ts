import { describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveCadPython } from "../cad-python";
import { sha256Of } from "../../workspace/files";
import {
  evaluatePromotionGate,
  freezeStepEditConstraints,
  runStepVerifyAcceptLoop,
  STEP_ACCEPT_VERSION,
  type StepFailureFeedback,
} from "../step-accept";
import * as stepVerify from "../step-verify";
import { specDigest } from "../step-diagnostics";

const python = resolveCadPython();
const hasNativeCadPython = Boolean(process.env.AGENTSCAD_CAD_PYTHON) || existsSync(python);

function makeStepFromPython(script: string, outputPath: string) {
  execFileSync(python, ["-c", script, outputPath], { windowsHide: true });
}

function makeMountingPlate(outputPath: string, bores: Array<[number, number, number]>) {
  const boreExpr = JSON.stringify(bores);
  makeStepFromPython(
    `
import json, sys
from build123d import Align, Box, Cylinder, export_step
part = Box(80.0, 50.0, 10.0, align=(Align.CENTER, Align.CENTER, Align.MIN))
for x, y, dia in json.loads(${JSON.stringify(boreExpr)}):
    part = part - Cylinder(radius=dia/2.0, height=14.0, align=(Align.CENTER, Align.CENTER, Align.CENTER)).translate((x, y, 5.0))
export_step(part, sys.argv[1])
`,
    outputPath,
  );
}

function makeSpacer(outputPath: string, outerDia: number, innerDia: number, height: number) {
  makeStepFromPython(
    `
import sys
from build123d import Align, Cylinder, export_step
part = (
    Cylinder(radius=${outerDia / 2}, height=${height}, align=(Align.CENTER, Align.CENTER, Align.MIN))
    - Cylinder(radius=${innerDia / 2}, height=${height + 4}, align=(Align.CENTER, Align.CENTER, Align.CENTER)).translate((0, 0, ${height / 2}))
)
export_step(part, sys.argv[1])
`,
    outputPath,
  );
}

function makeBracket(outputPath: string, holeDia: number) {
  makeStepFromPython(
    `
import sys
from build123d import Align, Box, Cylinder, export_step
corner = (Align.MIN, Align.MIN, Align.MIN)
part = Box(56.0, 32.0, 6.0, align=corner) + Box(8.0, 32.0, 42.0, align=corner)
part = part - Cylinder(radius=${holeDia / 2}, height=12.0, align=(Align.CENTER, Align.CENTER, Align.CENTER)).translate((36.0, 16.0, 3.0))
export_step(part, sys.argv[1])
`,
    outputPath,
  );
}

async function makeWorkspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-step-accept-"));
  return dir;
}

describe("step-accept gate and freeze unit tests", () => {
  test("evaluatePromotionGate fails closed on empty, FAIL, ERROR, NOT_RUN, and ambiguity", () => {
    expect(evaluatePromotionGate([], false).status).toBe("ERROR");
    expect(evaluatePromotionGate([{ id: "a", status: "PASS" }], false).status).toBe("PASS");
    expect(evaluatePromotionGate([{ id: "a", status: "PASS" }, { id: "preservation:coverage", status: "NOT_RUN" }], false)).toMatchObject({
      status: "NOT_RUN",
      nominalGeometryStatus: "NOT_RUN",
    });
    expect(
      evaluatePromotionGate(
        [{ id: "a", status: "PASS" }, { id: "preservation:coverage", status: "NOT_RUN" }],
        false,
        { requirePermittedEnvelope: false },
      ),
    ).toMatchObject({
      status: "PASS",
      preservationCoverage: "incomplete-declared-checks-only",
      envelopeOptOut: true,
    });
    expect(
      evaluatePromotionGate(
        [{ id: "a", status: "PASS" }, { id: "req:opt", status: "SKIP" }],
        false,
      ),
    ).toMatchObject({
      status: "NOT_RUN",
      nonRetryable: true,
      blockingChecks: [expect.objectContaining({ checkId: "req:opt", reasonCode: "SKIPPED_REQUIRED_CHECK" })],
    });
    expect(
      evaluatePromotionGate(
        [{ id: "req:t", status: "NOT_RUN", details: { reasonCode: "UNSUPPORTED_REQUIREMENT" } }],
        false,
      ),
    ).toMatchObject({ status: "NOT_RUN", nonRetryable: true });
    expect(
      evaluatePromotionGate(
        [{ id: "req:b", status: "NOT_RUN", details: { reasonCode: "AMBIGUOUS_TARGET" } }],
        true,
      ),
    ).toMatchObject({ status: "CLARIFICATION_REQUIRED", nonRetryable: true });
    expect(
      evaluatePromotionGate(
        [{ id: "req:b", status: "FAIL", details: { reasonCode: "BORE_DIAMETER_MISMATCH" } }],
        false,
      ),
    ).toMatchObject({ status: "FAIL", nominalGeometryStatus: "FAIL", nonRetryable: false });
  });

  test("freezeStepEditConstraints rejects mismatched sourceSha256 and expectedSpecSha256", async () => {
    const ws = await makeWorkspace();
    try {
      const src = path.join(ws, "src.step");
      await fs.writeFile(src, "ISO-10303-21;\nEND-ISO-10303-21;\n", "utf8");
      const realSha = sha256Of(await fs.readFile(src));
      const baseSpec = {
        version: 1,
        units: "mm",
        frame: "native",
        changeRequired: true,
        requirements: [{ id: "r1", kind: "unsupported", description: "Check threads" }],
      };
      const frozen = await freezeStepEditConstraints({ workspace: ws, sourcePath: "src.step", spec: baseSpec });
      expect(frozen.version).toBe(STEP_ACCEPT_VERSION);
      expect(frozen.sourceSha256).toBe(realSha);
      expect(frozen.confirmedSpecSha256).toBe(specDigest({ ...baseSpec, sourceSha256: realSha }));

      await expect(freezeStepEditConstraints({
        workspace: ws,
        sourcePath: "src.step",
        spec: { ...baseSpec, sourceSha256: "0".repeat(64) },
      })).rejects.toThrow("SHA-256 mismatch");

      await expect(freezeStepEditConstraints({
        workspace: ws,
        sourcePath: "src.step",
        spec: baseSpec,
        expectedSpecSha256: "f".repeat(64),
      })).rejects.toThrow("spec SHA-256 mismatch");
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  test("refuses overwriting original source without explicit opt-in and backup, and refuses spec mutation by producer", async () => {
    const ws = await makeWorkspace();
    try {
      const src = path.join(ws, "src.step");
      await fs.writeFile(src, "ISO-10303-21;\nEND-ISO-10303-21;\n", "utf8");
      const spec = {
        version: 1,
        units: "mm",
        frame: "native",
        changeRequired: true,
        requirements: [{ id: "r1", kind: "unsupported", description: "Check threads" }],
      };

      await expect(runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "src.step",
        promoteTo: "src.step",
        spec,
        produceCandidate: async () => ({ candidatePath: "src.step" }),
      })).rejects.toThrow("Refusing to overwrite original sourcePath");

      const mutated = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "src.step",
        promoteTo: "accepted.step",
        spec,
        produceCandidate: async () => ({
          candidatePath: "src.step",
          proposedSpec: { ...spec, changeRequired: false },
        }),
      });
      expect(mutated.promoted).toBe(false);
      expect(mutated.status).toBe("REJECTED");
      expect(mutated.blockingChecks[0]?.reasonCode).toBe("CONFIRMED_SPEC_MUTATED");
      expect(existsSync(path.join(ws, "accepted.step"))).toBe(false);
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  test("rejects provenance mismatch and pre-promotion AbortSignal cancellation without promoting", async () => {
    const ws = await makeWorkspace();
    const src = path.join(ws, "source.step");
    const cand = path.join(ws, "candidate.step");
    await fs.writeFile(src, "SOURCE_BYTES", "utf8");
    await fs.writeFile(cand, "CANDIDATE_BYTES", "utf8");
    const srcSha = sha256Of(await fs.readFile(src));
    const candSha = sha256Of(await fs.readFile(cand));
    const spec = {
      version: 1,
      units: "mm",
      frame: "native",
      changeRequired: true,
      permittedChangeBoxesMm: [[[0, 0, 0], [10, 10, 10]]],
      requirements: [{ id: "b1", kind: "bore", selector: { axis: "Z" }, expectedDiameterMm: 12 }],
    };
    const spy = spyOn(stepVerify, "stepVerifyHandler");
    try {
      // Provenance mismatch: artifactSha256 disagrees with staged candidate.
      spy.mockResolvedValueOnce({
        status: "COMPLETED",
        result: { sourceSha256: srcSha, candidateSha256: "f".repeat(64), specSha256: specDigest({ ...spec, sourceSha256: srcSha }) },
        evidence: [
          { id: "preservation:permittedEnvelope", status: "PASS", provenance: { checker: "step_compare", checkerVersion: "step-verify/1", backend: "native", sourceSha256: srcSha, artifactSha256: "f".repeat(64) } },
          { id: "req:b1", status: "PASS" },
        ],
        warnings: [],
        backend: "native",
        llmCalls: 0,
      });
      const badProv = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "source.step",
        promoteTo: "accepted.step",
        includeCompare: false,
        spec,
        produceCandidate: async () => ({ candidatePath: "candidate.step" }),
      });
      expect(badProv.promoted).toBe(false);
      expect(badProv.blockingChecks[0]?.reasonCode).toBe("PROVENANCE_MISMATCH");
      expect(existsSync(path.join(ws, "accepted.step"))).toBe(false);

      // Cancellation triggered during verification before promotion.
      const controller = new AbortController();
      spy.mockImplementationOnce(async () => {
        controller.abort();
        return {
          status: "COMPLETED",
          result: { sourceSha256: srcSha, candidateSha256: candSha, specSha256: specDigest({ ...spec, sourceSha256: srcSha }) },
          evidence: [
            { id: "preservation:permittedEnvelope", status: "PASS", provenance: { checker: "step_compare", checkerVersion: "step-verify/1", backend: "native", sourceSha256: srcSha, artifactSha256: candSha } },
            { id: "req:b1", status: "PASS" },
          ],
          warnings: [],
          backend: "native",
          llmCalls: 0,
        };
      });
      await expect(runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "source.step",
        promoteTo: "accepted_abort.step",
        includeCompare: false,
        signal: controller.signal,
        spec,
        produceCandidate: async () => ({ candidatePath: "candidate.step" }),
      })).rejects.toThrow();
      expect(existsSync(path.join(ws, "accepted_abort.step"))).toBe(false);
      expect(sha256Of(await fs.readFile(src))).toBe(srcSha);
    } finally {
      spy.mockRestore();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasNativeCadPython)("step-accept native OCCT verify-before-accept end-to-end", () => {
  test("bounded repair loop recovers from wrong diameter to atomic promotion on mounting plate", async () => {
    const ws = await makeWorkspace();
    try {
      const src = path.join(ws, "plate_src.step");
      const candBad = path.join(ws, "cand_attempt1_wrong.step");
      const candGood = path.join(ws, "cand_attempt2_ok.step");
      makeMountingPlate(src, [[-20, 0, 8], [20, 0, 6]]);
      makeMountingPlate(candBad, [[-20, 0, 10.5], [20, 0, 6]]);
      makeMountingPlate(candGood, [[-20, 0, 12], [20, 0, 6]]);
      const srcShaBefore = sha256Of(await fs.readFile(src));
      const goodSha = sha256Of(await fs.readFile(candGood));

      const seenFeedback: Array<readonly StepFailureFeedback[]> = [];
      const result = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "plate_src.step",
        promoteTo: "plate_accepted.step",
        maxAttempts: 3,
        spec: {
          version: 1,
          units: "mm",
          frame: "native",
          changeRequired: true,
          expectedSolidCount: 1,
          permittedChangeBoxesMm: [[[-28, -8, -1], [-12, 8, 11]]],
          permittedChangeDirection: "remove",
          requirements: [
            { id: "target-left", kind: "bore", selector: { axis: "Z", coordinateMm: { X: -20 } }, expectedDiameterMm: 12 },
            { id: "keep-right", kind: "protectedFeature", featureType: "bore", selector: { axis: "Z", coordinateMm: { X: 20 } } },
          ],
        },
        produceCandidate: async ({ attempt, feedback }) => {
          seenFeedback.push(feedback);
          return { candidatePath: attempt === 1 ? "cand_attempt1_wrong.step" : "cand_attempt2_ok.step" };
        },
      });

      expect(result.status).toBe("ACCEPTED");
      expect(result.promoted).toBe(true);
      expect(result.promotedPath).toBe("plate_accepted.step");
      expect(result.promotedSha256).toBe(goodSha);
      expect(result.acceptedOriginalPreserved).toBe(true);
      expect(result.nominalGeometryStatus).toBe("PASS");
      expect(result.manufacturingCertification).toBe("NOT_RUN");
      expect(result.physicalFunctionCertification).toBe("NOT_RUN");
      expect(result.reviewRequired).toBe(false);
      expect(result.totalLlmCalls).toBe(0);
      expect(result.attempts).toHaveLength(2);
      expect(result.attempts[0]?.verifyStatus).toBe("FAIL");
      expect(result.attempts[0]?.promoted).toBe(false);
      expect(result.attempts[1]?.verifyStatus).toBe("PASS");
      expect(result.attempts[1]?.promoted).toBe(true);
      expect(seenFeedback[1]?.[0]?.reasonCode).toBe("BORE_DIAMETER_MISMATCH");
      expect(seenFeedback[1]?.[0]?.expected).toBe(12);
      expect(seenFeedback[1]?.[0]?.observed).toBe(10.5);
      expect(sha256Of(await fs.readFile(src))).toBe(srcShaBefore);
      expect(sha256Of(await fs.readFile(path.join(ws, "plate_accepted.step")))).toBe(goodSha);
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  }, 60_000);

  test("rejects extra hole, missing/altered protected feature, no-op, duplicate hash, and partial NOT_RUN evidence", async () => {
    const ws = await makeWorkspace();
    try {
      const src = path.join(ws, "plate_src.step");
      const candExtra = path.join(ws, "cand_extra_hole.step");
      const candMissing = path.join(ws, "cand_missing_right.step");
      makeMountingPlate(src, [[-20, 0, 8], [20, 0, 6]]);
      makeMountingPlate(candExtra, [[-20, 0, 12], [20, 0, 6], [0, 15, 4]]);
      makeMountingPlate(candMissing, [[-20, 0, 12]]);
      const baseSpec = {
        version: 1,
        units: "mm",
        frame: "native",
        changeRequired: true,
        expectedSolidCount: 1,
        permittedChangeBoxesMm: [[[-28, -8, -1], [-12, 8, 11]]],
        permittedChangeDirection: "remove",
        requirements: [
          { id: "target-left", kind: "bore", selector: { axis: "Z", coordinateMm: { X: -20 } }, expectedDiameterMm: 12 },
          { id: "keep-right", kind: "protectedFeature", featureType: "bore", selector: { axis: "Z", coordinateMm: { X: 20 } } },
        ],
      };

      // Extra hole outside permitted box.
      const extra = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "plate_src.step",
        promoteTo: "out_extra.step",
        maxAttempts: 1,
        spec: baseSpec,
        produceCandidate: async () => ({ candidatePath: "cand_extra_hole.step" }),
      });
      expect(extra.status).toBe("REJECTED");
      expect(extra.promoted).toBe(false);
      expect(extra.reviewRequired).toBe(true);
      expect(extra.blockingChecks.some(c => c.reasonCode === "UNINTENDED_CHANGE_OUTSIDE_PERMITTED_REGION")).toBe(true);
      expect(existsSync(path.join(ws, "out_extra.step"))).toBe(false);

      // Missing protected right bore.
      const missing = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "plate_src.step",
        promoteTo: "out_missing.step",
        maxAttempts: 1,
        spec: baseSpec,
        produceCandidate: async () => ({ candidatePath: "cand_missing_right.step" }),
      });
      expect(missing.status).toBe("REJECTED");
      expect(missing.promoted).toBe(false);
      expect(missing.blockingChecks.some(c => c.reasonCode === "PROTECTED_FEATURE_CHANGED")).toBe(true);
      expect(existsSync(path.join(ws, "out_missing.step"))).toBe(false);

      // No-op candidate.
      const noop = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "plate_src.step",
        promoteTo: "out_noop.step",
        maxAttempts: 1,
        spec: baseSpec,
        produceCandidate: async () => ({ candidatePath: "plate_src.step" }),
      });
      expect(noop.status).toBe("REJECTED");
      expect(noop.promoted).toBe(false);
      expect(noop.blockingChecks.some(c => c.reasonCode === "NO_OP_CANDIDATE")).toBe(true);

      // Duplicate failing candidate hash stops loop immediately.
      const dup = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "plate_src.step",
        promoteTo: "out_dup.step",
        maxAttempts: 3,
        spec: baseSpec,
        produceCandidate: async () => ({ candidatePath: "cand_extra_hole.step" }),
      });
      expect(dup.promoted).toBe(false);
      expect(dup.attempts).toHaveLength(2);
      expect(dup.attempts[1]?.verifyStatus).toBe("REFUSED");
      expect(dup.blockingChecks[0]?.reasonCode).toBe("DUPLICATE_CANDIDATE_HASH");

      // Partial evidence: missing permittedChangeBoxesMm stays NOT_RUN and blocks promotion.
      const noEnvelope = { ...baseSpec };
      delete (noEnvelope as Record<string, unknown>).permittedChangeBoxesMm;
      const candGood = path.join(ws, "cand_good.step");
      makeMountingPlate(candGood, [[-20, 0, 12], [20, 0, 6]]);
      const partial = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "plate_src.step",
        promoteTo: "out_partial.step",
        maxAttempts: 2,
        spec: noEnvelope,
        produceCandidate: async () => ({ candidatePath: "cand_good.step" }),
      });
      expect(partial.status).toBe("REVIEW_REQUIRED");
      expect(partial.promoted).toBe(false);
      expect(partial.reviewRequired).toBe(true);
      expect(partial.nominalGeometryStatus).toBe("NOT_RUN");
      expect(partial.blockingChecks[0]?.checkId).toBe("preservation:coverage");
      expect(existsSync(path.join(ws, "out_partial.step"))).toBe(false);

      // Unsupported requirement never promotes.
      const unsupported = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "plate_src.step",
        promoteTo: "out_unsupported.step",
        maxAttempts: 3,
        spec: {
          ...baseSpec,
          requirements: [
            ...baseSpec.requirements,
            { id: "thread-check", kind: "unsupported", description: "Check M12x1.75 thread pitch" },
          ],
        },
        produceCandidate: async () => ({ candidatePath: "cand_good.step" }),
      });
      expect(unsupported.status).toBe("REVIEW_REQUIRED");
      expect(unsupported.promoted).toBe(false);
      expect(unsupported.attempts).toHaveLength(1);
      expect(unsupported.blockingChecks.some(c => c.reasonCode === "UNSUPPORTED_REQUIREMENT")).toBe(true);
      expect(existsSync(path.join(ws, "out_unsupported.step"))).toBe(false);
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  }, 90_000);

  test("civilian spacer and L-bracket promote cleanly and support backup-guarded source replacement", async () => {
    const ws = await makeWorkspace();
    try {
      // Spacer: Ø30 OD, Ø10 -> Ø14 bore, height 12 mm.
      const spacerSrc = path.join(ws, "spacer_src.step");
      const spacerCand = path.join(ws, "spacer_cand.step");
      makeSpacer(spacerSrc, 30, 10, 12);
      makeSpacer(spacerCand, 30, 14, 12);
      const spacerOrigSha = sha256Of(await fs.readFile(spacerSrc));
      const spacerCandSha = sha256Of(await fs.readFile(spacerCand));

      const spacerRes = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "spacer_src.step",
        promoteTo: "spacer_src.step",
        overwriteTarget: true,
        allowOverwriteSource: true,
        backupTargetPath: "spacer_backup.step",
        spec: {
          version: 1,
          units: "mm",
          frame: "native",
          changeRequired: true,
          expectedSolidCount: 1,
          permittedChangeBoxesMm: [[[-8, -8, -1], [8, 8, 13]]],
          permittedChangeDirection: "remove",
          requirements: [
            { id: "bore", kind: "bore", selector: { axis: "Z" }, expectedDiameterMm: 14 },
          ],
        },
        produceCandidate: async () => ({ candidatePath: "spacer_cand.step" }),
      });
      expect(spacerRes.status).toBe("ACCEPTED");
      expect(spacerRes.promoted).toBe(true);
      expect(spacerRes.backupPath).toBe("spacer_backup.step");
      expect(sha256Of(await fs.readFile(path.join(ws, "spacer_backup.step")))).toBe(spacerOrigSha);
      expect(sha256Of(await fs.readFile(spacerSrc))).toBe(spacerCandSha);

      // L-bracket: flange bore Ø6 -> Ø8.
      const bracketSrc = path.join(ws, "bracket_src.step");
      const bracketCand = path.join(ws, "bracket_cand.step");
      makeBracket(bracketSrc, 6);
      makeBracket(bracketCand, 8);
      const bracketRes = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "bracket_src.step",
        promoteTo: "bracket_accepted.step",
        spec: {
          version: 1,
          units: "mm",
          frame: "native",
          changeRequired: true,
          expectedSolidCount: 1,
          permittedChangeBoxesMm: [[[30, 10, -1], [42, 22, 7]]],
          permittedChangeDirection: "remove",
          requirements: [
            { id: "mount-hole", kind: "bore", selector: { axis: "Z", coordinateMm: { X: 36, Y: 16 } }, expectedDiameterMm: 8 },
          ],
        },
        produceCandidate: async () => ({ candidatePath: "bracket_cand.step" }),
      });
      expect(bracketRes.status).toBe("ACCEPTED");
      expect(bracketRes.promoted).toBe(true);
      expect(bracketRes.nominalGeometryStatus).toBe("PASS");
      expect(bracketRes.manufacturingCertification).toBe("NOT_RUN");
      expect(bracketRes.physicalFunctionCertification).toBe("NOT_RUN");
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  }, 60_000);

  test("mounting plate backup-alias regression: rejects self/case/hardlink/existing/candidate aliases and preserves original on valid independent backup", async () => {
    const ws = await makeWorkspace();
    try {
      const src = path.join(ws, "source.step");
      const cand = path.join(ws, "candidate.step");
      const hardlink = path.join(ws, "hardlink.step");
      const existingBackup = path.join(ws, "existing.backup.step");
      const validBackup = path.join(ws, "source.backup.step");

      makeMountingPlate(src, [[-20, 0, 8], [20, 0, 6]]);
      makeMountingPlate(cand, [[-20, 0, 12], [20, 0, 6]]);
      await fs.link(src, hardlink);
      await fs.writeFile(existingBackup, "EXISTING_BACKUP_DO_NOT_OVERWRITE", "utf8");

      const origSha = sha256Of(await fs.readFile(src));
      const candSha = sha256Of(await fs.readFile(cand));
      const existingBackupSha = sha256Of(await fs.readFile(existingBackup));

      const spec = {
        version: 1,
        units: "mm",
        frame: "native",
        changeRequired: true,
        expectedSolidCount: 1,
        permittedChangeBoxesMm: [[[-28, -8, -1], [-12, 8, 11]]],
        permittedChangeDirection: "remove",
        requirements: [
          { id: "target-left", kind: "bore", selector: { axis: "Z", coordinateMm: { X: -20 } }, expectedDiameterMm: 12 },
          { id: "keep-right", kind: "protectedFeature", featureType: "bore", selector: { axis: "Z", coordinateMm: { X: 20 } } },
        ],
      };

      // 1. Exact backup alias to source (reproduces the ce91831 data-loss defect): rejected BEFORE producer runs.
      let producerCalls = 0;
      await expect(runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "source.step",
        promoteTo: "source.step",
        backupTargetPath: "source.step",
        allowOverwriteSource: true,
        overwriteTarget: true,
        maxAttempts: 1,
        spec,
        produceCandidate: async () => {
          producerCalls += 1;
          return { candidatePath: "candidate.step" };
        },
      })).rejects.toThrow("aliases");
      expect(producerCalls).toBe(0);
      expect(sha256Of(await fs.readFile(src))).toBe(origSha);

      // 2. Case-variant alias on Windows (SOURCE.STEP / ./source.step): rejected BEFORE producer runs.
      for (const alias of ["./source.step", ...(process.platform === "win32" ? ["SOURCE.STEP"] : [])]) {
        await expect(runStepVerifyAcceptLoop({
          workspace: ws,
          sourcePath: "source.step",
          promoteTo: "source.step",
          backupTargetPath: alias,
          allowOverwriteSource: true,
          overwriteTarget: true,
          maxAttempts: 1,
          spec,
          produceCandidate: async () => {
            producerCalls += 1;
            return { candidatePath: "candidate.step" };
          },
        })).rejects.toThrow("aliases");
      }
      expect(producerCalls).toBe(0);
      expect(sha256Of(await fs.readFile(src))).toBe(origSha);

      // 3. Hardlink alias to source: rejected BEFORE producer runs.
      await expect(runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "source.step",
        promoteTo: "source.step",
        backupTargetPath: "hardlink.step",
        allowOverwriteSource: true,
        overwriteTarget: true,
        maxAttempts: 1,
        spec,
        produceCandidate: async () => {
          producerCalls += 1;
          return { candidatePath: "candidate.step" };
        },
      })).rejects.toThrow("aliases");
      expect(producerCalls).toBe(0);
      expect(sha256Of(await fs.readFile(src))).toBe(origSha);

      // 4. Pre-existing backup file: rejected BEFORE producer runs; neither backup nor source touched.
      await expect(runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "source.step",
        promoteTo: "source.step",
        backupTargetPath: "existing.backup.step",
        allowOverwriteSource: true,
        overwriteTarget: true,
        maxAttempts: 1,
        spec,
        produceCandidate: async () => {
          producerCalls += 1;
          return { candidatePath: "candidate.step" };
        },
      })).rejects.toThrow("existing backupTargetPath");
      expect(producerCalls).toBe(0);
      expect(sha256Of(await fs.readFile(existingBackup))).toBe(existingBackupSha);
      expect(sha256Of(await fs.readFile(src))).toBe(origSha);

      // 5. Candidate alias to backupTargetPath (backupTargetPath does not exist yet? test when candidate IS distinct name alias via existing file already caught; also test symlink/junction refusal).
      const linkDir = path.join(ws, "linkdir");
      await fs.symlink(ws, linkDir, "junction");
      await expect(runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "source.step",
        promoteTo: "source.step",
        backupTargetPath: "linkdir/new-backup.step",
        allowOverwriteSource: true,
        overwriteTarget: true,
        maxAttempts: 1,
        spec,
        produceCandidate: async () => {
          producerCalls += 1;
          return { candidatePath: "candidate.step" };
        },
      })).rejects.toThrow("symlink/junction");
      expect(producerCalls).toBe(0);
      expect(sha256Of(await fs.readFile(src))).toBe(origSha);

      // 6. Positive independent backup: promotes candidate to source.step, preserves exact original in source.backup.step on distinct inode.
      const ok = await runStepVerifyAcceptLoop({
        workspace: ws,
        sourcePath: "source.step",
        promoteTo: "source.step",
        backupTargetPath: "source.backup.step",
        allowOverwriteSource: true,
        overwriteTarget: true,
        maxAttempts: 1,
        spec,
        produceCandidate: async () => ({ candidatePath: "candidate.step" }),
      });
      expect(ok.status).toBe("ACCEPTED");
      expect(ok.promoted).toBe(true);
      expect(ok.acceptedOriginalPreserved).toBe(true);
      expect(ok.backupPath).toBe("source.backup.step");
      expect(ok.preservationCoverage).toBe("full-envelope-checked");
      expect(sha256Of(await fs.readFile(validBackup))).toBe(origSha);
      expect(sha256Of(await fs.readFile(src))).toBe(candSha);
      const [srcStat, backupStat] = await Promise.all([fs.lstat(src), fs.lstat(validBackup)]);
      expect(srcStat.ino === backupStat.ino && srcStat.dev === backupStat.dev).toBe(false);
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  }, 60_000);
});
