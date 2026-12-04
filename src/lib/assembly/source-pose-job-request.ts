import { z } from "zod";
import { canonicalJson, sha256Hex } from "../canonical-json";
import { validateRigidTransform, type AssemblySpec } from "./assembly-spec";
import { checkDeclaredJointFrames } from "./joint-frame-check";
import { multiplyMatrices, rotationAboutAxis } from "./path-and-motion";
import type { SourcePoseSample } from "./source-pose-observer";
import { automaticSliderCrankKinematics } from "./automatic-slider-crank";
import {
  buildSliderCrankSourcePoseProtocolFromSpec,
  type SliderCrankSourceProtocol,
} from "@/lib/tools/slider-crank-source-pose";

const SHA = /^[a-f0-9]{64}$/;
const identifier = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const scadParameter = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RequestSchema = z.object({
  sourceSha256: z.string().regex(SHA),
  specSha256: z.string().regex(SHA),
  connectionId: z.string().regex(identifier),
  sourceParameter: z.string().regex(scadParameter),
  rotationDeg: z.number().finite().min(1).max(90),
  sampleCount: z.union([z.literal(3), z.literal(5), z.literal(7), z.literal(9)]).optional(),
  /** Separate, explicit confirmation; never treated as frozen requirement acceptance. */
  confirmedBinding: z.literal(true),
}).strict();
const SliderCrankRequestSchema = z.object({
  kind: z.literal("slider-crank"),
  sourceSha256: z.string().regex(SHA),
  specSha256: z.string().regex(SHA),
  sampleCount: z.literal(9).optional(),
  confirmedBinding: z.literal(true),
  retainForSave: z.literal(true).optional(),
}).strict();

export type SourcePoseJobRequest = z.infer<typeof RequestSchema>;
export type SliderCrankSourcePoseJobRequest = z.infer<typeof SliderCrankRequestSchema>;
export type SourcePoseJobBinding = {
  connectionId: string;
  sourceParameter: string;
  movingInstanceId: string;
  groundedInstanceId: string;
  rotationDeg: number;
  sampleCount: 3 | 5 | 7 | 9;
  maximumSampleAngleGapDeg: number;
  axis: { origin: [number, number, number]; direction: [number, number, number] };
  samples: SourcePoseSample[];
  /** Only confirms which parameter the user chose. NOT a proof of CAD semantics. */
  sourceBindingConfirmedByUser: true;
};

export type SliderCrankSourcePoseJobBinding = {
  kind: "slider-crank";
  connectionId: string;
  sourceParameter: string;
  sampleCount: 9;
  anglesDeg: number[];
  motionRange: { min: number; max: number; unit: "deg" };
  roles: { frame: string; crank: string; rod: string; slider: string };
  crankRadiusMm: number;
  rodLengthMm: number;
  protocol: SliderCrankSourceProtocol;
  sourceBindingConfirmedByUser: true;
};

export class InvalidSourcePoseJobRequest extends Error {
  constructor(message: string) { super(message); this.name = "InvalidSourcePoseJobRequest"; }
}
function reject(message: string): never { throw new InvalidSourcePoseJobRequest(message); }

/** All rigid matrices originate on the server from a declared grounded joint. */
export function bindSourcePoseJobRequest(input: {
  raw: unknown;
  spec: AssemblySpec;
  scadSource: string;
}): { request: SourcePoseJobRequest; binding: SourcePoseJobBinding } {
  const parsed = RequestSchema.safeParse(input.raw);
  if (!parsed.success) return reject("Specify current source/spec hashes, a revolute connection, a source parameter and an explicitly confirmed angle.");
  const request = parsed.data;
  const { spec, scadSource } = input;
  if (Buffer.byteLength(scadSource, "utf8") > 256 * 1024) return reject("Source exceeds the bounded pose-inspection limit.");
  if (spec.parts.length > 8 || spec.instances.length > 12 || spec.instances.length < 2 ||
    spec.parts.some(part => part.source !== "generated")) {
    return reject("Source-pose inspection requires 2–12 complete generated instances and no more than 8 parts.");
  }
  if (request.sourceParameter === "agentscad_part" || request.sourceParameter.startsWith("$")) {
    return reject("The part selector or built-in OpenSCAD variables cannot be used as a source motion parameter.");
  }
  const declaredParameter = new RegExp("(?:^|\\n)\\s*" + request.sourceParameter + "\\s*=", "m");
  if (!declaredParameter.test(scadSource)) return reject("The explicitly named source motion parameter is not declared in this CAD source.");
  const joint = spec.connections.find(connection => connection.id === request.connectionId);
  if (!joint || joint.type !== "revolute" || !joint.frameA || !joint.frameB ||
    !joint.range || joint.range.unit !== "deg" ||
    joint.a !== spec.groundedInstanceId || joint.a === joint.b) {
    return reject("A grounded revolute joint with two local frames and a declared degree range is required.");
  }
  const moving = spec.instances.find(instance => instance.id === joint.b);
  const grounded = spec.instances.find(instance => instance.id === joint.a);
  if (!moving || !grounded || joint.range.min > -request.rotationDeg || joint.range.max < request.rotationDeg) {
    return reject("The symmetric sample angles exceed the declared joint range or use unknown instances.");
  }
  if (spec.connections.some(other => other.id !== joint.id &&
    other.type !== "fixed" && (other.a === moving.id || other.b === moving.id))) {
    return reject("The selected moving instance has other articulated joints; single-axis replay would be incomplete.");
  }
  for (const motion of spec.motions.filter(motion => motion.inputConnectionId === joint.id)) {
    if (motion.range.unit !== "deg" || motion.range.min > -request.rotationDeg || motion.range.max < request.rotationDeg) {
      return reject("The requested samples exceed a declared input motion range.");
    }
  }
  const matchingFrames = checkDeclaredJointFrames({
    spec, maxAxisOffsetMm: 0.1, maxAngleDegrees: 0.1,
  }).find(check => check.connectionId === joint.id);
  if (matchingFrames?.status !== "PASS") return reject("The two declared joint axes are not coherent at the starting pose.");

  const m = grounded.transform;
  const p = joint.frameA.origin, d = joint.frameA.direction;
  const origin: [number, number, number] = [
    m[0]*p[0]+m[1]*p[1]+m[2]*p[2]+m[3],
    m[4]*p[0]+m[5]*p[1]+m[6]*p[2]+m[7],
    m[8]*p[0]+m[9]*p[1]+m[10]*p[2]+m[11],
  ];
  const rotated = [
    m[0]*d[0]+m[1]*d[1]+m[2]*d[2],
    m[4]*d[0]+m[5]*d[1]+m[6]*d[2],
    m[8]*d[0]+m[9]*d[1]+m[10]*d[2],
  ];
  const length = Math.hypot(...rotated);
  if (!(length > 0)) return reject("No usable grounded rotation axis.");
  const direction: [number, number, number] = [rotated[0]/length,rotated[1]/length,rotated[2]/length];
  const sampleCount = request.sampleCount ?? 3;
  const sampleAngles = Array.from({length:sampleCount},(_,i)=> {
    const angle = request.rotationDeg * (2*i/(sampleCount-1)-1);
    // Preserve exactly zero in the central sample for numerical evidence.
    return i===(sampleCount-1)/2 ? 0 : angle;
  });
  const samples = sampleAngles.map((angle): SourcePoseSample => ({
    id: sampleCount===3 ? (angle < 0 ? "negative" : angle > 0 ? "positive" : "zero") : "pose" + sampleAngles.indexOf(angle),
    parameters: { [request.sourceParameter]: angle },
    transforms: {
      [moving.id]: multiplyMatrices(rotationAboutAxis(origin, direction, angle * Math.PI / 180), moving.transform),
    },
  }));
  return {
    request,
    binding: {
      connectionId: joint.id, sourceParameter: request.sourceParameter,
      movingInstanceId: moving.id, groundedInstanceId: grounded.id,
      rotationDeg: request.rotationDeg,
      sampleCount,
      maximumSampleAngleGapDeg: 2 * request.rotationDeg/(sampleCount-1),
      axis: { origin, direction }, samples, sourceBindingConfirmedByUser: true,
    },
  };
}

/**
 * Bind the declared slider-crank core and its working-pose attachments. Nine
 * angles and all expected poses are derived server-side from the declared
 * motion range and analytic loop, never supplied by the browser.
 */
export function bindSliderCrankSourcePoseJobRequest(input: {
  raw: unknown;
  spec: AssemblySpec;
  scadSource: string;
}): { request: SliderCrankSourcePoseJobRequest; binding: SliderCrankSourcePoseJobBinding } {
  const parsed = SliderCrankRequestSchema.safeParse(input.raw);
  if (!parsed.success) return reject("Specify current source/spec hashes, slider-crank mode and explicit confirmation.");
  const request = parsed.data;
  const { spec, scadSource } = input;
  if (Buffer.byteLength(scadSource, "utf8") > 256 * 1024) return reject("Source exceeds the bounded pose-inspection limit.");
  if (spec.parts.some(part => part.source !== "generated")) {
    return reject("Slider-crank source-pose inspection requires generated geometry for every declared part.");
  }
  const kinematics = automaticSliderCrankKinematics(spec, true);
  if (!kinematics) return reject("The declared assembly is not a grounded slider-crank with a four-instance core and explicitly bound attachments.");
  const motion = spec.motions.find(item => item.inputConnectionId === kinematics.crankAxisConnectionId);
  if (!motion?.sourceInput || motion.range.unit !== "deg" || motion.range.max <= motion.range.min) {
    return reject("The slider-crank input needs a finite degree range and a source-parameter binding.");
  }
  const motionRange = { min: motion.range.min, max: motion.range.max, unit: "deg" as const };
  const parameter = motion.sourceInput.parameter;
  if (!scadParameter.test(parameter) || parameter === "agentscad_part" || parameter === "agentscad_pose" || parameter.startsWith("$")) {
    return reject("The declared slider-crank source parameter is not safe.");
  }
  if (!new RegExp("(?:^|\\n)\\s*" + parameter + "\\s*=", "m").test(scadSource)
      || !/(?:^|\n)\s*agentscad_pose\s*=/.test(scadSource)) {
    return reject("The declared slider-crank source parameter or pose selector is missing from the CAD source.");
  }
  const span = motion.range.max - motion.range.min;
  const stableAngle = (value: number) => Number(value.toFixed(12));
  const anglesDeg = Array.from({ length: 9 }, (_, index) => stableAngle(motion.range.min + span * index / 9));
  const derived = buildSliderCrankSourcePoseProtocolFromSpec({ spec, anglesDeg, budgetMs: spec.instances.length > 4 ? 170000 : 120000 });
  if (derived.status !== "READY") return reject(derived.reason);
  return {
    request,
    binding: {
      kind: "slider-crank",
      connectionId: derived.connectionId,
      sourceParameter: parameter,
      sampleCount: 9,
      anglesDeg,
      motionRange,
      roles: derived.roles,
      crankRadiusMm: derived.crankRadiusMm,
      rodLengthMm: derived.rodLengthMm,
      protocol: derived.protocol,
      sourceBindingConfirmedByUser: true,
    },
  };
}

/**
 * Bounded, digest-bound storage shape for one server-measured nine-pose
 * slider-crank result. It is written by the server only; the browser may name
 * a stored identifier but never submits report bytes, poses or transforms.
 */
export const MAX_SLIDER_CRANK_EVIDENCE_BYTES = 256 * 1024;
export const MAX_SLIDER_CRANK_REPLAY_BYTES = 16 * 1024 * 1024;
export const SLIDER_CRANK_PENDING_FIELD = "__assembly_slider_crank_pending";
export const SLIDER_CRANK_PENDING_REPLAY_FIELD = "__assembly_slider_crank_pending_replay";
export const SLIDER_CRANK_EVIDENCE_FIELD = "__assembly_slider_crank_evidence";
export const SLIDER_CRANK_EVIDENCE_REPLAY_FIELD = "__assembly_slider_crank_evidence_replay";
export const SLIDER_CRANK_EVIDENCE_ID = /^slider-crank-evidence:[a-f0-9-]{36}$/;
export const SLIDER_CRANK_PENDING_ID = /^slider-crank-pending:[a-f0-9-]{36}$/;
const STATUS = z.enum(["PASS", "FAIL", "NOT_RUN", "ERROR"]);

const SliderCrankPoseRecord = z.object({
  id: z.string().regex(/^angle-[0-8]$/),
  angleDeg: z.number().finite(),
  status: STATUS,
  reason: z.string(),
  transforms: z.record(z.string().regex(identifier), z.array(z.number().finite()).length(16)),
}).strict();

const SliderCrankEvidenceSchema = z.object({
  schemaVersion: z.literal(1),
  mode: z.literal("slider-crank"),
  checkedAt: z.string().datetime(),
  sourceSha256: z.string().regex(SHA),
  specSha256: z.string().regex(SHA),
  contractSha256: z.string().regex(SHA),
  requirementFingerprint: z.string().regex(SHA),
  confirmedRequirementCurrent: z.boolean(),
  checkerVersion: z.string().min(1).max(128),
  rendererBackend: z.enum(["native", "wasm"]),
  bindingSha256: z.string().regex(SHA),
  declarationSha256: z.string().regex(SHA),
  method: z.string().min(1).max(128),
  protocolSha256: z.string().regex(SHA),
  binding: z.object({
    connectionId: z.string().regex(identifier),
    sourceParameter: z.string().regex(scadParameter),
    sampleCount: z.literal(9),
    anglesDeg: z.array(z.number().finite()).length(9),
    motionRange: z.object({
      min: z.number().finite(), max: z.number().finite(), unit: z.literal("deg"),
    }).strict(),
    roles: z.object({
      frame: z.string().regex(identifier), crank: z.string().regex(identifier),
      rod: z.string().regex(identifier), slider: z.string().regex(identifier),
    }).strict(),
    crankRadiusMm: z.number().finite().positive(),
    rodLengthMm: z.number().finite().positive(),
    poses: z.array(SliderCrankPoseRecord).length(9),
    userConfirmed: z.literal(true),
    independentParameterSemanticsVerified: z.literal(false),
  }).strict(),
  report: z.object({
    sourceSha256: z.string().regex(SHA),
    status: STATUS,
    protocolSha256: z.string().regex(SHA),
    method: z.string().min(1).max(128),
    results: z.array(z.object({
      id: z.string().min(1).max(64), status: STATUS, reason: z.string(),
    }).strict()).min(1).max(10),
  }).strict(),
  replayArchive: z.object({
    sha256: z.string().regex(SHA),
    byteLength: z.number().int().positive().max(MAX_SLIDER_CRANK_REPLAY_BYTES),
  }).strict().nullable(),
  productMotionApproval: z.literal("NOT_RUN"),
  physicalFunctionApproval: z.literal("NOT_RUN"),
  limitations: z.string().min(1),
}).strict();

export type SliderCrankEvidenceData = z.infer<typeof SliderCrankEvidenceSchema>;
export type SliderCrankEvidence = SliderCrankEvidenceData & { evidenceSha256: string };

/** The exact binding digest the run response publishes; recomputed on every read. */
export function sliderCrankBindingSha256(input: {
  sourceSha256: string;
  specSha256: string;
  contractSha256: string;
  checkerVersion: string;
  rendererBackend: "native" | "wasm";
  connectionId: string;
  sourceParameter: string;
  sampleCount: number;
  anglesDeg: number[];
  roles: { frame: string; crank: string; rod: string; slider: string };
  crankRadiusMm: number;
  rodLengthMm: number;
  method: string;
  protocolSha256: string;
  replayArchiveSha256: string | null;
}) {
  return sha256Hex(canonicalJson({ mode: "slider-crank", ...input }));
}

/** Hash of everything the server derived from the current declaration. */
export function sliderCrankDeclarationSha256(binding: SliderCrankSourcePoseJobBinding) {
  return sha256Hex(canonicalJson({
    mode: "slider-crank",
    connectionId: binding.connectionId,
    sourceParameter: binding.sourceParameter,
    sampleCount: binding.sampleCount,
    anglesDeg: binding.anglesDeg,
    motionRange: binding.motionRange,
    roles: binding.roles,
    crankRadiusMm: binding.crankRadiusMm,
    rodLengthMm: binding.rodLengthMm,
    protocol: binding.protocol,
  }));
}

/** Integrity is a corruption check, not an origin signature. */
export function parseSliderCrankEvidence(input: unknown): SliderCrankEvidence | null {
  const checked = SliderCrankEvidenceSchema.extend({ evidenceSha256: z.string().regex(SHA) }).safeParse(input);
  if (!checked.success) return null;
  const { evidenceSha256, ...data } = checked.data;
  if (Buffer.byteLength(JSON.stringify(checked.data)) > MAX_SLIDER_CRANK_EVIDENCE_BYTES) return null;
  if (sha256Hex(canonicalJson(data)) !== evidenceSha256) return null;
  const { binding, report } = data;
  if (sliderCrankBindingSha256({
    sourceSha256: data.sourceSha256,
    specSha256: data.specSha256,
    contractSha256: data.contractSha256,
    checkerVersion: data.checkerVersion,
    rendererBackend: data.rendererBackend,
    connectionId: binding.connectionId,
    sourceParameter: binding.sourceParameter,
    sampleCount: binding.sampleCount,
    anglesDeg: binding.anglesDeg,
    roles: binding.roles,
    crankRadiusMm: binding.crankRadiusMm,
    rodLengthMm: binding.rodLengthMm,
    method: data.method,
    protocolSha256: data.protocolSha256,
    replayArchiveSha256: data.replayArchive?.sha256 ?? null,
  }) !== data.bindingSha256) return null;
  if (report.sourceSha256 !== data.sourceSha256 || report.protocolSha256 !== data.protocolSha256 ||
      report.method !== data.method) return null;
  if (new Set(binding.anglesDeg).size !== binding.anglesDeg.length) return null;
  const keys = Object.keys(binding.poses[0].transforms);
  if (keys.length < 4 || keys.length > 8 || new Set(keys).size !== keys.length) return null;
  if (Object.values(binding.roles).some(role => !keys.includes(role))) return null;
  const measured = new Map(report.results.map(result => [result.id, result.status]));
  for (const [index, pose] of binding.poses.entries()) {
    const poseKeys = Object.keys(pose.transforms);
    if (pose.id !== `angle-${index}` || pose.angleDeg !== binding.anglesDeg[index] ||
        poseKeys.length !== keys.length || keys.some(key => !Object.hasOwn(pose.transforms, key)) ||
        poseKeys.some(key => !validateRigidTransform(pose.transforms[key]).success) ||
        pose.status !== (measured.get(pose.id) ?? "NOT_RUN")) return null;
  }
  for (const [index, result] of report.results.entries()) {
    if (result.id === "execution") {
      if (index !== report.results.length - 1 || result.status === "PASS") return null;
    } else if (!binding.poses.some(pose => pose.id === result.id)) return null;
  }
  if (report.status === "PASS" && binding.poses.some(pose => pose.status !== "PASS")) return null;
  return checked.data;
}

export type SliderCrankEvidenceContext = {
  sourceSha256: string | null;
  specSha256: string | null;
  contractSha256: string;
  requirementFingerprint: string;
  checkerVersion: string;
  rendererBackend: "native" | "wasm";
  declarationSha256: string | null;
  isDelivered: boolean;
};

/** Current-vs-historical standing. Nothing here promotes motion or function. */
export function sliderCrankEvidenceStanding(evidence: SliderCrankEvidence, context: SliderCrankEvidenceContext) {
  const reasons = [
    !context.isDelivered && "Job is not currently delivered",
    evidence.sourceSha256 !== context.sourceSha256 && "Source geometry changed",
    evidence.specSha256 !== context.specSha256 && "Assembly specification changed",
    evidence.contractSha256 !== context.contractSha256 && "Requirement contract changed",
    evidence.requirementFingerprint !== context.requirementFingerprint && "Requirement confirmation changed",
    evidence.checkerVersion !== context.checkerVersion && "Slider-crank checker changed",
    evidence.rendererBackend !== context.rendererBackend && "OpenSCAD renderer changed",
    evidence.declarationSha256 !== context.declarationSha256 && "Slider-crank declaration changed",
  ].filter((reason): reason is string => typeof reason === "string");
  return { bindingCurrent: reasons.length === 0, reasons };
}
