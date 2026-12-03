import { readFile } from "node:fs/promises";
import type { RenderLog } from "@/lib/harness/types";
import {
  cleanupArtifactWorkspace,
  materializeStoredArtifact,
} from "@/lib/tools/artifact-store";
import {
  buildVisualReviewPacket,
  type VisualReviewPacket,
} from "./visual-review-packet";

export async function loadJobVisualReviewPacket(job: {
  id: string;
  scadSource: string | null;
  stlPath: string | null;
  renderLog: string | RenderLog | null;
}): Promise<VisualReviewPacket> {
  if (!job.scadSource || !job.stlPath) {
    throw new Error("Current SCAD source and STL artifact are required");
  }
  const stl = await materializeStoredArtifact(job.id, job.stlPath, job.renderLog, "stl");
  if (!stl) throw new Error("Current STL artifact is unavailable");
  try {
    return await buildVisualReviewPacket({
      scadSource: job.scadSource,
      stl: await readFile(stl.filePath),
    });
  } finally {
    if (stl.temporary) await cleanupArtifactWorkspace(stl.filePath);
  }
}
