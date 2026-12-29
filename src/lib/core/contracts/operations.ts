import { z } from "zod";
import { drawingGenerateInput } from "./drawing-generate";
import { modelEvalInput, modelEvidenceInput, modelRollbackInput } from "./model-eval";
import { AgentScadError } from "./errors";
import type { CapabilityGroup, CapabilityInterfaces } from "./capabilities";

const filePath = z.string().min(1).max(4096);
const scadSource = z.string().min(1).max(4_000_000);
const timeoutMs = z.number().int().min(1_000).max(3_000_000);
const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const scalar = z.union([z.number().finite(), z.boolean(), z.string().max(4096)]);
const definitions = z.record(identifier, scalar);
const parameterValues = z.record(identifier, scalar);
const jobId = z.string().min(1).max(128);
const empty = z.object({}).strict();

const label = z.string().trim().min(1).max(300);
export const drawingSpec = z.object({
  units: z.enum(["mm", "in", "unknown"]),
  views: z.array(label).min(1).max(32),
  features: z.array(z.object({
    name: label,
    view: label,
    callout: label,
    confidence: z.enum(["high", "medium", "low"]),
    dimensions: z.array(z.object({
      name: label,
      value: z.number().finite(),
      unit: z.enum(["mm", "in", "deg", "count", "unknown"]),
    }).strict()).max(24),
  }).strict()).max(128),
  uncertainties: z.array(label).max(64),
}).strict().superRefine((spec, ctx) => {
  for (const feature of spec.features) {
    if (!spec.views.includes(feature.view)) ctx.addIssue({ code: "custom", message: "Unknown source view" });
  }
  if (!spec.features.length && !spec.uncertainties.length) {
    ctx.addIssue({ code: "custom", message: "Explain unreadable drawings" });
  }
});

const observations = { spec: drawingSpec.optional(), specPath: filePath.optional() };
const length = z.number().positive().finite();
const coord = z.number().min(0).max(1000);
export const hostConstraints = z.object({
  expectedSolidCount: z.number().int().min(1).max(128).optional(),
  size: z.tuple([length.nullable(), length.nullable(), length.nullable()]).optional(),
  sizeToleranceMm: z.tuple([length.nullable(), length.nullable(), length.nullable()])
    .describe("Explicit ± tolerance in mm per XYZ extent; null pairs are not checked.").optional(),
  holes: z.array(z.object({
    diameter: length, count: z.number().int().min(1).max(128),
    centers: z.array(z.tuple([z.number(), z.number()])).max(128).optional(),
  }).strict()).max(32).optional(),
  views: z.array(z.object({
    plane: z.enum(["xy","xz","yz"]),
    box: z.tuple([coord, coord, coord, coord]).refine(([x,y,u,v]) => x < u && y < v),
  }).strict()).max(12).optional(),
  uncertain: z.array(label).max(64).optional(),
}).strict().superRefine(({ size, sizeToleranceMm }, ctx) => {
  if (!sizeToleranceMm) return;
  if (!size || !size.some((x) => x !== null) || size.some((x, i) => {
    const tolerance = sizeToleranceMm[i];
    return (x === null) !== (tolerance === null)
      || (x !== null && tolerance !== null && !Number.isFinite(x + tolerance));
  })) {
    ctx.addIssue({
      code: "custom", path: ["sizeToleranceMm"],
      message: "Provide at least one nominal size and its tolerance; use matching nulls for unchecked XYZ axes.",
    });
  }
});

const stepAxis = z.enum(["X", "Y", "Z"]);
const stepDirection = z.union([z.literal(-1), z.literal(1)]);
const stepLength = length.max(100000);
const stepVector = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const stepBox = z.tuple([stepVector, stepVector]);
const stepSha256 = z.string().regex(/^[a-f0-9]{64}$/);
const stepRequirementBase = {
  id: z.string().trim().min(1).max(128),
  description: z.string().trim().min(1).max(400).optional(),
};
const stepBoreRequirement = z.object({
  ...stepRequirementBase,
  kind: z.literal("bore"),
  selector: z.lazy(() => straightBoreSelector),
  sourceSelector: z.lazy(() => straightBoreSelector).optional(),
  candidateOnly: z.boolean().optional(),
  expectedDiameterMm: stepLength,
  expectedStartMm: z.number().finite().optional(),
  expectedEndMm: z.number().finite().optional(),
  toleranceMm: length.max(10).optional(),
}).strict();
const stepPlanarBoundaryRequirement = z.object({
  ...stepRequirementBase,
  kind: z.literal("planarBoundary"),
  selector: z.lazy(() => planarCapSelector),
  sourceSelector: z.lazy(() => planarCapSelector).optional(),
  candidateOnly: z.boolean().optional(),
  expectedPositionMm: z.number().finite(),
  expectedAreaMm2: length.max(1e10).optional(),
  toleranceMm: length.max(10).optional(),
}).strict();
const stepProtectedRegionRequirement = z.object({
  ...stepRequirementBase,
  kind: z.literal("protectedRegion"),
  regionBoxMm: stepBox.refine(
    ([lo, hi]) => lo.every((value, i) => value < hi[i]),
    "Protected region max bounds must strictly exceed min bounds on every axis.",
  ),
  requireExactExterior: z.boolean().optional(),
  volumeToleranceMm3: length.max(100).optional(),
}).strict();
const stepProtectedFeatureRequirement = z.object({
  ...stepRequirementBase,
  kind: z.literal("protectedFeature"),
  featureType: z.enum(["bore", "planarBoundary"]),
  selector: z.union([z.lazy(() => straightBoreSelector), z.lazy(() => planarCapSelector)]),
  toleranceMm: length.max(10).optional(),
}).strict();
const stepUnsupportedRequirement = z.object({
  ...stepRequirementBase,
  kind: z.literal("unsupported"),
  description: z.string().trim().min(1).max(400),
}).strict();
export const stepVerificationRequirement = z.discriminatedUnion("kind", [
  stepBoreRequirement,
  stepPlanarBoundaryRequirement,
  stepProtectedRegionRequirement,
  stepProtectedFeatureRequirement,
  stepUnsupportedRequirement,
]);
const stepPermittedBox = stepBox.refine(
  ([lo, hi]) => lo.every((value, i) => value < hi[i]),
  "Permitted change box max bounds must strictly exceed min bounds on every axis.",
);
export const stepVerificationSpec = z.object({
  version: z.literal(1),
  specId: z.string().trim().min(1).max(128).optional(),
  sourceSha256: stepSha256,
  candidateSha256: stepSha256.optional(),
  units: z.enum(["mm", "in"]).default("mm"),
  frame: z.enum(["native"]).default("native"),
  changeRequired: z.boolean().default(true),
  acceptUnchanged: z.boolean().optional(),
  expectedSolidCount: z.number().int().min(1).max(128).optional(),
  permittedChangeBoxesMm: z.array(stepPermittedBox).min(1).max(16).optional(),
  permittedChangeDirection: z.enum(["add", "remove", "both"]).optional(),
  tolerances: z.object({
    linearMm: length.max(10).default(1e-4),
    volumeMm3: length.max(100).default(0.001),
    areaMm2: length.max(100).default(0.01),
  }).strict().optional(),
  requirements: z.array(stepVerificationRequirement).min(1).max(64),
}).strict().superRefine((spec, ctx) => {
  const ids = new Set<string>();
  for (const [index, req] of spec.requirements.entries()) {
    if (ids.has(req.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["requirements", index, "id"],
        message: `Duplicate requirement id: ${req.id}`,
      });
    }
    ids.add(req.id);
    if (req.kind === "bore" && req.expectedStartMm !== undefined && req.expectedEndMm !== undefined
        && req.expectedEndMm <= req.expectedStartMm) {
      ctx.addIssue({
        code: "custom",
        path: ["requirements", index, "expectedEndMm"],
        message: "expectedEndMm must be greater than expectedStartMm.",
      });
    }
  }
});
export const stepRetryContext = z.object({
  attempt: z.number().int().min(1).max(100),
  maxAttempts: z.number().int().min(1).max(100),
  previousCandidateSha256s: z.array(stepSha256).max(100).optional(),
  confirmedSpecSha256: stepSha256.optional(),
  parentCandidateSha256: stepSha256.optional(),
}).strict();
const featureRef = {
  featureId: z.number().int().nonnegative(),
  axis: stepAxis,
  centerMm: z.tuple([z.number(), z.number(), z.number()]),
};
const fillBoreTarget = z.object({ ...featureRef,
  expectedDiameterMm: stepLength, expectedStartMm: z.number(), expectedEndMm: z.number() }).strict();
const planarFaceSelection = z.object({
  axis: stepAxis, direction: stepDirection,
  expectedCenterMm: z.tuple([z.number(), z.number(), z.number()]),
  expectedAreaMm2: length.max(1e10), distanceMm: stepLength.gt(0.0001),
}).strict();
const straightBoreSelector = z.object({
  axis: stepAxis.optional(),
  coordinateMm: z.object({
    X:z.number().min(-1000000).max(1000000).optional(),
    Y:z.number().min(-1000000).max(1000000).optional(),
    Z:z.number().min(-1000000).max(1000000).optional(),
  }).strict().refine(v => Object.keys(v).length >= 1 && Object.keys(v).length <= 2).optional(),
  diameterMm: stepLength.optional(),
  rank: z.object({by:z.enum(["diameter","X","Y","Z"]),order:z.enum(["min","max"])}).strict().optional(),
}).strict().refine(v => Object.keys(v).length > 0);
const straightBoreMutation = z.discriminatedUnion("kind",[
  z.object({kind:z.literal("fill")}).strict(),
  z.object({kind:z.literal("resize"),targetDiameterMm:stepLength}).strict(),
]);
const planarCapSelector = z.object({
  axis:stepAxis, direction:stepDirection,
  coordinateMm:z.object({
    X:z.number().min(-1000000).max(1000000).optional(),
    Y:z.number().min(-1000000).max(1000000).optional(),
    Z:z.number().min(-1000000).max(1000000).optional(),
  }).strict().refine(v=>Object.keys(v).length>0).optional(),
  areaMm2:length.max(1e10).optional(),
  rank:z.object({by:z.enum(["X","Y","Z","area"]),order:z.enum(["min","max"])}).strict().optional(),
}).strict();
const planarCapMutation=z.object({kind:z.literal("extend"),distanceMm:stepLength.gt(0.0001)}).strict();
const compoundCount=z.number().int().min(1).max(8);
const throughSlotSelector=z.object({
  axis:stepAxis, lengthAxis:stepAxis.optional(),
  coordinateMm:z.object({
    X:z.number().min(-1000000).max(1000000).optional(),
    Y:z.number().min(-1000000).max(1000000).optional(),
    Z:z.number().min(-1000000).max(1000000).optional(),
  }).strict().refine(v=>Object.keys(v).length>0).optional(),
  widthMm:stepLength.optional(), lengthMm:stepLength.optional(),
  rank:z.object({by:z.enum(["X","Y","Z","width","length"]),order:z.enum(["min","max"])}).strict().optional(),
}).strict();
const slotResize=z.object({kind:z.literal("resize"),
  targetLengthMm:stepLength.optional(),targetWidthMm:stepLength.optional(),
}).strict().refine(m=>(m.targetLengthMm!==undefined || m.targetWidthMm!==undefined)
  && (m.targetLengthMm===undefined || m.targetWidthMm===undefined || m.targetLengthMm-m.targetWidthMm>0.0002));
const mixedStepAction=z.discriminatedUnion("family",[
  z.object({family:z.literal("bore"),selector:straightBoreSelector,mutation:straightBoreMutation,expectedCount:compoundCount}).strict(),
  z.object({family:z.literal("plane"),selector:planarCapSelector,mutation:planarCapMutation,expectedCount:compoundCount}).strict(),
  z.object({family:z.literal("slot"),selector:throughSlotSelector,mutation:slotResize,expectedCount:z.literal(1)}).strict(),
]);
export const stepEditPlan = z.object({
  version: z.literal(1),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  operation: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("setCounterboreDepth"), ...featureRef, direction: stepDirection,
      pilotFeatureId: z.number().int().nonnegative(), expectedDepthMm: stepLength,
      expectedDiameterMm: stepLength, expectedPilotDiameterMm: stepLength,
      targetDepthMm: stepLength }).strict(),
    z.object({ kind: z.literal("filletLinearEdge"),
      startMm: z.tuple([z.number(), z.number(), z.number()]),
      endMm: z.tuple([z.number(), z.number(), z.number()]),
      radiusMm: stepLength.gt(0.0001) }).strict(),
    z.object({ kind: z.literal("replaceCircularTransitions"), axis: stepAxis,
      normalDirection: stepDirection, planePositionMm: z.number().min(-1000000).max(1000000),
      transitions: z.array(z.object({
        axisCenterMm: z.tuple([z.number(), z.number(), z.number()]),
        supportRadiusMm: stepLength.gt(0.0001),
        from: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("fillet"), radiusMm: stepLength.gt(0.0001) }).strict(),
          z.object({ kind: z.literal("chamfer"), radialMm: stepLength.gt(0.0001),
            axialMm: stepLength.gt(0.0001) }).strict(),
        ]),
        to: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("sharp") }).strict(),
          z.object({ kind: z.literal("fillet"), radiusMm: stepLength.gt(0.0001) }).strict(),
        ]),
      }).strict()).min(1).max(2),
    }).strict(),
    z.object({ kind: z.literal("filletFlangePerimeter"),
      referenceFrame: z.enum(["native", "flange-relative"]),
      requestedAxis: stepAxis, requestedDirection: stepDirection,
      boltCount: z.number().int().min(3).max(64), radiusMm: stepLength.gt(0.0001) }).strict(),
    z.object({ kind: z.literal("resizeOuterCylinders"),
      referenceFeatureId: z.number().int().nonnegative().optional(),
      featureIds: z.array(z.number().int().nonnegative()).min(1).max(8),
      expectedDiameterMm: stepLength, targetDiameterMm: stepLength,
      baseExtendDirection: stepDirection.optional(),
      baseExtendMm: stepLength.optional() }).strict(),
    z.object({ kind: z.literal("shortenRoundedBosses"),
      axis: stepAxis, direction: stepDirection,
      distanceMm: stepLength.gt(0.0001),
      interiorCeilingMode: z.enum(["fixed", "preserveRoofThickness"]),
      targets: z.array(z.object({
        centerMm: z.tuple([z.number(), z.number(), z.number()]),
        capRadiusMm: stepLength.gt(0.0001),
        outerRadiusMm: stepLength.gt(0.0001),
        sourcePositionMm: z.number(),
      }).strict()).min(1).max(16),
    }).strict(),
    z.object({ kind: z.literal("extendDefeaturedPlanarCap"),
      axis: stepAxis, direction: stepDirection,
      expectedCenterMm: stepVector, expectedAreaMm2: length.max(1e10),
      distanceMm: stepLength.gt(0.0001),
      outerFilletRadiusMm: stepLength.gt(0.0001).optional(),
    }).strict(),
    z.object({ kind: z.literal("insetBlindPocketWalls"),
      axis: stepAxis,
      mouthPlaneMm: z.number().finite(),
      mouthNormalDirection: stepDirection,
      sampleSliceMm: z.number().finite(),
      pocketRegionBoxesMm: z.array(stepBox).min(1).max(16),
      insetMm: stepLength.gt(0.0001),
      wallPadMm: stepLength.gt(0.0001).optional(),
      mouthFilletRadiusMm: stepLength.gt(0.0001).optional(),
      floorFilletRadiusMm: stepLength.gt(0.0001).optional(),
    }).strict(),
    z.object({ kind: z.literal("resizeThinShellCornerBlend"),
      regionBoxMm: stepBox,
      expectedOuterRadiusMm: stepLength.gt(0.01),
      targetOuterRadiusMm: stepLength.gt(0.01),
      shellThicknessMm: stepLength.gt(0.01).optional(),
    }).strict(),
    z.object({ kind: z.literal("sliceAndTranslateSection"),
      axis: stepAxis,
      cutPlaneMm: z.number().finite(),
      deltaMm: z.number().finite().refine((v) => Math.abs(v) > 0.0001 && Math.abs(v) <= 100000, {
        message: "deltaMm magnitude must be in (0.0001, 100000]",
      }),
      anchor: z.enum(["lower", "upper", "symmetric"]).optional(),
      regionBoxMm: stepBox.optional(),
      orientedRegionMm: z.object({
        originMm: stepVector, xAxis: stepVector, yAxis: stepVector,
        minLocalMm: stepVector, maxLocalMm: stepVector,
      }).strict().optional(),
      regionBoxesMm: z.array(stepBox).min(1).max(16).optional(),
      cutBoxesMm: z.array(stepBox).min(1).max(16).optional(),
    }).strict(),
    z.object({
      kind: z.literal("offsetPlanarWalls"),
      walls: z.array(z.object({
        expectedCenterMm: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
        expectedNormal: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
        expectedAreaMm2: length.max(1e10),
        offsetMm: z.number().finite().refine((v) => Math.abs(v) > 0.0001 && Math.abs(v) <= 1000, {
          message: "offsetMm magnitude must be in (0.0001, 1000]",
        }),
        curvedNeighborBackingMm: stepLength.max(50).optional(),
        backingDirection: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]).optional(),
      }).strict()).min(1).max(16),
    }).strict(),
    z.object({
      kind: z.literal("resizeCornerBlend"),
      axis: stepAxis,
      blendType: z.enum(["concave", "convex"]),
      expectedCenterMm: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
      expectedRadiusMm: stepLength.gt(0.0001),
      targetRadiusMm: stepLength.gt(0.0001),
      wall1CenterMm: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
      wall1Normal: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
      wall2CenterMm: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
      wall2Normal: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
      spanMm: z.tuple([z.number().finite(), z.number().finite()]),
    }).strict(),
    z.object({
      kind: z.literal("changePolarPatternCount"),
      axis: stepAxis,
      axisCenterMm: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
      sourceCount: z.number().int().min(2).max(64),
      targetCount: z.number().int().min(1).max(64),
    }).strict(),
    z.object({ kind: z.literal("removeInternalBoreGroove"), axis: stepAxis,
      axisCenterMm: z.tuple([z.number(), z.number(), z.number()]),
      expectedBoreDiameterMm: stepLength, expectedGrooveDiameterMm: stepLength,
      expectedStartMm: z.number(), expectedEndMm: z.number() }).strict(),
    z.object({kind:z.literal("selectThroughSlot"),selector:throughSlotSelector,mutation:slotResize}).strict(),
    z.object({kind:z.literal("selectPlanarFace"),selector:planarCapSelector,mutation:planarCapMutation}).strict(),
    z.object({kind:z.literal("composeStepEdits"),actions:z.array(mixedStepAction).min(1).max(8)}).strict(),
    z.object({kind:z.literal("selectStraightThroughBore"),selector:straightBoreSelector,
      mutation:straightBoreMutation}).strict(),
    z.object({kind:z.literal("composeStraightThroughBoreEdits"),
      actions:z.array(z.object({selector:straightBoreSelector,mutation:straightBoreMutation,
        expectedCount:z.number().int().min(1).max(8)}).strict()).min(1).max(8),
    }).strict(),
    fillBoreTarget.extend({ kind: z.literal("fillThroughBore") }),
    z.object({ kind: z.literal("relocateBorePair"), spacingAxis: stepAxis,
      fixedFeatureId: z.number().int().nonnegative().optional(),
      expectedSpacingMm: stepLength, targetSpacingMm: stepLength,
      members: z.tuple([fillBoreTarget, fillBoreTarget]) }).strict(),
    z.object({ kind: z.literal("fillThroughBorePair"),
      members: z.tuple([fillBoreTarget, fillBoreTarget]), sharedCoordinateAxis: stepAxis }).strict(),
    z.object({ kind: z.literal("resizeBore"), ...featureRef,
      expectedDiameterMm: stepLength, targetDiameterMm: stepLength,
      preserveEndChamfers: z.boolean().optional() }).strict(),
    z.object({ kind: z.literal("extendExtremeFace"), axis: stepAxis, direction: stepDirection,
      expectedPositionMm: z.number(), distanceMm: stepLength }).strict(),
    planarFaceSelection.extend({ kind: z.literal("extendPlanarFace") }),
    planarFaceSelection.extend({ kind: z.literal("shortenRoundedHexTerminal") }),
    z.object({ kind: z.literal("extendRoundedRectTerminal"),
      axis: stepAxis, direction: stepDirection,
      expectedCenterMm: z.tuple([z.number(), z.number(), z.number()]),
      expectedAreaMm2: length.max(1e10),
      expectedFixedCenterMm: z.tuple([z.number(), z.number(), z.number()]),
      expectedFixedAreaMm2: length.max(1e10),
      expectedHeightMm: stepLength.gt(0.0001), targetHeightMm: stepLength.gt(0.0001),
    }).strict(),
    z.object({ kind: z.literal("extendAnnularCapToOpening"), axis: stepAxis, direction: stepDirection,
      capCenterMm: z.tuple([z.number(), z.number(), z.number()]),
      outwardDiameterMm: stepLength, boreDiameterMm: stepLength,
      referenceCenterMm: z.tuple([z.number(), z.number(), z.number()]),
      referenceDiameterMm: stepLength }).strict(),
    z.object({ kind: z.literal("extendAnnularSpans"), axis: stepAxis,
      expectedCount: z.number().int().min(1).max(8), expectedOuterDiameterMm: stepLength,
      expectedInnerDiameterMm: stepLength, expectedSpanMm: stepLength, targetSpanMm: stepLength }).strict(),
    z.object({ kind: z.literal("extendPlanarFaces"), faces: z.array(planarFaceSelection).min(2).max(16) }).strict(),
    z.object({ kind: z.literal("trimToAxialBounds"), axis: stepAxis,
      expectedMinMm: z.number(), expectedMaxMm: z.number(),
      targetMinMm: z.number(), targetMaxMm: z.number(),
      preserveEndEdgeBlends: z.boolean().optional() }).strict(),
    z.object({ kind: z.literal("thickenEndDisc"), ...featureRef, direction: stepDirection,
      expectedThicknessMm: stepLength, targetThicknessMm: stepLength }).strict(),
  ]),
}).strict().superRefine(({ operation: op }, ctx) => {
  if (op.kind === "replaceCircularTransitions") {
    const axis = "XYZ".indexOf(op.axis);
    const [original, other] = op.transitions;
    if (op.transitions.some((m) =>
      Math.abs(m.axisCenterMm[axis]) >= 0.0001
      || m.axisCenterMm.some((x) => Math.abs(x) > 1000000)
      || (m.from.kind === "fillet" && m.to.kind === "fillet" && m.from.radiusMm === m.to.radiusMm))
      || other && (Math.hypot(...other.axisCenterMm.map((x, i) => x - original.axisCenterMm[i])) >= 0.0001
        || Math.abs(other.supportRadiusMm - original.supportRadiusMm) < 0.0001)) {
      ctx.addIssue({code: "custom", path: ["operation", "transitions"],
        message: "Use distinct measured coaxial supports and specify a real profile change."});
    }
  }
  if(op.kind==="selectThroughSlot"){
    const s=op.selector;
    if(s.lengthAxis===s.axis || (s.coordinateMm && s.axis in s.coordinateMm) || s.rank?.by===s.axis){
      ctx.addIssue({code:"custom",path:["operation","selector"],message:"Slot length direction, coordinates and rank must be transverse."});
    }
  }
  if (op.kind === "composeStepEdits") {
    const count=op.actions.reduce((n,a)=>n+a.expectedCount,0);
    if(count<2 || count>8 || op.actions.some(a=>a.family==="bore" && a.selector.axis!==undefined &&
      ((a.selector.coordinateMm && a.selector.axis in a.selector.coordinateMm) || a.selector.rank?.by===a.selector.axis))
      || op.actions.some(a=>a.family==="slot" && (a.selector.lengthAxis===a.selector.axis
        || (a.selector.coordinateMm && a.selector.axis in a.selector.coordinateMm) || a.selector.rank?.by===a.selector.axis))) {
      ctx.addIssue({code:"custom",path:["operation","actions"],message:"Bind two to eight total targets; bore and slot filters must be transverse."});
    }
  }
  if (op.kind === "composeStraightThroughBoreEdits") {
    const count=op.actions.reduce((n,a)=>n+a.expectedCount,0);
    if (count<2 || count>8 || op.actions.some(({selector:s})=>s.axis!==undefined &&
        ((s.coordinateMm && s.axis in s.coordinateMm) || s.rank?.by===s.axis))) {
      ctx.addIssue({code:"custom",path:["operation","actions"],
        message:"Bind two to eight total bores and use only transverse coordinate filters/ranking."});
    }
  }
  if (op.kind === "selectStraightThroughBore" && op.selector.axis !== undefined
      && ((op.selector.coordinateMm && op.selector.axis in op.selector.coordinateMm)
          || op.selector.rank?.by === op.selector.axis)) {
    ctx.addIssue({code:"custom",path:["operation","selector"],
      message:"Coordinate filters and rank must be transverse to the selected axis."});
  }
  if (op.kind === "fillThroughBore" && op.expectedEndMm <= op.expectedStartMm) {
    ctx.addIssue({ code: "custom", path: ["operation", "expectedEndMm"],
      message: "Must be greater than the measured start" });
  }
  if (op.kind === "relocateBorePair") {
    const [a, b] = op.members;
    const i = "XYZ".indexOf(op.spacingAxis);
    const original = Math.abs(a.centerMm[i] - b.centerMm[i]);
    if (Math.abs(original - op.expectedSpacingMm) >= 0.0001) {
      ctx.addIssue({ code: "custom", path: ["operation", "expectedSpacingMm"],
        message: "Confirm the source spacing. It conflicts with the measured member centers." });
    }
    if (op.fixedFeatureId !== undefined && !op.members.some((m) => m.featureId === op.fixedFeatureId)) {
      ctx.addIssue({ code: "custom", path: ["operation", "fixedFeatureId"],
        message: "The fixed bore must be one of the two measured members." });
    }
    if (a.featureId === b.featureId || a.axis !== b.axis || a.axis === op.spacingAxis
        || a.centerMm.some((x, k) => k !== i && Math.abs(x - b.centerMm[k]) >= 0.0001)
        || Math.abs(op.expectedSpacingMm - op.targetSpacingMm) < 0.0001
        || Math.abs(a.expectedDiameterMm - b.expectedDiameterMm) >= 0.0001
        || Math.abs(a.expectedStartMm - b.expectedStartMm) >= 0.0001
        || Math.abs(a.expectedEndMm - b.expectedEndMm) >= 0.0001
        || op.members.some((m) => m.expectedEndMm <= m.expectedStartMm
          || m.expectedDiameterMm >= Math.min(op.expectedSpacingMm, op.targetSpacingMm))) {
      ctx.addIssue({ code: "custom", path: ["operation", "members"],
        message: "Select distinct, equal aligned bores and confirm old and new center spacing." });
    }
  }
  if (op.kind === "fillThroughBorePair") {
    const [a, b] = op.members;
    const coordinate = "XYZ".indexOf(op.sharedCoordinateAxis);
    if (a.featureId === b.featureId || a.axis !== b.axis || a.axis === op.sharedCoordinateAxis
        || Math.abs(a.centerMm[coordinate] - b.centerMm[coordinate]) >= 0.0001
        || op.members.some((m) => m.expectedEndMm <= m.expectedStartMm)) {
      ctx.addIssue({ code: "custom", path: ["operation", "members"],
        message: "Select distinct bores with ordered spans and a shared transverse coordinate." });
    }
  }
  if (op.kind === "resizeOuterCylinders") {
    if ((op.baseExtendDirection !== undefined) !== (op.baseExtendMm !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["operation", "baseExtendMm"],
        message: "Provide baseExtendDirection and baseExtendMm together." });
    }
  }
  if (op.kind === "shortenRoundedBosses") {
    if (op.targets.some((t) => t.outerRadiusMm <= t.capRadiusMm + 0.0001)) {
      ctx.addIssue({ code: "custom", path: ["operation", "targets"],
        message: "outerRadiusMm must exceed capRadiusMm for a rounded boss terminal." });
    }
  }
  if (op.kind === "sliceAndTranslateSection") {
    const regions = [op.regionBoxMm, op.regionBoxesMm, op.orientedRegionMm, op.cutBoxesMm];
    if (regions.filter((region) => region !== undefined).length > 1) {
      ctx.addIssue({ code: "custom", path: ["operation"],
        message: "Specify at most one of regionBoxMm, regionBoxesMm, orientedRegionMm or cutBoxesMm." });
    }
    if (op.orientedRegionMm) {
      const { xAxis, yAxis, minLocalMm, maxLocalMm } = op.orientedRegionMm;
      const xLength = Math.hypot(...xAxis);
      const yLength = Math.hypot(...yAxis);
      const [x, y, z] = xAxis.map((v) => v / xLength);
      const [u, v, w] = yAxis.map((v) => v / yLength);
      if (xLength <= 1e-6 || yLength <= 1e-6 ||
          !(Math.hypot(y * w - z * v, z * u - x * w, x * v - y * u) > 1e-4)) {
        ctx.addIssue({ code: "custom", path: ["operation", "orientedRegionMm"],
          message: "Specify nonzero, nonparallel local axes." });
      }
      if (maxLocalMm.some((value, i) => value - minLocalMm[i] <= 0.0001)) {
        ctx.addIssue({ code: "custom", path: ["operation", "orientedRegionMm", "maxLocalMm"],
          message: "Local max coordinates must strictly exceed min coordinates on all axes." });
      }
    }
    if (op.regionBoxMm) {
      const [lo, hi] = op.regionBoxMm;
      if ([0, 1, 2].some((i) => hi[i] - lo[i] <= 0.0001)) {
        ctx.addIssue({ code: "custom", path: ["operation", "regionBoxMm"],
          message: "regionBoxMm max coordinates must strictly exceed min coordinates on all axes." });
      }
    }
    for (const key of ["regionBoxesMm", "cutBoxesMm"] as const) {
      for (const [idx, [lo, hi]] of (op[key] ?? []).entries()) {
        if ([0, 1, 2].some((i) => hi[i] - lo[i] <= 0.0001)) {
          ctx.addIssue({ code: "custom", path: ["operation", key, idx],
            message: `Each ${key} box must have max strictly greater than min on all axes.` });
        }
      }
    }
  }
  if (op.kind === "offsetPlanarWalls") {
    for (const [idx, wall] of op.walls.entries()) {
      if (Math.hypot(...wall.expectedNormal) <= 0.5) {
        ctx.addIssue({ code: "custom", path: ["operation", "walls", idx, "expectedNormal"],
          message: "expectedNormal must have length greater than 0.5." });
      }
      if ((wall.curvedNeighborBackingMm !== undefined) !== (wall.backingDirection !== undefined)) {
        ctx.addIssue({ code: "custom", path: ["operation", "walls", idx, "backingDirection"],
          message: "Provide curvedNeighborBackingMm and backingDirection together." });
      } else if (wall.backingDirection && Math.hypot(...wall.backingDirection) <= 0.5) {
        ctx.addIssue({ code: "custom", path: ["operation", "walls", idx, "backingDirection"],
          message: "backingDirection must have length greater than 0.5." });
      }
    }
  }
  if (op.kind === "resizeCornerBlend") {
    if (Math.abs(op.targetRadiusMm - op.expectedRadiusMm) <= 0.0001) {
      ctx.addIssue({ code: "custom", path: ["operation", "targetRadiusMm"],
        message: "targetRadiusMm must differ from expectedRadiusMm." });
    }
    if (op.spanMm[1] - op.spanMm[0] <= 0.0001) {
      ctx.addIssue({ code: "custom", path: ["operation", "spanMm"],
        message: "spanMm max must strictly exceed min." });
    }
  }
  if (op.kind === "changePolarPatternCount" && op.sourceCount === op.targetCount) {
    ctx.addIssue({ code: "custom", path: ["operation", "targetCount"],
      message: "targetCount must differ from sourceCount." });
  }
  if (op.kind !== "extendRoundedRectTerminal") return;
  const axis = "XYZ".indexOf(op.axis);
  const height = op.direction * (op.expectedCenterMm[axis] - op.expectedFixedCenterMm[axis]);
  if (Math.abs(height - op.expectedHeightMm) >= 0.0001) {
    ctx.addIssue({ code: "custom", path: ["operation", "expectedHeightMm"],
      message: "Must match the signed separation of the two measured faces" });
  }
  if (op.targetHeightMm - op.expectedHeightMm <= 0.0001) {
    ctx.addIssue({ code: "custom", path: ["operation", "targetHeightMm"],
      message: "Must increase the measured height" });
  }
});

// Keep the full native plan schema in one place. Discovery describes the existing
// cad_step_edit packet by reference; validation still uses its strict schema.
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const bound = {sourceSha256: digest, requestSha256: digest};
const undecided = z.object({...bound, unresolved: z.string().min(1).max(400)}).strict();
const reviewClause = z.object({
  text:z.string().min(1).max(8192), kind:z.enum(["extend","fill","resize","keepBore"]),
  axis:stepAxis, direction:stepDirection.nullable(),
  roles:z.array(z.enum(["X","Y","Z","distance","fromDiameter","toDiameter","count"])).max(8),
}).strict();
const reviewPlan = z.record(z.string(),z.unknown()).refine(
  value => JSON.stringify(value).length <= 131072 && stepEditPlan.safeParse(value).success,
  "Expected the unchanged, source-bound v1 cad_step_edit plan.",
).describe("Use exactly the existing cad_step_edit plan object. Only supported compound operations can match.");
const compoundReview = z.object({
  request:z.string().min(1).max(8192).describe("Exact original text, including whitespace."),
  reader:z.union([undecided,z.object({...bound,clauses:z.array(reviewClause).min(1).max(32)}).strict()]),
  proposal:z.union([undecided,z.object({...bound,plan:reviewPlan}).strict()]),
}).strict().refine(v => JSON.stringify(v.reader).length<=131072,"Oversized independent reader record.");

const importFields = {
  path: filePath,
  outputDirectory: filePath.optional(),
  provider: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(128).optional(),
};

const sourceFields = {
  source: scadSource.optional().describe("OpenSCAD source text."),
  sourcePath: filePath.optional().describe("Path to a .scad file inside the workspace."),
};

/** Exactly one of `source` or `sourcePath` must be present. */
function withSource<T extends z.ZodRawShape>(shape: T) {
  return z
    .object({ ...sourceFields, ...shape })
    .strict()
    .refine(
      (value) => {
        const candidate = value as { source?: unknown; sourcePath?: unknown };
        return (candidate.source === undefined) !== (candidate.sourcePath === undefined);
      },
      { message: "Provide exactly one of source or sourcePath." },
    );
}

const assemblyInputs = {
  specPath: filePath.describe("Bundle JSON or raw AssemblySpec file."),
  partsDir: filePath.optional().describe("Base directory for part STL files."),
  parts: z.record(z.string().min(1).max(64), filePath).optional().describe("Part id to STL path map."),
};

const exportFormats = z.enum(["stl", "off", "3mf", "wrl", "step", "png"]);

const schemas = {
  "capabilities": empty,
  "doctor": empty,
  "version": empty,
  "tools.list": z.object({
    implementedOnly: z.boolean().optional(),
    group: z.enum([
      "runtime",
      "direct",
      "assembly",
      "agent",
      "version",
      "knowledge",
      "outcome",
      "drawing",
      "watch",
    ]).optional(),
  }).strict(),
  "tools.schema": z.object({ operation: z.string().min(1).max(64) }).strict(),

  "compile": withSource({ definitions: definitions.optional(), timeoutMs: timeoutMs.optional() }),
  "render": withSource({
    outputDirectory: filePath.optional(),
    basename: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
    definitions: definitions.optional(),
    preview: z.boolean().optional(),
    overwrite: z.boolean().optional().describe("Replace existing artifacts with the same name."),
    timeoutMs: timeoutMs.optional(),
  }),
  "inspect": z.object({
    stlPath: filePath,
    include: z.array(z.enum(["bounds", "topology", "components", "triangles"])).min(1).optional(),
    maxComponents: z.number().int().min(1).max(10_000).optional(),
  }).strict(),
  "validate": z.object({
    stlPath: filePath,
    expectedBbox: z.array(z.number().finite()).length(3).optional(),
    expectedThroughHoles: z.number().int().min(0).optional(),
    expectedComponentCount: z.number().int().min(1).optional(),
    allowMultipleComponents: z.boolean().optional(),
    profile: z.enum(["standard", "cadam-visual"]).optional(),
  }).strict(),
  "preview": z.object({
    stlPath: filePath,
    outputPath: filePath.optional(),
    width: z.number().int().min(64).max(4096).optional(),
    height: z.number().int().min(64).max(4096).optional(),
    overwrite: z.boolean().optional(),
  }).strict(),
  "parameters.extract": withSource({}),
  "parameters.update": withSource({
    values: parameterValues,
    outputPath: filePath.optional(),
    strict: z.boolean().optional(),
    overwrite: z.boolean().optional(),
  }),
  "rebuild": withSource({
    values: parameterValues.optional(),
    outputDirectory: filePath.optional(),
    basename: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
    preview: z.boolean().optional(),
    overwrite: z.boolean().optional().describe("Replace existing artifacts with the same name."),
    timeoutMs: timeoutMs.optional(),
  }),
  "model.eval": modelEvalInput,
  "model.evidence": modelEvidenceInput,
  "model.rollback": modelRollbackInput,
  "export": withSource({
    formats: z.array(exportFormats).min(1).max(6),
    outputDirectory: filePath,
    basename: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
    definitions: definitions.optional(),
    timeoutMs: timeoutMs.optional(),
    stepSchema: z.enum(["AP214", "AP203"]).optional(),
    stepClosedSolids: z.union([z.literal("any"), z.number().int().min(1).max(128)]).optional()
      .describe("Require all shells closed before STEP serialization; specify any or an exact solid count."),
    productName: z.string().min(1).max(64).optional(),
    overwrite: z.boolean().optional(),
  }).refine(input => input.stepClosedSolids === undefined || input.formats.includes("step"),
    { message: "stepClosedSolids requires STEP export." }),

  "assembly.inspect": z.object({ ...assemblyInputs }).strict(),
  "assembly.verify": z.object({
    ...assemblyInputs,
    sourceFile: filePath.optional(),
    assemblyMeshPath: filePath.optional(),
    fitRequirements: z.array(z.unknown()).optional(),
    kinematics: z.record(z.string(), z.unknown()).optional(),
    reportPath: filePath.optional(),
    overwrite: z.boolean().optional(),
    strict: z.boolean().optional(),
    detail: z.enum(["summary", "full"]).optional(),
  }).strict(),
  "assembly.verifyBundle": z.object({
    archivePath: filePath,
    remeasureGear: z.boolean().optional(),
  }).strict(),
  "assembly.collision": z.object({
    ...assemblyInputs,
    epsilonMm: z.number().finite().positive().max(0.1).optional(),
    maxPairTests: z.number().int().min(1).max(2_000_000).optional(),
  }).strict(),
  "assembly.clearance": z.object({
    ...assemblyInputs,
    connectionId: z.string().min(1).max(64).optional(),
    boreInstanceId: z.string().min(1).max(64).optional(),
    minMm: z.number().finite().optional(),
    maxMm: z.number().finite().optional(),
    stationsMm: z.array(z.number().finite()).min(2).max(16)
      .refine((values) => values.every((value, index) => index === 0 || value > values[index - 1]),
        "Stations must be strictly increasing")
      .optional(),
    detail: z.enum(["summary", "full"]).optional(),
  }).strict()
    .refine((value) => (value.minMm === undefined) === (value.maxMm === undefined), {
      message: "Provide both minMm and maxMm, or neither.",
    })
    .refine((value) => value.boreInstanceId === undefined || value.connectionId !== undefined, {
      message: "boreInstanceId requires connectionId.",
    }),
  "assembly.motion": z.object({
    ...assemblyInputs,
    connectionId: z.string().min(1).max(64),
    motionSteps: z.number().int().min(2).max(4096).optional(),
    sliderCrank: z.boolean().optional(),
  }).strict(),
  "assembly.removal": z.object({
    ...assemblyInputs,
    connectionId: z.string().min(1).max(64).optional(),
    pathSteps: z.number().int().min(2).max(4096).optional(),
    detail: z.enum(["summary", "full"]).optional(),
  }).strict().refine((value) => value.pathSteps === undefined || value.connectionId !== undefined, {
    message: "pathSteps requires connectionId.",
  }),
  "assembly.toolAccess": z.object({ ...assemblyInputs }).strict(),

  "job.create": z.object({
    request: z.string().min(1).max(20_000),
    provider: z.string().min(1).max(64).optional(),
    model: z.string().min(1).max(128).optional(),
    reasoningEffort: z.string().min(1).max(32).optional(),
    maxRepairs: z.number().int().min(0).max(60).optional(),
    timeoutMs: timeoutMs.optional(),
    noWeb: z.boolean().optional(),
    drawingPath: filePath.optional(),
  }).strict(),
  "job.process": z.object({ jobId, ...sourceFields, timeoutMs: timeoutMs.optional() }).strict(),
  "job.get": z.object({ jobId }).strict(),
  "job.list": z.object({
    limit: z.number().int().min(1).max(200).optional(),
    state: z.string().min(1).max(64).optional(),
  }).strict(),
  "job.cancel": z.object({ jobId }).strict(),
  "job.clarify": z.object({ jobId, answer: z.string().min(1).max(20_000) }).strict(),
  "job.edit": z.object({
    jobId,
    parameters: parameterValues.optional(),
    instruction: z.string().min(1).max(20_000).optional(),
    recheck: z.boolean().optional(),
  }).strict().refine((value) => value.parameters !== undefined || value.instruction !== undefined, {
    message: "Provide parameters or an instruction.",
  }),
  "job.repair": z.object({ jobId, ...sourceFields, maxRepairs: z.number().int().min(0).max(60).optional() }).strict(),
  "job.visualRepair": z.object({ jobId, ...sourceFields }).strict(),
  "job.logs": z.object({ jobId, limit: z.number().int().min(1).max(1000).optional() }).strict(),
  "job.artifacts": z.object({ jobId, type: z.enum(["scad", "stl", "png"]).optional() }).strict(),
  "job.events": z.object({ jobId }).strict(),

  "version.list": z.object({ jobId, limit: z.number().int().min(1).max(200).optional() }).strict(),
  "version.get": z.object({ jobId, versionId: z.string().min(1).max(128) }).strict(),
  "version.compare": z.object({ jobId, a: z.string().min(1).max(128), b: z.string().min(1).max(128) }).strict(),
  "version.restore": z.object({ jobId, versionId: z.string().min(1).max(128) }).strict(),

  "skill.list": empty,
  "skill.get": z.object({ name: z.string().min(1).max(64) }).strict(),
  "case.search": z.object({ query: z.string().min(1).max(500), limit: z.number().int().min(1).max(50).optional() }).strict(),
  "case.get": z.object({ id: z.string().min(1).max(128) }).strict(),
  "case.apply": z.object({
    id: z.string().min(1).max(128),
    request: z.string().min(1).max(20_000).optional(),
    outputPath: filePath.optional().describe("Write the brief to this workspace path."),
    overwrite: z.boolean().optional(),
    record: z.boolean().optional().describe("Record the brief in the workspace design memory (default false)."),
  }).strict(),
  "case.toSkill": z.object({
    id: z.string().min(1).max(128),
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/).optional(),
    outputPath: filePath.optional().describe("Write SKILL.md to this workspace path."),
    overwrite: z.boolean().optional(),
    record: z.boolean().optional().describe("Store the skill in the workspace case-skill store (default true)."),
  }).strict(),
  "memory.list": empty,
  "memory.export": z.object({
    outputPath: filePath.optional(),
    overwrite: z.boolean().optional(),
  }).strict(),
  "memory.import": z.object({
    path: filePath.describe("A bundle from memory.export or a browser snapshot."),
    mode: z.enum(["merge", "replace"]).optional(),
    overwrite: z.boolean().optional(),
  }).strict(),

  "outcome.accept": z.object({
    jobId,
    detail: z.string().max(500).optional(),
    confirm: z.literal(true).describe("The user, not the agent, made this decision."),
  }).strict(),
  "outcome.reject": z.object({
    jobId,
    detail: z.string().max(500).optional(),
    confirm: z.literal(true).describe("The user, not the agent, made this decision."),
  }).strict(),
  "evidence.get": z.object({ jobId }).strict(),
  "evidence.export": z.object({
    jobId,
    outputPath: filePath.optional(),
    overwrite: z.boolean().optional(),
  }).strict(),

  "drawing.build": z.object({
    ...importFields, ...sourceFields, ...observations,
    constraints: hostConstraints.optional(), constraintsPath: filePath.optional(),
    hint: z.string().max(4000).optional(), repair:z.boolean().optional()}).strict(),
  "step.inspect": z.object({ path: filePath,
    compoundReview:compoundReview.optional().describe("Optional independent compound-plan agreement; does not execute or approve an edit."),
    timeoutMs:timeoutMs.optional().describe("Optional compound-review deadline."),
    instruction: z.string().trim().min(1).max(4000).optional(),
    plan: stepEditPlan.optional(), planPath: filePath.optional(),
    materialSelfCheck: z.literal(true).optional().describe("Read the same source twice and check the global no-edit material comparison."),
    circularTransitions: z.literal(true).optional().describe("Read-only native circular rim and support evidence for preparing a STEP plan."),
  }).strict().refine(({instruction,plan,planPath,materialSelfCheck,circularTransitions,compoundReview,timeoutMs}) =>
    (timeoutMs === undefined || compoundReview !== undefined) &&
    [instruction,plan,planPath,materialSelfCheck,circularTransitions,compoundReview].filter(Boolean).length <= 1,
    "Choose one inspection mode. timeoutMs only applies to compoundReview."),
  "step.compare": z.object({
    sourcePath: filePath.describe("Original STEP file inside the workspace."),
    candidatePath: filePath.describe("Candidate STEP file inside the workspace."),
    timeoutMs: timeoutMs.optional(),
  }).strict(),
  "step.verify": z.object({
    sourcePath: filePath.describe("Original STEP file inside the workspace."),
    candidatePath: filePath.describe("Candidate STEP file inside the workspace."),
    spec: stepVerificationSpec.optional().describe("Inline immutable confirmed requirements."),
    specPath: filePath.optional().describe("Workspace JSON file containing confirmed requirements."),
    retryContext: stepRetryContext.optional().describe("Optional retry lineage guard metadata."),
    timeoutMs: timeoutMs.optional(),
  }).strict().refine(({ spec, specPath }) => Number(spec !== undefined) + Number(specPath !== undefined) === 1,
    "Provide exactly one of spec or specPath."),
  "step.verifyAccept": z.object({
    sourcePath: filePath.describe("Immutable accepted original STEP file inside the workspace."),
    candidatePaths: z.array(filePath).min(1).max(10).describe("Ordered bounded sequence of candidate STEP files."),
    promoteTo: filePath.describe("Workspace path to atomically promote the first candidate passing all required checks."),
    spec: stepVerificationSpec.optional().describe("Inline immutable confirmed requirements."),
    specPath: filePath.optional().describe("Workspace JSON file containing confirmed requirements."),
    expectedSpecSha256: stepSha256.optional(),
    backupTargetPath: filePath.optional(),
    overwriteTarget: z.boolean().optional(),
    allowOverwriteSource: z.boolean().optional(),
    maxAttempts: z.number().int().min(1).max(10).optional(),
    includeCompare: z.boolean().optional(),
    requirePermittedEnvelope: z.boolean().optional(),
    timeoutMs: timeoutMs.optional(),
  }).strict().refine(({ spec, specPath }) => Number(spec !== undefined) + Number(specPath !== undefined) === 1,
    "Provide exactly one of spec or specPath."),
  "step.edit": z.object({...importFields, instruction:z.string().trim().min(1).max(4000).optional(),
    plan: stepEditPlan.optional(), planPath: filePath.optional(),
    preview:z.boolean().optional().describe("Whether to also export a tessellated STL preview; STEP verification is unchanged."),
    retainReviewCandidate:z.boolean().optional().describe("On inconclusive final proof, retain separately named review artifacts, without accepting the edit."),
    vision:z.boolean().optional(), featureIds:z.array(z.number().int().nonnegative()).min(1).max(2).optional()}).strict()
    .refine(({instruction,plan,planPath}) => Number(!!instruction) + Number(!!plan) + Number(!!planPath) === 1,
      "Provide exactly one of instruction, plan, or planPath.")
    .refine(({plan,planPath,vision,featureIds,model,provider}) => !(plan || planPath) || !(vision || featureIds || model || provider),
      "A structured plan does not accept vision, feature IDs, or a model override."),
  "drawing.generate": drawingGenerateInput,
  "drawing.compareRevisions": z.object({
    oldSheetPath: filePath.describe("Previous drawing sheet.json inside the workspace."),
    newSheetPath: filePath.describe("Regenerated drawing sheet.json inside the workspace."),
    outputPath: filePath.optional().describe("Optional new workspace JSON path for the revision report."),
    positionToleranceMm: z.number().finite().positive().max(10).optional(),
    axialToleranceMm: z.number().finite().positive().max(50).optional(),
  }).strict(),
  "drawing.diff": z.object({
    drawingPath: filePath,
    modelPath: filePath,
    outputDirectory: filePath.optional(),
    viewBox: z.tuple([z.number().finite(), z.number().finite(), z.number().finite(), z.number().finite()]).optional(),
    regionBoxMm: stepBox.refine(
      ([lo, hi]) => lo.every((value, i) => value < hi[i]),
      "Expected strictly increasing region bounds on every axis.",
    ).optional(),
    viewsPath: filePath.optional(),
    section: z.object({
      axis: stepAxis, positionMm: z.number().finite(), keepSide: stepDirection.optional(),
    }).strict().optional(),
    orientation: z.object({
      viewDir: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
      upDir: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
    }).strict().optional(),
    includeHidden: z.boolean().optional(),
  }).strict().superRefine(({ viewBox, viewsPath }, ctx) => {
    if (!viewBox) return;
    if (viewsPath !== undefined) {
      ctx.addIssue({ code: "custom", path: ["viewsPath"], message: "Choose either viewBox or viewsPath." });
    }
    const [x0, y0, x1, y1] = viewBox;
    if (x1 <= x0 || y1 <= y0) {
      ctx.addIssue({ code: "custom", path: ["viewBox"], message: "Expected positive width and height." });
    }
  }),
  "drawing.inspect": z.object({ path: filePath }).strict(),
  "drawing.interpret": z.object({
    ...observations,
    draft: z.boolean().optional(),
    path: filePath,
    provider: z.string().min(1).max(64).optional(),
    model: z.string().min(1).max(128).optional(),
    hint: z.string().max(4000).optional(),
    timeoutMs: timeoutMs.optional(),
  }).strict(),
  "drawing.extrude": z.object({
    path: filePath,
    heightMm: z.number().finite().positive().max(10_000),
    outputDirectory: filePath.optional(),
    basename: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
    center: z.boolean().optional(),
    scale: z.number().finite().positive().max(10_000).optional(),
    preview: z.boolean().optional(),
    overwrite: z.boolean().optional().describe("Replace existing artifacts with the same name."),
    timeoutMs: timeoutMs.optional(),
  }).strict(),

  "watch.start": z.object({
    sourcePath: filePath,
    jobId: z.string().min(1).max(128).optional().describe("Job the browser workspace has open; recorded on every event."),
    debounceMs: z.number().int().min(50).max(10_000).optional(),
    once: z.boolean().optional().describe("Build once and return instead of watching."),
    open: z.boolean().optional().describe("Open the workspace in a browser after the bridge starts."),
    port: z.number().int().min(1).max(65_535).optional(),
    outputDirectory: filePath.optional(),
    preview: z.boolean().optional(),
    maxBuilds: z.number().int().min(1).max(10_000).optional(),
    bridge: z.boolean().optional().describe("Serve the read-only local bridge for the browser (default true)."),
  }).strict(),
  "watch.sync": z.object({
    sourcePath: filePath,
    baseSha256: z.string().regex(/^[a-f0-9]{64}$/).describe("Hash of the source the edit was based on."),
    source: scadSource.optional(),
    values: parameterValues.optional(),
    resolve: z.enum(["abort", "keep-file", "apply-incoming"]).optional(),
  }).strict()
    .refine((value) => value.source !== undefined || value.values !== undefined, {
      message: "Provide source or values.",
    })
    .refine((value) => value.source === undefined || value.values === undefined, {
      message: "Provide source or values, not both.",
    }),
} as const;

export type OperationName = keyof typeof schemas;

export const OPERATION_NAMES = Object.keys(schemas) as OperationName[];

export interface OperationDefinition {
  name: OperationName;
  group: CapabilityGroup;
  summary: string;
  requiresLLM: boolean;
  modelWhen?: string;
  requiresDatabase: boolean;
  requiresNetwork: boolean;
  input: z.ZodType;
  interfaces: CapabilityInterfaces;
  limitations?: string[];
}

const ALL: CapabilityInterfaces = { sdk: true, cli: true, mcp: true, http: true };
const NO_MCP: CapabilityInterfaces = { sdk: true, cli: true, mcp: false, http: true };
const LOCAL_MCP: CapabilityInterfaces = { sdk: true, cli: true, mcp: true, http: false };
const LOCAL_ONLY: CapabilityInterfaces = { sdk: true, cli: true, mcp: false, http: false };

interface Meta {
  group: CapabilityGroup;
  summary: string;
  llm?: boolean;
  modelWhen?: string;
  db?: boolean;
  net?: boolean;
  interfaces?: CapabilityInterfaces;
  limitations?: string[];
}

const meta: Record<OperationName, Meta> = {
  "capabilities": { group: "runtime", summary: "Implemented capabilities and runtime availability." },
  "doctor": { group: "runtime", summary: "Runtime diagnostics with actionable messages." },
  "version": { group: "runtime", summary: "Engine and schema versions." },
  "tools.list": { group: "runtime", summary: "List operations with availability and requirements." },
  "tools.schema": { group: "runtime", summary: "JSON Schema for one operation input." },

  "compile": { group: "direct", summary: "Compile OpenSCAD source and report diagnostics." },
  "render": {
    group: "direct",
    summary: "Render STL and PNG from OpenSCAD source.",
    limitations: ["An artifact that already exists is never replaced unless overwrite is true."],
  },
  "inspect": { group: "direct", summary: "Measure bounds, topology and components of an STL." },
  "validate": { group: "direct", summary: "Run deterministic checks against an STL." },
  "preview": { group: "direct", summary: "Project an STL into a PNG preview." },
  "parameters.extract": { group: "direct", summary: "Extract editable parameters from OpenSCAD source." },
  "parameters.update": { group: "direct", summary: "Write parameter values into OpenSCAD source." },
  "rebuild": {
    group: "direct",
    summary: "Apply parameters and render the result.",
    limitations: ["An artifact that already exists is never replaced unless overwrite is true."],
  },
  "model.eval": {
    group: "direct",
    summary: "One-call edit, render, inspect, validate, export, delta and conditional commit (model-eval/1).",
    limitations: [
      "Promotes accepted workspace state only when all required checks PASS.",
      "Does not prove manufacturability or analytic B-rep equivalence; use step.verify for STEP.",
    ],
  },
  "model.evidence": {
    group: "direct",
    summary: "Read the full immutable evidence manifest for an accepted or specified model revision.",
  },
  "model.rollback": {
    group: "direct",
    summary: "Atomically restore a prior committed model revision (metadata and geometry).",
  },
  "export": {
    group: "direct",
    summary: "Export artifacts, including STEP.",
    limitations: ["STEP is a faceted B-rep tessellated from the mesh, not an analytic B-rep."],
  },

  "assembly.inspect": { group: "assembly", summary: "Validate a specification and summarise parts, instances and declared requirements." },
  "assembly.verify": {
    group: "assembly",
    summary: "Verify supplied STL meshes against an assembly specification.",
    limitations: [
      "The verifier measures the supplied STL bytes; it does not compile or render OpenSCAD.",
      "No user-confirmed requirement contract is supplied, so the requirements layer stays NOT_RUN.",
      "Synchronous checkers run to their own budgets; a timeout or cancellation takes effect at the next stage boundary.",
    ],
  },
  "assembly.verifyBundle": {
    group: "assembly",
    summary: "Verify an exported assembly ZIP for internal consistency.",
    limitations: ["Internal consistency only: no signature, no origin authentication and no recomputed geometry evidence."],
  },
  "assembly.collision": {
    group: "assembly",
    summary: "Pairwise interference of placed instances at the declared pose.",
    limitations: ["Declared pose only; a textual contact claim leaves an intersection undecided, never tolerated."],
  },
  "assembly.clearance": {
    group: "assembly",
    summary: "Measure a declared fit at sampled stations.",
    limitations: ["Only the sampled axial stations are measured; without bounds the measurement carries no verdict."],
  },
  "assembly.motion": {
    group: "assembly",
    summary: "Sampled rigid motion evidence for one connection.",
    limitations: ["Only the sampled angles are covered; torque, friction, play and continuous clearance are not modelled."],
  },
  "assembly.removal": {
    group: "assembly",
    summary: "Declared-pose removal evidence.",
    limitations: ["Sampled rigid poses only; transport, support, tools and physical reversibility are not checked."],
  },
  "assembly.toolAccess": {
    group: "assembly",
    summary: "Sampled tool access evidence.",
    limitations: ["Finite sampled tool positions only; not a continuous sweep or a hand clearance."],
  },

  "job.create": {
    group: "agent",
    summary: "Create a managed CAD job.",
    db: true,
    limitations: [
      "Creating a job writes a row and makes no model call; running without supplied source needs a provider.",
      "A requested provider is resolved against the environment connections and the file-backed provider directory; an unconfigured provider is rejected with the available ids.",
      "An unsupported reasoning effort is rejected; a supported one is recorded on the job and applied to that model only.",
      "maxRepairs is the job's own repair budget and overrides AGENTSCAD_MAX_AUTO_REPAIRS for job.process and job.repair.",
      "noWeb is recorded on the job and disables both research paths for every run of that job.",
    ],
  },
  "job.process": {
    modelWhen: "neither source nor sourcePath is supplied",
    group: "agent",
    summary: "Run a managed job to completion.",
    db: true,
    limitations: ["Pass source or sourcePath for a local rebuild. Otherwise runs the managed model pipeline."],
  },
  "job.get": { group: "agent", summary: "Read one job.", db: true },
  "job.list": { group: "agent", summary: "List jobs.", db: true },
  "job.cancel": { group: "agent", summary: "Cancel a running job.", db: true },
  "job.clarify": {
    group: "agent",
    summary: "Answer a clarification request.",
    db: true,
    limitations: ["The answer is an interpretation id or label from the stored intent, not free text."],
  },
  "job.edit": { group: "agent", summary: "Change parameters or source and rebuild.", db: true },
  "job.repair": {
    modelWhen: "neither source nor sourcePath is supplied",
    group: "agent",
    summary: "Run bounded repair on a job.",
    db: true,
    limitations: ["Pass source or sourcePath for a local revision. Autonomous mode uses one repair round per call and the call is refused when the job's repair budget is exhausted."],
  },
  "job.visualRepair": {
    modelWhen: "neither source nor sourcePath is supplied",
    group: "agent",
    summary: "Run a visual review and repair turn.",
    db: true,
    limitations: ["Supply reviewed source or sourcePath for a local revision without visual scoring. Otherwise requires a vision model."],
  },
  "job.logs": { group: "agent", summary: "Read execution logs.", db: true },
  "job.artifacts": { group: "agent", summary: "List job artifacts.", db: true },
  "job.events": { group: "agent", summary: "Stream job progress events.", db: true, interfaces: NO_MCP },

  "version.list": { group: "version", summary: "List job versions.", db: true },
  "version.get": { group: "version", summary: "Read one version.", db: true },
  "version.compare": { group: "version", summary: "Compare two versions.", db: true },
  "version.restore": { group: "version", summary: "Restore a previous version.", db: true },

  "skill.list": { group: "knowledge", summary: "List available skills." },
  "skill.get": { group: "knowledge", summary: "Read one skill." },
  "case.search": { group: "knowledge", summary: "Search design cases." },
  "case.get": { group: "knowledge", summary: "Read one case." },
  "case.apply": {
    group: "knowledge",
    summary: "Build a deterministic brief from a design case.",
    limitations: [
      "No model is called and no job is created: the brief is reference material for the caller.",
      "Case text is untrusted data, copied into the brief and never executed.",
      "The brief is written or recorded only when the caller asks for it.",
    ],
  },
  "case.toSkill": {
    group: "knowledge",
    summary: "Create a reusable workspace skill from a design case.",
    limitations: [
      "The skill is written inside the workspace; the engine skills/ directory is read-only.",
      "An existing SKILL.md is never replaced unless overwrite is true.",
    ],
  },
  "memory.list": { group: "knowledge", summary: "List workspace design memory and case skills." },
  "memory.export": {
    group: "knowledge",
    summary: "Export design memory and case skills as a versioned, browser-importable bundle.",
    limitations: ["An existing bundle is never replaced unless overwrite is true."],
  },
  "memory.import": {
    group: "knowledge",
    summary: "Import a headless bundle or a browser snapshot into the workspace store.",
    limitations: ["mode: replace requires overwrite: true.", "Rows outside the schema are reported, never silently kept."],
  },

  "outcome.accept": {
    group: "outcome",
    summary: "Record an explicit user acceptance.",
    db: true,
    limitations: ["Requires confirm: true; an agent must never record acceptance on its own initiative."],
  },
  "outcome.reject": {
    group: "outcome",
    summary: "Record an explicit user rejection.",
    db: true,
    limitations: ["Requires confirm: true; an agent must never record a rejection on its own initiative."],
  },
  "evidence.get": {
    group: "outcome",
    summary: "Read the evidence attached to a job.",
    db: true,
    limitations: ["Reports stored evidence only; nothing is recomputed and nothing is inferred."],
  },
  "evidence.export": {
    group: "outcome",
    summary: "Export an evidence bundle.",
    db: true,
    limitations: ["The bundle is a copy of stored evidence: no signature and no recomputed geometry."],
  },

  "drawing.build": {
    modelWhen: "neither source nor sourcePath is supplied",
    group: "drawing", interfaces: LOCAL_MCP, summary: "Build from source or sourcePath offline, or use a vision provider for generation."},
  "step.inspect": {group:"drawing",interfaces:LOCAL_MCP,summary:"Inspect STEP solids, source digest, analytic features and optional native circular-transition supports offline."},
  "step.compare": {
    group: "drawing",
    interfaces: LOCAL_MCP,
    summary: "Compare two STEP files read-only and report structural, dimensional, feature, and two-way material observations.",
    limitations: [
      "Observations only: step.compare does not issue semantic acceptance verdicts.",
      "Two-way Boolean differences may report inconclusive on tangent or complex B-reps; never treat inconclusive as zero change.",
      "Zero model calls and no arbitrary script execution.",
    ],
  },
  "step.verify": {
    group: "drawing",
    interfaces: LOCAL_MCP,
    summary: "Verify a candidate STEP against an immutable source STEP and explicit confirmed requirements offline.",
    limitations: [
      "Only explicit confirmed requirements are evaluated; unsupported obligations remain NOT_RUN, never PASS.",
      "Localized material differences are necessary but not sufficient to prove arbitrary semantic correctness.",
      "Zero model calls and no arbitrary script execution.",
    ],
  },
  "step.verifyAccept": {
    group: "drawing",
    interfaces: LOCAL_MCP,
    summary: "Freeze confirmed STEP edit constraints, verify candidate revisions independently, and atomically promote only on required PASS.",
    limitations: [
      "Evidence gaps (NOT_RUN), ambiguity, FAIL, or ERROR block promotion and preserve the accepted original.",
      "Nominal geometry checks never certify manufacturing tolerances or physical function.",
      "Zero model calls and no arbitrary script execution.",
    ],
  },
  "step.edit": {
    modelWhen: "vision=true and local matching is ambiguous",
    group: "drawing", interfaces: LOCAL_MCP, summary: "Apply a verified typed STEP edit plan or parse an English instruction.", limitations:["Typed plans are offline. For English only, vision=true permits sending views on ambiguous matches."]},
  "drawing.generate": {
    group: "drawing", interfaces: LOCAL_MCP,
    summary: "Project one millimetre STEP solid into an SVG draft (and optional PNG/PDF/DXF) with optional nominal dimensions and section offline.",
    limitations: [
      "Requires CAD Python with OCCT HLR. PNG requires sharp. Dimensions and standards compliance remain NOT_RUN.",
      "DXF exports AC1015 mm editable vector entities including native DIMENSION entities (linear/aligned/diameter/radius) with ezdxf audit 0; associativeDimensions: false, autocadValidated: false, and native DWG is out of scope.",
    ],
  },
  "drawing.compareRevisions": {
    group: "drawing", interfaces: LOCAL_MCP,
    summary: "Compare two drawing sheet.json snapshots for versioned feature/dimension correspondence and preserved manufacturing intent offline.",
    limitations: [
      "Explicitly reports ambiguous, deleted, and added features without fabricating manufacturing intent.",
      "Formal ISO/ASME standards compliance remains NOT_RUN; native DWG is out of scope.",
    ],
  },
  "drawing.diff": { group: "drawing", summary: "Compare a raster drawing with projected STEP or STL edges offline." },
  "drawing.inspect": { group: "drawing", summary: "Identify a drawing file and report what can be read from it." },
  "drawing.interpret": {
    modelWhen: "neither spec nor specPath is supplied",
    group: "drawing",
    summary: "Validate supplied spec or specPath offline, or read an image with a vision provider.",
    limitations: ["Without supplied observations, a vision provider is required. Observations are advisory."],
  },
  "drawing.extrude": {
    group: "drawing",
    summary: "Extrude a DXF or SVG outline into a solid without a model call.",
    limitations: ["An artifact that already exists is never replaced unless overwrite is true."],
  },

  "watch.start": {
    group: "watch",
    summary: "Watch a source file and republish geometry on change.",
    interfaces: LOCAL_ONLY,
    limitations: [
      "The browser bridge binds to 127.0.0.1, is read-only and serves the published STL, PNG and state.",
      "A failed build keeps the last valid geometry and reports diagnostics; it never publishes a broken preview.",
      "The job id is recorded on events for workspace synchronisation; watch mode does not write to the job database.",
    ],
  },
  "watch.sync": {
    group: "watch",
    summary: "Apply an edit to a watched source when the base hash still matches.",
    interfaces: LOCAL_ONLY,
    limitations: [
      "A hash conflict is refused with CONFLICT and both versions are preserved; nothing is overwritten silently.",
      "Applying a conflicting version requires an explicit resolve value.",
    ],
  },
};

export const OPERATIONS: Record<OperationName, OperationDefinition> = Object.fromEntries(
  (Object.keys(schemas) as OperationName[]).map((name) => {
    const info = meta[name];
    return [name, {
      name,
      group: info.group,
      summary: info.summary,
      requiresLLM: info.llm ?? false,
      ...(info.modelWhen ? { modelWhen: info.modelWhen } : {}),
      requiresDatabase: info.db ?? false,
      requiresNetwork: info.net ?? false,
      input: schemas[name],
      interfaces: info.interfaces ?? ALL,
      ...(info.limitations ? { limitations: info.limitations } : {}),
    } satisfies OperationDefinition];
  }),
) as unknown as Record<OperationName, OperationDefinition>;

export function isOperationName(value: unknown): value is OperationName {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(OPERATIONS, value);
}

export function getOperation(name: string): OperationDefinition {
  if (!isOperationName(name)) {
    throw new AgentScadError({
      code: "INVALID_ARGUMENTS",
      stage: "input",
      message: `Unknown operation "${name}".`,
      recoverable: true,
      details: { available: OPERATION_NAMES },
    });
  }
  return OPERATIONS[name];
}

/** JSON Schema generated from the canonical zod definition. */
export function jsonSchemaForOperation(name: string): Record<string, unknown> {
  const definition = getOperation(name);
  return z.toJSONSchema(definition.input, {
    target: "draft-2020-12",
    io: "input",
    unrepresentable: "any",
  }) as Record<string, unknown>;
}

export function parseOperationInput<T extends OperationName>(
  name: T,
  input: unknown,
): z.infer<(typeof schemas)[T]> {
  const definition = getOperation(name);
  const parsed = definition.input.safeParse(input ?? {});
  if (!parsed.success) {
    throw new AgentScadError({
      code: "INVALID_INPUT",
      stage: "input",
      message: `Invalid input for "${name}": ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`,
      recoverable: true,
      details: { issues: parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message, code: issue.code })) },
      cause: parsed.error,
    });
  }
  return parsed.data as z.infer<(typeof schemas)[T]>;
}

export type OperationInput<T extends OperationName> = z.infer<(typeof schemas)[T]>;
