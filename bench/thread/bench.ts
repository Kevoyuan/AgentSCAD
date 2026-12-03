/**
 * Threaded-fastener bench: square-profile helical geometry and measured lead.
 * The tasks score sampled geometry, engagement/advance, a bench-side coaxiality
 * estimate, and withdrawal when the task declares an exit contract.
 */
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { RenderedAssemblyPart } from "../../src/lib/tools/assembly-part-renderer";
import { usesOpenScadWasm } from "../../src/lib/tools/openscad-backend";
import openScadPolicy from "../../config/openscad-wasm-runtime.json";
import { meshBounds, readBinaryStl, type TriangleMesh } from "../../src/lib/geometry/stl-mesh";
import { crossSectionCenter } from "../geometry";
import { sampleThreadedFastener } from "../../src/lib/tools/thread-measurement";
import { evaluateRequirement, type Observation, type Result } from "../../scripts/eval/assembly-evidence";
import { scoreEvidence } from "../layers";
import { aggregateStatus, expectedOutcome, type BenchRequirement, type EvidenceStatus, type ExpectedOutcome, type Submission } from "../assembly/bench";

export interface ThreadTask {
  schemaVersion: 1; id: string; prompt: string;
  selectors: { bolt: string; nut: string };
  geometry: Parameters<typeof sampleThreadedFastener>[0]["geometry"];
  motion: Parameters<typeof sampleThreadedFastener>[0]["motion"];
  turns: number[]; poseParameters?: Record<string, number | string | boolean>;
  exit?: Parameters<typeof sampleThreadedFastener>[0]["exit"];
  coaxiality?: { toleranceMm: number };
  requirements: BenchRequirement[]; notes?: string[];
}
export interface ThreadMeasurements {
  parts: number;
  exit: string | null;
  external: { status: string | null; pitchMm: number | null; hand: string | null; majorDiameterMm: number | null; minorDiameterMm: number | null };
  internal: { status: string | null; pitchMm: number | null; hand: string | null; majorDiameterMm: number | null; minorDiameterMm: number | null };
  engagement: string | null; motion: string | null;
  leadPerTurnMm: number | null; advanceResidualMm: number | null; turnsCovered: number | null;
  coaxiality: { status: string; reason: string; boltOffsetMm: number | null; nutOffsetMm: number | null; toleranceMm: number;
    bands?: { bolt: ThreadOffsetBand[]; nut: ThreadOffsetBand[] } } | null;
}
type ThreadOffsetBand = { startMm: number; endMm: number; offsetMm: number | null };
export interface ThreadReport {
  schemaVersion: "thread-bench.case.v1"; taskId: string; submission: string; expected: ExpectedOutcome;
  sourcePath: string; sourceSha256: string; status: EvidenceStatus; gatePassed: boolean; results: Result[];
  layers: { coverage: { passed: number; observed: number; ratio: number | null; unobserved: string[] }; byLayer: Array<{ layer: string; status: string | null; blockers: string[] }> };
  measurements: ThreadMeasurements; provenance: { createdAt: string; backend: string; openscad: string; runtime: string; platform: string }; unknowns: string[];
}
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
function fail(message: string): never { throw new Error(message); }
function finite(value: unknown, field: string): number { if (typeof value !== "number" || !Number.isFinite(value)) fail(`${field} must be finite`); return value; }
export function validateThreadTask(value: unknown): ThreadTask {
  if (!value || typeof value !== "object") fail("task must be an object");
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== 1) fail("schemaVersion must be 1");
  if (typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(raw.id)) fail("id is invalid");
  if (typeof raw.prompt !== "string" || raw.prompt.trim().length < 8) fail("prompt must be non-trivial");
  if (!raw.selectors || typeof raw.selectors !== "object" || Object.keys(raw.selectors as object).sort().join(",") !== "bolt,nut") fail("selectors must name bolt and nut");
  const s = raw.selectors as Record<string, unknown>;
  const bolt = String(s.bolt), nut = String(s.nut);
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(bolt) || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(nut) || bolt === nut) fail("bolt and nut selectors must be distinct");
  if (!raw.geometry || typeof raw.geometry !== "object" || !raw.motion || typeof raw.motion !== "object") fail("geometry and motion are required");
  if (!Array.isArray(raw.turns) || raw.turns.length < 3 || raw.turns.length > 64) fail("turns must have 3 to 64 entries");
  const turns = raw.turns.map((entry) => finite(entry, "turns[]"));
  if (new Set(turns).size !== turns.length) fail("turns must be unique");
  let coaxiality: { toleranceMm: number } | undefined;
  if (raw.coaxiality !== undefined) {
    if (!raw.coaxiality || typeof raw.coaxiality !== "object") fail("coaxiality must be an object");
    const toleranceMm = finite((raw.coaxiality as Record<string, unknown>).toleranceMm, "coaxiality.toleranceMm");
    if (!(toleranceMm > 0)) fail("coaxiality.toleranceMm must be positive");
    coaxiality = { toleranceMm };
  }
  if (!Array.isArray(raw.requirements) || raw.requirements.length === 0) fail("requirements must be non-empty");
  const requirements: BenchRequirement[] = raw.requirements.map((entry, index) => {
    if (!entry || typeof entry !== "object") fail(`requirements[${index}] must be an object`);
    const r = entry as Record<string, unknown>;
    if (typeof r.id !== "string" || !["distinct-exported-parts", "measured-joint-frames", "rigid-motion", "disassembly-path", "thread-coaxiality"].includes(r.id)) fail(`requirements[${index}] has no thread observer`);
    if (!["parts", "assembly", "motion", "physical"].includes(String(r.layer)) || typeof r.required !== "boolean" || typeof r.applicable !== "boolean") fail(`requirements[${index}] flags are invalid`);
    const e = r.expected as Record<string, unknown> | undefined;
    if (!e || e.kind !== "equals" || !["string", "boolean", "number"].includes(typeof e.value)) fail(`requirements[${index}].expected is invalid`);
    return { id: r.id, layer: r.layer as BenchRequirement["layer"], required: r.required, applicable: r.applicable, expected: { kind: "equals", value: e.value as string | boolean | number } };
  });
  if (requirements.some((r) => r.id === "thread-coaxiality") && !coaxiality) fail("a thread-coaxiality requirement needs a coaxiality contract");
  const distinct = requirements.find((r) => r.id === "distinct-exported-parts");
  if (!distinct || distinct.expected.kind !== "equals" || distinct.expected.value !== 2) fail("distinct-exported-parts must equal 2");
  return { schemaVersion: 1, id: raw.id, prompt: raw.prompt, selectors: { bolt, nut }, geometry: raw.geometry as ThreadTask["geometry"], motion: raw.motion as ThreadTask["motion"], turns, ...(raw.poseParameters && typeof raw.poseParameters === "object" ? { poseParameters: raw.poseParameters as Record<string, number | string | boolean> } : {}), ...(raw.exit && typeof raw.exit === "object" ? { exit: raw.exit as ThreadTask["exit"] } : {}), ...(coaxiality ? { coaxiality } : {}), requirements, ...(Array.isArray(raw.notes) ? { notes: raw.notes.filter((note): note is string => typeof note === "string") } : {}) };
}
export function threadTasksDirectory(): string { return path.join(import.meta.dir, "tasks"); }
export function threadSubmissionsDirectory(): string { return path.join(import.meta.dir, "submissions"); }
export async function loadThreadTasks(root = threadTasksDirectory()): Promise<ThreadTask[]> {
  const names = (await readdir(root)).filter((name) => name.endsWith(".json")).sort(); const tasks: ThreadTask[] = [];
  for (const name of names) { const raw = JSON.parse(await readFile(path.join(root, name), "utf8")); try { tasks.push(validateThreadTask(raw)); } catch (error) { fail(`${name}: ${error instanceof Error ? error.message : String(error)}`); } }
  if (tasks.length === 0) fail(`no thread tasks under ${root}`);
  return tasks;
}
export async function loadThreadSubmissions(taskId: string, root = threadSubmissionsDirectory()): Promise<Submission[]> {
  const directory = path.join(root, taskId); let names: string[];
  try { names = (await readdir(directory)).filter((name) => name.endsWith(".scad")).sort(); } catch { return []; }
  return Promise.all(names.map(async (name) => { const sourcePath = path.join(directory, name); return { taskId, id: name.replace(/\.scad$/, ""), sourcePath, source: await readFile(sourcePath, "utf8") }; }));
}
let cachedOpenscadVersion: string | null = null;
function openscadVersion(): string {
  if (usesOpenScadWasm()) return `${openScadPolicy.version}-wasm`;
  if (cachedOpenscadVersion !== null) return cachedOpenscadVersion;
  try {
    const result = Bun.spawnSync([process.env.OPENSCAD_BIN || "openscad", "--version"], { stdout: "pipe", stderr: "pipe" });
    const version = result.success ? result.stdout.toString().trim() || result.stderr.toString().trim() : "";
    cachedOpenscadVersion = version || "unavailable";
  } catch {
    cachedOpenscadVersion = "unavailable";
  }
  return cachedOpenscadVersion;
}
function statusOf(value: unknown): string | null { return value && typeof value === "object" && typeof (value as { status?: unknown }).status === "string" ? (value as { status: string }).status : null; }
function numeric(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) ? value : null; }

function sampleThreadOffsetBands(mesh: TriangleMesh, start: number, end: number, pitch: number, radialLimit: number,
  body: { x: number; y: number } | null): ThreadOffsetBand[] {
  const width = 2 * pitch;
  if (!body || end - start < width) return [];
  const farStart = end - width;
  // The bands may overlap, but their centres must be separated by a full pitch.
  const starts = farStart - start >= pitch ? [start, farStart] : [start];
  return starts.map(startMm => {
    const endMm = startMm + width;
    const centre = crossSectionCenter(mesh, (x, y, z) => z >= startMm && z <= endMm && Math.hypot(x, y) <= radialLimit);
    const offsetMm = centre ? Math.hypot(centre.x - body.x, centre.y - body.y) : NaN;
    return { startMm, endMm, offsetMm: Number.isFinite(offsetMm) ? offsetMm : null };
  });
}

/** Multi-band lateral-offset estimates against the selected body reference. */
export function measureThreadCoaxiality(task: ThreadTask, rendered: RenderedAssemblyPart[], helicesMeasured: boolean): ThreadMeasurements["coaxiality"] {
  if (!task.coaxiality) return null;
  const boltRendered = rendered.find((part) => part.partId === "bolt");
  const nutRendered = rendered.find((part) => part.partId === "nut");
  if (!boltRendered || !nutRendered) return { status: "NOT_RUN", reason: "A thread part selector rendered no mesh.", boltOffsetMm: null, nutOffsetMm: null, toleranceMm: task.coaxiality.toleranceMm };
  if (!helicesMeasured) return { status: "NOT_RUN", reason: "Both thread helices must be observed before estimating their offsets.", boltOffsetMm: null, nutOffsetMm: null, toleranceMm: task.coaxiality.toleranceMm };
  const bolt = readBinaryStl(boltRendered.stl);
  const nut = readBinaryStl(nutRendered.stl);
  const { external, internal } = task.geometry;
  const boltBody = crossSectionCenter(bolt, (_x, _y, z) => z <= external.threadRangeMm.min - 0.5);
  const nutBounds = meshBounds(nut);
  const nutBody = crossSectionCenter(nut, (x, y) => Math.hypot(x, y) > internal.majorDiameterMm.max / 2 + 2);
  const bands = {
    bolt: sampleThreadOffsetBands(bolt, external.threadRangeMm.min + 0.5, external.threadRangeMm.max - 0.5,
      external.pitchMm, external.majorDiameterMm.max / 2 + 0.6, boltBody),
    nut: sampleThreadOffsetBands(nut, nutBounds.min[2] + 0.3, nutBounds.max[2] - 0.3,
      internal.pitchMm, internal.majorDiameterMm.max / 2 + 0.6, nutBody),
  };
  const offsets = (entries: ThreadOffsetBand[]) => entries.flatMap(band => band.offsetMm === null ? [] : [band.offsetMm]);
  const boltOffsets = offsets(bands.bolt);
  const nutOffsets = offsets(bands.nut);
  const boltOffsetMm = boltOffsets.length ? Math.max(...boltOffsets) : null;
  const nutOffsetMm = nutOffsets.length ? Math.max(...nutOffsets) : null;
  const toleranceMm = task.coaxiality.toleranceMm;
  const status = [...boltOffsets, ...nutOffsets].some(offset => offset > toleranceMm) ? "FAIL"
    : boltOffsets.length === 2 && nutOffsets.length === 2 ? "PASS" : "NOT_RUN";
  const reason = status === "FAIL" ? `A sampled thread band exceeds the ${toleranceMm} mm lateral-offset limit.`
    : status === "PASS" ? `Both sampled bands on each part are within ${toleranceMm} mm of the body reference.`
    : "Two separated two-pitch bands could not be measured on each part.";
  return { status, reason, boltOffsetMm, nutOffsetMm, toleranceMm, bands };
}

export function observeThreadCoaxiality(coaxiality: ThreadMeasurements["coaxiality"], artifactSha256: string, toolVersion: string): Observation {
  const id = "thread-coaxiality";
  if (!coaxiality) return { id, status: "NOT_RUN", reason: "No coaxiality contract declared." };
  const evidence = {
    id, artifactSha256, toolVersion,
    method: "Lateral bounding-box centres of separated two-pitch bands against the bolt-head or nut-body reference at pose 0.",
    reason: coaxiality.reason,
  };
  if (coaxiality.status !== "PASS" && coaxiality.status !== "FAIL") {
    return { ...evidence, status: coaxiality.status === "ERROR" ? "ERROR" : "NOT_RUN", coverage: "Bolt and nut thread bodies." };
  }
  return { ...evidence, status: "MEASURED", value: coaxiality.status === "PASS",
    coverage: `Maximum sampled offset: bolt ${coaxiality.boltOffsetMm?.toFixed(3) ?? "?"} mm, nut ${coaxiality.nutOffsetMm?.toFixed(3) ?? "?"} mm; limit ${coaxiality.toleranceMm} mm.` };
}

export async function scoreThreadSubmission(task: ThreadTask, submission: Submission): Promise<ThreadReport> {
  const sourceSha256 = sha256(submission.source);
  const provenance = { createdAt: new Date().toISOString(), backend: usesOpenScadWasm() ? "wasm" : "native", openscad: openscadVersion(), runtime: `bun ${Bun.version}`, platform: process.platform };
  const unknowns = ["A PASS covers the commanded turns and the listed square-profile geometry contract; it is not ISO metric metrology, torque, preload, strength, wear, self-locking or physical manufacture.", "The tool's overall status may remain NOT_RUN for exit layers outside this task; geometry, engagement/advance and the bench-side coaxiality measurement are scored here.", "The separated bands estimate lateral offsets relative to the body reference. They do not establish a calibrated axis, continuous alignment, a machining tolerance, thread-flank geometry or physical fit."];
  const empty: ThreadMeasurements = { parts: 0, exit: null, external: { status: null, pitchMm: null, hand: null, majorDiameterMm: null, minorDiameterMm: null }, internal: { status: null, pitchMm: null, hand: null, majorDiameterMm: null, minorDiameterMm: null }, engagement: null, motion: null, leadPerTurnMm: null, advanceResidualMm: null, turnsCovered: null, coaxiality: null };
  const baseReport = (status: EvidenceStatus, results: Result[], measurements: ThreadMeasurements): ThreadReport => {
    const scored = scoreEvidence(results.map((r) => ({ id: r.id, status: r.status })));
    return { schemaVersion: "thread-bench.case.v1", taskId: task.id, submission: submission.id, expected: expectedOutcome(submission.id), sourcePath: path.relative(process.cwd(), submission.sourcePath), sourceSha256, status, gatePassed: status === "PASS", results, layers: { coverage: scored.coverage, byLayer: scored.layers.map((l) => ({ layer: l.layer, status: l.status, blockers: l.blockers })) }, measurements, provenance, unknowns };
  };
  const blocked = (reason: string): ThreadReport => {
    const results: Result[] = task.requirements.map((r) => ({ id: r.id, layer: r.layer, required: r.required, status: r.applicable ? "ERROR" : "SKIP", reason, observation: { id: r.id, status: "ERROR", reason } }));
    return baseReport(aggregateStatus(results), results, empty);
  };
  let sample: Awaited<ReturnType<typeof sampleThreadedFastener>>;
  const parts: RenderedAssemblyPart[] = [];
  try {
    sample = await sampleThreadedFastener({
      scadSource: submission.source, selectors: task.selectors, geometry: task.geometry, motion: task.motion, turns: task.turns,
      parameters: { agentscad_pose: false },
      poseParameters: task.poseParameters,
      exit: task.exit,
      async onArtifacts(label, rendered) {
        if (label === "static") parts.push(...rendered);
      },
    });
  }
  catch (error) { return blocked(`Thread sample failed: ${error instanceof Error ? error.message : String(error)}`); }
  const coaxiality = measureThreadCoaxiality(task, parts, sample.external.pitchMm !== null && sample.internal.pitchMm !== null);
  const measurements: ThreadMeasurements = {
    parts: parts.length, exit: statusOf(sample.exit), coaxiality,
    external: { status: statusOf(sample.external), pitchMm: numeric(sample.external.pitchMm), hand: sample.external.hand ?? null, majorDiameterMm: numeric(sample.external.majorDiameterMm), minorDiameterMm: numeric(sample.external.minorDiameterMm) },
    internal: { status: statusOf(sample.internal), pitchMm: numeric(sample.internal.pitchMm), hand: sample.internal.hand ?? null, majorDiameterMm: numeric(sample.internal.majorDiameterMm), minorDiameterMm: numeric(sample.internal.minorDiameterMm) },
    engagement: statusOf(sample.engagement), motion: statusOf(sample.motion),
    leadPerTurnMm: numeric(sample.motion.leadPerTurnMm), advanceResidualMm: numeric(sample.motion.advanceResidualMm), turnsCovered: numeric(sample.motion.turnsCovered),
  };
  const artifactSha256 = sha256(parts.map((part) => part.sha256).join(":"));
  const toolVersion = `thread-bench/3 openscad:${openscadVersion()}`;
  const distinct = new Set(parts.map((part) => part.sha256)).size;
  const distinctObservation: Observation = { id: "distinct-exported-parts", status: "MEASURED", value: distinct, artifactSha256, method: "Part hashes from the bolt and nut selectors.", toolVersion, coverage: `${parts.length} part(s).`, ...(distinct === 2 ? {} : { reason: `Only ${distinct} distinct parts.` }) };
  const frameValues = [statusOf(sample.external), statusOf(sample.internal)];
  const frameMeasured = frameValues.every((status) => status === "PASS" || status === "FAIL");
  const framePass = frameValues.every((status) => status === "PASS");
  const frameObservation: Observation = { id: "measured-joint-frames", status: !frameMeasured ? "NOT_RUN" : "MEASURED", ...(frameMeasured ? { value: framePass } : {}), artifactSha256, method: "Measured external/internal helical pitch, hand and major/minor diameters.", toolVersion, coverage: "Bolt and nut thread geometry.", ...(framePass ? {} : { reason: [sample.external.reason, sample.internal.reason].filter(Boolean).join(" | ") || "Thread geometry did not pass." }) };
  const motionValues = [statusOf(sample.engagement), statusOf(sample.motion)];
  const motionMeasured = motionValues.every((status) => status === "PASS" || status === "FAIL");
  const motionPass = motionValues.every((status) => status === "PASS");
  const motionObservation: Observation = { id: "rigid-motion", status: !motionMeasured ? "NOT_RUN" : "MEASURED", ...(motionMeasured ? { value: motionPass } : {}), artifactSha256, method: "Measured engagement and lead/advance over the commanded turns.", toolVersion, coverage: `${task.turns.length} turns; lead ${measurements.leadPerTurnMm ?? "?"} mm/turn.`, ...(motionPass ? {} : { reason: [sample.engagement.poses.find((pose) => pose.status !== "PASS")?.reason, sample.motion.reason].filter(Boolean).join(" | ") || "Engagement/advance did not pass." }) };
  const exitStatus = statusOf(sample.exit);
  const exitMeasured = exitStatus === "PASS" || exitStatus === "FAIL";
  const exitObservation: Observation = { id: "disassembly-path", status: !exitMeasured ? "NOT_RUN" : "MEASURED", ...(exitMeasured ? { value: exitStatus === "PASS" } : {}), artifactSha256, method: "Frozen full-withdrawal exit sample over the declared turns.", toolVersion, coverage: "One frozen exit contract.", ...(exitStatus === "PASS" ? {} : { reason: sample.exit?.reason ?? `exit ${exitStatus ?? "missing"}.` }) };
  const coaxialityObservation = observeThreadCoaxiality(coaxiality, artifactSha256, toolVersion);
  const observations: Record<string, Observation> = { "distinct-exported-parts": distinctObservation, "measured-joint-frames": frameObservation, "rigid-motion": motionObservation, "disassembly-path": exitObservation, "thread-coaxiality": coaxialityObservation };
  const results: Result[] = task.requirements.map((requirement) => {
    const evaluated = evaluateRequirement({ id: requirement.id, layer: requirement.layer, required: requirement.required, applicable: requirement.applicable, expected: requirement.expected }, observations[requirement.id]);
    if (evaluated.status === "FAIL" && requirement.expected.kind === "equals") return { ...evaluated, reason: `${evaluated.reason} Observed ${String(observations[requirement.id]?.value)}, expected ${String(requirement.expected.value)}.` };
    return evaluated;
  });
  return baseReport(aggregateStatus(results), results, measurements);
}
