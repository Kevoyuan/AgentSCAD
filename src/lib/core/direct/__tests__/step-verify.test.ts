import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { exitCodeForResponse, EXIT_CODE } from "../../contracts";
import { runOperation } from "../../run-operation";
import { sha256Of } from "../../workspace/files";
import { createAgentSCAD } from "@/sdk";
import {
  canonicalJson,
  checkRetryLineage,
  guidanceForReason,
  normalizeFailureStage,
  specDigest,
  STEP_CHECKER_VERSION,
} from "../step-diagnostics";

const DUMMY_STEP = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";

async function makeWorkspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentscad-step-verify-test-"));
  const srcPath = path.join(dir, "input.step");
  const candPath = path.join(dir, "candidate.step");
  await fs.writeFile(srcPath, DUMMY_STEP, "utf8");
  await fs.writeFile(candPath, DUMMY_STEP + "/* modified */\n", "utf8");
  return {
    dir,
    srcPath,
    candPath,
    srcSha: sha256Of(await fs.readFile(srcPath)),
    candSha: sha256Of(await fs.readFile(candPath)),
  };
}

describe("step diagnostics and retry lineage", () => {
  test("specDigest is deterministic across object key ordering", () => {
    const a = { version: 1, z: 2, a: { second: true, first: 1 } };
    const b = { a: { first: 1, second: true }, z: 2, version: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(specDigest(a)).toBe(specDigest(b));
  });

  test("checkRetryLineage enforces immutable spec hash, budget, and duplicate candidate rejection", () => {
    const specSha = "a".repeat(64);
    const otherSpecSha = "b".repeat(64);
    const candSha = "c".repeat(64);

    expect(checkRetryLineage(undefined, specSha, candSha).ok).toBe(true);
    expect(checkRetryLineage({ attempt: 1, maxAttempts: 3, confirmedSpecSha256: specSha }, specSha, candSha).ok).toBe(true);

    const mutated = checkRetryLineage({ attempt: 2, maxAttempts: 3, confirmedSpecSha256: otherSpecSha }, specSha, candSha);
    expect(mutated.ok).toBe(false);
    expect(mutated.specHashMismatch).toBe(true);
    expect(mutated.code).toBe("CONFLICT");

    const exhausted = checkRetryLineage({ attempt: 4, maxAttempts: 3, confirmedSpecSha256: specSha }, specSha, candSha);
    expect(exhausted.ok).toBe(false);
    expect(exhausted.code).toBe("INVALID_INPUT");

    const dup = checkRetryLineage(
      { attempt: 2, maxAttempts: 3, confirmedSpecSha256: specSha, previousCandidateSha256s: [candSha] },
      specSha,
      candSha,
    );
    expect(dup.ok).toBe(false);
    expect(dup.duplicateCandidate).toBe(true);
    expect(dup.code).toBe("CONFLICT");
  });

  test("normalizeFailureStage and guidanceForReason classify distinct failure modes", () => {
    expect(normalizeFailureStage("AMBIGUOUS_TARGET")).toBe("intent_selection");
    expect(normalizeFailureStage("SOURCE_HASH_MISMATCH")).toBe("preflight");
    expect(normalizeFailureStage("STEP_OPEN_SHELL")).toBe("build_kernel");
    expect(normalizeFailureStage("TIMEOUT")).toBe("tool_runtime");
    expect(normalizeFailureStage("BORE_DIAMETER_MISMATCH")).toBe("readback_verification");

    expect(guidanceForReason("AMBIGUOUS_TARGET").retryAllowed).toBe(false);
    expect(guidanceForReason("UNSUPPORTED_REQUIREMENT").retryAllowed).toBe(false);
    expect(guidanceForReason("PRESERVATION_COVERAGE_INCOMPLETE").retryAllowed).toBe(false);
    expect(guidanceForReason("BOOLEAN_INCONCLUSIVE").retryAllowed).toBe(false);
    expect(guidanceForReason("NO_OP_CANDIDATE").retryAllowed).toBe(true);
    expect(guidanceForReason("PROTECTED_REGION_CHANGED").retryAllowed).toBe(true);
    expect(guidanceForReason("BORE_DIAMETER_MISMATCH").retryAllowed).toBe(true);
  });
});

describe("step.compare and step.verify contract enforcement", () => {
  test("rejects paths escaping workspace", async () => {
    const ws = await makeWorkspace();
    try {
      const res = await runOperation("step.compare", {
        sourcePath: "../outside.step",
        candidatePath: "candidate.step",
      }, { workspace: ws.dir });
      expect(res.success).toBe(false);
      expect(res.errors[0]?.code).toBe("PATH_OUTSIDE_WORKSPACE");
      expect(exitCodeForResponse(res)).toBe(EXIT_CODE.INVALID_INPUT);
    } finally {
      await fs.rm(ws.dir, { recursive: true, force: true });
    }
  });

  test("rejects non-STEP and empty files", async () => {
    const ws = await makeWorkspace();
    try {
      await fs.writeFile(path.join(ws.dir, "bad.txt"), "hello", "utf8");
      await fs.writeFile(path.join(ws.dir, "empty.step"), "", "utf8");

      const nonStep = await runOperation("step.compare", {
        sourcePath: "bad.txt",
        candidatePath: "candidate.step",
      }, { workspace: ws.dir });
      expect(nonStep.errors[0]?.code).toBe("INVALID_INPUT");

      const empty = await runOperation("step.compare", {
        sourcePath: "empty.step",
        candidatePath: "candidate.step",
      }, { workspace: ws.dir });
      expect(empty.errors[0]?.code).toBe("INVALID_INPUT");
    } finally {
      await fs.rm(ws.dir, { recursive: true, force: true });
    }
  });

  test("rejects wrong sourceSha256 and wrong candidateSha256 before spawning worker", async () => {
    const ws = await makeWorkspace();
    try {
      const badSource = await runOperation("step.verify", {
        sourcePath: "input.step",
        candidatePath: "candidate.step",
        spec: {
          version: 1,
          sourceSha256: "0".repeat(64),
          units: "mm",
          frame: "native",
          changeRequired: true,
          requirements: [{ id: "r1", kind: "unsupported", description: "Check threads" }],
        },
      }, { workspace: ws.dir });
      expect(badSource.status).toBe("FAILED");
      expect(badSource.errors[0]?.code).toBe("CONFLICT");
      expect(badSource.errors[0]?.details?.reasonCode).toBe("SOURCE_HASH_MISMATCH");
      expect(badSource.execution.llmCalls).toBe(0);

      const badCand = await runOperation("step.verify", {
        sourcePath: "input.step",
        candidatePath: "candidate.step",
        spec: {
          version: 1,
          sourceSha256: ws.srcSha,
          candidateSha256: "f".repeat(64),
          units: "mm",
          frame: "native",
          changeRequired: true,
          requirements: [{ id: "r1", kind: "unsupported", description: "Check threads" }],
        },
      }, { workspace: ws.dir });
      expect(badCand.status).toBe("FAILED");
      expect(badCand.errors[0]?.code).toBe("CONFLICT");
      expect(badCand.errors[0]?.details?.reasonCode).toBe("CANDIDATE_HASH_MISMATCH");
    } finally {
      await fs.rm(ws.dir, { recursive: true, force: true });
    }
  });

  test("enforces retryContext spec immutability and duplicate candidate guard", async () => {
    const ws = await makeWorkspace();
    try {
      const spec = {
        version: 1 as const,
        sourceSha256: ws.srcSha,
        units: "mm" as const,
        frame: "native" as const,
        changeRequired: true,
        requirements: [{ id: "r1", kind: "unsupported" as const, description: "Check threads" }],
      };
      const mutated = await runOperation("step.verify", {
        sourcePath: "input.step",
        candidatePath: "candidate.step",
        spec,
        retryContext: {
          attempt: 2,
          maxAttempts: 3,
          confirmedSpecSha256: "d".repeat(64),
        },
      }, { workspace: ws.dir });
      expect(mutated.status).toBe("FAILED");
      expect(mutated.errors[0]?.details?.reasonCode).toBe("CONFIRMED_SPEC_MUTATED");

      const dup = await runOperation("step.verify", {
        sourcePath: "input.step",
        candidatePath: "candidate.step",
        spec,
        retryContext: {
          attempt: 2,
          maxAttempts: 3,
          confirmedSpecSha256: specDigest(spec),
          previousCandidateSha256s: [ws.candSha],
        },
      }, { workspace: ws.dir });
      expect(dup.status).toBe("FAILED");
      expect(dup.errors[0]?.details?.reasonCode).toBe("DUPLICATE_CANDIDATE_HASH");
    } finally {
      await fs.rm(ws.dir, { recursive: true, force: true });
    }
  });

  test("exposes compareStep and verifyStep via SDK and reports MISSING_DEPENDENCY when python absent", async () => {
    const ws = await makeWorkspace();
    const prevPython = process.env.AGENTSCAD_CAD_PYTHON;
    process.env.AGENTSCAD_CAD_PYTHON = path.join(ws.dir, "nonexistent-python");
    try {
      const sdk = createAgentSCAD({ workspace: ws.dir });
      const cmp = await sdk.compareStep({ sourcePath: "input.step", candidatePath: "candidate.step" });
      expect(cmp.status).toBe("FAILED");
      expect(cmp.errors[0]?.code).toBe("MISSING_DEPENDENCY");
      expect(exitCodeForResponse(cmp)).toBe(EXIT_CODE.MISSING_DEPENDENCY);
      expect(cmp.execution.llmCalls).toBe(0);

      const ver = await sdk.verifyStep({
        sourcePath: "input.step",
        candidatePath: "candidate.step",
        spec: {
          version: 1,
          sourceSha256: ws.srcSha,
          units: "mm",
          frame: "native",
          changeRequired: true,
          requirements: [{
            id: "b1",
            kind: "bore",
            selector: { axis: "Z" },
            expectedDiameterMm: 10,
          }],
        },
      });
      expect(ver.status).toBe("FAILED");
      expect(ver.errors[0]?.code).toBe("MISSING_DEPENDENCY");
      expect(ver.execution.llmCalls).toBe(0);
    } finally {
      if (prevPython === undefined) delete process.env.AGENTSCAD_CAD_PYTHON;
      else process.env.AGENTSCAD_CAD_PYTHON = prevPython;
      await fs.rm(ws.dir, { recursive: true, force: true });
    }
  });

  test("step.verify schema rejects duplicate requirement IDs and invalid bore spans", async () => {
    const ws = await makeWorkspace();
    try {
      const dupIds = await runOperation("step.verify", {
        sourcePath: "input.step",
        candidatePath: "candidate.step",
        spec: {
          version: 1,
          sourceSha256: ws.srcSha,
          units: "mm",
          frame: "native",
          changeRequired: true,
          requirements: [
            { id: "same", kind: "unsupported", description: "A" },
            { id: "same", kind: "unsupported", description: "B" },
          ],
        },
      }, { workspace: ws.dir });
      expect(dupIds.errors[0]?.code).toBe("INVALID_INPUT");

      const badSpan = await runOperation("step.verify", {
        sourcePath: "input.step",
        candidatePath: "candidate.step",
        spec: {
          version: 1,
          sourceSha256: ws.srcSha,
          units: "mm",
          frame: "native",
          changeRequired: true,
          requirements: [{
            id: "bore1",
            kind: "bore",
            selector: { axis: "Z" },
            expectedDiameterMm: 10,
            expectedStartMm: 5,
            expectedEndMm: 2,
          }],
        },
      }, { workspace: ws.dir });
      expect(badSpan.errors[0]?.code).toBe("INVALID_INPUT");
    } finally {
      await fs.rm(ws.dir, { recursive: true, force: true });
    }
  });

  test("checker version constant is versioned", () => {
    expect(STEP_CHECKER_VERSION).toBe("step-verify/1");
  });

  test("schema validates permittedChangeBoxesMm, permittedChangeDirection, sourceSelector and candidateOnly", async () => {
    const ws = await makeWorkspace();
    const prevPython = process.env.AGENTSCAD_CAD_PYTHON;
    process.env.AGENTSCAD_CAD_PYTHON = path.join(ws.dir, "nonexistent-python");
    try {
      const badBox = await runOperation("step.verify", {
        sourcePath: "input.step",
        candidatePath: "candidate.step",
        spec: {
          version: 1,
          sourceSha256: ws.srcSha,
          units: "mm",
          frame: "native",
          changeRequired: true,
          permittedChangeBoxesMm: [[[10, 0, 0], [5, 10, 10]]],
          requirements: [{ id: "r1", kind: "unsupported", description: "Check" }],
        },
      }, { workspace: ws.dir });
      expect(badBox.errors[0]?.code).toBe("INVALID_INPUT");

      const validSpec = await runOperation("step.verify", {
        sourcePath: "input.step",
        candidatePath: "candidate.step",
        spec: {
          version: 1,
          sourceSha256: ws.srcSha,
          units: "mm",
          frame: "native",
          changeRequired: true,
          permittedChangeBoxesMm: [[[-28, -8, -1], [-12, 8, 11]]],
          permittedChangeDirection: "remove",
          requirements: [{
            id: "b1",
            kind: "bore",
            selector: { axis: "Z", coordinateMm: { X: -20 } },
            sourceSelector: { axis: "Z", diameterMm: 8 },
            candidateOnly: false,
            expectedDiameterMm: 12,
          }],
        },
      }, { workspace: ws.dir });
      // Schema passed and reached the missing-Python runtime check.
      expect(validSpec.errors[0]?.code).toBe("MISSING_DEPENDENCY");
    } finally {
      if (prevPython === undefined) delete process.env.AGENTSCAD_CAD_PYTHON;
      else process.env.AGENTSCAD_CAD_PYTHON = prevPython;
      await fs.rm(ws.dir, { recursive: true, force: true });
    }
  });
});
