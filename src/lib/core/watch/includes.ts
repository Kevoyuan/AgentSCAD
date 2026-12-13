import fs from "node:fs/promises";
import path from "node:path";
import { isInside } from "@/lib/core/workspace/paths";

/**
 * Include resolution for watch mode.
 *
 * Only `include <...>` and `use <...>` targets that resolve inside the
 * workspace are watched. An include that points outside the workspace, or that
 * cannot be resolved, is reported and skipped: OpenSCAD itself decides what a
 * missing library means, and watch mode must not widen the workspace boundary.
 */

const DIRECTIVE = /^\s*(?:include|use)\s*<([^>]+)>/gm;
const MAX_DEPTH = 8;
const MAX_FILES = 64;

export interface IncludeScan {
  /** Absolute paths of every resolved dependency, excluding the root file. */
  files: string[];
  /** Targets that were declared but could not be resolved inside the workspace. */
  unresolved: string[];
}

async function fileExists(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile();
  } catch {
    return false;
  }
}

/** Every declared target of a source file, without duplicates. */
export function declaredIncludes(source: string): string[] {
  const targets = new Set<string>();
  for (const match of source.matchAll(DIRECTIVE)) {
    const target = match[1]?.trim();
    if (target) targets.add(target);
  }
  return [...targets];
}

/**
 * Resolve the transitive include closure of `rootPath`.
 *
 * `searchRoots` are tried in order after the including file's own directory.
 * The result is sorted so a fingerprint comparison is stable.
 */
export async function scanIncludes(
  rootPath: string,
  realRoot: string,
  searchRoots: string[] = [],
): Promise<IncludeScan> {
  const files = new Set<string>();
  const unresolved = new Set<string>();
  const seen = new Set<string>([rootPath]);
  let frontier: string[] = [rootPath];

  for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const file of frontier) {
      let text: string;
      try {
        text = await fs.readFile(file, "utf8");
      } catch {
        continue;
      }
      for (const target of declaredIncludes(text)) {
        if (path.isAbsolute(target)) {
          unresolved.add(target);
          continue;
        }
        const candidates = [
          path.resolve(path.dirname(file), target),
          ...searchRoots.map((root) => path.resolve(root, target)),
        ];
        const resolved = (
          await Promise.all(candidates.map(async (candidate) => ((await fileExists(candidate)) ? candidate : null)))
        ).find((candidate): candidate is string => candidate !== null);

        if (!resolved || !isInside(realRoot, resolved)) {
          unresolved.add(target);
          continue;
        }
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        if (files.size >= MAX_FILES) continue;
        files.add(resolved);
        next.push(resolved);
      }
    }
    frontier = next;
  }

  return { files: [...files].sort(), unresolved: [...unresolved].sort() };
}
