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


# Shared transport/transaction. Tests and other callers may inject this module's run.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from step_pipeline import DrawingPreflightError, editing_sample as _edit_one, run, save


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
    return _edit_one(args, directory, request, kernel_dir=Path(__file__).resolve().parent, command=run)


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
