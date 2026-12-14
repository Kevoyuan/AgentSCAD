"""Local Composer adapter for the generation and editing pipelines."""

import json
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace


def check_step(path):
    from build123d import export_stl, import_step

    part = import_step(path)
    if not part.is_valid or not part.solids():
        raise ValueError("Invalid STEP solid")
    if not export_stl(part, path.with_suffix(".preview.stl"), tolerance=0.05):
        raise ValueError("Cannot tessellate STEP")


def host_build(root, image, host):
    from run import evaluate

    supplied = host.get("constraints", {})
    target = {
        "size": supplied.get("size", [None] * 3),
        "holes": [{"centers": [], **h} for h in supplied.get("holes", [])],
        "views": supplied.get("views", []),
        "uncertain": supplied.get("uncertain", []),
    }
    trial = root / "host"
    report = evaluate(trial, host["scad"], image, target)
    if "failure" in report:
        raise ValueError(report["failure"])
    shutil.copyfile(trial / "model.scad", root / "model.scad")
    for ext in ("stl", "step"):
        shutil.copyfile(trial / f"artifacts/output.{ext}", root / f"model.{ext}")
    check_step(root / "model.step")
    spec = host.get("spec", {})
    summary = {
        "selected": "host", "validity": "Local STEP readback",
        "spec": spec, "constraints": target, "diagnostics": report,
        "reviewRequired": bool(
            report["errors"] or target["uncertain"] or spec.get("uncertainties")
            or not report["edgeSupport"] or None in target["size"]
            or len(report["edgeSupport"]) != len(target["views"])
            or any(score < 0.5 for score in report["edgeSupport"])
            or any(f["confidence"] != "high" for f in spec.get("features", []))
        ),
    }
    (root / "summary.json").write_text(json.dumps(summary, indent=2))


def workspace(root):
    from run import sample

    config = json.loads((root / "settings.json").read_text())
    folder = root / "input"
    if config.get("host"):
        return host_build(root, next(folder.iterdir()), config["host"])
    if config.get("inspect"):
        from build123d import import_step
        from edit import AXES, axis_planar_faces, extreme_planes, inspect_features, sha256_file, slot_openings

        source = next(folder.iterdir())
        shape = import_step(source)
        box = shape.bounding_box()
        extremes = []
        for axis in AXES:
            for direction in (-1, 1):
                position, targets = extreme_planes(shape, axis, direction)
                extremes.append(dict(axis=axis, direction=direction, positionMm=position,
                                     planarFaceCount=len(targets)))
        report = {
            "valid": shape.is_valid,
            "solids": len(shape.solids()),
            "sizeMm": list(box.size),
            "volumeMm3": shape.volume,
            "sourceSha256": sha256_file(source),
            "extremeFaces": extremes,
            "planarFaces": [entry for _, entry in axis_planar_faces(shape)],
            "features": [dict(f, id=i) for i, f in enumerate(
                [*inspect_features(shape), *slot_openings(shape)]
            )],
        }
        (root / "summary.json").write_text(json.dumps(report, indent=2))
        return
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
    )
    try:
        summary = sample(args, folder)
    except ValueError:
        verification = root / "work/input/verification-error.json"
        if verification.exists():
            shutil.copyfile(verification, root / "verification-error.json")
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
    target = Path(sys.argv[1])
    if target.is_dir():
        workspace(target)
    else:
        check_step(target)
