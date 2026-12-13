import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentScadError } from "@/lib/core/contracts";

/**
 * Where the read-only knowledge corpus lives.
 *
 * Skills and design cases are engine assets, not caller data: they ship with
 * the installation and are the same for every workspace. Resolving them
 * against the caller's workspace would let a directory an agent happens to
 * create decide which "official" skills exist, so the root is the engine
 * installation and it never falls back to the current working directory.
 *
 * AGENTSCAD_KNOWLEDGE_ROOT relocates the corpus, for a packaged install and
 * for tests. Paths returned by the knowledge operations are relative to this
 * root, never to the caller's workspace.
 */

export const KNOWLEDGE_ROOT_ENV = "AGENTSCAD_KNOWLEDGE_ROOT";
export const SKILL_MANIFEST_RELATIVE = "skills/manifest.json";
export const CASE_CORPUS_RELATIVE = "cad_knowledge";

export type KnowledgeRootSource = "engine" | "env";

export interface KnowledgeRoot {
  /** Absolute directory that holds skills/ and cad_knowledge/. */
  path: string;
  source: KnowledgeRootSource;
}

export type KnowledgeAsset = "skill manifest" | "case corpus";

const ASSET_RELATIVE: Record<KnowledgeAsset, string> = {
  "skill manifest": SKILL_MANIFEST_RELATIVE,
  "case corpus": CASE_CORPUS_RELATIVE,
};

/**
 * The engine installation root: the nearest ancestor that holds the corpus.
 * In a checkout that is four levels above src/lib/core/knowledge. In a packaged
 * installation the bundle lives in dist/, so the root is found by walking up
 * instead of assuming a fixed depth; the fixed depth stays as the fallback.
 */
export function engineInstallRoot(): string {
  const start = path.dirname(fileURLToPath(import.meta.url));
  let current = start;
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(path.join(current, SKILL_MANIFEST_RELATIVE))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(start, "..", "..", "..", "..");
}

/**
 * Resolve the corpus root. The operation context environment wins over the
 * process environment, so a caller can relocate the corpus per operation.
 */
export function resolveKnowledgeRoot(
  env?: Record<string, string | undefined>,
): KnowledgeRoot {
  const override = (env?.[KNOWLEDGE_ROOT_ENV] ?? process.env[KNOWLEDGE_ROOT_ENV])?.trim();
  return override
    ? { path: path.resolve(override), source: "env" }
    : { path: engineInstallRoot(), source: "engine" };
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fail with CAPABILITY_UNAVAILABLE (exit code 3) when the corpus is absent.
 * A missing corpus is a missing dependency, not an invalid request.
 */
export async function requireKnowledgeAsset(
  root: KnowledgeRoot,
  asset: KnowledgeAsset,
): Promise<void> {
  const relative = ASSET_RELATIVE[asset];
  if (await exists(path.join(root.path, relative))) return;
  throw new AgentScadError({
    code: "CAPABILITY_UNAVAILABLE",
    stage: "knowledge",
    message:
      "The " + asset + " is not installed: " + relative + " is missing from " + root.path + ".",
    recoverable: false,
    details: { root: root.path, source: root.source, missing: relative },
    suggestions: [
      "Set " + KNOWLEDGE_ROOT_ENV + " to a directory that contains skills/manifest.json and cad_knowledge/.",
      "The knowledge operations read the engine installation, never the caller workspace.",
    ],
  });
}

export interface KnowledgeAvailability {
  available: boolean;
  path: string;
  source: KnowledgeRootSource;
  reason?: string;
}

/** Discovery probe. Never throws, so capabilities and doctor can call it. */
export async function probeKnowledgeRoot(
  env?: Record<string, string | undefined>,
): Promise<KnowledgeAvailability> {
  const root = resolveKnowledgeRoot(env);
  const [manifest, corpus] = await Promise.all([
    exists(path.join(root.path, SKILL_MANIFEST_RELATIVE)),
    exists(path.join(root.path, CASE_CORPUS_RELATIVE)),
  ]);
  if (manifest && corpus) return { available: true, path: root.path, source: root.source };

  const missing = [
    manifest ? null : SKILL_MANIFEST_RELATIVE,
    corpus ? null : CASE_CORPUS_RELATIVE,
  ].filter((item): item is string => item !== null).join(" and ");
  return {
    available: false,
    path: root.path,
    source: root.source,
    reason:
      missing + " missing from " + root.path + ". Set " + KNOWLEDGE_ROOT_ENV +
      " to a directory that contains the knowledge corpus.",
  };
}
