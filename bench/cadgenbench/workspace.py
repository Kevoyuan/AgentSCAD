"""Local Composer adapter for the generation and editing pipelines."""

import json
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace


def unmapped_preview_faces(part):
    from OCP.BRep import BRep_Tool
    from OCP.TopLoc import TopLoc_Location

    return [index for index, face in enumerate(part.faces(), 1)
            if (mesh := BRep_Tool.Triangulation_s(face.wrapped, TopLoc_Location())) is None
            or not mesh.NbTriangles()]


def remesh_preview(path, preview):
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.BRepTools import BRepTools
    from OCP.IMeshTools import IMeshTools_Parameters
    from OCP.StlAPI import StlAPI_Writer

    from build123d import import_step

    part = import_step(path)
    # All attempts share the parent's single killable worker deadline.
    params = IMeshTools_Parameters()
    params.Relative = False
    params.Angle = 0.3
    params.MinSize = 0.0001
    params.InParallel = False
    for deflection in (0.010, 0.009, 0.011):
        # Discard only derived triangulation, including any partial result.
        BRepTools.Clean_s(part.wrapped)
        params.Deflection = deflection
        mesh = BRepMesh_IncrementalMesh(part.wrapped, params)
        status = mesh.GetStatusFlags()
        missing = unmapped_preview_faces(part)
        if not missing:
            break
    else:
        raise ValueError(f"STEP_UNMESHED_FACE: face #{missing[0]} has no preview triangles after remesh")
    if not mesh.IsDone() or status:
        raise ValueError(f"STEP_PREVIEW_FAILED: native remesh reported status {status}")
    writer = StlAPI_Writer()
    writer.ASCIIMode = False
    if not writer.Write(part.wrapped, str(preview)):
        raise ValueError("STEP_PREVIEW_FAILED: cannot write remeshed STEP preview")
    return {"status": status, "linearDeflectionMm": params.Deflection,
            "angularDeflectionRad": params.Angle, "minSizeMm": params.MinSize,
            "faceCount": len(part.faces()), "missingFaces": missing}


PREVIEW_RETRY_SECONDS = 30
PREVIEW_RETRY_MAX_FACES = 3000


def write_remeshed_preview(path, preview, face_count):
    import subprocess
    import tempfile

    # OCCT work can hang inside native code. Put only the optional retry
    # in a killable child and disallow extremely large face counts.
    with tempfile.TemporaryDirectory(prefix="step-preview-", dir=preview.parent) as tmp:
        target = Path(tmp) / "preview.stl"
        try:
            p = subprocess.run(
                [sys.executable, str(Path(__file__).resolve()), "--remesh-preview", str(path.resolve()), str(target)],
                timeout=PREVIEW_RETRY_SECONDS, capture_output=True, text=True,
            )
        except subprocess.TimeoutExpired as exc:
            raise ValueError(f"STEP_PREVIEW_FAILED: remesh exceeded {PREVIEW_RETRY_SECONDS}s") from exc
        if p.returncode:
            detail = (p.stderr or p.stdout).strip().splitlines()
            raise ValueError(f"STEP_PREVIEW_FAILED: remesh worker failed ({detail[-1] if detail else p.returncode})")
        try:
            evidence = json.loads(p.stdout)
        except json.JSONDecodeError as exc:
            raise ValueError("STEP_PREVIEW_FAILED: invalid remesh evidence") from exc
        if (not isinstance(evidence, dict) or evidence.get("status") != 0
                or evidence.get("missingFaces") != [] or evidence.get("faceCount") != face_count
                or not target.is_file() or target.stat().st_size <= 84):
            raise ValueError("STEP_PREVIEW_FAILED: remesh did not prove complete triangulation")
        target.replace(preview)
        return evidence


def check_step(path, expected_solid_count=None, *, dimensional_constraints=None, preview=True):
    from build123d import import_step
    from OCP.BRepCheck import BRepCheck_NoError, BRepCheck_Shell

    part = import_step(path)
    solid_count = len(part.solids())
    if not solid_count:
        raise ValueError("STEP_NO_SOLID: no solid survived STEP import")
    if not part.is_valid:
        raise ValueError("STEP_INVALID_BREP: imported shape is not valid")
    # A perfectly valid open surface can coexist with a solid. Never accept
    # the whole assembly merely because at least one of its shells is closed.
    shells = part.shells()
    if not shells:
        raise ValueError("STEP_NO_SHELL: solid has no verifiable shell")
    for index, shell in enumerate(shells, 1):
        status = BRepCheck_Shell(shell.wrapped).Closed()
        if status != BRepCheck_NoError:
            raise ValueError(f"STEP_OPEN_SHELL: shell #{index} failed closure ({status.name})")
    # The number of shells is not the number of solids: a void adds a shell
    # without creating a disconnected body. Enforce only explicit contracts.
    if expected_solid_count is not None and solid_count != expected_solid_count:
        raise ValueError(f"STEP_SOLID_COUNT_MISMATCH: expected {expected_solid_count} solids, measured {solid_count}")
    dimensions = None
    if dimensional_constraints is not None:
        from drawing_dimensions import verify_dimensions
        dimensions = verify_dimensions(part, dimensional_constraints)
    evidence = {"solidCount": solid_count, "shellCount": len(shells),
                "version": "native-step-solid-count/1"}
    if dimensions is not None:
        evidence["dimensions"] = dimensions
    if not preview:
        evidence["previewMeshing"] = {"status": "not_requested"}
        return evidence
    evidence["previewMeshing"] = step_preview_mesh(path, part=part)
    return evidence


def step_preview_mesh(path, *, part=None):
    """Derived preview only; not a B-rep validity or material checker."""
    from build123d import export_stl, import_step

    if part is None:
        part = import_step(path)
    preview = path.with_suffix(".preview.stl")
    if not export_stl(part, preview, tolerance=0.05):
        raise ValueError("STEP_PREVIEW_FAILED: cannot tessellate STEP")
    # A writer can return True despite incomplete per-face triangulation.
    first_missing = unmapped_preview_faces(part)
    face_count = len(part.faces())
    preview_evidence = {"method": "original", "firstMissingFaces": first_missing}
    if first_missing and len(first_missing) < face_count <= PREVIEW_RETRY_MAX_FACES and preview.is_file():
        preview_evidence.update(write_remeshed_preview(path, preview, face_count),
                                method="bounded-absolute-remesh", timeoutSeconds=PREVIEW_RETRY_SECONDS)
        missing = preview_evidence.get("missingFaces", first_missing)
    else:
        missing = first_missing
    if missing:
        raise ValueError(f"STEP_UNMESHED_FACE: face #{missing[0]} has no preview triangles")
    preview_evidence.update(missingFaces=missing, faceCount=face_count)
    return preview_evidence


def retain_review_candidate(root, trial, failure):
    """Preserve diagnostic-only artifacts without promoting inconclusive proof."""
    from edit import EPS
    from review_checkpoint import pending_readback_checkpoint

    if (not isinstance(failure, dict) or failure.get("status") != "INCONCLUSIVE"
            or not isinstance(failure.get("reason"), str)):
        return False
    candidate = trial / "candidate.step"
    readback = pending_readback_checkpoint(trial, EPS)
    if readback is None:
        return False
    actual, expected = readback["measured"], readback["expected"]
    try:
        native = check_step(candidate, expected_solid_count=1, preview=False)
    except (OSError, KeyError, TypeError, ValueError, RuntimeError):
        return False
    shutil.copyfile(candidate, root / "review.step")
    (root / "review.json").write_text(json.dumps({
        "version": "step-review-candidate/1",
        "accepted": False,
        "reviewRequired": True,
        "verificationStatus": "INCONCLUSIVE",
        "reason": failure["reason"],
        "operation": readback.get("operation"),
        "measured": actual,
        "expected": expected,
        "nativeReadback": native,
        "candidateSha256": readback["candidateSha256"],
    }, indent=2))
    return True


def host_build(root, image, host):
    from drawing_dimensions import StepDimensionError
    from run import evaluate

    supplied = host.get("constraints", {})
    target = {
        "size": supplied.get("size", [None] * 3),
        "holes": [{"centers": [], **h} for h in supplied.get("holes", [])],
        "views": supplied.get("views", []),
        "uncertain": supplied.get("uncertain", []),
    }
    trial = root / "host"
    expected_count = supplied.get("expectedSolidCount")
    if expected_count is not None:
        target["expectedSolidCount"] = expected_count
    strict_dimensions = supplied.get("sizeToleranceMm") is not None
    # In strict mode only the final STEP contract judges XYZ. Keep raw STL
    # diagnostics and projection features without applying an implicit 0.5 mm limit.
    visual_target = {**target, "size": [None] * 3} if strict_dimensions else target
    report = evaluate(trial, host["scad"], image, visual_target)
    if "failure" in report:
        if report.get("stepPreflight", {}).get("failure"):
            (root / "drawing-preflight-error.json").write_text(json.dumps(report["stepPreflight"]))
        raise ValueError(report["failure"])
    try:
        # The delivered STL already comes from evaluate() and participates in
        # its drawing checks. Do not generate a second, discarded STEP preview.
        report["stepReadback"] = check_step(
            trial / "artifacts/output.step", expected_count,
            dimensional_constraints=supplied, preview=False,
        )
    except StepDimensionError as exc:
        (root / "drawing-dimension-error.json").write_text(json.dumps(exc.evidence))
        raise
    if strict_dimensions:
        target["sizeToleranceMm"] = supplied["sizeToleranceMm"]
    shutil.copyfile(trial / "model.scad", root / "model.scad")
    for ext in ("stl", "step"):
        shutil.copyfile(trial / f"artifacts/output.{ext}", root / f"model.{ext}")
    spec = host.get("spec", {})
    summary = {
        "selected": "host", "validity": "Local STEP readback",
        "spec": spec, "constraints": target, "diagnostics": report,
        "reviewRequired": bool(
            strict_dimensions  # Overall extents do not certify local/drawing geometry.
            or report["errors"] or target["uncertain"] or spec.get("uncertainties")
            or not report["edgeSupport"] or None in target["size"]
            or len(report["edgeSupport"]) != len(target["views"])
            or any(score < 0.5 for score in report["edgeSupport"])
            or any(f["confidence"] != "high" for f in spec.get("features", []))
        ),
    }
    (root / "summary.json").write_text(json.dumps(summary, indent=2))


def inspect_source_status(source, valid, solid_count, *, repaired=False, repair_summary=None):
    """Report source facts only; an acceptable source is not a verified edit.

    The high-level importer can return a kernel-valid empty compound even
    when parsing failed. Query the reader status without transferring geometry
    a second time. Keep "valid" on the outer report as the legacy kernel flag.
    """
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.STEPControl import STEPControl_Reader

    read = STEPControl_Reader().ReadFile(str(source))
    if repaired:
        return {
            "status": "repairedSingleSolid", "readStatus": read.name, "kernelValid": True,
            "solidCount": solid_count, "eligibleForSingleSolidEdit": True,
            "sourceRepaired": True, "repairSummary": repair_summary,
        }
    if read != IFSelect_RetDone:
        status = "parseFailed"
    elif solid_count == 0:
        status = "noSolid"
    elif solid_count > 1:
        status = "multipleSolids"
    else:
        status = "validSingleSolid" if valid else "invalidSolid"
    return {
        "status": status, "readStatus": read.name, "kernelValid": valid,
        "solidCount": solid_count, "eligibleForSingleSolidEdit": status == "validSingleSolid",
    }


def workspace(root, *, native_runner=None):
    config = json.loads((root / "settings.json").read_text())
    if config.get("circularTransitions") is True and (not config.get("inspect") or config.get("host")):
        raise ValueError("Circular-transition inventory is only available in offline STEP inspection")
    folder = root / "input"
    if "compoundReview" in config:
        # Keep the independent reader on the existing offline inspector, never
        # on the editor or structural checker. No shapes or receipts are cached.
        if (config.get("inspect") is not True or not config.get("editing") or config.get("host")
                or any(config.get(k) for k in ("text","vision","featureIds","stepPlan",
                       "materialSelfCheck","circularTransitions","retainReviewCandidate"))):
            raise ValueError("Compound review requires an exclusive offline inspection request")
        # Only import from the trusted installation, never the caller's workspace.
        scripts = str(Path(__file__).resolve().parents[2] / "scripts")
        if scripts not in sys.path:
            sys.path.insert(0,scripts)
        from step_compound_review import audit, ReviewRefusal
        from step_intent import Refusal
        packet = config["compoundReview"]
        try:
            result = audit(next(folder.iterdir()), packet["request"], packet["reader"], packet["proposal"])
        except Refusal as exc:
            result = dict(status="NO_AGREEMENT", typedPlanAgreement="NOT_ESTABLISHED",
                          reasonClass=exc.reason_class if isinstance(exc, ReviewRefusal) else "EVIDENCE_INSUFFICIENT",
                          reason=str(exc)[:800], geometryVerification="NOT_RUN", intentVerification="NOT_RUN",
                          accepted=False, benchmarkEligible=False)
        except ValueError as exc:
            # Preserve the native failure envelope. Carry only typed binding facts;
            # other exceptions remain operational errors, not semantic verdicts.
            from typed_bore_selector import SelectorConflict
            if isinstance(exc, SelectorConflict):
                (root / "review-binding-error.json").write_text(json.dumps(
                    {"reasonClass":"TARGET_BINDING_UNRESOLVED", "binderCode":exc.reason}))
            raise
        (root / "summary.json").write_text(json.dumps(result))
        return
    if config.get("compare") or config.get("verify"):
        from step_compare import compare_steps, verify_steps

        source = folder / config["sourceFile"]
        candidate = folder / config["candidateFile"]
        if config.get("verify"):
            result = verify_steps(
                source,
                candidate,
                config["spec"],
                spec_sha256=config["specSha256"],
            )
        else:
            result = compare_steps(source, candidate)
            result.pop("_internal", None)
        expected_src = config.get("sourceSha256")
        expected_cand = config.get("candidateSha256")
        if expected_src and result.get("sourceSha256") != expected_src:
            raise ValueError(f"STALE_SNAPSHOT: worker read source {result.get('sourceSha256')}, expected {expected_src}")
        if expected_cand and result.get("candidateSha256") != expected_cand:
            raise ValueError(f"STALE_SNAPSHOT: worker read candidate {result.get('candidateSha256')}, expected {expected_cand}")
        (root / "summary.json").write_text(json.dumps(result, indent=2))
        return
    if config.get("host"):
        return host_build(root, next(folder.iterdir()), config["host"])
    if config.get("inspect"):
        from build123d import import_step
        from bore_relations import bore_relations
        from planar_wall_evidence import planar_wall_evidence
        from edit import AXES, annular_spans, axis_planar_faces, counterbores, extreme_planes, inspect_features, sha256_file, slot_openings, opening_datums

        source = next(folder.iterdir())
        initial_digest = sha256_file(source) if config.get("circularTransitions") is True else None
        shape = import_step(source)
        valid = shape.is_valid
        solid_count = len(shape.solids())
        source_status = inspect_source_status(source, valid, solid_count)
        if source_status["status"] == "invalidSolid":
            from source_repair import repair_single_solid_source

            repaired_shape, report = repair_single_solid_source(shape)
            if repaired_shape is not None:
                shape = repaired_shape
                valid = True
                solid_count = len(shape.solids())
                source_status = inspect_source_status(
                    source, True, solid_count, repaired=True, repair_summary=report,
                )
        digest = initial_digest or sha256_file(source)
        if config.get("circularTransitions") is True:
            if (config.get("stepPlan") is not None or config.get("text") or config.get("materialSelfCheck")
                    or config.get("vision") or config.get("featureIds") is not None):
                raise ValueError("Circular-transition inventory cannot be combined with preflight or edit settings")
            from circular_transition_discovery import discover
            inventory = discover(shape, digest, source_status=source_status)
            if sha256_file(source) != digest:
                raise ValueError("STEP bytes changed while measuring circular transitions")
            (root / "summary.json").write_text(json.dumps({
                "sourceSha256": digest, "valid": valid, "solids": solid_count,
                "sourceStatus": source_status, "inspectionScope": "circularTransitions",
                "circularTransitions": inventory,
            }, indent=2))
            return
        if config.get("materialSelfCheck") is True:
            if config.get("stepPlan") is not None or config.get("text"):
                raise ValueError("Material self-check is separate from edit preflight")
            from material_self_check import check_identical_source
            control = check_identical_source(
                source, shape, digest, source_status["eligibleForSingleSolidEdit"],
            )
            (root / "summary.json").write_text(json.dumps({
                "sourceSha256": digest, "valid": valid, "solids": solid_count,
                "sourceStatus": source_status, "inspectionScope": "materialSelfCheck",
                "materialSelfCheck": control,
            }, indent=2))
            return
        step_plan = config.get("stepPlan")
        instruction = config.get("text") or None
        advisory = None
        if instruction or step_plan is not None:
            from step_edit_preflight import preflight
            envelope = {"version": "step-edit-intent-preflight/1", "sourceSha256": digest,
                        "executionStatus": "notRun", "candidateVerified": False, "requiredFacts": []}
            if step_plan is not None and (
                    not isinstance(step_plan, dict) or type(step_plan.get("version")) is not int
                    or step_plan["version"] != 1 or step_plan.get("sourceSha256") != digest
                    or not isinstance(step_plan.get("operation"), dict)):
                advisory = {**envelope, "status": "needsClarification", "operationFamily": None,
                            "reason": "SOURCE_PLAN_MISMATCH",
                            "message": "The typed plan does not match the current STEP SHA-256 or plan version.",
                            "requiredFacts": ["sourceSha256", "measuredTarget"]}
            elif not source_status["eligibleForSingleSolidEdit"]:
                advisory = {**envelope, "status": "sourceInvalid", "operationFamily": None,
                            "reason": "INVALID_SOURCE_SOLID",
                            "message": "Preflight requires one valid original solid; no target was selected."}
            else:
                advisory = preflight(source, shape, instruction=instruction,
                                     operation=step_plan["operation"] if step_plan else None,
                                     source_sha256=digest)
                if advisory is None:
                    advisory = {**envelope, "status": "notEvaluated", "operationFamily": None,
                                "reason": "PREFLIGHT_SCOPE_NOT_COVERED",
                                "message": "This request is outside the advisory preflight scope."}
            # Explicit intent mode needs only the evidence used by this family.
            # Do not run generic bore/opening inventories or the edit pipeline.
            focused = {"sourceSha256": digest, "valid": valid, "solids": solid_count,
                       "sourceStatus": source_status,
                       "inspectionScope": "editPreflight", "stepEditPreflight": advisory}
            (root / "summary.json").write_text(json.dumps(focused, indent=2))
            return
        box = shape.bounding_box()
        extremes = []
        for axis in AXES:
            for direction in (-1, 1):
                position, targets = extreme_planes(shape, axis, direction)
                extremes.append(dict(axis=axis, direction=direction, positionMm=position,
                                     planarFaceCount=len(targets)))
        features = inspect_features(shape)
        graph = bore_relations(shape, features) if source_status["eligibleForSingleSolidEdit"] else None
        from typed_slot_selector import candidates as through_slot_candidates
        report = {
            "throughSlotCandidates": through_slot_candidates(shape) if valid else [],
            "counterbores": counterbores(features),
            "boreRelations": graph,
            "planarWallEvidence": planar_wall_evidence(shape, graph) if graph is not None else None,
            "sourceStatus": source_status,
            "valid": valid,
            "solids": solid_count,
            "sizeMm": list(box.size),
            "volumeMm3": shape.volume,
            "sourceSha256": digest,
            "extremeFaces": extremes,
            "annularSpans": list(annular_spans(shape)),
            "openingDatums": opening_datums(shape) if valid else None,
            "planarFaces": [entry for _, entry in axis_planar_faces(shape)],
            "features": [dict(f, id=i) for i, f in enumerate(
                [*features, *slot_openings(shape)]
            )],
        }
        (root / "summary.json").write_text(json.dumps(report, indent=2))
        return
    # Do not import benchmark routing or YAML in a production STEP transaction.
    scripts = str(Path(__file__).resolve().parents[2] / "scripts")
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    from step_pipeline import DrawingPreflightError, editing_sample

    editing = config["editing"]
    model = config["model"]
    manifest = {
        "task_type": "editing" if editing else "generation",
        "description": "Structured STEP edit" if config.get("stepPlan") else config["text"],
    }
    (folder / "description.yaml").write_text(json.dumps(manifest))
    args = SimpleNamespace(
        run=root,
        out=Path(config["cache"]),
        task="all",
        check=Path(__file__).resolve(),
        vision=model,
        repair=model,
        no_edit_vision=not model or not config["vision"],
        no_repair=not config["repair"],
        hint=config["text"],
        feature_ids=config.get("featureIds"),
        step_plan=config.get("stepPlan"),
        step_preview=config.get("stepPreview") is not False,
        retain_review_candidate=config.get("retainReviewCandidate") is True,
        native_runner=native_runner,
    )
    try:
        if editing:
            summary = editing_sample(args, folder, manifest["description"], kernel_dir=Path(__file__).resolve().parent)
        else:
            from run import sample
            summary = sample(args, folder)
    except DrawingPreflightError as exc:
        (root / "drawing-preflight-error.json").write_text(json.dumps(exc.evidence))
        raise ValueError(str(exc)) from exc
    except ValueError:
        timings = root / "work/input/timings.json"
        if editing and timings.is_file():
            shutil.copyfile(timings, root / "step-edit-timings.json")
        intent_preflight = root / "work/input/step-edit-intent-preflight.json"
        if editing and intent_preflight.is_file():
            shutil.copyfile(intent_preflight, root / "step-edit-intent-preflight.json")
        compound_failure = root / "work/input/compound-failure.json"
        if editing and compound_failure.is_file():
            shutil.copyfile(compound_failure, root / "compound-failure.json")
        source_preflight = root / "work/input/source-preflight-error.json"
        if source_preflight.exists():
            shutil.copyfile(source_preflight, root / "source-preflight-error.json")
            raise
        source_trim = root / "work/input/source-trim-error.json"
        if editing and source_trim.is_file():
            shutil.copyfile(source_trim, root / "source-trim-error.json")
        verification = root / "work/input/verification-error.json"
        if verification.exists():
            shutil.copyfile(verification, root / "verification-error.json")
            if editing and config.get("retainReviewCandidate") is True:
                retain_review_candidate(root, verification.parent, json.loads(verification.read_text()))
            raise
        ambiguous = root / "work/input/ambiguous.json"
        if ambiguous.exists():
            shutil.copyfile(ambiguous, root / "error.json")
            raise
        selection = root / "work/input/selection.json"
        if selection.exists():
            evidence = json.loads(selection.read_text())
            (root / "error.json").write_text(
                json.dumps(
                    {
                        "conflicts": evidence["conflicts"]
                        or evidence["response"]["result"]["conflicts"]
                    }
                )
            )
        raise
    dest = root / ("review" if summary.get("reviewRequired") else "results") / "input"
    step = dest / "output.step"
    shutil.copyfile(step, root / "model.step")
    summary["validity"] = "Local STEP readback"
    if editing:
        if "sourceRepair" in summary["diagnostics"]:
            summary["sourceRepair"] = summary["diagnostics"]["sourceRepair"]
        preview_state = summary["diagnostics"].get("stepReadbackGate", {}).get("previewMeshing", {})
        if args.step_preview and preview_state.get("status") == "ready":
            shutil.copyfile(root / "work/input/output.preview.stl", root / "model.stl")
    else:
        trial = Path(summary.pop("trial"))
        selected = trial / summary["selected"]
        shutil.copyfile(selected / "model.scad", root / "model.scad")
        shutil.copyfile(selected / "artifacts/output.stl", root / "model.stl")
        summary["spec"] = json.loads((trial.parent / "draft.json").read_text())[
            "result"
        ]["spec"]
        summary["constraints"] = json.loads((trial.parent / "target.json").read_text())
        summary["reviewRequired"] = bool(
            summary["diagnostics"].get("errors")
            or summary["spec"]["uncertainties"]
            or summary["constraints"]["uncertain"]
        )
    (root / "summary.json").write_text(json.dumps(summary, indent=2))


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--remesh-preview":
        print(json.dumps(remesh_preview(Path(sys.argv[2]), Path(sys.argv[3]))))
    elif len(sys.argv) == 3 and sys.argv[1] == "--step-preview-only":
        print(json.dumps(step_preview_mesh(Path(sys.argv[2]))))
    elif len(sys.argv) == 3 and sys.argv[1] == "--step-without-preview":
        print(json.dumps(check_step(Path(sys.argv[2]), expected_solid_count=1, preview=False)))
    else:
        target = Path(sys.argv[1])
        if target.is_dir():
            workspace(target)
        else:
            print(json.dumps(check_step(target)))
