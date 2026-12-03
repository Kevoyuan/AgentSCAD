import type { StoredAssemblyEvidence } from "./evidence-snapshot-record";

export type CollisionRepairSelection = {
  snapshotId: string;
  snapshotSha256: string;
  operationId: string;
  poseIndex: number;
};

export function selectCollisionWitness(snapshot: StoredAssemblyEvidence, operationId: string, poseIndex: number) {
  const operation = snapshot.report.disassembly.operations.find(item => item.operationId === operationId);
  const blocked = operation?.path?.blockedAt;
  if (!Number.isSafeInteger(poseIndex) || !snapshot.report.contract.evidenceCurrent || operation?.measuredStatus !== "FAIL" ||
      blocked?.poseIndex !== poseIndex || !blocked.replayFrame ||
      blocked.replayFrame.frame !== "right-handed-mm-row-major-4x4/v1" ||
      !["INTERSECT", "CONTAINED"].includes(blocked.collision)) return null;
  return {
    snapshotSha256: snapshot.snapshotSha256,
    checkerVersion: snapshot.checkerVersion,
    archiveSha256: snapshot.report.archiveSha256,
    operationId,
    movingInstanceId: operation.instanceId,
    obstacleInstanceId: blocked.obstacleId as string,
    poseIndex,
    finding: {
      collision: blocked.collision as "INTERSECT" | "CONTAINED",
      reason: blocked.collisionReason as string,
      testedPairs: blocked.testedPairs as number,
      trianglePair: blocked.trianglePair as { movingTriangleIndex: number; obstacleTriangleIndex: number } | null,
      witnessCentroidPointMm: blocked.witnessCentroidPointMm as number[] | null,
    },
    frame: blocked.replayFrame as {
      frame: "right-handed-mm-row-major-4x4/v1";
      movingWorldFromLocal: number[];
      obstacleWorldFromLocal: number[];
      movingMeshSha256: string;
      obstacleMeshSha256: string;
    },
  };
}

export type CollisionRepairWitness = NonNullable<ReturnType<typeof selectCollisionWitness>>;
