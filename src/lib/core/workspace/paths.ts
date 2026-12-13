import fs from "fs/promises";
import path from "path";
import { AgentScadError, type OperationContext } from "@/lib/core/contracts";

/**
 * Workspace boundary.
 *
 * Every path an operation touches is resolved against the workspace root and
 * canonicalised before use, so `..` segments and symlinks cannot reach outside
 * the root. The root itself is canonicalised too: a workspace that lives under a
 * symlinked directory (for example `/tmp` on macOS) still compares correctly.
 */

export interface WorkspacePaths {
  /** Absolute path as the caller wrote it. */
  root: string;
  /** Canonical path of the root, with every symlink resolved. */
  realRoot: string;
}

export function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

/**
 * Resolve the nearest existing ancestor of `target` and re-attach the missing
 * segments. This canonicalises symlinks in existing directories while still
 * allowing an output file that does not exist yet.
 */
async function canonicalize(target: string): Promise<string> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch (error) {
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

export async function resolveWorkspace(workspace?: string): Promise<WorkspacePaths> {
  const root = path.resolve(workspace ?? process.cwd());
  try {
    return { root, realRoot: await fs.realpath(root) };
  } catch {
    throw new AgentScadError({
      code: "IO_ERROR",
      stage: "input",
      message: `Workspace directory does not exist: ${root}`,
      recoverable: true,
      details: { workspace: root },
      suggestions: ["Pass an existing directory with --workspace or createAgentSCAD({ workspace })."],
    });
  }
}

export interface ResolvePathOptions {
  /** Fail when the path does not exist. */
  mustExist?: boolean;
}

/**
 * Resolve `input` inside the workspace.
 *
 * Relative paths resolve against the workspace root. Absolute paths are
 * accepted only when they canonicalise to a location inside the root.
 */
export async function resolveWorkspacePath(
  ctx: Pick<OperationContext, "workspace">,
  input: string,
  options: ResolvePathOptions = {},
): Promise<string> {
  if (typeof input !== "string" || input.length === 0) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "input",
      message: "A path must be a non-empty string.",
      recoverable: true,
    });
  }
  if (input.includes("\0")) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "input",
      message: "A path must not contain a null byte.",
      recoverable: true,
    });
  }

  const { root, realRoot } = await resolveWorkspace(ctx.workspace);
  const requested = path.resolve(realRoot, input);
  const resolved = await canonicalize(requested);

  if (!isInside(realRoot, resolved)) {
    throw new AgentScadError({
      code: "PATH_OUTSIDE_WORKSPACE",
      stage: "input",
      message: `Path escapes the workspace: ${input}`,
      recoverable: true,
      details: { requested: input, workspace: root },
      suggestions: ["Use a path inside the workspace, or start the operation with a wider --workspace."],
    });
  }

  if (options.mustExist) {
    try {
      await fs.stat(resolved);
    } catch {
      throw new AgentScadError({
        code: "IO_ERROR",
        stage: "input",
        message: `File not found: ${path.relative(realRoot, resolved) || "."}`,
        recoverable: true,
        details: { requested: input, workspace: root },
      });
    }
  }

  return resolved;
}

/** Workspace-relative path for output and evidence, so responses stay portable. */
export async function workspaceRelative(
  ctx: Pick<OperationContext, "workspace">,
  absolute: string,
): Promise<string> {
  const { realRoot } = await resolveWorkspace(ctx.workspace);
  const relative = path.relative(realRoot, absolute);
  return relative === "" ? "." : relative.split(path.sep).join("/");
}

export async function ensureDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true });
}
