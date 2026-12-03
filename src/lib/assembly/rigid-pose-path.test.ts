import { expect, test } from "bun:test";
import { boxStl, tubeStl } from "../geometry/__tests__/solids";
import { checkRigidPosePath } from "./rigid-pose-path";
import { translationMatrix, rotationAboutAxis } from "./path-and-motion";
const base={moving:boxStl([0,0,0],[1,1,1]),obstacles:{wall:boxStl([2,-1,-1],[3,2,2])},maxTranslationStepMm:0.5,maxRotationStepDeg:5};
test("an intermediate collision blocks a path with a clear endpoint",()=>{
  const result=checkRigidPosePath({...base,poses:Array.from({length:9},(_,i)=>translationMatrix([i/2,0,0]))});
  expect(result.status).toBe("FAIL");
  expect(result.blockedAt?.poseIndex).toBeGreaterThan(0);
});
test("sampled replay records the measured triangle pair and withholds it on exhaustion", () => {
  const args = { ...base, poses: [translationMatrix([1.5, 0, 0]), translationMatrix([2, 0, 0])] };
  const measured = checkRigidPosePath(args);
  expect(measured.blockedAt?.collision).toBe("INTERSECT");
  expect(measured.blockedAt?.trianglePair).toMatchObject({
    movingTriangleIndex: expect.any(Number), obstacleTriangleIndex: expect.any(Number),
  });
  expect(measured.blockedAt?.witnessCentroidPointMm).toHaveLength(3);
  expect(measured.testedTrianglePairs).toBeGreaterThan(0);

  const exhausted = checkRigidPosePath({ ...args, maxPairTestsPerPose: 1 });
  expect(exhausted.status).toBe("NOT_RUN");
  expect(exhausted.blockedAt).toBeUndefined();
  expect(exhausted.testedTrianglePairs).toBe(1);
  expect(exhausted.undecidedAt).toMatchObject({
    collision: "UNKNOWN", poseIndex: 0, obstacleId: "wall",
    testedTrianglePairs: 1, trianglePair: null, witnessCentroidPointMm: null,
  });
  expect(exhausted.undecidedAt?.replayFrame.movingWorldFromLocal).toEqual(args.poses[0]);
});
test("skipped samples, static paths and nonrigid poses cannot pass",()=>{
  const identity=translationMatrix([0,0,0]);
  expect(()=>checkRigidPosePath({...base,poses:[identity,translationMatrix([4,0,0])]})).toThrow("gap");
  expect(()=>checkRigidPosePath({...base,poses:[identity,identity]})).toThrow("static");
  for(let angle=1;angle<90;angle++) {
    const rotated=rotationAboutAxis([0,0,0],[0,0,1],angle*Math.PI/180);
    expect(()=>checkRigidPosePath({...base,poses:[rotated,[...rotated]]})).toThrow("static");
  }
  const scaled=[...identity];scaled[0]=2;
  expect(()=>checkRigidPosePath({...base,poses:[identity,scaled]})).toThrow("rigid");
  expect(()=>checkRigidPosePath({...base,poses:[identity],maxTranslationStepMm:NaN})).toThrow();
});
test("a clear outward path and its reverse preserve actual cumulative poses",()=>{
  const poses=Array.from({length:9},(_,i)=>translationMatrix([0,i/2,0]));
  const outward=checkRigidPosePath({...base,poses,requireSeparatedEnd:true});
  expect(outward.status).toBe("PASS");
  expect(outward.posesSha256).toHaveLength(64);
  expect(checkRigidPosePath({...base,poses:[...poses].reverse()}).status).toBe("PASS");
});

test("clear samples inside the combined obstacle envelope leave complete removal unverified", () => {
  const input = {
    moving: boxStl([0, 0, 0], [1, 1, 1]),
    obstacles: {
      left: boxStl([-2, -2, -2], [-1, 2, 2]),
      right: boxStl([3, -2, -2], [4, 2, 2]),
    },
    poses: [translationMatrix([0, 0, 0]), translationMatrix([0, 0, 0.5])],
    maxTranslationStepMm: 0.5,
    maxRotationStepDeg: 5,
  };
  expect(checkRigidPosePath(input).status).toBe("PASS");
  const removal = checkRigidPosePath({ ...input, requireSeparatedEnd: true });
  expect(removal.status).toBe("NOT_RUN");
  expect(removal.reason).toContain("Complete removal is unverified");
  expect(removal.posesEvaluated).toBe(2);
  expect("blockedAt" in removal).toBe(false);
});

test("continuous translation certificates prove clear intervals and fail closed otherwise", () => {
  const clear = checkRigidPosePath({
    ...base,
    poses: Array.from({ length: 9 }, (_, index) => translationMatrix([0, index / 2, 0])),
    requireSeparatedEnd: true,
    requireContinuousTranslation: true,
  });
  expect(clear.status).toBe("PASS");
  expect(clear.continuousTranslation).toMatchObject({
    status: "PASS",
    method: "segment-translation-swept-aabb/v1",
    unresolvedIntervals: [],
  });
  expect(clear.continuousTranslation?.certifiedSegments).toBeGreaterThan(0);
  expect(clear.continuousTranslation?.minimumClearanceMm).toBeGreaterThan(0);

  const rotating = checkRigidPosePath({
    moving: boxStl([0, 0, 0], [0.5, 0.5, 0.5]),
    obstacles: { wall: boxStl([4, -1, -1], [5, 2, 2]) },
    poses: [
      translationMatrix([0, 0, 0]),
      rotationAboutAxis([0, 0, 0], [0, 0, 1], 5 * Math.PI / 180),
    ],
    maxTranslationStepMm: 1,
    maxRotationStepDeg: 5,
    requireContinuousTranslation: true,
  });
  expect(rotating.status).toBe("NOT_RUN");
  expect(rotating.continuousTranslation?.unresolvedIntervals[0].reason).toContain("Rotation");

  const throughHole = checkRigidPosePath({
    moving: boxStl([-0.25, -0.25, 0], [0.25, 0.25, 0.5]),
    obstacles: { tube: tubeStl({ outerRadius: 5, innerRadius: 2, height: 10, segments: 32 }) },
    poses: Array.from({ length: 20 }, (_, index) => translationMatrix([0, 0, index / 2])),
    maxTranslationStepMm: 0.5,
    maxRotationStepDeg: 1,
    requireContinuousTranslation: true,
  });
  expect(throughHole.status).toBe("NOT_RUN");
  expect(throughHole.reason).toContain("not continuously certified");
  expect(throughHole.continuousTranslation?.unresolvedIntervals.length).toBeGreaterThan(0);
});

test("continuous translation budget, depth and overlapping envelopes stay unverified", () => {
  const near = { moving: boxStl([0, 0, 0], [1, 1, 1]), obstacles: { wall: boxStl([2, -1, -1], [3, 2, 2]) } };
  const disjointPath = Array.from({ length: 3 }, (_, index) => translationMatrix([0, index / 2, 0]));
  const exhausted = checkRigidPosePath({
    ...near,
    poses: disjointPath,
    maxTranslationStepMm: 0.5,
    maxRotationStepDeg: 1,
    requireContinuousTranslation: true,
    maxContinuousIntervals: 1,
  });
  expect(exhausted.status).toBe("NOT_RUN");
  expect(exhausted.reason).toContain("not continuously certified");
  expect(exhausted.continuousTranslation?.unresolvedIntervals[0].reason).toContain("exceeded");

  const depthLimited = checkRigidPosePath({
    moving: boxStl([0, 0, 0], [1, 1, 1]),
    obstacles: { wall: boxStl([2, 0, 0], [2.5, 1, 1]) },
    poses: [translationMatrix([0, 0, 0]), translationMatrix([4, 0, 0])],
    maxTranslationStepMm: 4,
    maxRotationStepDeg: 1,
    requireContinuousTranslation: true,
    continuousMaxDepth: 0,
  });
  expect(depthLimited.status).toBe("NOT_RUN");
  expect(depthLimited.continuousTranslation?.testedIntervals).toBe(1);
  expect(depthLimited.continuousTranslation?.unresolvedIntervals[0].reason).toContain("maximum subdivision depth");
});

test("a final collision check that finishes after the deadline cannot return PASS",()=>{
  const original=performance.now;
  let calls=0;
  Object.defineProperty(performance,"now",{configurable:true,value:()=>++calls<=4?0:100});
  try {
    const result=checkRigidPosePath({...base,poses:[translationMatrix([0,0,0]),translationMatrix([0,0.1,0])],budgetMs:1});
    expect(result.status).toBe("NOT_RUN");
    expect(result.reason).toContain("budget");
    expect(result.posesEvaluated).toBe(2);
  } finally {Object.defineProperty(performance,"now",{configurable:true,value:original});}
});


test("path failures name the obstacle, pose and initial-pose condition", () => {
  const intermediate = checkRigidPosePath({ ...base,
    poses: Array.from({ length: 9 }, (_, i) => translationMatrix([i / 2, 0, 0])) });
  expect(intermediate.status).toBe("FAIL");
  expect(intermediate.reason).toContain("wall");
  expect(intermediate.reason).toContain("Sampled path pose");
  const overlap = checkRigidPosePath({ ...base,
    obstacles: { wall: boxStl([0, 0, 0], [1, 1, 1]) },
    poses: [translationMatrix([0, 0, 0]), translationMatrix([0, 0.5, 0])] });
  expect(overlap.status).toBe("FAIL");
  expect(overlap.reason).toContain("Initial pose intersects wall");
});
