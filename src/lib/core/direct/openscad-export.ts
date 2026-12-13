import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getOpenScadDefinitionEntries } from "@/lib/tools/scad-definitions";
import { buildOpenScadExecEnv } from "@/lib/tools/scad-library-resolver";
import { getOpenScadTimeoutMs, toOpenScadExecError } from "@/lib/tools/scad-timeout";
import { openScadCommand } from "@/lib/core/runtime/probe";
import { classifyOpenScadError } from "./common";

const execFileAsync = promisify(execFile);

/**
 * Export a non-STL mesh format with native OpenSCAD.
 *
 * This runs the same binary with a different output extension. It deliberately
 * does not pass a CSG backend flag: the STL path resolves Manifold support
 * through a probe owned by the renderer, and repeating that here would create a
 * second rendering policy. OFF, 3MF and WRL therefore use the OpenSCAD default
 * backend, which can tessellate differently from the STL of the same source.
 */
export async function exportWithOpenScad(
  scadFilePath: string,
  outFilePath: string,
  definitions: Record<string, unknown> | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const args = [
    ...getOpenScadDefinitionEntries(definitions).flatMap(([key, value]) => ["-D", key + "=" + value]),
    "-o",
    outFilePath,
    scadFilePath,
  ];
  const timeoutMs = getOpenScadTimeoutMs();
  const startedAt = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(openScadCommand(), args, {
      env: await buildOpenScadExecEnv(),
      timeout: timeoutMs,
      signal,
    });
    return stdout + "\n" + stderr;
  } catch (error) {
    throw classifyOpenScadError(
      toOpenScadExecError({
        error,
        stage: "render",
        timeoutMs,
        elapsedMs: Date.now() - startedAt,
        prefix: "OpenSCAD export failed",
      }),
    );
  }
}
