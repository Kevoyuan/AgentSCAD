import { expect, test } from "bun:test";
import { observeCircularFeature } from "../circular-feature-observation";
import { CircularFeatureDatum } from "../circular-feature-protocol";
import { prismStl } from "./prism";
import { mergeStl, tubeStl } from "./solids";

const datum = CircularFeatureDatum.parse({
  origin: [-7, 0, 0], direction: [0, 0, 1], stationsMm: [2, 4], maxCenterOffsetMm: 0.25, role: "shaft",
});
const shaft = (x: number, segments = 96) => prismStl({ radius: 3, center: [x, 0], height: 6, segments });

test("reports the local shaft and eccentricity with an equal-diameter decoy visible", () => {
  const observed = observeCircularFeature(mergeStl(shaft(-6.8), shaft(7)), datum);
  expect(observed.status, observed.reason).toBe("OBSERVED");
  expect(observed.featureIdentityStatus).toBe("NOT_RUN");
  expect(observed.maxObservedCenterOffsetMm).toBeCloseTo(0.2, 5);
  expect(observed.diameterMm?.max).toBeCloseTo(6, 5);
  expect(observed.samples.map(sample => sample.candidates.length)).toEqual([2, 2]);
  expect(observed.calibratedUncertaintyMm).toBeNull();
});

test("retains both candidates when the datum admits either one", () => {
  const result = observeCircularFeature(mergeStl(shaft(-6.8), shaft(7)), { ...datum, maxCenterOffsetMm: 15 });
  expect(result.status).toBe("NOT_RUN");
  expect(result.diameterMm).toBeNull();
  expect(result.samples.map(sample => sample.association)).toEqual(["AMBIGUOUS", "AMBIGUOUS"]);
  expect(result.samples.map(sample => sample.candidates.length)).toEqual([2, 2]);
});

test("a same-diameter contour in a different position cannot stand in for a missing target", () => {
  const result = observeCircularFeature(shaft(7), datum);
  expect(result.status).toBe("NOT_RUN");
  expect(result.samples[0].association).toBe("MISSING");
  expect(result.samples[0].candidates[0].centerOffsetMm).toBeCloseTo(14, 5);
  expect(result.diameterMm).toBeNull();
});

test("an unverified or mismatched role does not become a measurement for the requested role", () => {
  const result = observeCircularFeature(shaft(-7), { ...datum, role: "bore" });
  expect(result.roleCheck?.observedRole).toBe("shaft");
  expect(result.status).toBe("NOT_RUN");
  expect(result.diameterMm).toBeNull();

  const concentric = tubeStl({ outerRadius: 5, innerRadius: 3, height: 6, segments: 96 });
  const tubeResult = observeCircularFeature(concentric, { ...datum, origin: [0, 0, 0], role: "bore" });
  expect(tubeResult.samples.map(sample => sample.candidates.length)).toEqual([2, 2]);
  expect(tubeResult.status).toBe("NOT_RUN");
});

test("the measured diameter envelope reflects resolution without claiming calibration", () => {
  const coarse = observeCircularFeature(shaft(-7, 32), datum);
  const fine = observeCircularFeature(shaft(-7, 96), datum);
  expect(coarse.status).toBe("OBSERVED");
  expect(fine.status).toBe("OBSERVED");
  expect(coarse.diameterMm?.max).toBeCloseTo(fine.diameterMm!.max, 5);
  expect(coarse.diameterMm?.min).toBeCloseTo(6 * Math.cos(Math.PI / 32), 5);
  expect(fine.diameterMm?.min).toBeCloseTo(6 * Math.cos(Math.PI / 96), 5);
  expect(coarse.calibratedUncertaintyMm).toBeNull();
  expect(fine.calibratedUncertaintyMm).toBeNull();
});

test("bounds the requested sections and preserves unavailable samples", () => {
  expect(CircularFeatureDatum.safeParse({ ...datum, stationsMm: [2, 2] }).success).toBe(false);
  expect(CircularFeatureDatum.safeParse({ ...datum, direction: [0, 0, 0] }).success).toBe(false);
  const result = observeCircularFeature(shaft(-7), { ...datum, stationsMm: [2, 8] });
  expect(result.status).toBe("NOT_RUN");
  expect(result.samples.map(sample => sample.candidates.length)).toEqual([1, 0]);
});
