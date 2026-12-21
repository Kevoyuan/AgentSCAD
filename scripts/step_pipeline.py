"""Shared single-STEP execution and readback. The benchmark is a caller, not an installed dependency."""
import hashlib
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path


class DrawingPreflightError(ValueError):
    """Preserve the writer's measured failure across the CLI subprocess."""

    def __init__(self, message, evidence):
        super().__init__(message)
        self.evidence = evidence


def run(cmd, timeout=120):
    result = subprocess.run(
        cmd, check=False, capture_output=True, text=True, timeout=timeout
    )
    if result.returncode:
        if "--json" in cmd:
            try:
                errors = json.loads(result.stdout)["errors"]
                if isinstance(errors, list):
                    messages = []
                    for error in errors[:3]:
                        details = error.get("details") or {}
                        preflight = details.get("stepPreflight") if isinstance(details, dict) else None
                        if (error.get("code") == "EXPORT_FAILED" and isinstance(preflight, dict)
                                and preflight.get("version") == "step-mesh-preflight/1"
                                and preflight.get("status") in ("MISMATCH", "INCONCLUSIVE")
                                and all(type(preflight.get(k)) is int and preflight[k] >= 0
                                        for k in ("openShells", "closedShells"))):
                            raise DrawingPreflightError(str(error["message"])[:800], preflight)
                        causes = details.get("errors", []) if isinstance(details, dict) else []
                        causes = causes if isinstance(causes, list) else []
                        line = ": ".join(str(error[k]) for k in ("code", "message") if error.get(k))
                        if causes:
                            line += " " + " ".join(str(cause) for cause in causes[:3])
                        if line:
                            messages.append(" ".join(line.split()))
                    if messages:
                        raise ValueError("; ".join(messages)[:800])
            except (json.JSONDecodeError, KeyError, TypeError, AttributeError):
                pass
        output = (result.stderr or result.stdout).strip()
        raise ValueError(output[-800:] or f"Command exited with status {result.returncode} without output.")
    return result.stdout


def save(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    tmp.replace(path)


def editing_sample(args, directory, request, *, kernel_dir, command=run):
    start = time.monotonic()
    timings = {}
    sources = [p for p in directory.iterdir() if p.suffix.lower() in (".step", ".stp")]
    if len(sources) != 1 or not isinstance(request, str) or not request.strip():
        raise ValueError("Editing requires one STEP and a description")
    trial = args.run / "work" / directory.name
    trial.mkdir(parents=True)
    save(
        trial / "request.json",
        {
            "description": request,
            "sha256": hashlib.sha256(sources[0].read_bytes()).hexdigest(),
        },
    )
    if getattr(args, "feature_ids", None):
        save(trial / "feature-ids.json", args.feature_ids)
    if getattr(args, "step_plan", None):
        save(trial / "edit-plan.json", args.step_plan)
    timings["requestStaging"] = time.monotonic() - start
    edit_start = time.monotonic()
    native_runner = getattr(args, "native_runner", None) or command
    try:
        native_runner(
            [
                sys.executable,
                str((kernel_dir / "edit.py")),
                str(sources[0]),
                request,
                str(trial),
                *(
                    []
                    if args.no_edit_vision
                    else [args.vision, str(args.out / "edit-cache")]
                ),
            ],
            timeout=300,
        )
    except subprocess.TimeoutExpired as exc:
        timing = trial / "timings.json"
        stage = json.loads(timing.read_text())["active"] if timing.exists() else "import"
        reason = f"STEP edit timed out after {exc.timeout}s during {stage}"
        from edit import EPS
        from review_checkpoint import pending_readback_checkpoint

        if pending_readback_checkpoint(trial, EPS) is not None:
            save(trial / "verification-error.json", {"status": "INCONCLUSIVE", "reason": reason})
        raise ValueError(reason) from exc
    timings["editWorker"] = time.monotonic() - edit_start
    step = trial / "output.step"
    check = [sys.executable, str(args.check)]
    builtin = Path(args.check).resolve() == (kernel_dir / "workspace.py").resolve()
    if builtin:
        check.append("--step-without-preview")
    check_start = time.monotonic()
    gate = (native_runner if builtin else command)([*check, str(step)], timeout=300)
    timings["structuralChecker"] = time.monotonic() - check_start
    (trial / "gate.txt").write_text(gate)
    report = json.loads((trial / "report.json").read_text())
    # Native warnings can precede the built-in checker's final JSON line.
    # External benchmark checkers may emit arbitrary text and are unchanged.
    try:
        topology = json.loads(gate.rstrip().split("\n")[-1])
    except json.JSONDecodeError:
        topology = None
    timings["previewWorker"] = 0.0
    if isinstance(topology, dict) and topology.get("version") == "native-step-solid-count/1":
        if builtin and getattr(args, "step_preview", True):
            preview_start = time.monotonic()
            try:
                raw = command([sys.executable, str(args.check), "--step-preview-only", str(step)], timeout=45)
                meshing = json.loads(raw.rstrip().split("\n")[-1])
                preview = step.with_suffix(".preview.stl")
                if (not isinstance(meshing, dict) or meshing.get("missingFaces") != []
                        or not preview.is_file() or preview.stat().st_size <= 84):
                    raise ValueError("STEP preview worker did not produce a complete mesh")
                topology["previewMeshing"] = {"status": "ready", "evidence": meshing}
            except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
                topology["previewMeshing"] = {"status": "unavailable", "reason": str(exc)}
            finally:
                timings["previewWorker"] = time.monotonic() - preview_start
        report["stepReadbackGate"] = topology
    visual = report.get("visualSelection")
    review = bool(
        visual and (visual["conflicts"] or visual["response"]["result"]["conflicts"])
    )
    publish_start = time.monotonic()
    dest = args.run / ("review" if review else "results") / directory.name
    dest.mkdir(parents=True)
    shutil.copyfile(step, dest / "output.step")
    timings["artifactPublication"] = time.monotonic() - publish_start
    timings["total"] = time.monotonic() - start
    report["runnerTimingsSeconds"] = {k: round(v, 6) for k, v in timings.items()}
    return {
        "task": "editing",
        "validity": "PASS",
        "diagnostics": report,
        "reviewRequired": review,
    }
