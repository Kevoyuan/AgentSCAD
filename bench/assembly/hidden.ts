/**
 * Hidden-split harness for the assembly benchmark.
 *
 * The public tasks and references live in the repository. A hidden set must
 * live **outside** the repository, carry a frozen manifest and task-set hash,
 * and produce an aggregate-only report: prompts, source paths, sources and
 * per-case measurements are not copied into the report.
 *
 * The harness can verify that a directory is external and that its contents
 * match the frozen hash. It cannot verify that a third party actually maintained
 * the tasks, so `independent: true` is recorded as a declaration, not a proof.
 */
import { realpathSync } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalJson, sha256Hex } from "../../src/lib/canonical-json";
import { expectedOutcome, loadSubmissions, loadTasks, type BenchTask, type Submission } from "./bench";
import { FAMILIES } from "../families";
import { loadVerifiedPublicTasks } from "../public-freeze";
import { loadGearSubmissions, loadGearTasks, type GearBenchTask } from "../gear/bench";
import { loadSliderSubmissions, loadSliderTasks, type SliderBenchTask } from "../slider/bench";
import { loadL4Submissions, loadL4Tasks, type L4BenchTask } from "../l4/bench";
import { loadTwinSubmissions, loadTwinTasks, type TwinBenchTask } from "../twin/bench";
import { loadVTwinSubmissions, loadVTwinTasks, type VTwinBenchTask } from "../vtwin/bench";
import { loadDeclarationSubmissions, loadDeclarationTasks, type DeclarationBenchTask } from "../declaration/bench";
import { loadV8Submissions, loadV8Tasks, type V8BenchTask } from "../v8/bench";
import { loadPlanetarySubmissions, loadPlanetaryTasks, type PlanetaryBenchTask } from "../planetary/bench";
import { loadPlanetary3Submissions, loadPlanetary3Tasks, type Planetary3Task } from "../planetary3/bench";
import { loadProductSubmissions, loadProductTasks, type ProductTask } from "../product/bench";
import { loadThreadSubmissions, loadThreadTasks, type ThreadTask } from "../thread/bench";
import { loadCamSubmissions, loadCamTasks, type CamTask } from "../cam/bench";

export type HiddenFamily = (typeof FAMILIES)[number]["family"];
export type HiddenTask = BenchTask | GearBenchTask | SliderBenchTask | L4BenchTask | TwinBenchTask | VTwinBenchTask | DeclarationBenchTask | V8BenchTask | PlanetaryBenchTask | Planetary3Task | ProductTask | ThreadTask | CamTask;
export interface HiddenCase {
  taskId: string;
  status: string;
  layers: { coverage: { passed: number; observed: number } };
}

export interface HiddenManifest {
  schemaVersion: 1;
  id: string;
  frozenAt: string;
  /** Which public family the hidden tasks use. Omitted legacy manifests mean assembly. */
  family: HiddenFamily;
  /** Declared by the maintainer; the harness cannot verify it. */
  independent: boolean;
  maintainer: string;
  taskSetSha256: string;
  submissionSetSha256?: string;
}

export interface HiddenSet {
  manifest: HiddenManifest;
  tasks: HiddenTask[];
  submissions: Map<string, Submission[]>;
}

export interface HiddenAggregateReport {
  schemaVersion: "assembly-bench.hidden.v1";
  hiddenId: string;
  family: HiddenFamily;
  maintainer: string;
  independent: boolean;
  independentHiddenEvaluation: "NOT_RUN" | "DECLARED_NOT_VERIFIED";
  independentReason: string;
  taskSetSha256: string;
  submissionSetSha256?: string;
  evaluatedAt: string;
  backend: string;
  summary: { tasks: number; cases: number; passed: number; failed: number; notRun: number };
  tasks: Array<{
    taskId: string;
    cases: number;
    passed: number;
    failed: number;
    notRun: number;
    layers: { passed: number; observed: number };
  }>;
}

const REPO_ROOT = realpathSync(path.resolve(import.meta.dir, "../.."));

function isHiddenFamily(value: unknown): value is HiddenFamily {
  return FAMILIES.some(({ family }) => family === value);
}

export function validateHiddenManifest(value: unknown): HiddenManifest {
  if (!value || typeof value !== "object") throw new Error("hidden.json must be an object");
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== 1) throw new Error("hidden.json schemaVersion must be 1");
  if (typeof raw.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$/.test(raw.id)) throw new Error("hidden.json id is invalid");
  if (typeof raw.frozenAt !== "string" || !Number.isFinite(Date.parse(raw.frozenAt))) throw new Error("hidden.json frozenAt must be an ISO date");
  const family = raw.family === undefined ? "assembly" : raw.family;
  if (!isHiddenFamily(family)) throw new Error("hidden.json family must name a public benchmark family.");
  if (typeof raw.independent !== "boolean") throw new Error("hidden.json independent must be boolean");
  if (typeof raw.maintainer !== "string" || raw.maintainer.trim().length < 3) throw new Error("hidden.json maintainer must be non-trivial");
  if (typeof raw.taskSetSha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.taskSetSha256)) throw new Error("hidden.json taskSetSha256 must be a lowercase SHA-256");
  const submissionSetSha256 = raw.submissionSetSha256;
  if (submissionSetSha256 !== undefined && (typeof submissionSetSha256 !== "string" || !/^[a-f0-9]{64}$/.test(submissionSetSha256))) {
    throw new Error("hidden.json submissionSetSha256 must be a lowercase SHA-256");
  }
  return {
    schemaVersion: 1,
    id: raw.id,
    frozenAt: raw.frozenAt,
    family,
    independent: raw.independent,
    maintainer: raw.maintainer.trim(),
    taskSetSha256: raw.taskSetSha256,
    ...(submissionSetSha256 === undefined ? {} : { submissionSetSha256 }),
  };
}

/** Stable hash of the validated task definitions, sorted by task id. */
export function hiddenTaskSetSha256(tasks: HiddenTask[], family: HiddenFamily = "assembly"): string {
  if (family !== "assembly") {
    return sha256Hex(canonicalJson([...tasks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))));
  }
  const normalized = ([...tasks] as BenchTask[])
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((task) => ({
      schemaVersion: task.schemaVersion,
      id: task.id,
      prompt: task.prompt,
      parts: task.parts,
      joint: task.joint,
      requirements: task.requirements,
      motion: task.motion,
      disassembly: { travelMm: task.disassembly.travelMm, steps: task.disassembly.steps },
      ...(task.pose ? { pose: task.pose } : {}),
      ...(task.retention ? { retention: task.retention } : {}),
      ...(task.expectedAssemblyBboxMm ? { expectedAssemblyBboxMm: task.expectedAssemblyBboxMm } : {}),
    }));
  return sha256Hex(canonicalJson(normalized));
}

function resolveExistingParent(file: string): string {
  try {
    return realpathSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path.join(resolveExistingParent(path.dirname(file)), path.basename(file));
  }
}

/** Refuses a set inside the repository, including through an external symlink. */
export function assertExternalHiddenDirectory(directory: string): string {
  const resolved = resolveExistingParent(path.resolve(directory));
  const relative = path.relative(REPO_ROOT, resolved);
  if (relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
    throw new Error(`The hidden set must live outside the repository (${REPO_ROOT}); got ${resolved}`);
  }
  return resolved;
}

const familyLoaders = {
  assembly: [loadTasks, loadSubmissions],
  gear: [loadGearTasks, loadGearSubmissions],
  slider: [loadSliderTasks, loadSliderSubmissions],
  l4: [loadL4Tasks, loadL4Submissions],
  twin: [loadTwinTasks, loadTwinSubmissions],
  vtwin: [loadVTwinTasks, loadVTwinSubmissions],
  declaration: [loadDeclarationTasks, loadDeclarationSubmissions],
  v8: [loadV8Tasks, loadV8Submissions],
  planetary: [loadPlanetaryTasks, loadPlanetarySubmissions],
  planetary3: [loadPlanetary3Tasks, loadPlanetary3Submissions],
  product: [loadProductTasks, loadProductSubmissions],
  thread: [loadThreadTasks, loadThreadSubmissions],
  cam: [loadCamTasks, loadCamSubmissions],
} as const;

export async function loadHiddenInputs(root: string, family: HiddenFamily) {
  const loaders = familyLoaders[family];
  if (!Object.hasOwn(familyLoaders, family)) throw new Error("Unknown hidden family.");
  const taskDirectory = path.join(root, "tasks");
  const tasks: HiddenTask[] = family === "l4"
    ? await loadL4Tasks(taskDirectory, path.join(root, "specs"))
    : await loaders[0](taskDirectory);
  const submissions = new Map<string, Submission[]>();
  for (const task of tasks) {
    if (submissions.has(task.id)) throw new Error("Duplicate hidden task ID within the family.");
    const rows = await loaders[1](task.id, path.join(root, "submissions"));
    if (rows.length === 0) throw new Error(`Hidden task ${task.id} has no submissions.`);
    submissions.set(task.id, rows);
  }
  return { tasks, submissions };
}

async function assertNoSymlink(file: string): Promise<void> {
  const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (entry?.isSymbolicLink()) throw new Error("Hidden packet files and subdirectories must be local copies, without symlinks.");
  if (entry?.isDirectory()) {
    for (const name of await readdir(file)) await assertNoSymlink(path.join(file, name));
  }
}

export async function assertLocalHiddenInputs(root: string): Promise<void> {
  for (const name of ["tasks", "submissions", "specs", "hidden.json"]) {
    await assertNoSymlink(path.join(root, name));
  }
}

export function hiddenSubmissionSetSha256(submissions: Map<string, Submission[]>): string {
  const entries = [...submissions.values()].flat()
    .filter(({ id }) => expectedOutcome(id) !== "unscored")
    .map(({ taskId, id, source }) => ({ taskId, id, sha256: sha256Hex(source) }))
    .map(canonicalJson)
    .sort();
  return sha256Hex(canonicalJson(entries));
}

function taskKeys(family: HiddenFamily, task: { id: string; prompt: string }) {
  const { id, prompt, request, notes: _notes, geometryTask, specFile: _specFile, ...contract } = task as
    typeof task & { request?: string; notes?: unknown; geometryTask?: { id: string; prompt: string }; specFile?: string };
  if (geometryTask) {
    const { id: _geometryId, prompt: _geometryPrompt, ...geometry } = geometryTask;
    Object.assign(contract, { geometryTask: geometry });
  }
  const prompts = [prompt, request].filter((value): value is string => value !== undefined)
    .map((value) => value.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " "));
  return [...new Set(prompts.map((value) => `prompt:${value}`)), `id:${family}/${id}`, `contract:${family}/${canonicalJson(contract)}`];
}

export async function assertDistinctHiddenTasks(sets: readonly { family: HiddenFamily; tasks: HiddenTask[] }[]) {
  const publicTasks = await loadVerifiedPublicTasks();
  const publicKeys = new Set<string>();
  for (const { family, tasks } of publicTasks.families) {
    for (const task of tasks) {
      for (const key of taskKeys(family, task)) publicKeys.add(key);
    }
  }
  const hiddenKeys = new Set<string>();
  for (const { family, tasks } of sets) {
    for (const task of tasks) {
      for (const key of taskKeys(family, task)) {
        if (publicKeys.has(key)) throw new Error("Independent hidden tasks overlap the public benchmark by ID, prompt, or contract.");
        if (hiddenKeys.has(key)) throw new Error("Independent hidden tasks overlap another hidden task by ID, prompt, or contract.");
        hiddenKeys.add(key);
      }
    }
  }
  return publicTasks.manifest.taskSetSha256;
}

export function assertHiddenReferences(submissions: Map<string, Submission[]>): void {
  if ([...submissions.values()].some((rows) => !rows.some(({ id }) => id === "reference"))) {
    throw new Error("Every independently declared hidden task needs a frozen reference submission.");
  }
}

export async function loadHiddenSet(directory: string): Promise<HiddenSet> {
  const root = assertExternalHiddenDirectory(directory);
  await assertLocalHiddenInputs(root);
  let manifest: HiddenManifest;
  try {
    manifest = validateHiddenManifest(JSON.parse(await readFile(path.join(root, "hidden.json"), "utf8")));
  } catch (error) {
    throw new Error(`Cannot load ${path.join(root, "hidden.json")}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { tasks, submissions } = await loadHiddenInputs(root, manifest.family);
  const actual = hiddenTaskSetSha256(tasks, manifest.family);
  if (actual !== manifest.taskSetSha256) {
    throw new Error(`The hidden task set changed without re-freezing: manifest ${manifest.taskSetSha256.slice(0, 12)}, actual ${actual.slice(0, 12)}.`);
  }
  if (manifest.independent) {
    await assertDistinctHiddenTasks([{ family: manifest.family, tasks }]);
    assertHiddenReferences(submissions);
    if (!manifest.submissionSetSha256) throw new Error("Re-freeze the independent packet to bind its reference and adversarial submissions.");
  }
  if (manifest.submissionSetSha256 && hiddenSubmissionSetSha256(submissions) !== manifest.submissionSetSha256) {
    throw new Error("Hidden reference or adversarial submissions changed without re-freezing.");
  }
  return { manifest, tasks, submissions };
}

export function aggregateHiddenReport(manifest: HiddenManifest, reports: HiddenCase[], backend = process.env.AGENTSCAD_OPENSCAD_BACKEND === "wasm" ? "wasm" : "native"): HiddenAggregateReport {
  const byTask = new Map<string, HiddenCase[]>();
  for (const report of reports) {
    const list = byTask.get(report.taskId) ?? [];
    list.push(report);
    byTask.set(report.taskId, list);
  }
  const tasks = [...byTask.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([taskId, rows]) => ({
    taskId,
    cases: rows.length,
    passed: rows.filter((row) => row.status === "PASS").length,
    failed: rows.filter((row) => row.status === "FAIL" || row.status === "ERROR").length,
    notRun: rows.filter((row) => row.status === "NOT_RUN").length,
    layers: {
      passed: rows.reduce((sum, row) => sum + row.layers.coverage.passed, 0),
      observed: rows.reduce((sum, row) => sum + row.layers.coverage.observed, 0),
    },
  }));
  return {
    schemaVersion: "assembly-bench.hidden.v1",
    hiddenId: manifest.id,
    family: manifest.family,
    maintainer: manifest.maintainer,
    independent: manifest.independent,
    independentHiddenEvaluation: manifest.independent ? "DECLARED_NOT_VERIFIED" : "NOT_RUN",
    independentReason: manifest.independent
      ? "The maintainer declares the set independent. Packet integrity and duplicate checks cannot determine who authored or withheld the tasks."
      : "The maintainer did not declare this set independent. This is a development hidden-set run, not an independent hidden evaluation.",
    taskSetSha256: manifest.taskSetSha256,
    ...(manifest.submissionSetSha256 ? { submissionSetSha256: manifest.submissionSetSha256 } : {}),
    evaluatedAt: new Date().toISOString(),
    backend,
    summary: {
      tasks: tasks.length,
      cases: reports.length,
      passed: reports.filter((report) => report.status === "PASS").length,
      failed: reports.filter((report) => report.status === "FAIL" || report.status === "ERROR").length,
      notRun: reports.filter((report) => report.status === "NOT_RUN").length,
    },
    tasks,
  };
}

export function defaultHiddenReportPath(): string {
  return path.join(os.tmpdir(), "agentscad-hidden-report.json");
}
