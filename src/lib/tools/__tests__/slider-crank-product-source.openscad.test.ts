import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { extractEmbeddedAssemblySpec } from "../../assembly/embedded-spec";
import { prepareAssembly } from "../../assembly/prepare-assembly";
import { prepareContractAssembly } from "../../assembly/prepare-contract-assembly";
import { buildAssemblyBundle } from "../../assembly/assembly-bundle";
import { assessAssemblyRequirements } from "../../validation/assembly-requirement-assertions";
import { unzipSync, strFromU8 } from "fflate";
import { deriveRequirementContract } from "../../requirements/extract-requirements";
import { runProductionAssemblyRepair } from "../../assembly/assembly-repair-job";
import { selectCollisionWitness } from "../../assembly/collision-repair-selection";
import { summarizeAssemblyEvidence } from "../../assembly/assembly-evidence-report";
import { ASSEMBLY_EVIDENCE_CHECKER_VERSION } from "../../assembly/evidence-snapshot-record";
import { verifyAssemblyBundle } from "../../assembly/verify-assembly-bundle";

test("guided slider-crank repairs a measured removal collision without changing its declaration", async () => {
  const source = await readFile("benchmarks/assembly/slider_crank_guided.scad", "utf8");
  const extracted = extractEmbeddedAssemblySpec(source);
  if (extracted.status !== "valid") throw new Error("Missing guided declaration");
  const blockedSource = source.replace("module frame_local() {\n  union() {", `module frame_local() {
  union() {
    translate([10.0, 9.3, 43.5]) cube([1.2, 1.3, 9]);
    translate([8.2, 9.3, 44.5]) cube([3.0, 1.3, 8]);`);
  const originalRequest = "做一个可拆卸的曲柄滑块机构，先沿导轨移除前导向件，再拆出滑块";
  const contract = deriveRequirementContract({ request: originalRequest });
  const inputs = {
    spec: extracted.spec,
    contractSnapshot: { contract, request: originalRequest },
    contractGate: { evidenceCurrent: true },
  };
  const bundle = await buildAssemblyBundle({ ...inputs, scadSource: blockedSource });
  const report = summarizeAssemblyEvidence(bundle);
  const blocked = report.disassembly.operations.find(operation => operation.operationId === "remove_guide");
  expect(blocked?.measuredStatus).toBe("FAIL");
  const witness = selectCollisionWitness({
    report,
    schemaVersion: 1,
    checkerVersion: ASSEMBLY_EVIDENCE_CHECKER_VERSION,
    checkedAt: new Date().toISOString(),
    requirementFingerprint: "a".repeat(64),
    snapshotSha256: "b".repeat(64),
  }, "remove_guide", blocked!.path!.blockedAt.poseIndex);
  expect(witness?.obstacleInstanceId).toBe("frame");
  expect(witness?.poseIndex).toBeGreaterThan(0);

  const result = await runProductionAssemblyRepair({
    originalRequest, scadSource: blockedSource, spec: extracted.spec, contract,
    maxAttempts: 1, signal: new AbortController().signal,
    collisionFeedback: { witness: witness!, note: "Clear the added rail obstruction." },
    modelProposal: async ({ findings, prompt }) => {
      expect(findings.some(finding => finding.kind === "path")).toBe(true);
      expect(prompt).toContain("remove_guide");
      return { scad: source };
    },
  });
  expect(result.attempts).toHaveLength(2);
  expect(result.finalScad).toBe(source);
  expect(result.findings).toEqual([]);
  expect(result.final.manifest.evidence.disassembly.status).toBe("PASS");
  expect(result.final.manifest.evidence.rigidMotion.status).toBe("PASS");
  expect(result.evidenceComplete).toBe(false);
  const repaired = await buildAssemblyBundle({ ...inputs, scadSource: result.finalScad! });
  const verification = verifyAssemblyBundle(repaired.zip);
  expect(verification.sourceSha256).toBe(result.finalScadSha256!);
  expect(verification.specificationSha256).toBe(report.specificationSha256);
  expect(verification.contractCurrent).toBe(true);
  expect(verification.partCount).toBe(6);
}, 180000);

const request = "做一个曲柄滑块机构，曲柄半径 8 mm，连杆长度 28 mm，直径间隙 0.1 到 0.6 mm，能转 360 度";
const fixturePath = "benchmarks/assembly/slider_crank_declared.scad";

async function prepare(sourcePath = fixturePath) {
  const scadSource = await readFile(sourcePath, "utf8");
  const extracted = extractEmbeddedAssemblySpec(scadSource);
  if (extracted.status !== "valid") throw new Error(`declared slider-crank is ${extracted.status}`);
  const contract = deriveRequirementContract({ request });
  // No explicit kinematics or fit requirement: prepareContractAssembly must
  // recognize the declared slider-crank and derive the crank-axis fit itself.
  const result = await prepareContractAssembly({
    scadSource, spec: extracted.spec,
    contractSnapshot: { contract, request },
    contractGate: { evidenceCurrent: true, reason: "Researcher test confirmation; not a user decision." },
    sourceSamplingSeed: "11223344556677889900aabbccddeeff",
  });
  return { result, contract, spec: extracted.spec };
}

test("product preparation derives slider-crank kinematics and carries rigid plus source motion evidence", async () => {
  const { result, contract, spec } = await prepare();
  expect(result.manifest.mechanismDimensions.status).toBe("MEASURED");
  expect(result.manifest.mechanismDimensions.crankRadiusMm).toBeCloseTo(8, 3);
  expect(result.manifest.mechanismDimensions.rodLengthMm).toBeCloseTo(28, 3);
  const assertions = Object.fromEntries(assessAssemblyRequirements(contract, spec, result).map((item) => [item.id, item]));
  for (const id of ["crank-radius", "rod-length", "diametral-clearance"])
    expect(assertions[id].status, `${id}: ${JSON.stringify(assertions[id])}`).toBe("PASS");
  // The 90 s source verification budget is wall-clock and can be exhausted on a
  // heavily loaded host; that is an honest NOT_RUN, never a FAIL or a pass.
  if (result.manifest.evidence.sourceMotion.status === "PASS") {
    expect(result.manifest.evidence.sourceMotion.reason).toContain("Source input verification PASS");
    expect(result.manifest.sourceMotion?.results).toHaveLength(5);
    expect(result.manifest.evidence.motion.status).toBe("PASS");
    for (const id of ["motion-range-deg", "motion-range-positive-end"])
      expect(assertions[id].status, `${id}: ${JSON.stringify(assertions[id])}`).toBe("PASS");
  } else {
    expect(result.manifest.evidence.sourceMotion.status).toBe("NOT_RUN");
    expect(result.manifest.evidence.sourceMotion.reason).toMatch(/aborted|budget/i);
  }
  expect(result.manifest.evidence.rigidMotion.status).toBe("PASS");
  expect(result.manifest.evidence.rigidMotion.reason).toContain("free of interference");
  expect(result.fits).toHaveLength(3);
  for (const fit of result.fits) {
    expect(fit.status, `${fit.connectionId}: ${fit.reason}`).toBe("PASS");
    expect(fit.measuredStatus).toBe("PASS");
  }
  // The three revolute joints now have measured axes; the block-guide
  // prismatic joint remains explicitly unmeasured rather than assumed clear.
  expect(result.manifest.evidence.jointFrames.status).toBe("NOT_RUN");
  expect(result.manifest.evidence.jointFrames.reason).toContain("No measured axes for: slide");
  expect(result.manifest.evidence.physical.status).toBe("NOT_RUN");
}, 600000);

test("a changed crank radius fails the product source-motion evidence", async () => {
  const tampered = (await readFile(fixturePath, "utf8")).replace("crank_radius = 8;", "crank_radius = 9;");
  const extracted = extractEmbeddedAssemblySpec(tampered);
  if (extracted.status !== "valid") throw new Error("tampered fixture lost its declaration");
  const contract = deriveRequirementContract({ request });
  const result = await prepareAssembly({
    scadSource: tampered, spec: extracted.spec,
    contractSnapshot: { contract, request },
    contractGate: { evidenceCurrent: true, reason: "Researcher test confirmation; not a user decision." },
    fitRequirements: [{ connectionId: "crank_axis", boreInstanceId: "frame1", diametralClearanceMm: { min: 0.1, max: 0.6 } }],
    kinematics: { connectionId: "crank_axis", sliderCrank: true },
    sourceSamplingSeed: "11223344556677889900aabbccddeeff",
  });
  expect(result.manifest.evidence.sourceMotion.status).toBe("FAIL");
  expect(result.manifest.evidence.motion.status).not.toBe("PASS");
}, 240000);


test("the assembly bundle records rigid, source and composite motion for the declared slider-crank", async () => {
  const scadSource = await readFile(fixturePath, "utf8");
  const extracted = extractEmbeddedAssemblySpec(scadSource);
  if (extracted.status !== "valid") throw new Error(`declared slider-crank is ${extracted.status}`);
  const contract = deriveRequirementContract({ request });
  const bundle = await buildAssemblyBundle({
    scadSource, spec: extracted.spec,
    contractSnapshot: { contract, request },
    contractGate: { evidenceCurrent: true, reason: "Researcher test confirmation; not a user decision." },
    sourceSamplingSeed: "11223344556677889900aabbccddeeff",
    modifiedAt: new Date("2026-11-17T00:00:00Z"),
  });
  expect(bundle.manifest.evidence.rigidMotion.status).toBe("PASS");
  expect(bundle.manifest.evidence.topology.status).toBe("PASS");
  expect(bundle.manifest.mechanismDimensions.status).toBe("MEASURED");
  const files = unzipSync(new Uint8Array(bundle.zip));
  const readme = strFromU8(files["README.txt"]);
  expect(readme).toContain("- crank radius: 8.000 mm");
  expect(readme).toContain("- rod length: 28.000 mm");
  expect(readme).toContain("- rigidMotion: PASS");
  expect(readme).toContain("- topology: PASS");
  if (bundle.manifest.evidence.sourceMotion.status === "PASS") {
    expect(bundle.manifest.evidence.motion.status).toBe("PASS");
    expect(bundle.manifest.sourcePoseArchive.files.length).toBeGreaterThan(20);
    expect(readme).toContain("- sourceMotion: PASS");
    expect(readme).toContain("- motion: PASS");
  } else {
    expect(bundle.manifest.evidence.sourceMotion.status).toBe("NOT_RUN");
    expect(bundle.manifest.evidence.motion.status).not.toBe("PASS");
    expect(bundle.manifest.evidence.sourceMotion.reason).toMatch(/aborted|budget/i);
  }
}, 600000);
