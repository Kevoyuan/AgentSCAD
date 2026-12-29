import type {
  DeltaStatus,
  ModelDelta,
  ModelEvalCheckSummary,
  ModelEvidenceManifest,
  ModelMeasurements,
  ModelParameterDelta,
} from "@/lib/core/contracts/model-eval";

export interface DeltaCandidate {
  sourceSha256: string;
  meshSha256: string | null;
  stepSha256: string | null;
  normalizedParams: Record<string, unknown>;
  measurements: ModelMeasurements | null;
  checks: ModelEvalCheckSummary[];
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function hashStatus(previous: string | null | undefined, current: string | null | undefined): DeltaStatus {
  if (!previous && !current) return "unknown";
  if (!previous && current) return "added";
  if (previous && !current) return "deleted";
  return previous === current ? "unchanged" : "modified";
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b)) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

function computeParameterChanges(
  previous: Record<string, unknown> | null,
  current: Record<string, unknown>,
): ModelParameterDelta[] {
  const keys = new Set<string>([
    ...(previous ? Object.keys(previous) : []),
    ...Object.keys(current),
  ]);
  const changes: ModelParameterDelta[] = [];
  for (const name of [...keys].sort()) {
    const hadPrev = previous !== null && Object.prototype.hasOwnProperty.call(previous, name);
    const hasNext = Object.prototype.hasOwnProperty.call(current, name);
    if (!hadPrev && hasNext) {
      changes.push({ name, status: "added", next: current[name] });
    } else if (hadPrev && !hasNext) {
      changes.push({ name, status: "deleted", previous: previous[name] });
    } else if (hadPrev && hasNext && !valuesEqual(previous[name], current[name])) {
      changes.push({ name, status: "modified", previous: previous[name], next: current[name] });
    }
  }
  return changes;
}

function computeCheckDelta(
  previous: readonly ModelEvalCheckSummary[],
  current: readonly ModelEvalCheckSummary[],
): ModelDelta["checks"] {
  const prevById = new Map(previous.map((check) => [check.id, check]));
  const currById = new Map(current.map((check) => [check.id, check]));
  const allIds = [...new Set([...prevById.keys(), ...currById.keys()])].sort();

  const newlyFailed: string[] = [];
  const resolvedFailed: string[] = [];
  const newlyNotRun: string[] = [];
  const statusChanges: ModelDelta["checks"]["statusChanges"] = [];

  for (const id of allIds) {
    const prev = prevById.get(id);
    const curr = currById.get(id);
    if (prev && curr && prev.status !== curr.status) {
      statusChanges.push({ id, from: prev.status, to: curr.status });
    }
    const wasFailed = prev?.status === "FAIL" || prev?.status === "ERROR";
    const isFailed = curr?.status === "FAIL" || curr?.status === "ERROR";
    if (isFailed && !wasFailed) newlyFailed.push(id);
    if (wasFailed && curr && !isFailed) resolvedFailed.push(id);
    if (curr?.status === "NOT_RUN" && prev?.status !== "NOT_RUN") newlyNotRun.push(id);
  }

  return { newlyFailed, resolvedFailed, newlyNotRun, statusChanges };
}

/**
 * Pure delta computation between the last accepted revision and the current
 * candidate. Never guesses feature identity across revisions; reports explicit
 * unchanged/modified/added/deleted/unknown status for each tracked channel.
 */
export function computeModelDelta(
  previous: ModelEvidenceManifest | null,
  current: DeltaCandidate,
): ModelDelta {
  if (!previous) {
    return {
      hasPrevious: false,
      sourceStatus: "added",
      meshStatus: current.meshSha256 ? "added" : "unknown",
      stepStatus: current.stepSha256 ? "added" : "unknown",
      parameterChanges: computeParameterChanges(null, current.normalizedParams),
      geometry: {
        status: current.measurements ? "added" : "unknown",
        bboxDeltaMm: null,
        volumeDeltaMm3: null,
        triangleDelta: null,
        componentDelta: null,
        genusDelta: null,
        watertightChanged: null,
      },
      checks: computeCheckDelta([], current.checks),
    };
  }

  const prevMeas = previous.measurements;
  const currMeas = current.measurements;
  const sourceStatus = hashStatus(previous.effectiveSourceSha256, current.sourceSha256);
  const meshStatus = hashStatus(previous.meshSha256, current.meshSha256);
  const stepStatus = hashStatus(previous.stepSha256, current.stepSha256);

  let geometry: ModelDelta["geometry"];
  if (!prevMeas || !currMeas) {
    geometry = {
      status: !prevMeas && currMeas ? "added" : "unknown",
      bboxDeltaMm: null,
      volumeDeltaMm3: null,
      triangleDelta: null,
      componentDelta: null,
      genusDelta: null,
      watertightChanged: null,
    };
  } else {
    const bboxDeltaMm: [number, number, number] | null =
      prevMeas.bounds && currMeas.bounds &&
      prevMeas.bounds.size.length === 3 && currMeas.bounds.size.length === 3
        ? [
            round6(currMeas.bounds.size[0] - prevMeas.bounds.size[0]),
            round6(currMeas.bounds.size[1] - prevMeas.bounds.size[1]),
            round6(currMeas.bounds.size[2] - prevMeas.bounds.size[2]),
          ]
        : null;
    const volumeDeltaMm3 =
      prevMeas.volumeMm3 !== null && currMeas.volumeMm3 !== null &&
      Number.isFinite(prevMeas.volumeMm3) && Number.isFinite(currMeas.volumeMm3)
        ? round6(currMeas.volumeMm3 - prevMeas.volumeMm3)
        : null;
    const triangleDelta = currMeas.triangles - prevMeas.triangles;
    const componentDelta = currMeas.componentCount - prevMeas.componentCount;
    const genusDelta = currMeas.genus - prevMeas.genus;
    const watertightChanged = prevMeas.watertight !== currMeas.watertight;

    const bboxChanged = bboxDeltaMm ? bboxDeltaMm.some((v) => v !== 0) : prevMeas.bounds !== currMeas.bounds;
    const volumeChanged = volumeDeltaMm3 !== null
      ? volumeDeltaMm3 !== 0
      : prevMeas.volumeMm3 !== currMeas.volumeMm3;
    const anyChanged =
      bboxChanged || volumeChanged || triangleDelta !== 0 ||
      componentDelta !== 0 || genusDelta !== 0 || watertightChanged ||
      meshStatus === "modified";

    geometry = {
      status: anyChanged ? "modified" : "unchanged",
      bboxDeltaMm,
      volumeDeltaMm3,
      triangleDelta,
      componentDelta,
      genusDelta,
      watertightChanged,
    };
  }

  return {
    hasPrevious: true,
    sourceStatus,
    meshStatus,
    stepStatus,
    parameterChanges: computeParameterChanges(previous.normalizedParams, current.normalizedParams),
    geometry,
    checks: computeCheckDelta(previous.checks, current.checks),
  };
}
