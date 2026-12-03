import { generateThreadReference } from "../../../scripts/eval/generated-thread-reference";
import { expect,test } from "bun:test";
import { prismStl } from "../geometry/__tests__/prism";
import { explorePhasePairedThreadBoreAxis, exploreThreadAxis,exploreThreadCoaxiality } from "./thread-axis-prototype";
function shiftAndTilt(stl:Buffer,offset:number,slope:number) {
  const copy=Buffer.from(stl), count=copy.readUInt32LE(80);
  for(let i=0;i<count;i++)for(let v=0;v<3;v++) {
    const at=84+i*50+12+12*v;
    copy.writeFloatLE(copy.readFloatLE(at)+offset+slope*copy.readFloatLE(at+8),at);
  }
  return copy;
}
test("axis candidates observe shifted and tilted geometry but cannot assert a calibrated pass",()=>{
  const original=prismStl({radius:4.5,height:10,segments:64});
  const a=exploreThreadAxis(original,[2,5,8]);
  const b=exploreThreadAxis(shiftAndTilt(original,0.5,0.1),[2,5,8]);
  expect(a.status).toBe("NOT_RUN");expect(b.status).toBe("NOT_RUN");
  expect("axis" in a && a.axis).toBeDefined();expect("axis" in b && b.axis).toBeDefined();
  const c=exploreThreadCoaxiality(a,b);
  expect(c.status).toBe("NOT_RUN");
  expect("offsetEstimateMm" in c && c.offsetEstimateMm!).toBeGreaterThan(0.7);
  expect("angleEstimateDeg" in c && c.angleEstimateDeg!).toBeGreaterThan(4);
});
test("unsupported radii and insufficient stations never create a successful axis",()=>{
  expect(()=>exploreThreadAxis(prismStl({radius:4.5,height:10,segments:64}),[2,5])).toThrow();
  const unsupported=exploreThreadAxis(prismStl({radius:1,height:10,segments:64}),[2,5,8]);
  expect(unsupported.status).toBe("NOT_RUN");
  expect("axis" in unsupported).toBe(false);
});

test("opposed phases retain both measured sections and fit their midpoint heights", () => {
  const bore = generateThreadReference({
    minorRadiusMm: 4.15, majorRadiusMm: 4.75, outerRadiusMm: 5.25,
    heightMm: 6, pitchMm: 1.5, centerMm: [0, 0], boreSlopePerMm: [0.04, 0],
  }, 2, 16, 0);
  const binding = { seedMm: [0, 0], role: "bore", sampling: "enclosing-contour-endpoints", circleFit: "least-squares-support" } as const;
  const feature = { ...binding, seedMm: [...binding.seedMm] as [number, number] };
  const offsets = [0.6, 2.1, 3.6, 5.1];
  const measured = explorePhasePairedThreadBoreAxis(bore.stl, offsets, 1.5, feature);
  expect(measured.status).toBe("NOT_RUN");
  if (!("pairedStations" in measured) || !measured.pairedStations) throw new Error(measured.reason);
  expect(measured.stations).toHaveLength(offsets.length * 2);
  expect(measured.axis?.slope[0]).toBeCloseTo(0.04, 2);
  measured.pairedStations.forEach((station, index) => {
    const [before, after] = station.sampleHeightsMm;
    expect(station.z).toBeCloseTo(offsets[index], 8);
    expect(after - before).toBeCloseTo(0.75, 8);
    const a = measured.stations.find(item => item.z === before)!;
    const b = measured.stations.find(item => item.z === after)!;
    expect(station.center).toEqual(a.center.map((value, k) => (value + b.center[k]) / 2) as [number, number]);
  });

  const unavailable = explorePhasePairedThreadBoreAxis(bore.stl, [0.2, 2, 4], 1.5, feature);
  expect(unavailable.status).toBe("NOT_RUN");
  expect(unavailable.reason).toContain("outside mesh interior");
  expect("axis" in unavailable && unavailable.axis).toBeFalsy();
});
