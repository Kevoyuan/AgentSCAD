import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { validateAssemblySpec, type AssemblySpec } from "./assembly-spec";
import {
  bindSliderCrankSourcePoseJobRequest, bindSourcePoseJobRequest, parseSliderCrankEvidence,
  sliderCrankBindingSha256, sliderCrankDeclarationSha256, sliderCrankEvidenceStanding,
  type SliderCrankEvidenceData,
} from "./source-pose-job-request";
import { translationMatrix } from "./path-and-motion";
import { extractEmbeddedAssemblySpec } from "./embedded-spec";
import { canonicalJson, sha256Hex } from "../canonical-json";

const hash = "a".repeat(64);
const otherHash = "b".repeat(64);
const body = {
  sourceSha256: hash, specSha256: otherHash,
  connectionId: "hinge", sourceParameter: "hinge_angle",
  rotationDeg: 45, confirmedBinding: true as const,
};

async function fixture(): Promise<{ spec: AssemblySpec; scadSource: string }> {
  const spec = validateAssemblySpec(JSON.parse(await readFile("scripts/eval/assembly-fixtures/axial-hinge.spec.json", "utf8")));
  if (!spec.success) throw new Error("Fixture invalid");
  return { spec: spec.data, scadSource: await readFile("benchmarks/assembly/axial_hinge.scad", "utf8") };
}

describe("A06.3 explicit grounded joint parameter binding", () => {
  test("derives three server-owned poses from real declared hinge, never trusts arbitrary matrices", async () => {
    const f = await fixture();
    const { binding } = bindSourcePoseJobRequest({ ...f, raw: body });
    expect(binding.samples.map(s => s.parameters.hinge_angle)).toEqual([-45, 0, 45]);
    expect(binding.samples.map(s => s.id)).toEqual(["negative", "zero", "positive"]);
    expect(binding.movingInstanceId).toBe("moving-instance");
    expect(binding.groundedInstanceId).toBe("fixed-instance");
    expect(binding.axis).toEqual({ origin: [0,0,0], direction: [0,0,1] });
    expect(binding.samples[1].transforms["moving-instance"]).toEqual(translationMatrix([0,0,0]));
    const before = binding.samples[0].transforms["moving-instance"];
    const after = binding.samples[2].transforms["moving-instance"];
    expect(before[1]).toBeCloseTo(Math.SQRT1_2, 7);
    expect(after[1]).toBeCloseTo(-Math.SQRT1_2, 7);
    expect(binding.sourceBindingConfirmedByUser).toBe(true);
  });

  test("bounded 3, 5, 7 or 9 source poses preserve endpoints, zero and measured angular step", async () => {
    const f = await fixture();
    for (const sampleCount of [3,5,7,9] as const) {
      const { binding } = bindSourcePoseJobRequest({ ...f,
        raw: { ...body, sampleCount, rotationDeg: 36 },
      });
      const angles = binding.samples.map(s => s.parameters.hinge_angle);
      expect(angles).toHaveLength(sampleCount);
      expect(angles[0]).toBeCloseTo(-36, 10);
      expect(angles[angles.length-1]).toBeCloseTo(36, 10);
      expect(angles[(sampleCount-1)/2]).toBe(0);
      expect(binding.maximumSampleAngleGapDeg).toBeCloseTo(72/(sampleCount-1), 10);
      expect(new Set(binding.samples.map(s=>s.id)).size).toBe(sampleCount);
    }
    for (const count of [1,2,4,8,10,-3,NaN]) {
      expect(() => bindSourcePoseJobRequest({ ...f, raw: { ...body, sampleCount: count } })).toThrow();
    }
  });

  test("derives the correct non-origin world-axis, without trusting a precomputed client transform", async () => {
    const f = await fixture();
    const spec = structuredClone(f.spec);
    for (const instance of spec.instances) instance.transform = translationMatrix([11, -7, 3]) as typeof instance.transform;
    const { binding } = bindSourcePoseJobRequest({ ...f, spec, raw: { ...body, rotationDeg: 15 } });
    expect(binding.axis.origin).toEqual([11,-7,3]);
    expect(binding.samples[1].transforms["moving-instance"]).toEqual(translationMatrix([11,-7,3]));
    expect(binding.samples[0].transforms["moving-instance"][3]).toBeCloseTo(11, 7);
    expect(binding.samples[2].transforms["moving-instance"][7]).toBeCloseTo(-7, 7);
  });

  test("rejects missing confirmation, undeclared source parameters and untrusted matrices", async () => {
    const f = await fixture();
    for (const raw of [
      { ...body, confirmedBinding: false },
      { ...body, sourceParameter: "unknown_angle" },
      { ...body, sourceParameter: "agentscad_part" },
      { ...body, sourceParameter: "hinge_angle; include</tmp>" },
      { ...body, movingWorldFromLocal: Array(16).fill(0) },
      { ...body, referenceSelector: "moving" },
      { ...body, rotationDeg: Number.NaN },
    ]) {
      expect(() => bindSourcePoseJobRequest({ ...f, raw })).toThrow();
    }
  });

  test("rejects out-of-range angles, misaligned frames and non-grounded source joints", async () => {
    const f = await fixture();
    for (const deg of [-1, 0, 46, 1000]) {
      expect(() => bindSourcePoseJobRequest({ ...f, raw: { ...body, rotationDeg: deg } })).toThrow();
    }
    const misaligned = structuredClone(f.spec);
    misaligned.connections[0].frameB!.origin = [1,0,0];
    expect(() => bindSourcePoseJobRequest({ scadSource: f.scadSource, spec: misaligned, raw: body })).toThrow("axes are not coherent");
    const reversed = structuredClone(f.spec);
    reversed.groundedInstanceId = "moving-instance";
    expect(() => bindSourcePoseJobRequest({ scadSource: f.scadSource, spec: reversed, raw: body })).toThrow("grounded revolute");
  });

  test("does not silently freeze other articulated moving joints or assume purchased part meshes", async () => {
    const f = await fixture();
    const withExtra = structuredClone(f.spec);
    withExtra.connections.push({ ...withExtra.connections[0], id: "other-hinge" });
    expect(() => bindSourcePoseJobRequest({ ...f, spec: withExtra, raw: body })).toThrow("other articulated joints");
    const purchased = structuredClone(f.spec);
    purchased.parts[1].source = "purchased";
    expect(() => bindSourcePoseJobRequest({ ...f, spec: purchased, raw: body })).toThrow("complete generated");
  });

  test("does not create proof when source is oversized or motion declares a narrower range", async () => {
    const f = await fixture();
    expect(() => bindSourcePoseJobRequest({ ...f, scadSource: f.scadSource + "\n" + " ".repeat(270_000), raw: body })).toThrow("exceeds");
    const motion = structuredClone(f.spec);
    motion.motions[0].range.min = -10;
    expect(() => bindSourcePoseJobRequest({ ...f, spec: motion, raw: body })).toThrow("motion range");
  });
});

describe("A08 nine-pose slider-crank binding", () => {
  async function sliderFixture() {
    const scadSource = await readFile("benchmarks/assembly/slider_crank_declared.scad", "utf8");
    const embedded = extractEmbeddedAssemblySpec(scadSource);
    if (embedded.status !== "valid") throw new Error("Slider-crank fixture invalid");
    return { spec: embedded.spec, scadSource };
  }

  test("derives nine distinct inputs and all four analytic roles on the server", async () => {
    const fixture = await sliderFixture();
    const { binding } = bindSliderCrankSourcePoseJobRequest({
      ...fixture,
      raw: {
        kind: "slider-crank", sourceSha256: hash, specSha256: otherHash,
        sampleCount: 9, confirmedBinding: true,
      },
    });
    expect(binding).toMatchObject({
      kind: "slider-crank",
      connectionId: "crank_axis",
      sourceParameter: "motion_angle",
      sampleCount: 9,
      roles: { frame: "frame1", crank: "crank1", rod: "rod1", slider: "slider1" },
      crankRadiusMm: 8,
      rodLengthMm: 28,
      sourceBindingConfirmedByUser: true,
    });
    expect(binding.anglesDeg).toEqual([0, 40, 80, 120, 160, 200, 240, 280, 320]);
    expect(binding.protocol.cases).toHaveLength(9);
    expect(new Set(binding.protocol.cases.map(item => JSON.stringify(item.transforms))).size).toBe(9);
    expect(binding.protocol.cases[0].parameters.motion_angle).toBe(0);
    expect(binding.protocol.cases[8].parameters.motion_angle).toBe(320);
    const values = binding.protocol.cases.flatMap(item => Object.values(item.transforms).flat());
    expect(values.every(value => Object.is(value, Number(value.toFixed(12))))).toBe(true);
    const repeat = bindSliderCrankSourcePoseJobRequest({
      ...fixture,
      raw: {
        kind: "slider-crank", sourceSha256: hash, specSha256: otherHash,
        sampleCount: 9, confirmedBinding: true,
      },
    }).binding;
    expect(canonicalJson(repeat.protocol)).toBe(canonicalJson(binding.protocol));
  });

  test("rejects unconfirmed, non-canonical, purchased and tampered slider-crank requests", async () => {
    const fixture = await sliderFixture();
    const raw = {
      kind: "slider-crank" as const, sourceSha256: hash, specSha256: otherHash,
      sampleCount: 9 as const, confirmedBinding: true as const,
    };
    for (const invalid of [
      { ...raw, confirmedBinding: false },
      { ...raw, sampleCount: 8 },
      { ...raw, movingWorldFromLocal: Array(16).fill(0) },
    ]) {
      expect(() => bindSliderCrankSourcePoseJobRequest({ ...fixture, raw: invalid })).toThrow();
    }
    const purchased = structuredClone(fixture.spec);
    purchased.parts[1].source = "purchased";
    expect(() => bindSliderCrankSourcePoseJobRequest({ ...fixture, spec: purchased, raw })).toThrow("every declared part");
    const missingMotion = structuredClone(fixture.spec);
    delete missingMotion.motions[0].sourceInput;
    expect(() => bindSliderCrankSourcePoseJobRequest({ ...fixture, spec: missingMotion, raw })).toThrow(/slider-crank|source-parameter binding/);
    expect(() => bindSliderCrankSourcePoseJobRequest({ ...fixture,
      scadSource: fixture.scadSource.replace("agentscad_pose = false", ""),
      raw,
    })).toThrow("pose selector");
  });
});

test("saved slider-crank evidence preserves measured poses and rejects altered or stale results", async () => {
  const scadSource = await readFile("benchmarks/assembly/slider_crank_declared.scad", "utf8");
  const embedded = extractEmbeddedAssemblySpec(scadSource);
  if (embedded.status !== "valid") throw new Error("Missing declared fixture");
  const { binding } = bindSliderCrankSourcePoseJobRequest({
    scadSource, spec: embedded.spec,
    raw: { kind: "slider-crank", sourceSha256: hash, specSha256: otherHash, sampleCount: 9, confirmedBinding: true },
  });
  const fingerprint = {
    sourceSha256: hash,
    specSha256: otherHash,
    contractSha256: hash,
    requirementFingerprint: otherHash,
    checkerVersion: "fixture-checker",
    rendererBackend: "native" as const,
    declarationSha256: sliderCrankDeclarationSha256(binding),
  };
  const method = "fixture";
  const protocolSha256 = hash;
  const poses = binding.protocol.cases.map((sample, index) => ({
    id: sample.id, angleDeg: binding.anglesDeg[index], transforms: sample.transforms,
    status: "PASS" as const, reason: "Measured pose",
  }));
  const evidence: SliderCrankEvidenceData = {
    ...fingerprint, schemaVersion: 1, mode: "slider-crank",
    checkedAt: "2026-12-04T08:00:00.000Z",
    confirmedRequirementCurrent: true,
    bindingSha256: sliderCrankBindingSha256({
      sourceSha256: hash, specSha256: otherHash, contractSha256: hash,
      checkerVersion: fingerprint.checkerVersion, rendererBackend: "native",
      connectionId: binding.connectionId, sourceParameter: binding.sourceParameter,
      sampleCount: binding.sampleCount, anglesDeg: binding.anglesDeg, roles: binding.roles,
      crankRadiusMm: binding.crankRadiusMm, rodLengthMm: binding.rodLengthMm,
      method, protocolSha256, replayArchiveSha256: null,
    }),
    method, protocolSha256,
    binding: {
      connectionId: binding.connectionId, sourceParameter: binding.sourceParameter,
      sampleCount: 9, anglesDeg: binding.anglesDeg, motionRange: binding.motionRange,
      roles: binding.roles, crankRadiusMm: binding.crankRadiusMm, rodLengthMm: binding.rodLengthMm,
      poses, userConfirmed: true, independentParameterSemanticsVerified: false,
    },
    report: {
      sourceSha256: hash, status: "PASS", method, protocolSha256,
      results: poses.map(({ id, status, reason }) => ({ id, status, reason })),
    },
    replayArchive: null, productMotionApproval: "NOT_RUN", physicalFunctionApproval: "NOT_RUN",
    limitations: "Sampled geometry only",
  };
  const stored = { ...evidence, evidenceSha256: sha256Hex(canonicalJson(evidence)) };
  const reopened = parseSliderCrankEvidence(JSON.parse(JSON.stringify(stored)));
  expect(reopened).toEqual(stored);
  if (!reopened) throw new Error("Saved evidence could not be reopened");
  expect(sliderCrankEvidenceStanding(reopened, { ...fingerprint, isDelivered: true }).bindingCurrent).toBe(true);
  expect(sliderCrankEvidenceStanding(reopened, { ...fingerprint, isDelivered: true, requirementFingerprint: hash }).bindingCurrent).toBe(false);
  expect(parseSliderCrankEvidence({ ...stored, report: { ...stored.report, status: "FAIL" } })).toBeNull();
});
