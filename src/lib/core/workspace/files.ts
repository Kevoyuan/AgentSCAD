import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import {
  AgentScadError,
  type AgentScadStage,
  type ArtifactRef,
  type OperationContext,
} from "@/lib/core/contracts";
import { workspaceRelative } from "./paths";

/**
 * File helpers shared by every operation group. They live outside the direct
 * layer so that a group which does not render (assembly, knowledge) can reuse
 * the same overwrite policy and artifact references without importing the
 * renderer.
 */

export function sha256Of(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Refuse to replace an existing file unless the caller authorised it. */
export async function assertTargetWritable(
  ctx: OperationContext,
  target: string,
  overwrite: boolean | undefined,
  stage: AgentScadStage = "export",
): Promise<void> {
  if (overwrite) return;
  try {
    await fs.stat(target);
  } catch {
    return;
  }
  throw new AgentScadError({
    code: "CONFLICT",
    stage,
    message: "Refusing to overwrite " + (await workspaceRelative(ctx, target)) + ".",
    recoverable: true,
    details: { path: await workspaceRelative(ctx, target) },
    suggestions: ["Pass overwrite: true (or --overwrite) to replace it, or choose another output path."],
  });
}

/**
 * Refuse every existing target of one operation before any of them is written.
 *
 * The check runs before the renderer starts, so a refused operation leaves the
 * workspace untouched instead of replacing the first artifact and then failing.
 */
export async function assertTargetsWritable(
  ctx: OperationContext,
  targets: string[],
  overwrite: boolean | undefined,
  stage: AgentScadStage,
): Promise<void> {
  for (const target of targets) {
    await assertTargetWritable(ctx, target, overwrite, stage);
  }
}

export async function artifactRefFor(
  ctx: OperationContext,
  type: string,
  absolutePath: string,
  contentType?: string,
): Promise<ArtifactRef> {
  const buffer = await fs.readFile(absolutePath);
  return {
    type,
    path: await workspaceRelative(ctx, absolutePath),
    bytes: buffer.length,
    sha256: sha256Of(buffer),
    ...(contentType ? { contentType } : {}),
  };
}
