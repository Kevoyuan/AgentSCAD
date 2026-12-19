"""Local generation and editing pilot. Run from repository root with the CADGenBench environment."""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import yaml

CLI = ["bun", "src/cli/agentscad.ts"]
MODEL = ["bun", "bench/cadgenbench/model.ts"]
DRAWING_TOPOLOGY_VERSION = "drawing-step-shells/4"


def constraints(*args, **kwargs):
    # Drawing-only dependencies must not load in the STEP orchestration process.
    from measure import constraints as compute_constraints
    return compute_constraints(*args, **kwargs)


def measure(*args, **kwargs):
    from measure import measure as measure_drawing
    return measure_drawing(*args, **kwargs)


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


def cached(path, cmd):
    if not path.exists():
        if log := os.getenv("AGENTSCAD_IMPORT_CALL_LOG"):
            with Path(log).open("a") as stream:
                stream.write("1")
        save(path, json.loads(run(cmd)))
    return json.loads(path.read_text())["result"]


def _drawing_step_details(response):
    """Use the writer's shell inventory; consistent export can be a surface."""
    try:
        envelope = json.loads(response)
    except (TypeError, json.JSONDecodeError) as exc:
        raise ValueError("STEP_TOPOLOGY_UNKNOWN: invalid export response") from exc
    payload = envelope.get("result") if isinstance(envelope, dict) else None
    formats = payload.get("formats") if isinstance(payload, dict) else None
    if not isinstance(formats, list):
        raise ValueError("STEP_TOPOLOGY_UNKNOWN: missing export formats")
    steps = [row for row in formats if isinstance(row, dict) and row.get("format") == "step"]
    details = steps[0].get("details") if len(steps) == 1 else None
    keys = ("closedShells", "openShells")
    if not isinstance(details, dict) or any(
        type(details.get(key)) is not int or details[key] < 0 for key in keys
    ):
        raise ValueError("STEP_TOPOLOGY_UNKNOWN: missing export shell counts")
    return details


def drawing_step_topology(response):
    details = _drawing_step_details(response)
    return {key: details[key] for key in ("closedShells", "openShells")}


def _single_material_with_voids(details):
    """Native writer/readback proved shell ownership, not just shell count."""
    count = details.get("voidCount")
    solids = details.get("solidCount")
    readback = details.get("readBack")
    if (type(count) is int and count > 0 and type(solids) is int and solids == 1
        and details["closedShells"] == count + 1 and details["openShells"] == 0
        and details.get("representation") == "advanced_brep"
        and isinstance(readback, dict) and readback.get("consistent") is True):
        return count
    return 0


def evaluate(folder, source, image, target):
    folder.mkdir()
    (folder / "model.scad").write_text(source)
    topology = None
    preflight = None
    try:
        if re.search(
            r"\b(include|use|import\w*|surface)\b", re.sub(r"//[^\n]*", "", source)
        ):
            raise ValueError("External references rejected")
        exported = run(
            CLI
            + [
                "export",
                "model.scad",
                "--workspace",
                str(folder),
                "--format",
                "stl,step",
                "--step-closed-solids",
                str(target.get("expectedSolidCount", "any")),
                "--out",
                "artifacts",
                "--name",
                "output",
                "--timeout",
                "60000",
                "--json",
            ]
        )
        details = _drawing_step_details(exported)
        preflight = details.get("stepPreflight")
        topology = {key: details[key] for key in ("closedShells", "openShells")}
        if not topology["closedShells"] or topology["openShells"]:
            code = "STEP_NO_SOLID" if not topology["closedShells"] else "STEP_OPEN_SHELL"
            raise ValueError(
                f"{code}: {topology['closedShells']} closed and {topology['openShells']} open "
                "shells. Resolve open boundaries or non-manifold joins in the source; "
                "do not discard entire shells."
            )
        cavity_count = _single_material_with_voids(details)
        report = measure(
            folder / "artifacts/output.stl", image, target, folder,
            expected_boundary_count=(cavity_count + 1 if cavity_count else 1),
        )
        if cavity_count:
            report["stepMaterial"] = {"solidCount": 1, "voidCount": cavity_count}
    except DrawingPreflightError as exc:
        preflight = exc.evidence
        topology = {key: preflight[key] for key in ("closedShells", "openShells")}
        report = {"failure": str(exc)}
    except (ValueError, subprocess.TimeoutExpired) as exc:
        report = {"failure": str(exc)}
    if preflight is not None:
        report["stepPreflight"] = preflight
    report["stepTopologyVersion"] = DRAWING_TOPOLOGY_VERSION
    if topology is not None:
        report["stepTopology"] = topology
    save(folder / "report.json", report)
    return report


def rank(report):
    return (
        int("failure" in report),
        len(report.get("errors", [])),
        -sum(report.get("edgeSupport", [])),
    )


def editing_sample(args, directory, request):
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
    native_runner = getattr(args, "native_runner", None) or run
    try:
        native_runner(
            [
                sys.executable,
                str(Path(__file__).with_name("edit.py")),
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
    builtin = Path(args.check).resolve() == Path(__file__).with_name("workspace.py").resolve()
    if builtin:
        check.append("--step-without-preview")
    check_start = time.monotonic()
    gate = (native_runner if builtin else run)([*check, str(step)], timeout=300)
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
                raw = run([sys.executable, str(args.check), "--step-preview-only", str(step)], timeout=45)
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


def sample(args, directory):
    manifest = yaml.safe_load((directory / "description.yaml").read_text())
    if not isinstance(manifest, dict):
        raise TypeError("Invalid manifest")
    task = manifest.get("task_type", manifest.get("task"))
    if not task:
        task = (
            "editing"
            if any(p.suffix.lower() in (".step", ".stp") for p in directory.iterdir())
            else "generation"
        )
    if task not in ("generation", "editing"):
        raise ValueError("Unknown task type")
    if args.task not in (task, "all"):
        return "SKIP " + task
    if task == "editing":
        return editing_sample(args, directory, manifest.get("description"))
    images = [
        p
        for p in directory.iterdir()
        if p.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp")
    ]
    if len(images) != 1:
        raise ValueError("Expected one drawing image")
    image = images[0]
    digest = hashlib.sha256(image.read_bytes()).hexdigest()
    root = args.out / "work" / directory.name / digest
    root.mkdir(parents=True, exist_ok=True)
    config = {"vision": args.vision, "repair": args.repair}
    if (root / "config.json").exists() and json.loads(
        (root / "config.json").read_text()
    ) != config:
        raise ValueError("Select another output directory for changed models")
    save(root / "config.json", config)
    draft = cached(
        root / "draft.json",
        CLI
        + [
            "drawing",
            "interpret",
            image.name,
            "--workspace",
            str(directory),
            "--model",
            args.vision,
            *(["--hint", args.hint] if getattr(args, "hint", "") else []),
            "--draft",
            "--json",
        ],
    )
    if draft["sha256"] != digest:
        raise ValueError("Draft belongs to another drawing")
    observations = cached(
        root / "constraints.json", MODEL + ["measure", args.vision, str(image)]
    )
    target = constraints(draft["spec"], observations)
    save(root / "target.json", target)
    trial = Path(tempfile.mkdtemp(dir=root))
    first = trial / "initial"
    candidates = [(evaluate(first, draft["scad"], image, target), first)]
    report = candidates[0][0]
    if not args.no_repair and (
        report.get("failure")
        or report.get("errors")
        or any(x < 0.5 for x in report.get("edgeSupport", []))
    ):
        feedback = hashlib.sha256(
            (first / "report.json").read_bytes()
            + (first / "model.scad").read_bytes()
            + (root / "target.json").read_bytes()
        ).hexdigest()
        try:
            fixed = cached(
                root / f"repair-{feedback}.json",
                MODEL
                + [
                    "repair",
                    args.repair,
                    str(image),
                    str(first / "model.scad"),
                    str(root / "target.json"),
                    str(first / "report.json"),
                ],
            )
            second = trial / "repair"
            candidates.append((evaluate(second, fixed, image, target), second))
        except (ValueError, subprocess.TimeoutExpired) as exc:
            (trial / "repair-error.txt").write_text(str(exc))
    failures = []
    for report, folder in sorted(candidates, key=lambda pair: rank(pair[0])):
        if "failure" in report:
            failures.append(f"{folder.name}: {report['failure']}")
            continue
        step = folder / "artifacts/output.step"
        try:
            gate = run([sys.executable, str(args.check), str(step)], timeout=300)
        except (ValueError, subprocess.TimeoutExpired) as exc:
            (folder / "gate-error.txt").write_text(str(exc))
            failures.append(f"{folder.name} validity check: {exc}")
            continue
        (folder / "gate.txt").write_text(gate)
        dest = args.run / "results" / directory.name
        dest.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(step, folder / "candidate.step")
        os.replace(folder / "candidate.step", dest / "output.step")
        return {
            "selected": folder.name,
            "diagnostics": report,
            "trial": str(trial),
            "validity": "PASS",
        }
    detail = "; ".join(" ".join(failure.split()) for failure in failures)[:750]
    # Do not blame an earlier preflight if a later candidate reached readback.
    if all(report.get("stepPreflight", {}).get("failure") for report, _ in candidates):
        last = candidates[-1][0]
        raise DrawingPreflightError(last["failure"], last["stepPreflight"])
    raise ValueError(f"No valid candidate in {trial}" + (f": {detail}" if detail else ""))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--check", type=Path, required=True)
    parser.add_argument("--vision", default="provider:env-deepseek:deepseek-flash")
    parser.add_argument("--repair", default="provider:env-deepseek:deepseek-flash")
    parser.add_argument("--no-edit-vision", action="store_true")
    parser.add_argument("--no-repair", action="store_true")
    parser.add_argument(
        "--task", choices=["generation", "editing", "all"], default="generation"
    )
    parser.add_argument("--limit", type=int, default=1)
    args = parser.parse_args()
    args.out = args.out.resolve()
    args.out.mkdir(parents=True, exist_ok=True)
    if not args.check.is_file() or args.limit < 1:
        parser.error("Provide a local sanity checker and a positive sample limit")
    args.run = Path(tempfile.mkdtemp(prefix="run-", dir=args.out))
    print("Output:", args.run, flush=True)
    summary = {}
    for manifest in sorted(args.data.glob("*/description.yaml")):
        directory = manifest.resolve().parent
        try:
            summary[directory.name] = sample(args, directory)
        except (
            ValueError,
            KeyError,
            TypeError,
            OSError,
            subprocess.TimeoutExpired,
            yaml.YAMLError,
        ) as exc:
            summary[directory.name] = {"failure": str(exc)}
            selection = args.run / "work" / directory.name / "selection.json"
            readback = selection.with_name("readback.json")
            if readback.exists():
                summary[directory.name]["readback"] = json.loads(readback.read_text())
                candidate = selection.with_name("candidate.step")
                if candidate.exists() and selection.exists():
                    try:
                        gate = run(
                            [sys.executable, str(args.check), str(candidate)],
                            timeout=300,
                        )
                        selection.with_name("gate-check.txt").write_text(gate)
                        summary[directory.name]["candidateValidity"] = "PASS"
                    except (ValueError, subprocess.TimeoutExpired) as gate_error:
                        summary[directory.name]["candidateError"] = str(gate_error)
            if selection.exists():
                summary[directory.name]["visualSelection"] = json.loads(
                    selection.read_text()
                )
        save(args.run / "summary.json", summary)
        print(directory.name, summary[directory.name], flush=True)
        if sum(isinstance(v, dict) for v in summary.values()) >= args.limit:
            break
    if not any(isinstance(v, dict) for v in summary.values()) or any(
        isinstance(v, dict) and v.get("validity") != "PASS" for v in summary.values()
    ):
        sys.exit(1)


if __name__ == "__main__":
    main()
