/**
 * Freeze an external hidden set into `hidden.json`.
 *
 * The operator supplies an external directory, an id and a maintainer. The
 * tool validates every task, requires at least one submission per task, hashes
 * the validated task definitions, and writes the manifest the hidden runner
 * will later verify. It does not render geometry and does not run a model.
 */
import { rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  assertExternalHiddenDirectory,
  assertDistinctHiddenTasks,
  assertHiddenReferences,
  assertLocalHiddenInputs,
  hiddenSubmissionSetSha256,
  hiddenTaskSetSha256,
  loadHiddenInputs,
  validateHiddenManifest,
  type HiddenFamily,
  type HiddenManifest,
} from "./hidden";

export async function freezeHiddenSet(input: {
  directory: string;
  id: string;
  maintainer: string;
  independent: boolean;
  /** Defaults to assembly for compatibility with existing dev sets. */
  family?: HiddenFamily;
  frozenAt?: string;
  force?: boolean;
}): Promise<HiddenManifest> {
  const root = assertExternalHiddenDirectory(input.directory);
  const family = input.family ?? "assembly";
  await assertLocalHiddenInputs(root);
  const { tasks, submissions } = await loadHiddenInputs(root, family);
  const manifestPath = path.join(root, "hidden.json");
  if (input.independent) {
    await assertDistinctHiddenTasks([{ family, tasks }]);
    assertHiddenReferences(submissions);
  }
  const manifest = validateHiddenManifest({
    schemaVersion: 1,
    id: input.id,
    frozenAt: input.frozenAt ?? new Date().toISOString(),
    family,
    independent: input.independent,
    maintainer: input.maintainer,
    taskSetSha256: hiddenTaskSetSha256(tasks, family),
    submissionSetSha256: hiddenSubmissionSetSha256(submissions),
  });
  const contents = `${JSON.stringify(manifest, null, 2)}\n`;
  if (input.force) {
    const temporary = `${manifestPath}.${randomUUID()}.tmp`;
    await writeFile(temporary, contents, { flag: "wx" });
    await rename(temporary, manifestPath);
  } else {
    await writeFile(manifestPath, contents, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new Error("hidden.json already exists; pass --force after reviewing the packet change.");
      throw error;
    });
  }
  return manifest;
}

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

async function main(): Promise<void> {
  const directory = argument("--hidden");
  const id = argument("--id");
  const maintainer = argument("--maintainer");
  if (!directory || !id || !maintainer) {
    throw new Error("Usage: bun run bench:hidden:freeze -- --hidden <external-dir> --id <id> --maintainer <name> [--family assembly|gear|slider|l4|twin|vtwin|declaration|v8|planetary|planetary3|product|thread|cam] [--independent] [--force] [--frozen-at <ISO>]");
  }
  const family = (argument("--family") ?? "assembly") as HiddenFamily;
  const manifest = await freezeHiddenSet({
    directory,
    id,
    maintainer,
    family,
    independent: process.argv.includes("--independent"),
    force: process.argv.includes("--force"),
    ...(argument("--frozen-at") ? { frozenAt: argument("--frozen-at")! } : {}),
  });
  console.log(`frozen ${manifest.id} [${manifest.family}]: ${manifest.taskSetSha256}`);
  console.log(`independent: ${manifest.independent ? "declared true (not verified)" : "false"}; written to ${path.join(directory, "hidden.json")}`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
