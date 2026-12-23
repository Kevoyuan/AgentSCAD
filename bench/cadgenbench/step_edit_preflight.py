"""Scoped source-bound STEP editability diagnosis.

This does not route editing, build or verify a candidate,
or turn a prose request into a guessed typed plan. None leaves the request
to existing dispatch. 'eligible' only means the stated typed operation passed
the known source binding and scope checks; execution and proof remain separate.
Source binding may query original material to classify complete slot walls.
"""
import hashlib
import math
import re

VERSION = "step-edit-intent-preflight/1"
MAX_INSTRUCTION_CHARS = 8192
_MAX_RECTANGLES = 16
_AXES = "XYZ"
# Match the canonical ordinary decimal mm syntax, never accept an incoherent
# mixed-unit or compound instruction by picking one of its numbers.
_NUM = r"([0-9]{1,6}(?:\.[0-9]{1,8})?|\.[0-9]{1,8})"
_TRIM = re.compile(
    rf"(?:decrease|reduce) (?:the )?overall thickness of (?:the )?(?:part|component|solid)"
    rf"(?: by {_NUM}\s*mm)? from {_NUM}(?:\s*mm)? to {_NUM}\s*mm\.?"
)
_RECT = re.compile(
    rf"increase (?:the )?height of (?:the )?(?:rounded )?rectangular block(?: section)?"
    rf" (?:attached|joined) to (?:two|2) cylindrical sections from {_NUM}(?:\s*mm)? to {_NUM}\s*mm\.?"
)
_CONTEXT = re.compile(r"(?:the|this|it|its) [^.]+\.?")
# Reject tail-sentence fallbacks for potentially compound requests. Earlier
# clauses may describe supplied geometry but may not contain another action.
_OTHER_ACTION = re.compile(
    r"\b(?:add|apply|change|cut|decrease|delete|drill|extend|fillet|increase|machine|"
    r"make|move|remove|replace|resize|rotate|scale|shorten|shrink|thicken|translate|trim|widen)\b"
)
_TRIM_KEYS = {"kind", "axis", "expectedMinMm", "expectedMaxMm", "targetMinMm", "targetMaxMm"}
_TYPED = {
    "selectThroughSlot":"straightThroughSlotSelector",
    "composeStepEdits": "compoundStepEdit",
    "selectPlanarFace": "planarFaceSelector",
    "composeStraightThroughBoreEdits": "compoundBoreEdit",
    "selectStraightThroughBore": "straightThroughBoreSelector",
    "trimToAxialBounds": "axialThicknessTrim",
    "extendRoundedRectTerminal": "roundedRectTerminalGrowth",
    "filletFlangePerimeter": "flangePerimeterFillet",
    "replaceCircularTransitions": "circularSupportTransition",
}


def circular_transition_instruction(text):
    """Offer explicit native support binding; this never authorizes an edit."""
    text = " ".join(text.casefold().split())
    return ((bool(re.search(r"\bremove (?:the |a )?fillet\b",text))
             and "boss" in text and "outer diameter" in text)
            or ("chamfered" in text and "fillet" in text and "circular edges" in text
                and bool(re.search(r"\b(?:change|replace)\b",text))))


def classify_intent(instruction):
    """Return one narrow semantic family, without geometry or eligibility."""
    if not isinstance(instruction, str) or len(instruction) > MAX_INSTRUCTION_CHARS:
        return None
    text = " ".join(instruction.casefold().replace("’", "'").split())
    m = _TRIM.fullmatch(text)
    if m:
        return {"operationFamily":"axialThicknessTrim", "proposedOperator":"trimToAxialBounds",
                "requestedChangeMm":float(m[1]) if m[1] else None,
                "originalThicknessMm":float(m[2]), "proposedThicknessMm":float(m[3])}
    m = _RECT.fullmatch(text)
    if m:
        return {"operationFamily":"roundedRectTerminalGrowth", "proposedOperator":"extendRoundedRectTerminal",
                "originalHeightMm":float(m[1]), "proposedHeightMm":float(m[2])}
    from flange_intent import action_fact, compile_instruction

    draft = compile_instruction(instruction, strict=False)
    if draft:
        op = draft.operation
        return {"operationFamily":"flangePerimeterFillet", "proposedOperator":op["kind"],
                "requestedRadiusMm":op["radiusMm"], "requestedFaceAxis":op["requestedAxis"],
                "requestedFaceDirection":op["requestedDirection"]}
    chunks = re.split(r"(?<=\.) (?=[a-z])",text)
    action = action_fact(chunks[-1].removesuffix("."))
    if action and all(_CONTEXT.fullmatch(c) and not _OTHER_ACTION.search(c) for c in chunks[:-1]):
        axis,direction,radius = action
        return {"operationFamily":"flangePerimeterFillet", "requestedRadiusMm":radius,
                "requestedFaceAxis":axis, "requestedFaceDirection":direction}
    if circular_transition_instruction(text):
        return {"operationFamily":"circularSupportTransition","proposedOperator":"replaceCircularTransitions"}

    from paired_wall_frame import classify_paired_wall

    from bore_spacing_evidence import classify_spacing

    return classify_paired_wall(text) or classify_spacing(text)


def axial_bounds(shape):
    wrapped = getattr(shape, "wrapped", None)
    if wrapped is not None:
        from OCP.TopoDS import TopoDS_Shape

        if isinstance(wrapped, TopoDS_Shape) and not wrapped.IsNull():
            from axial_trim_blends import optimal_bounds

            return optimal_bounds(shape)
    bb = shape.bounding_box()
    return tuple(bb.min), tuple(bb.max)


def _measured_intervals(shape):
    out = []
    for axis, low, high in zip(_AXES, *axial_bounds(shape)):
        if not (math.isfinite(low) and math.isfinite(high) and low < high
                and math.isfinite(high-low)):
            raise ValueError("Nonfinite or empty source bounds")
        out.append({"axis":axis, "minimumMm":low, "maximumMm":high, "extentMm":high-low})
    return out


def _rectangle_hints(shape):
    from build123d import GeomType
    from rounded_block_extend import rectangular_runs

    candidates = []
    for face in shape.faces().filter_by(GeomType.PLANE):
        n = tuple(face.normal_at())
        if not all(math.isfinite(v) for v in n):
            continue
        i = max(range(3),key=lambda j:abs(n[j]))
        if abs(n[i]) <= 1-1e-9 or any(abs(v) >= 1e-9 for j,v in enumerate(n) if j!=i):
            continue
        rect = rectangular_runs(face)
        if rect is None:
            continue
        center, area = list(face.center()), face.area
        sides = rect["sideLengthsMm"]
        if not all(math.isfinite(x) for x in (*center,area,*sides)):
            continue
        candidates.append({"axis":_AXES[i], "direction":1 if n[i]>0 else -1,
                           "centerMm":center, "areaMm2":area, "sideLengthsMm":sides})
        if len(candidates) > _MAX_RECTANGLES:
            break
    return {"rectangularCapHints":candidates[:_MAX_RECTANGLES],
            "rectangularCapHintsTruncated":len(candidates)>_MAX_RECTANGLES,
            "capHintsAreNotAttachmentProof":True}


def _number(x):
    return type(x) in (int,float) and -1e307 <= x <= 1e307 and math.isfinite(x)


def _small_positive(x):
    return _number(x) and 0 < x <= 100000


def wall_pair_result(digest, intent, witness, operation):
    observations = {k:v for k,v in intent.items() if k != "operationFamily"}
    if witness is not None:
        observations["wallFrameWitness"] = witness
    result = {"version": VERSION, "sourceSha256": digest, "executionStatus": "notRun",
              "candidateVerified": False, "inputKind": "instruction",
              "operationFamily": "wallReferencedBorePair", "observations": observations}
    if operation is not None:
        observations["compiledPlan"] = {"version": 1, "sourceSha256": digest, "operation": operation}
        return {**result, "status": "eligible", "reason": "WALL_PAIR_NATIVE_BOUND",
                "message": "A unique native wall pair binds; no edit or verification has run.", "requiredFacts": []}
    conflict = (witness is not None and witness["inventoryComplete"]
                and not witness["requestedFrameMatches"] and bool(witness["alternateFrameMatches"]))
    return {**result, "status": "needsClarification",
            "reason": "WALL_PAIR_FRAME_CONFLICT" if conflict else "WALL_PAIR_BINDING_REQUIRED",
            "message": ("No match exists in the requested STEP axes. Confirm the frame before editing."
                        if conflict else "Confirm the source coordinate frame and measured feature IDs."),
            "requiredFacts": ["sourceCoordinateFrame", "measuredFeatureIds"]}


def preflight(source, shape, *, instruction=None, operation=None, source_sha256=None, include_hints=True):
    """Diagnose only opted-in families for a STEP and its imported original shape.

    Pass the exact source copy that the engine imported as shape. An optional
    saved SHA-256 must equal this source byte digest; it cannot override it.
    None marks an out-of-scope family, leaving existing dispatch unchanged.
    include_hints=False skips optional raw shape inventories, never a typed binding gate.
    """
    from plane_edit_intent import PlaneIntentConflict, parse as parse_plane_intent, bind as bind_plane_intent

    plane_intent = plane_error = None
    if instruction and operation is None:
        try:
            plane_intent = parse_plane_intent(instruction)
        except PlaneIntentConflict as exc:
            plane_error = exc
    if operation is not None:
        if instruction:
            raise ValueError("Choose a STEP preflight instruction or a typed operation")
        if not isinstance(operation,dict) or not isinstance(operation.get("kind"),str):
            return None
        kind = operation["kind"]
        family = _TYPED.get(kind)
        if family is None:
            return None
        classified = {"operationFamily":family,"proposedOperator":kind}
    else:
        classified = (
            {"operationFamily":"measuredPlaneEdit","proposedOperator":plane_intent.kind} if plane_intent
            else {"operationFamily":"measuredPlaneEdit"} if plane_error else classify_intent(instruction)
        )
        if classified is None:
            return None
        kind = None
    with source.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    common = {"version":VERSION, "sourceSha256":digest, "executionStatus":"notRun",
              "candidateVerified":False, "inputKind":"typed" if kind else "instruction",
              "operationFamily":classified["operationFamily"]}
    if "proposedOperator" in classified:
        common["proposedOperator"] = classified["proposedOperator"]

    def result(status, reason, message, *, required=(), observations=None):
        return {**common, "status":status, "reason":reason, "message":message,
                "requiredFacts":list(required), "observations":observations or {}}

    if source_sha256 is not None and source_sha256 != digest:
        return result("needsClarification","SOURCE_DIGEST_MISMATCH",
                      "The plan does not match these original STEP bytes. Inspect this source again.",
                      required=("sourceSha256",))
    solid_count = len(shape.solids())
    valid = bool(shape.is_valid) if solid_count == 1 else None
    common["sourceCheck"] = {"solidCount":solid_count,"kernelValid":valid}
    if not valid:
        return result("unsupportedGeometry","INVALID_SOURCE_SOLID",
                      "Source preflight requires one valid STEP solid, before any edit is attempted.")

    from partitioned_bore_adapter import KINDS,prepare as prepare_normalized
    if kind in KINDS:
        from tempfile import TemporaryDirectory
        from edit import inspect_features,ProofInconclusive,MaterialMismatch
        from typed_bore_selector import SelectorConflict
        try:
            with TemporaryDirectory(prefix="partition-preflight-") as temp:
                prepared=prepare_normalized(source,shape,inspect_features(shape),operation,temp)
                if prepared is not None:
                    canonical,normalized,proof=prepared
                    if proof["originalSourceSha256"]!=digest:
                        return result("needsClarification","SOURCE_DIGEST_MISMATCH","Original STEP changed.")
                    inner=preflight(canonical,normalized,operation=operation)
                    observations=dict(inner["observations"])
                    observations.pop("compiledPlan",None)
                    observations["sourceBoundPlan"]={"version":1,"sourceSha256":digest,"operation":operation}
                    observations["sourceNormalization"]=proof
                    return result(inner["status"],inner["reason"],inner["message"],
                                  required=inner["requiredFacts"],observations=observations)
        except SelectorConflict as exc:
            return result("unsupportedGeometry",exc.reason,str(exc),observations={"candidates":exc.candidates})
        except (ProofInconclusive,MaterialMismatch,RuntimeError) as exc:
            return result("unsupportedGeometry","PARTITION_NORMALIZATION_UNPROVEN",str(exc))

    if kind=="selectThroughSlot":
        from typed_slot_selector import bind
        from typed_bore_selector import SelectorConflict
        try:
            binding=bind(shape,operation)
        except SelectorConflict as exc:
            return result("needsClarification" if exc.complete else "unsupportedOperation",
                          exc.reason,str(exc),required=("measuredTarget",),
                          observations={"candidates":exc.candidates})
        return result("eligible","SLOT_OPENINGS_BOUND",
                      "Unique paired capsule openings bound. Material collar and edit verification have not run.",
                      observations=binding)

    if kind in ("composeStraightThroughBoreEdits","composeStepEdits"):
        from compound_bore_edit import bind_compound
        from typed_bore_selector import SelectorConflict
        from edit import inspect_features
        try:
            binding=bind_compound(shape,inspect_features(shape),operation)
        except SelectorConflict as exc:
            return result("needsClarification" if exc.complete else "unsupportedOperation",
                          exc.reason,str(exc),required=("measuredTargets",),
                          observations={"candidates":exc.candidates})
        return result("eligible","COMPOUND_TARGETS_BOUND",
                      "All original targets are bound in disjoint affected regions. No edit or verification has run.",
                      observations=binding)

    if kind in ("selectStraightThroughBore","selectPlanarFace"):
        from edit import inspect_features
        from typed_bore_selector import SelectorConflict
        if kind=="selectPlanarFace":
            from typed_plane_selector import bind
        else:
            from typed_bore_selector import bind
        try:
            bound,evidence=bind(shape,inspect_features(shape),operation)
        except SelectorConflict as exc:
            return result("needsClarification" if exc.complete else (
                          "unsupportedOperation" if exc.reason == "INVALID_SELECTOR" else "unsupportedGeometry"),
                          exc.reason,str(exc),required=("measuredTarget",),
                          observations={"candidates":exc.candidates,"inventoryComplete":exc.complete})
        return result("eligible","SELECTOR_BOUND",
                      "Unique measured target bound; no edit or verification has run.",
                      observations={**evidence,"compiledPlan":{"version":1,"sourceSha256":digest,"operation":bound}})

    if plane_error or plane_intent:
        try:
            if plane_error:
                raise plane_error
            from edit import inspect_features
            bound = bind_plane_intent(shape, plane_intent, inspect_features(shape) if plane_intent.keep_bore else [])
        except PlaneIntentConflict as exc:
            return result("needsClarification","PLANE_INTENT_BINDING_REQUIRED",str(exc),
                          required=("nativeMovingPlane","fixedOrProtectedGeometry"))
        return result("eligible","PLANE_INTENT_BOUND",
                      "The instruction uniquely binds a measured plane plan. Construction and verification have not run.",
                      observations={"compiledPlan":{"version":1,"sourceSha256":digest,"operation":bound}})

    if kind == "trimToAxialBounds":
        # Mirror only the selector's numerical preconditions, not construction.
        # The optimizer may still refuse downstream on empty material or topology.
        from edit import EPS

        keys = _TRIM_KEYS-{"kind","axis"}
        if (not _TRIM_KEYS.issubset(operation)
                or not set(operation) <= _TRIM_KEYS | {"preserveEndEdgeBlends"}
                or not isinstance(operation.get("preserveEndEdgeBlends", False), bool)
                or operation["axis"] not in tuple(_AXES)
                or not all(_number(operation[k]) for k in keys)):
            return result("needsClarification","INVALID_TYPED_AXIAL_TRIM",
                          "Specify X, Y, or Z and finite original and target intervals.",
                          required=("axis","originalBounds","targetBounds"))
        measured = _measured_intervals(shape)[_AXES.index(operation["axis"])]
        low, high = (measured[k] for k in ("minimumMm","maximumMm"))
        observations = {"measuredSourceInterval":measured}
        if (abs(operation["expectedMinMm"]-low)>=EPS or abs(operation["expectedMaxMm"]-high)>=EPS):
            return result("needsClarification","SOURCE_AXIAL_BOUNDS_MISMATCH",
                          "The original axial bounds do not match these measured STEP coordinates.",
                          required=("originalBounds",), observations=observations)
        a,b = operation["targetMinMm"],operation["targetMaxMm"]
        if b-a<=EPS or a<low-EPS or b>high+EPS or (a-low<=EPS and high-b<=EPS):
            return result("needsClarification","NOT_STRICT_AXIAL_SUBSET",
                          "The target bounds must be a nonempty strict subset of the source interval.",
                          required=("targetBounds",),observations=observations)
        return result("eligible","TYPED_AXIAL_BOUNDS_MATCH",
                      "The measured source interval and target bounds qualify for an execution attempt.",
                      observations={**observations,"requestedTargetIntervalMm":[a,b]})

    if kind == "extendRoundedRectTerminal":
        from rounded_block_extend import (
            UnsupportedRoundedBlock, qualify_rounded_block_source, select_rounded_block,
        )

        try:
            target = select_rounded_block(shape, operation)
        except UnsupportedRoundedBlock:
            return result("needsClarification","RECTANGULAR_TERMINAL_FACE_BINDING_FAILED",
                          "Re-measure the distinct moving rectangular cap, fixed parent face, and source height.",
                          required=("movingTerminalFace","fixedParentFace","sourceHeight"))
        observations = {"axis":operation["axis"],"direction":operation["direction"],
                        "capPlaneMm":target["sourcePositionMm"],"fixedPlaneMm":target["fixedPositionMm"],
                        "rectangleSideLengthsMm":target["rectangleSideLengthsMm"]}
        try:
            facts = qualify_rounded_block_source(source, target)
        except UnsupportedRoundedBlock:
            return result("unsupportedGeometry","NATIVE_RECTANGULAR_TERMINAL_TRIM_UNSUPPORTED",
                          "The measured faces bind, but their native trims do not form the supported isolated rounded terminal on straight rails attached to the fixed parent.",
                          observations=observations)
        return result("eligible","TYPED_RECTANGULAR_TERMINAL_QUALIFIED",
                      "Both measured faces and their native rail attachment qualify for an execution attempt.",
                      observations={**observations,"roundRadiusMm":facts["terminalRadiusMm"],
                                    "movingFaceCount":facts["movingFaces"],"joiningFaceCount":facts["joiningFaces"]})

    if classified["operationFamily"] == "circularSupportTransition":
        if operation is None:
            return result("needsClarification","CIRCULAR_TRANSITION_SOURCE_SUPPORTS_REQUIRED",
                          "Verify the signed native plane and measured coaxial wall supports before removing or replacing a circular transition.",
                          required=("nativeSignedPlane", "measuredWallSupports", "originalProfiles"))
        from circular_transition import UnsupportedCircularTransition, bind
        try:
            measured = bind(shape, operation)
        except UnsupportedCircularTransition as exc:
            return result("needsClarification","CIRCULAR_TRANSITION_BINDING_FAILED",str(exc),
                          required=("nativeSignedPlane", "measuredWallSupports", "originalProfiles"))
        return result("eligible","CIRCULAR_TRANSITION_BOUND",
                      "The complete original support rings bind. Construction and STEP material verification have not run.",
                      observations={"planePositionMm":operation["planePositionMm"],
                                    "nativeAxis":operation["axis"],"planeNormalDirection":operation["normalDirection"],
                                    "bindings":[{"supportRadiusMm":c.support_radius, "visibleRadiusMm":c.visible_radius,
                                                 "corner":"convex" if c.quadrant < 0 else "concave",
                                                 "transitionFaceCount":c.original_faces} for c in measured]})

    family = classified["operationFamily"]
    obs = {k:v for k,v in classified.items() if k not in ("operationFamily","proposedOperator")}
    if family == "wallReferencedBorePair":
        witness, bound = None, None
        if include_hints:
            from edit import inspect_features
            from paired_wall_frame import qualify_native_pair

            witness, bound = qualify_native_pair(shape, inspect_features(shape), classified)
        return wall_pair_result(digest, classified, witness, bound)
    if family == "planarBorePairSpacing":
        if include_hints:
            from bore_spacing_evidence import planar_witnesses, unique_spacing_warning
            from edit import EPS, _far_plate_datum, inspect_features
            from bore_spacing_evidence import SpacingConflict

            features = inspect_features(shape)
            evidence = planar_witnesses(shape, features, obs, EPS)
            obs["spacingWitnesses"] = evidence
            pairs = evidence["pairs"]
            far_conflict = False
            if (obs.get("requestedFarAxis") and len(pairs) == 1
                    and pairs[0]["matchesRequestedAxes"] and pairs[0]["matchesRequestedDistance"]):
                try:
                    _far_plate_datum(shape, features, obs, pairs, False)
                except SpacingConflict:
                    far_conflict = True
            warning = unique_spacing_warning(evidence, obs, EPS, far_conflict=far_conflict)
            if warning:
                advisory = result("notEvaluated", warning["code"], warning["message"] +
                                  " Target feasibility still requires verification.", observations=obs)
                advisory["warnings"] = [warning]
                return advisory
            matches = [p for p in pairs if p["matchesRequestedAxes"] and p["matchesRequestedDistance"]]
            if (evidence["catalogTruncated"] or not pairs
                    or (len(pairs) > 1 and len(matches) != 1 and any(p["matchesRequestedDistance"] for p in pairs))):
                return result("needsClarification", "BORE_PAIR_SOURCE_SPACING_CONFLICT",
                              "Cannot identify one qualified pair from the measured spacing and axes. "
                              "Confirm the source and pair before editing.",
                              required=("originalSpacing", "sourceCoordinateFrame", "measuredFeatureIds"),
                              observations=obs)
            if not any(p["matchesRequestedDistance"] for p in pairs):
                distances = ", ".join(format(d, ".8g") for d in sorted({p["centerSpacingMm"] for p in pairs})[:8])
                return result("needsClarification", "BORE_PAIR_SOURCE_SPACING_CONFLICT",
                              f"No qualified planar through-bore pair matches the stated {obs['originalSpacingMm']:g} mm "
                              f"spacing. Measured candidates: {distances} mm. Confirm the source and pair before editing.",
                              required=("originalSpacing", "sourceCoordinateFrame", "measuredFeatureIds"), observations=obs)
        return result("notEvaluated", "BORE_PAIR_BINDING_NOT_PROVEN",
                      "Spacing measurements alone do not validate the requested target or edit.",
                      observations=obs)
    if family == "flangePerimeterFillet":
        from flange_intent import VERSION as flange_evidence_version
        from flange_intent import FlangeIntentError, compile_instruction, require_reference_frame, validate_operation
        from flange_perimeter_fillet import FlangeBindingError, bind_flange

        draft = None
        if operation is None:
            if not _small_positive(obs["requestedRadiusMm"]):
                return result("needsClarification","INVALID_FILLET_RADIUS","Supply a finite positive radius in mm.",
                              required=("radius",),observations=obs)
            draft = compile_instruction(instruction, strict=False)
            if draft is None:
                return result("unsupportedOperation","FLANGE_PERIMETER_FILLET_UNSUPPORTED",
                              "Specify the flange's plane, bolt count and opposed sharp and rounded rims.",
                              observations=obs)
            if not include_hints:
                return result("notEvaluated","FLANGE_PERIMETER_BINDING_NOT_RUN",
                              "The flange constraints are present; source binding was not evaluated.",
                              observations=obs)
        try:
            request = validate_operation(draft.operation if draft else operation)
        except FlangeIntentError as exc:
            return result("needsClarification","INVALID_TYPED_FLANGE_PLAN",str(exc),
                          required=("referenceFrame", "requestedAxis", "boltCount", "radiusMm"),observations=obs)
        obs.update(requestedRadiusMm=request["radiusMm"], requestedFaceAxis=request["requestedAxis"],
                   requestedFaceDirection=request["requestedDirection"], referenceFrame=request["referenceFrame"])
        from edit import inspect_features
        try:
            bound = bind_flange(shape, inspect_features(shape), request)
            require_reference_frame(request, _AXES[bound.axis], bound.direction)
        except (FlangeBindingError, FlangeIntentError) as exc:
            return result("needsClarification","FLANGE_PERIMETER_BINDING_REQUIRED",str(exc),
                          required=("measuredFlangeFaces", "sourceCoordinateFrame"),observations=obs)
        obs.update(boltPassageCount=len(bound.bolts), outerArcCount=len(bound.arcs),
                   sourceFaceId=bound.target_id, oppositeFaceId=bound.opposite_id,
                   sourceFaceAxis=_AXES[bound.axis], sourceFaceDirection=bound.direction,
                   oppositeFilletRadiusMm=bound.existing_radius)
        if draft:
            obs["compiledPlan"] = {"version": 1, "sourceSha256": digest, "operation": request}
            obs["instructionEvidence"] = {"version": flange_evidence_version, "clauses": draft.clauses}
        return result("eligible","FLANGE_PERIMETER_BOUND",
                      "One measured flange perimeter matches; construction and STEP verification have not run.",
                      observations=obs)
    if family == "axialThicknessTrim":
        from edit import EPS

        old,new,delta = (obs[k] for k in ("originalThicknessMm","proposedThicknessMm","requestedChangeMm"))
        if not (_small_positive(old) and _small_positive(new) and old-new>EPS
                and (delta is None or (_small_positive(delta) and abs((old-new)-delta)<EPS))):
            return result("needsClarification","CONTRADICTORY_REQUESTED_DIMENSIONS",
                          "Original thickness, smaller target thickness, and stated reduction must agree.",
                          required=("originalThickness","targetThickness"),observations=obs)
        if include_hints:
            intervals = _measured_intervals(shape)
            obs.update(measuredAxisIntervals=intervals,
                       matchingThicknessAxes=[a["axis"] for a in intervals if abs(a["extentMm"]-old)<EPS])
        obs["geometryHintsIncluded"] = bool(include_hints)
        return result("needsClarification","AXIAL_TRIM_DATUM_REQUIRED",
                      "Choose the axis and which side or midplane stays fixed; matching thickness does not determine the target planes.",
                      required=("axis","fixedSideOrMidplane"),observations=obs)
    old,new = obs["originalHeightMm"],obs["proposedHeightMm"]
    if not (_small_positive(old) and _small_positive(new) and new-old>1e-4):
        return result("needsClarification","CONTRADICTORY_REQUESTED_DIMENSIONS",
                      "Original height must be positive and the target height must be larger.",
                      required=("originalHeight","targetHeight"),observations=obs)
    if include_hints:
        obs.update(_rectangle_hints(shape))
    obs["geometryHintsIncluded"] = bool(include_hints)
    return result("needsClarification","FIXED_PARENT_AND_TERMINAL_REQUIRED",
                  "Confirm the moving terminal face, the fixed parent face, and signed direction. A rectangular cap alone does not establish a fixed interface.",
                  required=("movingTerminalFace","fixedParentFace","signedDirection"),observations=obs)
