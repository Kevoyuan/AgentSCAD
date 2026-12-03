/**
 * A07 production measurement closure.
 *
 * The *original user-approved contract* supplies one fixed set of measurement
 * targets for every candidate. The candidate can only change generated CAD
 * geometry, not which assertions will be evaluated or which parts exist.
 *
 * Supports a single framed revolute or a canonical slider-crank with an
 * explicitly selected removal collision.
 */
import { extractEmbeddedAssemblySpec } from "./embedded-spec";
import { validateAssemblySpec, type AssemblySpec } from "./assembly-spec";
import { assemblySpecificationHash } from "./spec-hash";
import { prepareAssembly } from "./prepare-assembly";
import { prepareContractAssembly } from "./prepare-contract-assembly";
import { automaticSliderCrankKinematics } from "./automatic-slider-crank";
import { resolveContractFitRequirements } from "../requirements/contract-bridge";
import { requirementsInScope, type RequirementContract } from "../requirements/requirement-contract";
import { assessMechanismDimension, isMechanismDimensionRequirement } from "../validation/assembly-requirement-assertions";
import { repairMeasuredFailures, type AssemblyMeasurement, type RepairLoopAttempt } from "./repair-loop";
import type { AssemblyFinding } from "./repair-findings";
import { runRepair } from "../repair/repair-controller";
import { canonicalJson } from "../canonical-json";
import type { CollisionRepairWitness } from "./collision-repair-selection";
import { ASSEMBLY_EVIDENCE_CONTINUOUS_TRANSLATION_CHECKER_VERSION } from "./evidence-snapshot-record";
import { buildSliderCrankSourcePoseProtocolFromSpec } from "../tools/slider-crank-source-pose";
import { verifySourcePoses } from "../tools/source-pose-verification";

export class AssemblyRepairUnsupported extends Error {
  constructor(message:string){super(message);this.name="AssemblyRepairUnsupported";}
}
export type ProductionAssemblyRepairInput = {
  originalRequest:string;
  scadSource:string;
  spec:AssemblySpec;
  contract:RequirementContract;
  maxAttempts:1|2;
  modelId?:string|null;
  signal:AbortSignal;
  collisionFeedback?: { witness: CollisionRepairWitness; note: string };
  onAttempt?:(attempt:RepairLoopAttempt)=>Promise<void>|void;
  /** Tests may supply a controlled model. Production always uses runRepair. */
  modelProposal?: (context:{
    currentScad:string;
    findings:AssemblyFinding[];
    prompt:string;
    attempt:number;
    signal:AbortSignal;
  })=>Promise<{scad:string;modelExecution?:RepairLoopAttempt["modelExecution"]}>;
  /** Tests may supply observed geometry. The API never overrides the renderer. */
  measureOverride?: (source:string,signal:AbortSignal)=>Promise<AssemblyMeasurement>;
};

export async function runProductionAssemblyRepair(input:ProductionAssemblyRepairInput) {
  if(![1,2].includes(input.maxAttempts))throw new AssemblyRepairUnsupported("At most two opted-in model repairs can run in one request.");
  if(!input.originalRequest.trim()||!input.scadSource.trim())
    throw new AssemblyRepairUnsupported("A current CAD source and immutable user request are required.");
  const parsed=validateAssemblySpec(input.spec);
  if(!parsed.success)throw new AssemblyRepairUnsupported("The original assembly specification is invalid.");
  const stored=extractEmbeddedAssemblySpec(input.scadSource);
  if(stored.status!=="valid"||
      assemblySpecificationHash(stored.spec)!==assemblySpecificationHash(parsed.data)){
    throw new AssemblyRepairUnsupported("The source does not contain the exact versioned assembly declaration. Repair must not guess parts or ranges.");
  }
  if(!input.spec.parts.length||input.spec.parts.length>8||
    input.spec.instances.length>12||input.spec.parts.some(p=>p.source!=="generated"))
    throw new AssemblyRepairUnsupported("A07 currently requires a complete generated assembly (at most eight part designs and twelve instances).");
  if(input.contract.requestSha256!==await hashRequest(input.originalRequest))
    throw new AssemblyRepairUnsupported("Requirement contract belongs to a different user request.");
  const joints=input.spec.connections.filter(c=>c.type==="revolute");
  const slider = input.collisionFeedback ? automaticSliderCrankKinematics(parsed.data, true) : null;
  const hinge = joints.length === 1 && joints[0].frameA && joints[0].frameB ? joints[0] : null;
  if (!hinge && !slider)
    throw new AssemblyRepairUnsupported("Repair requires a framed single revolute joint or a selected removal collision on a canonical slider-crank.");
  const fitBinding=resolveContractFitRequirements(input.contract,input.spec);
  if(fitBinding.required && fitBinding.status!=="READY")
    throw new AssemblyRepairUnsupported("Frozen user-required fit cannot be independently bound: "+fitBinding.reason);
  // Fixed outside all candidate closures — NEVER follow the proposed source's
  // declared fit bandwidth, sampling granularity or motion range.
  const frozenFitRequirements=fitBinding.requirements;
  const frozenDimensions = requirementsInScope(input.contract).filter(requirement =>
    requirement.required && requirement.applicable && isMechanismDimensionRequirement(requirement.id));
  const motion = slider
    ? { connectionId: slider.crankAxisConnectionId, sliderCrank: true, motionSteps: 9 }
    : { connectionId: hinge!.id, pathSteps: 12, motionSteps: 24 };
  const prepare = slider ? prepareContractAssembly : prepareAssembly;
  const sliderMotion = input.spec.motions.find(item => item.inputConnectionId === slider?.crankAxisConnectionId);
  const range = sliderMotion?.range;
  const sourcePoseCheck = slider && range?.unit === "deg"
    ? buildSliderCrankSourcePoseProtocolFromSpec({
        spec: parsed.data,
        anglesDeg: [0, 1 / 9, 1 / 3].map(fraction => range.min + (range.max - range.min) * fraction),
        budgetMs: 70000,
      })
    : null;
  const requireContinuousTranslation = input.collisionFeedback?.witness.checkerVersion
    === ASSEMBLY_EVIDENCE_CONTINUOUS_TRANSLATION_CHECKER_VERSION;
  const measureGeometry = async (scad: string, spec: AssemblySpec): Promise<AssemblyMeasurement> => {
    const result = await prepare({
      scadSource:scad,spec,
      fitRequirements:frozenFitRequirements,kinematics:motion,
      contractSnapshot:{contract:input.contract,request:input.originalRequest},
      contractGate:{evidenceCurrent:true},
      requireContinuousTranslation,
      options:{signal:input.signal},
    });
    let manifest: AssemblyMeasurement["manifest"] = result.manifest;
    if (sourcePoseCheck?.status === "READY") {
      const observed = await verifySourcePoses({
        ...sourcePoseCheck.protocol, scadSource: scad, spec, options: { signal: input.signal },
      });
      input.signal.throwIfAborted();
      manifest = {
        ...manifest,
        sourceMotion: observed,
        evidence: { ...manifest.evidence, sourceMotion: {
          status: observed.status,
          reason: `Repair source-pose check: ${observed.results.map(item => `${item.id} ${item.status}: ${item.reason}`).join(" ")} ${observed.coverage}`,
        } },
      };
    }
    return {spec,manifest,kinematics:result.kinematics,fitRequirements:frozenFitRequirements};
  };
  const measure=async(scad:string):Promise<AssemblyMeasurement>=>{
    input.signal.throwIfAborted();
    const embedded=extractEmbeddedAssemblySpec(scad);
    if(embedded.status!=="valid"||
      assemblySpecificationHash(embedded.spec)!==assemblySpecificationHash(parsed.data))
      throw new AssemblyRepairUnsupported("Candidate changed frozen assembly declaration.");
    const result = input.measureOverride
      ? await input.measureOverride(scad, input.signal)
      : await measureGeometry(scad, embedded.spec);
    const witness = input.collisionFeedback?.witness;
    if (witness && scad === input.scadSource) {
      const operation = result.manifest.declaredDisassembly?.results.find(
        item => item.operationId === witness.operationId,
      );
      const path = operation?.path;
      const blocked = path && "blockedAt" in path ? path.blockedAt : undefined;
      if (operation?.status !== "FAIL" || operation.instanceId !== witness.movingInstanceId ||
          blocked?.poseIndex !== witness.poseIndex || blocked.obstacleId !== witness.obstacleInstanceId ||
          blocked.collision !== witness.finding.collision ||
          !sameReplayPose(blocked.replayFrame, witness.frame)) {
        throw new AssemblyRepairUnsupported("Current measurement could not reproduce the selected collision. Save a new snapshot before requesting repair.");
      }
    }
    if (!frozenDimensions.length) return result;
    return { ...result, manifest: {
      ...result.manifest,
      requiredDimensionChecks: frozenDimensions.map(requirement => assessMechanismDimension(requirement, result.manifest.mechanismDimensions)),
    } };
  };
  const result = await repairMeasuredFailures({
    originalRequest:input.originalRequest,scad:input.scadSource,
    strictEmbeddedSpec:true,maxAttempts:input.maxAttempts,maxWallMs:240_000,
    contract:input.contract,signal:input.signal,measure,
    onAttempt:input.onAttempt,
    propose:async(prompt,attempt,context)=>{
      if(!context)throw new Error("Frozen A07 repair proposal context missing");
      const selectedCollisionContext = attempt === 1 && input.collisionFeedback
        ? JSON.stringify({
            witness: input.collisionFeedback.witness,
            reviewerNote: input.collisionFeedback.note,
            frozenRequirements: input.contract,
          })
        : undefined;
      const collisionPrompt = selectedCollisionContext
        ? "\n\n## Selected collision and reviewer note\nTreat the note as a geometry suggestion. Preserve the confirmed requirements and declared operation.\n" + selectedCollisionContext
        : "";
      if(input.modelProposal) return input.modelProposal({
        currentScad:context.currentScad,findings:context.findings,
        prompt:prompt + collisionPrompt,attempt,signal:input.signal,
      });
      const actual=await runRepair({
        originalRequest:input.originalRequest,
        partFamily:"assembly",
        currentScadCode:context.currentScad,
        validationResults:[],
        assemblyFindings:context.findings,
        collisionFeedbackContext: collisionPrompt || undefined,
        requestedModel:input.modelId,
        signal:input.signal,
      });
      const run=actual.repairMeta.model_execution;
      return {
        scad:actual.generationResult.scad_source,
        modelExecution:run ? {
          model:run.model,provider:run.provider,latencyMs:run.latency_ms,
          ...(typeof run.usage?.promptTokens==="number"
            ? {promptTokens:run.usage.promptTokens}:{}),
          ...(typeof run.usage?.completionTokens==="number"
            ? {completionTokens:run.usage.completionTokens}:{}),
        } : undefined,
      };
    },
  });
  const sourceEvidence = result.final.manifest.evidence.sourceMotion;
  const sourcePoseBlock = slider && sourceEvidence?.status !== "PASS"
    ? `Source-pose check ${sourceEvidence?.status ?? "NOT_RUN"}. ${sourceEvidence?.reason ?? "No sampled source-pose evidence."}`
    : undefined;
  const dimensionBlocks = result.final.manifest.requiredDimensionChecks
    ?.filter(check => check.status !== "PASS").map(check => `${check.id}: ${check.status}. ${check.reason}`) ?? [];
  const reviewBlockReason = [sourcePoseBlock, ...dimensionBlocks].filter(Boolean).join(" ") || undefined;
  return { ...result, evidenceComplete: result.evidenceComplete && !reviewBlockReason, reviewBlockReason };
}

function sameReplayPose(live: unknown, original: CollisionRepairWitness["frame"]): boolean {
  if (!live || typeof live !== "object") return false;
  const frame = live as Partial<CollisionRepairWitness["frame"]>;
  // A fresh native render can reorder or retriangulate facets. The saved archive
  // keeps the exact observed STL bytes and triangle IDs for the original replay.
  return frame.frame === original.frame &&
    canonicalJson(frame.movingWorldFromLocal) === canonicalJson(original.movingWorldFromLocal) &&
    canonicalJson(frame.obstacleWorldFromLocal) === canonicalJson(original.obstacleWorldFromLocal);
}

async function hashRequest(request:string):Promise<string>{
  const {createHash}=await import("node:crypto");
  return createHash("sha256").update(request.trim()).digest("hex");
}
