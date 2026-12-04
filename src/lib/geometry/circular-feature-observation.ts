import type { CircularFeatureDatum } from "./circular-feature-protocol";
import { measureCircularSections } from "./circular-section";
import { observeSectionFeatureRole } from "./section-feature-role";
import { dot, normalize, planeBasis, subtract, type Vec3 } from "./stl-mesh";

const MAX_MESH_BYTES = 84 + 50 * 50_000;

type Candidate = {
  center: Vec3;
  centerOffsetMm: number;
  withinDatumWindow: boolean;
  diameterMm: { min: number; max: number };
  formErrorMm: number;
};

export function observeCircularFeature(stl: Buffer, datum: CircularFeatureDatum) {
  const direction = normalize(datum.direction);
  const { u, v } = planeBasis(direction);
  const samples: Array<{
    stationMm: number;
    candidates: Candidate[];
    association: "UNIQUE" | "MISSING" | "AMBIGUOUS" | "UNAVAILABLE";
    sectionError: string | null;
  }> = [];
  const base = {
    samples,
    featureIdentityStatus: "NOT_RUN" as const,
    calibratedUncertaintyMm: null,
    coverage: "Sampled regular polygon sections of one selector mesh, in part-local millimetres. Test the supplied datum and report the tessellated diameter envelope. Independent feature identity, continuity and physical fit require separate evidence.",
  };
  const unavailable = (reason: string, roleCheck: ReturnType<typeof observeSectionFeatureRole> | null = null) => ({
    ...base, status: "NOT_RUN" as const, reason, roleCheck, diameterMm: null, maxObservedCenterOffsetMm: null,
  });
  if (stl.length > MAX_MESH_BYTES) return unavailable("Mesh exceeds the 50,000-triangle observation budget.");

  const centers: Array<[number, number]> = [];
  const selections: Candidate[] = [];
  for (const stationMm of datum.stationsMm) {
    const origin: Vec3 = [
      datum.origin[0] + direction[0] * stationMm,
      datum.origin[1] + direction[1] * stationMm,
      datum.origin[2] + direction[2] * stationMm,
    ];
    try {
      const section = measureCircularSections({ stl, origin, normal: direction, radiusMm: { min: 0.001, max: 1e5 } });
      const candidates = section.circles.map(circle => {
        const offset = subtract(circle.center, origin);
        const centerOffsetMm = Math.hypot(dot(offset, u), dot(offset, v));
        return {
          center: circle.center,
          centerOffsetMm,
          withinDatumWindow: centerOffsetMm <= datum.maxCenterOffsetMm,
          diameterMm: { min: 2 * circle.radiusMm.min, max: 2 * circle.radiusMm.max },
          formErrorMm: circle.formErrorMm,
        };
      });
      candidates.sort((a, b) => a.centerOffsetMm - b.centerOffsetMm || a.diameterMm.max - b.diameterMm.max);
      const eligible = candidates.filter(candidate => candidate.withinDatumWindow);
      samples.push({
        stationMm, candidates, sectionError: null,
        association: eligible.length === 1 ? "UNIQUE" : eligible.length === 0 ? "MISSING" : "AMBIGUOUS",
      });
      if (eligible.length === 1) {
        selections.push(eligible[0]);
        const offset = subtract(eligible[0].center, origin);
        centers.push([dot(offset, u), dot(offset, v)]);
      }
    } catch (error) {
      samples.push({ stationMm, candidates: [], association: "UNAVAILABLE", sectionError: error instanceof Error ? error.message : "Section unavailable." });
    }
  }
  if (samples.some(sample => sample.sectionError)) return unavailable("At least one requested section could not be measured.");
  if (samples.some(sample => sample.association === "AMBIGUOUS")) {
    return unavailable("At least one section contains multiple supported circles inside the datum window.");
  }
  if (samples.some(sample => sample.association === "MISSING")) {
    return unavailable("At least one section has no supported circle inside the datum window.");
  }
  const roleCheck = observeSectionFeatureRole({ stl, axis: { origin: datum.origin, direction }, stationsMm: datum.stationsMm, centers });
  if (roleCheck.observedRole !== datum.role) return unavailable("The sampled local role could not be confirmed.", roleCheck);
  return {
    ...base,
    status: "OBSERVED" as const,
    reason: "A single circle inside the supplied datum window matched the requested local role at each sampled station.",
    roleCheck,
    diameterMm: {
      min: Math.min(...selections.map(candidate => candidate.diameterMm.min)),
      max: Math.max(...selections.map(candidate => candidate.diameterMm.max)),
    },
    maxObservedCenterOffsetMm: Math.max(...selections.map(candidate => candidate.centerOffsetMm)),
  };
}
