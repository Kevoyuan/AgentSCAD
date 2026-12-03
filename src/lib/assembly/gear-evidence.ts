import { z } from "zod";
import { canonicalJson, sha256Hex } from "../canonical-json";
import { readBinaryStl } from "../geometry/stl-mesh";
import type { AssemblySpec } from "./assembly-spec";
import type { RenderedAssemblyPart } from "../tools/assembly-part-renderer";

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
export const MAX_GEAR_RECORD_BYTES = 256 * 1024;
export const MAX_GEAR_MESH_BYTES = 8 * 1024 * 1024;
export const MAX_GEAR_MESHES = 31;
export const GEAR_MESH_PATH = /^gear-evidence\/(?:reference|pose-[0-4])\/[A-Za-z][A-Za-z0-9_-]{0,63}\.stl$/;
export type GearMeshObserver = (inputDeg: number | null, mesh: RenderedAssemblyPart) => void;

const Mesh = z.object({
  inputDeg: z.number().finite().nullable(),
  instanceId: id,
  stlSha256: sha,
  triangleCount: z.number().int().positive(),
  byteLength: z.number().int().min(134).max(64 * 1024 * 1024),
}).strict();
export type GearMesh = z.infer<typeof Mesh>;
const ProfileHash = z.object({ artifactSha256: sha });
const PairSample = z.object({ pinion: ProfileHash, wheel: ProfileHash });
const PlanetarySample = z.object({
  sun: ProfileHash, carrierMarker: ProfileHash,
  ringSurface: z.object({ localSha256: sha, posedSha256: sha }),
  planets: z.array(ProfileHash.extend({ instanceId: id })).min(1).max(3),
});

const RecordData = z.object({
  schemaVersion: z.literal(1),
  mode: z.enum(["external-gear-pair", "fixed-ring-planetary"]),
  checkedAt: z.string().datetime(),
  sourceSha256: sha,
  specSha256: sha,
  contractSha256: sha,
  requirementFingerprint: sha,
  confirmedRequirementCurrent: z.boolean(),
  checkerVersion: z.string().regex(/^(external-gear-pair|fixed-ring-planetary)\/v[1-9][0-9]*$/).max(64),
  rendererBackend: z.enum(["native", "wasm"]),
  bindingSha256: sha,
  binding: z.object({
    sourceParameter: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
    anglesDeg: z.array(z.number().finite()).length(5),
    parts: z.array(z.object({ partId: id, selector: id }).passthrough()).min(2).max(6),
  }).passthrough(),
  report: z.object({
    status: z.enum(["PASS", "FAIL", "NOT_RUN"]),
    reason: z.string(),
    coverage: z.string(),
    samples: z.array(z.object({ inputDeg: z.number().finite() }).passthrough()).length(5),
  }).passthrough(),
  meshes: z.array(Mesh).min(10).max(MAX_GEAR_MESHES),
  meshRetention: z.enum(["COMPLETE", "OMITTED_LIMIT"]),
}).strict();

export type GearEvidenceData = z.infer<typeof RecordData>;
export type GearEvidence = GearEvidenceData & { evidenceSha256: string };

export function gearMeshPath(binding: GearEvidenceData["binding"], mesh: Pick<GearMesh, "inputDeg" | "instanceId">) {
  const folder = mesh.inputDeg === null ? "reference" : "pose-" + binding.anglesDeg.indexOf(mesh.inputDeg);
  return `gear-evidence/${folder}/${mesh.instanceId}.stl`;
}

export function parseGearEvidence(input: unknown): GearEvidence | null {
  const checked = RecordData.extend({ evidenceSha256: sha }).safeParse(input);
  if (!checked.success) return null;
  const { evidenceSha256, ...data } = checked.data;
  const { sourceSha256, specSha256, contractSha256, binding, checkerVersion, rendererBackend } = data;
  if (!checkerVersion.startsWith(data.mode + "/") ||
      sha256Hex(canonicalJson({ sourceSha256, specSha256, contractSha256, binding, checkerVersion, rendererBackend })) !== data.bindingSha256 ||
      sha256Hex(canonicalJson(data)) !== evidenceSha256 ||
      Buffer.byteLength(JSON.stringify(checked.data)) > MAX_GEAR_RECORD_BYTES) return null;
  const angles = binding.anglesDeg;
  const parts = binding.parts.map(part => part.partId);
  const planetary = data.mode === "fixed-ring-planetary";
  if ((planetary ? parts.length < 4 : parts.length !== 2) ||
      new Set(parts).size !== parts.length || new Set(binding.parts.map(part => part.selector)).size !== parts.length ||
      angles[2] !== 0 || angles.some((angle, index) => index > 0 && angle <= angles[index - 1]) ||
      data.report.samples.some((sample, index) => sample.inputDeg !== angles[index])) return null;

  const expected = new Set(angles.flatMap(inputDeg => parts.map(instanceId => gearMeshPath(binding, { inputDeg, instanceId }))));
  if (planetary) expected.add(`gear-evidence/reference/${parts[0]}.stl`);
  let totalBytes = 0;
  const hashes = new Map<string, string>();
  for (const mesh of data.meshes) {
    const path = gearMeshPath(binding, mesh);
    if (!expected.delete(path) || mesh.byteLength !== 84 + 50 * mesh.triangleCount) return null;
    hashes.set(path, mesh.stlSha256);
    totalBytes += mesh.byteLength;
  }
  if (expected.size || (data.meshRetention === "COMPLETE") !== (totalBytes <= MAX_GEAR_MESH_BYTES)) return null;
  for (const sample of data.report.samples) {
    const hash = (instanceId: string) => hashes.get(gearMeshPath(binding, { inputDeg: sample.inputDeg, instanceId }));
    if (planetary) {
      const parsed = PlanetarySample.safeParse(sample);
      if (!parsed.success) return null;
      const { sun, carrierMarker, ringSurface, planets } = parsed.data;
      if (ringSurface.localSha256 !== hashes.get(`gear-evidence/reference/${parts[0]}.stl`) ||
          ringSurface.posedSha256 !== hash(parts[0]) || sun.artifactSha256 !== hash(parts[1]) ||
          carrierMarker.artifactSha256 !== hash(parts[2]) || planets.length !== parts.length - 3 ||
          planets.some((planet, index) => planet.instanceId !== parts[index + 3] ||
            planet.artifactSha256 !== hash(planet.instanceId))) return null;
    } else {
      const parsed = PairSample.safeParse(sample);
      if (!parsed.success || parsed.data.pinion.artifactSha256 !== hash(parts[0]) ||
          parsed.data.wheel.artifactSha256 !== hash(parts[1])) return null;
    }
  }
  return checked.data;
}

export function matchesGearDeclaration(evidence: GearEvidence, spec: AssemblySpec) {
  const motion = spec.motions[0];
  const source = motion?.sourceInput;
  if (spec.motions.length !== 1 || source?.parameter !== evidence.binding.sourceParameter ||
      motion.inputConnectionId !== evidence.binding.connectionId || motion.range.unit !== "deg" ||
      evidence.binding.anglesDeg.some(angle => angle < motion.range.min || angle > motion.range.max) ||
      spec.instances.length !== evidence.binding.parts.length ||
      spec.parts.some(part => part.source !== "generated")) return false;
  if (evidence.mode === "fixed-ring-planetary") {
    const ring = spec.instances.find(instance => instance.id === spec.groundedInstanceId);
    if (ring?.id !== evidence.binding.parts[0].partId ||
        spec.parts.find(part => part.id === ring.partId)?.selector !== evidence.binding.ringLocalSelector) return false;
  }
  return evidence.binding.parts.every(part =>
    spec.instances.some(instance => instance.id === part.partId) && source.poseSelectors[part.partId] === part.selector);
}

export function matchesGearMesh(mesh: GearMesh, bytes: Uint8Array) {
  if (bytes.length !== mesh.byteLength || sha256Hex(Buffer.from(bytes)) !== mesh.stlSha256) return false;
  try { return readBinaryStl(Buffer.from(bytes)).triangleCount === mesh.triangleCount; }
  catch { return false; }
}
