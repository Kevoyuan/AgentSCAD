import fs from "node:fs/promises";
import path from "node:path";
import { AgentScadError, type OperationContext, type OperationInput } from "@/lib/core/contracts";
import type { OperationOutcome } from "@/lib/core/handler";
import { ensureDirectory, resolveWorkspacePath, workspaceRelative } from "@/lib/core/workspace/paths";
import { isBinaryStl, parseStl } from "@/lib/core/step";
import { renderBinaryStlPreview } from "@/lib/tools/stl-preview";
import type { TriangleMesh } from "@/lib/geometry/stl-mesh";
import { artifactRefFor, assertTargetWritable, defaultOutputDirectory, MAX_STL_BYTES } from "./common";

export interface PreviewResult {
  pngPath: string;
  width: number;
  height: number;
  triangles: number;
  renderer: "mesh-projection";
  /** True when the input was an ASCII STL and was re-encoded for the projection. */
  convertedFromAscii: boolean;
}

const DEFAULT_WIDTH = 800;
const DEFAULT_HEIGHT = 600;

/** The projection reads binary STL; ASCII input is re-encoded losslessly. */
function toBinaryStl(mesh: TriangleMesh): Buffer {
  const buffer = Buffer.alloc(84 + mesh.triangleCount * 50);
  buffer.write("AgentSCAD direct preview", 0, "ascii");
  buffer.writeUInt32LE(mesh.triangleCount, 80);
  for (let triangle = 0; triangle < mesh.triangleCount; triangle += 1) {
    const base = 84 + triangle * 50;
    for (let value = 0; value < 9; value += 1) {
      buffer.writeFloatLE(mesh.coordinates[triangle * 9 + value], base + 12 + value * 4);
    }
  }
  return buffer;
}

export async function previewHandler(
  input: OperationInput<"preview">,
  ctx: OperationContext,
): Promise<OperationOutcome<PreviewResult>> {
  const stlPath = await resolveWorkspacePath(ctx, input.stlPath, { mustExist: true });
  const stat = await fs.stat(stlPath);
  if (stat.size > MAX_STL_BYTES) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "preview",
      message: "STL is " + stat.size + " bytes; the limit is " + MAX_STL_BYTES + ".",
      recoverable: true,
    });
  }
  const raw = await fs.readFile(stlPath);
  const convertedFromAscii = !isBinaryStl(raw);
  const binary = convertedFromAscii ? toBinaryStl(parseStl(raw)) : raw;

  const width = input.width ?? DEFAULT_WIDTH;
  const height = input.height ?? DEFAULT_HEIGHT;

  let target: string;
  if (input.outputPath) {
    target = await resolveWorkspacePath(ctx, input.outputPath);
    await assertTargetWritable(ctx, target, input.overwrite);
  } else {
    const directory = defaultOutputDirectory(ctx);
    await ensureDirectory(directory);
    target = path.join(directory, path.basename(stlPath).replace(/\.[^.]+$/, "") + ".png");
  }

  let triangles: number;
  try {
    triangles = (await renderBinaryStlPreview(binary, target, { width, height })).triangleCount;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("sharp") && /Cannot find (module|package)/.test(message)) {
      throw new AgentScadError({
        code: "CAPABILITY_UNAVAILABLE",
        stage: "preview",
        message: "Image preview needs the optional dependency sharp, which is not installed: " + message,
        recoverable: false,
        suggestions: [
          "Install sharp next to the agentscad package (npm install sharp).",
          "Rendering STL does not need sharp: pass preview: false to skip the PNG.",
        ],
        cause: error,
      });
    }
    throw new AgentScadError({
      code: "PREVIEW_FAILED",
      stage: "preview",
      message: error instanceof Error ? error.message : String(error),
      recoverable: true,
      suggestions: [
        "The projection supports at most 100000 triangles; render a preview from the source instead.",
        "Check that the STL contains finite triangles.",
      ],
      cause: error,
    });
  }

  return {
    result: {
      pngPath: await workspaceRelative(ctx, target),
      width,
      height,
      triangles,
      renderer: "mesh-projection",
      convertedFromAscii,
    },
    artifacts: [await artifactRefFor(ctx, "png", target, "image/png")],
    backend: "none",
  };
}
