import { $ } from "bun";
import { rmSync } from "node:fs";
import { copyFile, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let templatePromise: Promise<string> | null = null;
let templateDir: string | null = null;
let cleanupRegistered = false;

function registerCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.once("exit", () => {
    if (!templateDir) return;
    try {
      rmSync(templateDir, { recursive: true, force: true });
    } catch {}
    templateDir = null;
  });
}

async function createTemplateSqliteDb(): Promise<string> {
  registerCleanup();
  const dir = await mkdtemp(path.join(os.tmpdir(), "agentscad-sqlite-template-"));
  templateDir = dir;
  const dbPath = path.join(dir, "template.db");
  await writeFile(dbPath, "");
  const env = { ...process.env, DATABASE_URL: `file:${dbPath}` };
  await $`node node_modules/prisma/build/index.js db push --skip-generate`.env(env).quiet();
  return dbPath;
}

/**
 * Push `prisma/schema.prisma` once per test runner process and clone the resulting
 * empty schema database into each isolated test's temporary SQLite path.
 */
export async function prepareIsolatedSqliteDb(targetDbPath: string): Promise<void> {
  if (!templatePromise) {
    templatePromise = createTemplateSqliteDb().catch((error) => {
      templatePromise = null;
      throw error;
    });
  }
  const sourcePath = await templatePromise;
  await copyFile(sourcePath, targetDbPath);
}
