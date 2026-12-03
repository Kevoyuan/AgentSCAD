import { readFile } from "node:fs/promises";
import { canonicalJson, sha256Hex } from "../src/lib/canonical-json";
import { FAMILIES } from "./families";
import { digestPublicTasks, type PublicTaskDigest } from "./public-task-digests";
import { loadTasks } from "./assembly/bench";
import { loadCamTasks } from "./cam/bench";
import { loadDeclarationTasks } from "./declaration/bench";
import { loadGearTasks } from "./gear/bench";
import { loadL4Tasks } from "./l4/bench";
import { loadPlanetaryTasks } from "./planetary/bench";
import { loadPlanetary3Tasks } from "./planetary3/bench";
import { loadProductTasks } from "./product/bench";
import { loadSliderTasks } from "./slider/bench";
import { loadThreadTasks } from "./thread/bench";
import { loadTwinTasks } from "./twin/bench";
import { loadV8Tasks } from "./v8/bench";
import { loadVTwinTasks } from "./vtwin/bench";

type Family = (typeof FAMILIES)[number]["family"];
type Task = { id: string; prompt: string };
interface FrozenFamily {
  family: Family;
  tasks: PublicTaskDigest[];
}

interface Manifest {
  schemaVersion: 1;
  taskCount: number;
  families: FrozenFamily[];
  taskSetSha256: string;
}

const loadFamilyTasks: Record<Family, () => Promise<Task[]>> = {
  assembly: loadTasks,
  gear: loadGearTasks,
  slider: loadSliderTasks,
  l4: loadL4Tasks,
  twin: loadTwinTasks,
  vtwin: loadVTwinTasks,
  declaration: loadDeclarationTasks,
  v8: loadV8Tasks,
  planetary: loadPlanetaryTasks,
  planetary3: loadPlanetary3Tasks,
  product: loadProductTasks,
  thread: loadThreadTasks,
  cam: loadCamTasks,
};

const manifestFile = new URL("./public-freeze.v1.json", import.meta.url);
const minimumTasks = 24;

function loadPublicTasks() {
  return Promise.all(FAMILIES.map(async ({ family }) => ({ family, tasks: await loadFamilyTasks[family]() })));
}

function buildPublicFreeze(loaded: Awaited<ReturnType<typeof loadPublicTasks>>): Manifest {
  const prompts = new Map<string, string>();
  const families: FrozenFamily[] = [];
  for (const { family, tasks } of loaded) {
    for (const task of tasks) {
      const key = `${family}/${task.id}`;
      const prompt = task.prompt.trim().replace(/\s+/gu, " ");
      const duplicate = prompts.get(prompt);
      if (duplicate) throw new Error(`Duplicate public task prompt: ${duplicate} and ${key}`);
      prompts.set(prompt, key);
    }
    const entries = digestPublicTasks(tasks);
    if (new Set(entries.map(({ id }) => id)).size !== entries.length) {
      throw new Error(`Duplicate public task id in ${family}`);
    }
    families.push({ family, tasks: entries });
  }
  if (prompts.size < minimumTasks) throw new Error(`Expected at least ${minimumTasks} public tasks, got ${prompts.size}`);
  const contents = { schemaVersion: 1 as const, taskCount: prompts.size, families };
  return { ...contents, taskSetSha256: sha256Hex(canonicalJson(contents)) };
}

export async function collectPublicFreeze(): Promise<Manifest> {
  return buildPublicFreeze(await loadPublicTasks());
}

export function assertPublicFreeze(expected: Manifest, current: Manifest): void {
  if (canonicalJson(expected) === canonicalJson(current)) return;
  const taskDigests = (manifest: Manifest) => new Map(manifest.families.flatMap(
    ({ family, tasks }) => tasks.map(({ id, sha256 }) => [`${family}/${id}`, sha256] as const),
  ));
  const frozen = taskDigests(expected);
  const actual = taskDigests(current);
  const differences: string[] = [];
  for (const [key, hash] of frozen) {
    if (!actual.has(key)) differences.push(`removed ${key}`);
    else if (actual.get(key) !== hash) differences.push(`changed ${key}`);
  }
  for (const key of actual.keys()) {
    if (!frozen.has(key)) differences.push(`added ${key}`);
  }
  throw new Error(`Public task freeze mismatch: ${differences.join(", ") || "manifest metadata changed"}`);
}

export async function loadVerifiedPublicTasks() {
  const expected: Manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  const families = await loadPublicTasks();
  const manifest = buildPublicFreeze(families);
  assertPublicFreeze(expected, manifest);
  return { manifest, families };
}

export async function verifyPublicFreeze() {
  return (await loadVerifiedPublicTasks()).manifest;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--print") {
    console.log(JSON.stringify(await collectPublicFreeze(), null, 2));
  } else if (args.length === 0) {
    const manifest = await verifyPublicFreeze();
    console.log(`Public freeze verified: ${manifest.taskCount} tasks across ${manifest.families.length} families (${manifest.taskSetSha256}).`);
  } else {
    throw new Error("Usage: bun run bench:public:verify [--print]");
  }
}
