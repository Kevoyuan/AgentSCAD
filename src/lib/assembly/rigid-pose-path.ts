import { createHash } from "crypto";
import { canonicalJson } from "../canonical-json";
import { validateRigidTransform } from "./assembly-spec";
import { meshBounds, readBinaryStl } from "../geometry/stl-mesh";
import { buildBvh, placeBvh, bvhIntersects } from "../geometry/mesh-collision";

export interface ContinuousTranslationCertificate {
  method: "segment-translation-swept-aabb/v1";
  status: "PASS" | "NOT_RUN";
  testedIntervals: number;
  certifiedSegments: number;
  unresolvedIntervals: Array<{
    fromPoseIndex: number;
    toPoseIndex: number;
    fromFraction: number;
    toFraction: number;
    obstacleId: string;
    reason: string;
  }>;
  minimumClearanceMm: number | null;
  maxDepth: number;
  maxIntervals: number;
  coverage: string;
  reason: string;
}

interface PoseWitness {
  poseIndex: number;
  obstacleId: string;
  collision: string;
  testedPairs: number;
  testedTrianglePairs: number;
  collisionReason: string;
  trianglePair: { movingTriangleIndex: number; obstacleTriangleIndex: number } | null;
  witnessCentroidPointMm: number[] | null;
  replayFrame: {
    frame: "right-handed-mm-row-major-4x4/v1";
    movingWorldFromLocal: number[];
    obstacleWorldFromLocal: number[];
    movingMeshSha256: string;
    obstacleMeshSha256: string;
  };
}

export interface RigidPosePathResult {
  method: string;
  movingSha256: string;
  obstacles: Record<string, string>;
  obstacleTransforms: Record<string, number[]>;
  poses: number[][];
  posesSha256: string;
  translationStepMm: number;
  rotationStepDeg: number;
  requireSeparatedEnd: boolean;
  budgetMs: number;
  offlineEvaluation: boolean;
  maxPairTestsPerPose: number;
  testedPairs: number;
  testedTrianglePairs: number;
  coverage: string;
  status: "PASS" | "FAIL" | "NOT_RUN";
  reason: string;
  posesEvaluated?: number;
  blockedAt?: PoseWitness;
  undecidedAt?: PoseWitness;
  continuousTranslation?: ContinuousTranslationCertificate;
}

/** Explicit cumulative poses: supports rotation followed by translation without
 * guessing how to interpolate endpoints. Sampling is not continuous clearance.
 */
export function checkRigidPosePath(input: {
  moving: Buffer;
  obstacles: Record<string, Buffer>;
  /** Optional local-to-world placement for each stationary obstacle mesh. */
  obstacleTransforms?: Record<string, number[]>;
  poses: number[][];
  maxTranslationStepMm: number;
  maxRotationStepDeg: number;
  /** Use separated end bounds to establish complete removal. Overlap leaves removal unverified. */
  requireSeparatedEnd?: boolean;
  /**
   * Certify every consecutive orientation-invariant translation interval with
   * conservative swept AABBs. Rotating intervals stay NOT_RUN.
   */
  requireContinuousTranslation?: boolean;
  continuousMaxDepth?: number;
  maxContinuousIntervals?: number;
  /**
   * Result deadline measured from entry, including mesh parsing and BVH
   * construction. Synchronous work cannot be preempted; a late successful
   * result becomes NOT_RUN once control returns to a deadline check.
   */
  budgetMs?: number;
  /**
   * Triangle-pair ceiling for each pose/obstacle collision query. Declaring a
   * larger value is allowed, but the report has to carry the number so the CPU
   * cost is auditable. The product default is unchanged at 200000.
   */
  maxPairTestsPerPose?: number;
  pruneTriangleBounds?: boolean;
  /**
   * Product callers leave this unset. Offline evaluation may declare a longer
   * wall-clock deadline, which the result records alongside measured cost. This
   * relaxes no geometric threshold: an UNKNOWN collision still blocks.
   */
  offlineEvaluation?: boolean;
}): RigidPosePathResult {
  const started=performance.now();
  if (!Array.isArray(input.poses) || input.poses.length < 2 || input.poses.length > 4096) throw new Error("Expected 2–4096 explicit poses");
  if (![input.maxTranslationStepMm,input.maxRotationStepDeg].every(n=>Number.isFinite(n)&&n>0) || input.maxRotationStepDeg>180) throw new Error("Invalid pose sampling bounds");
  const budgetMs=input.budgetMs??5000;
  const offline=input.offlineEvaluation===true;
  const maxPairTestsPerPose=input.maxPairTestsPerPose??200000;
  const continuousMaxDepth=input.continuousMaxDepth??8;
  const maxContinuousIntervals=input.maxContinuousIntervals??100000;
  if(!Number.isInteger(maxPairTestsPerPose)||maxPairTestsPerPose<1||maxPairTestsPerPose>20_000_000)throw new Error("Invalid per-pose collision budget");
  if(!Number.isFinite(budgetMs)||budgetMs<=0||budgetMs>(offline?900000:60000))throw new Error("Invalid evaluation budget");
  if(input.requireContinuousTranslation && (!Number.isInteger(continuousMaxDepth)||continuousMaxDepth<0||continuousMaxDepth>16))throw new Error("Invalid continuous translation depth");
  if(input.requireContinuousTranslation && (!Number.isInteger(maxContinuousIntervals)||maxContinuousIntervals<1||maxContinuousIntervals>200000))throw new Error("Invalid continuous translation interval budget");
  const poses=input.poses.map(p=>{
    const result=validateRigidTransform(p);
    if(!result.success)throw new Error("Pose must be a finite right-handed rigid transform");
    return result.data;
  });
  let translationStepMm=0,rotationStepDeg=0;
  for(let i=1;i<poses.length;i++) {
    const a=poses[i-1],b=poses[i];
    translationStepMm=Math.max(translationStepMm,Math.hypot(b[3]-a[3],b[7]-a[7],b[11]-a[11]));
    const trace=[0,1,2,4,5,6,8,9,10].reduce((sum,k)=>sum+a[k]*b[k],0);
    rotationStepDeg=Math.max(rotationStepDeg,Math.acos(Math.max(-1,Math.min(1,(trace-1)/2)))*180/Math.PI);
  }
  if(translationStepMm>input.maxTranslationStepMm+1e-8 || rotationStepDeg>input.maxRotationStepDeg+1e-6)throw new Error(`Pose gap exceeds declared sampling bounds: maximum frame-origin translation ${translationStepMm.toFixed(6)} mm (limit ${input.maxTranslationStepMm} mm), maximum rotation ${rotationStepDeg.toFixed(6)} deg (limit ${input.maxRotationStepDeg} deg). Supply sufficiently dense explicit poses; do not increase the verifier limits to make this path pass.`);
  if(!poses.some(p=>p.some((v,k)=>Math.abs(v-poses[0][k])>1e-10)))throw new Error("A repeated static pose is not a motion path");
  const entries=Object.entries(input.obstacles);
  if(!entries.length || entries.length>32 || entries.length*poses.length>100_000)throw new Error("Invalid obstacle or sampling budget");
  const buffers=[input.moving,...entries.map(([,b])=>b)];
  if(buffers.some(b=>b.length>64*1024*1024)||buffers.reduce((s,b)=>s+b.length,0)>128*1024*1024)throw new Error("Mesh byte budget exceeded");
  const sha=(v:Buffer|string)=>createHash("sha256").update(v).digest("hex");
  const suppliedTransforms=input.obstacleTransforms??{};
  if(Object.keys(suppliedTransforms).some(id=>!Object.hasOwn(input.obstacles,id)))throw new Error("Transform refers to an unknown obstacle");
  const obstacleTransforms=Object.fromEntries(entries.map(([id])=>{
    const checked=validateRigidTransform(suppliedTransforms[id]??[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);
    if(!checked.success)throw new Error("Obstacle transform must be rigid");
    return [id,checked.data];
  }));
  const movingMesh=readBinaryStl(input.moving);
  const moving=buildBvh(movingMesh);
  const localBounds=meshBounds(movingMesh);
  const obstacles=entries.map(([id,b])=>({id,placed:placeBvh(buildBvh(readBinaryStl(b)),obstacleTransforms[id])}));
  const base={method:"explicit-rigid-pose-path/v1",movingSha256:sha(input.moving),obstacles:Object.fromEntries(entries.map(([id,b])=>[id,sha(b)])),
    obstacleTransforms,poses,posesSha256:sha(canonicalJson(poses)),translationStepMm,rotationStepDeg,requireSeparatedEnd:input.requireSeparatedEnd??false,budgetMs,
    offlineEvaluation:offline,maxPairTestsPerPose,testedPairs:0,testedTrianglePairs:0,
    coverage:input.requireContinuousTranslation
      ? "Explicit sampled rigid poses plus conservative swept-AABB certificates only for unchanged-orientation translation intervals. Rotation, AABB overlap and budget exhaustion remain NOT_RUN. No force, friction, deformation or physical verification."
      : "Only explicit sampled rigid poses. Translation step describes frame-origin motion, rotation step describes orientation. End-envelope separation is a sufficient condition. Overlapping bounds leave complete removal unverified. No continuous swept-volume, tool access, forces, detent stability or physical verification."};
  for(let i=0;i<poses.length;i++) {
    if(performance.now()-started>budgetMs)return {...base,status:"NOT_RUN" as const,reason:`Path exceeded its ${budgetMs} ms evaluation budget`,posesEvaluated:i};
    const placed=placeBvh(moving,poses[i]);
    for(const other of obstacles) {
      const collision=bvhIntersects(placed,other.placed,{maxPairTests:maxPairTestsPerPose,pruneTriangleBounds:input.pruneTriangleBounds});
      // Accumulated in place so every early return carries the real CPU cost.
      base.testedPairs+=collision.testedPairs;
      // Legacy BVH budget exhaustion can count the refused next pair.
      const testedTrianglePairs = Math.min(collision.testedPairs, maxPairTestsPerPose);
      base.testedTrianglePairs += testedTrianglePairs;
      if (collision.blocked) {
        const witness: PoseWitness = {
          poseIndex: i, obstacleId: other.id, collision: collision.status,
          testedPairs: collision.testedPairs, testedTrianglePairs,
          collisionReason: collision.reason,
          trianglePair: collision.pair ? {
            movingTriangleIndex: collision.pair.a, obstacleTriangleIndex: collision.pair.b,
          } : null,
          witnessCentroidPointMm: collision.point,
          replayFrame: {
            frame: "right-handed-mm-row-major-4x4/v1",
            movingWorldFromLocal: poses[i], obstacleWorldFromLocal: obstacleTransforms[other.id],
            movingMeshSha256: base.movingSha256, obstacleMeshSha256: base.obstacles[other.id],
          },
        };
        if (collision.status === "UNKNOWN") {
          return { ...base, status: "NOT_RUN", reason: collision.reason, posesEvaluated: i + 1, undecidedAt: witness };
        }
        const poseLabel = i === 0 ? `Initial pose intersects ${other.id}` : `Sampled path pose ${i}/${poses.length - 1} intersects ${other.id}`;
        return { ...base, status: "FAIL", reason: `${poseLabel} (${collision.status}): ${collision.reason}`,
          posesEvaluated: i + 1, blockedAt: witness };
      }
      if(performance.now()-started>budgetMs)return {...base,status:"NOT_RUN" as const,reason:`Path exceeded its ${budgetMs} ms evaluation budget`,posesEvaluated:i+1};
    }
    if(i===poses.length-1 && input.requireSeparatedEnd) {
      const envelope=[Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity];
      for(const o of obstacles)for(let k=0;k<3;k++){envelope[k]=Math.min(envelope[k],o.placed.worldBounds[k]);envelope[k+3]=Math.max(envelope[k+3],o.placed.worldBounds[k+3]);}
      const b=placed.worldBounds;
      const outsideEnvelope = [0, 1, 2].some(k => b[k+3] < envelope[k]-1e-6 || b[k] > envelope[k+3]+1e-6);
      if (!outsideEnvelope) {
        return {
          ...base,
          status: "NOT_RUN" as const,
          reason: "Complete removal is unverified because the final pose bounds overlap the obstacle envelope. All sampled poses were collision-free.",
          posesEvaluated: i+1,
        };
      }
    }
  }
  if(performance.now()-started>budgetMs)return {...base,status:"NOT_RUN" as const,reason:`Path exceeded its ${budgetMs} ms evaluation budget`,posesEvaluated:poses.length};
  if(input.requireContinuousTranslation) {
    const flatBounds=(pose:ArrayLike<number>)=> {
      const corners:[number,number,number][]=[];
      for(const x of [localBounds.min[0],localBounds.max[0]]) for(const y of [localBounds.min[1],localBounds.max[1]]) for(const z of [localBounds.min[2],localBounds.max[2]]) {
        corners.push([
          pose[0]*x+pose[1]*y+pose[2]*z+pose[3],
          pose[4]*x+pose[5]*y+pose[6]*z+pose[7],
          pose[8]*x+pose[9]*y+pose[10]*z+pose[11],
        ]);
      }
      return [
        Math.min(...corners.map(c=>c[0])),Math.min(...corners.map(c=>c[1])),Math.min(...corners.map(c=>c[2])),
        Math.max(...corners.map(c=>c[0])),Math.max(...corners.map(c=>c[1])),Math.max(...corners.map(c=>c[2])),
      ];
    };
    const boundsAtPose=poses.map(flatBounds);
    const sweepBounds=(a:ArrayLike<number>,b:ArrayLike<number>,from:number,to:number)=>Array.from({length:3},(_,axis)=>{
      const start=a[axis]+(b[axis]-a[axis])*from;
      const end=a[axis]+(b[axis]-a[axis])*to;
      return [Math.min(start,end),Math.max(start,end)];
    });
    const aabbClearance=(a:ArrayLike<number>,b:ArrayLike<number>)=>{
      let squared=0;
      for(let axis=0;axis<3;axis++) {
        const gap=Math.max(b[axis]-a[axis+3],a[axis]-b[axis+3]);
        if(gap>0)squared+=gap*gap;
      }
      return squared>0?Math.sqrt(squared):null;
    };
    const unresolved:Array<{fromPoseIndex:number;toPoseIndex:number;fromFraction:number;toFraction:number;obstacleId:string;reason:string}>=[];
    let certifiedSegments=0;
    let testedIntervals=0;
    let minimumClearanceMm:number|null=null;
    let exhausted=false;
    const noteClear=(clearance:number)=>{
      minimumClearanceMm=minimumClearanceMm===null?clearance:Math.min(minimumClearanceMm,clearance);
    };
    const unresolvedOnce=(entry:typeof unresolved[number])=>{
      if(unresolved.length<128)unresolved.push(entry);
    };
    const certifyInterval=(inputInterval:{fromPoseIndex:number;toPoseIndex:number;obstacleId:string;
      start:ArrayLike<number>;end:ArrayLike<number>;obstacle:ArrayLike<number>;from:number;to:number;depth:number;}):void=>{
      if(exhausted)return;
      if(performance.now()-started>budgetMs||testedIntervals>=maxContinuousIntervals) {
        exhausted=true;
        unresolvedOnce({fromPoseIndex:inputInterval.fromPoseIndex,toPoseIndex:inputInterval.toPoseIndex,
          fromFraction:inputInterval.from,toFraction:inputInterval.to,obstacleId:inputInterval.obstacleId,
          reason:"Continuous translation certificate exceeded its evaluation budget"});
        return;
      }
      testedIntervals++;
      const swept=sweepBounds(inputInterval.start,inputInterval.end,inputInterval.from,inputInterval.to);
      const envelope=[swept[0][0],swept[1][0],swept[2][0],swept[0][1],swept[1][1],swept[2][1]];
      const clearance=aabbClearance(envelope,inputInterval.obstacle);
      if(clearance!==null&&clearance>1e-6) {
        certifiedSegments++;
        noteClear(clearance);
        return;
      }
      if(inputInterval.depth>=continuousMaxDepth) {
        unresolvedOnce({fromPoseIndex:inputInterval.fromPoseIndex,toPoseIndex:inputInterval.toPoseIndex,
          fromFraction:inputInterval.from,toFraction:inputInterval.to,obstacleId:inputInterval.obstacleId,
          reason:"Swept AABB still overlaps the obstacle at maximum subdivision depth"});
        return;
      }
      const middle=(inputInterval.from+inputInterval.to)/2;
      certifyInterval({...inputInterval,to:middle,depth:inputInterval.depth+1});
      certifyInterval({...inputInterval,from:middle,depth:inputInterval.depth+1});
    };
    for(let i=1;i<poses.length&&!exhausted;i++) {
      const a=poses[i-1],b=poses[i];
      const orientationChanged=[0,1,2,4,5,6,8,9,10].some(k=>Math.abs(a[k]-b[k])>1e-8);
      for(const obstacle of obstacles) {
        if(orientationChanged) {
          unresolvedOnce({fromPoseIndex:i-1,toPoseIndex:i,fromFraction:0,toFraction:1,obstacleId:obstacle.id,
            reason:"Rotation on this interval cannot use the translation-only swept-AABB certificate"});
          continue;
        }
        certifyInterval({fromPoseIndex:i-1,toPoseIndex:i,obstacleId:obstacle.id,
          start:boundsAtPose[i-1],end:boundsAtPose[i],obstacle:obstacle.placed.worldBounds,
          from:0,to:1,depth:0});
      }
    }
    const continuousTranslation={
      method:"segment-translation-swept-aabb/v1" as const,
      status:(unresolved.length?"NOT_RUN":"PASS") as "NOT_RUN"|"PASS",
      testedIntervals,certifiedSegments,unresolvedIntervals:unresolved,minimumClearanceMm,
      maxDepth:continuousMaxDepth,maxIntervals:maxContinuousIntervals,
      coverage:"Only consecutive explicit pose pairs with unchanged orientation and stationary obstacles. A swept AABB disjoint from an obstacle AABB conservatively excludes collision on that whole interval. Overlap, rotation or budget exhaustion remains NOT_RUN. This is not force, friction, deformation or physical validation.",
      reason:unresolved.length
        ?"At least one translation interval or rotating segment is not continuously certified"
        :"Every orientation-invariant translation interval has a disjoint conservative swept-AABB certificate",
    };
    if(continuousTranslation.status==="NOT_RUN") {
      return {...base,status:"NOT_RUN" as const,reason:continuousTranslation.reason,posesEvaluated:poses.length,continuousTranslation};
    }
    return {...base,status:"PASS" as const,reason:"Every listed pose is clear and every translation interval has a conservative continuous certificate",posesEvaluated:poses.length,continuousTranslation};
  }
  return {...base,status:"PASS" as const,reason:"Every listed pose is clear within the stated sampling coverage",posesEvaluated:poses.length};
}
