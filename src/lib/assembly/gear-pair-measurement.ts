import { checkGearCoupling, measureGearProfile, type GearProfileMeasurement } from "./gear-marker";
import { GEAR_AXIS_ALIGNMENT, type bindExternalGearPair } from "./gear-pair-binding";

const DISTANCE_TOLERANCE_MM = 0.2;
type Binding = NonNullable<ReturnType<typeof bindExternalGearPair>>;

export function measureExternalGearPose(binding: Binding, inputDeg: number, meshes: readonly Buffer[]) {
  const [pinion, wheel] = meshes.map((stl, index) =>
    measureGearProfile({ stl, mode: "external", center: binding.parts[index].center }));
  return { inputDeg, pinion, wheel };
}

export function summarizeExternalGearPair(binding: Binding, samples: ReturnType<typeof measureExternalGearPose>[]) {
  const coverage = "Bore centres, sampled tooth profiles and marked angular motion at five inputs. Contact, backlash, load and physical function remain unverified.";
  const available = (profile: GearProfileMeasurement) =>
    profile.status === "MEASURED" && profile.axisSource === "bore" && profile.axis && profile.marker && profile.centerMm;
  if (samples.some(sample => !available(sample.pinion) || !available(sample.wheel))) {
    return { status: "NOT_RUN" as const, reason: "A sampled gear lacks a measured bore, tooth profile or index marker.", coverage, samples, coupling: null };
  }
  const reference = samples[2];
  const drift = samples.some(sample => [sample.pinion, sample.wheel].some((profile, index) => {
    const zero = index === 0 ? reference.pinion : reference.wheel;
    const seed = binding.parts[index].center;
    return Math.abs(profile.axis!.direction[2]) < GEAR_AXIS_ALIGNMENT ||
      Math.hypot(profile.centerMm![0] - seed[0], profile.centerMm![1] - seed[1]) > DISTANCE_TOLERANCE_MM ||
      profile.toothCount !== zero.toothCount ||
      Math.abs(profile.pitchRadiusMm! - zero.pitchRadiusMm!) > DISTANCE_TOLERANCE_MM;
  }));
  const coupling = checkGearCoupling({
    pinion: reference.pinion, wheel: reference.wheel, expectedRatio: binding.ratio,
    angleToleranceDeg: 0.5, ratioTolerance: 0.005, centerDistanceToleranceMm: DISTANCE_TOLERANCE_MM,
    poses: samples.map(sample => ({
      inputDeg: sample.inputDeg, pinionAngleDeg: sample.pinion.marker!.angleDeg,
      wheelAngleDeg: sample.wheel.marker!.angleDeg,
    })),
  });
  return { status: drift ? "FAIL" as const : coupling.status,
    reason: drift ? "A sampled bore axis or tooth profile differs from the fixed-centre declaration." : coupling.reason,
    coverage, samples, coupling };
}
