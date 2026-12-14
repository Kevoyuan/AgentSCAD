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
from pathlib import Path

import yaml
from measure import constraints, measure

CLI = ["bun", "src/cli/agentscad.ts"]
MODEL = ["bun", "bench/cadgenbench/model.ts"]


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


def evaluate(folder, source, image, target):
    folder.mkdir()
    (folder / "model.scad").write_text(source)
    try:
        if re.search(
            r"\b(include|use|import\w*|surface)\b", re.sub(r"//[^\n]*", "", source)
        ):
            raise ValueError("External references rejected")
        run(
            CLI
            + [
                "export",
                "model.scad",
                "--workspace",
                str(folder),
                "--format",
                "stl,step",
                "--out",
                "artifacts",
                "--name",
                "output",
                "--timeout",
                "60000",
                "--json",
            ]
        )
        report = measure(folder / "artifacts/output.stl", image, target, folder)
    except (ValueError, subprocess.TimeoutExpired) as exc:
        report = {"failure": str(exc)}
    save(folder / "report.json", report)
    return report


def rank(report):
    return (
        int("failure" in report),
        len(report.get("errors", [])),
        -sum(report.get("edgeSupport", [])),
    )


def editing_sample(args, directory, request):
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
    try:
        run(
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
        raise ValueError(f"STEP edit timed out after {exc.timeout}s during {stage}") from exc
    step = trial / "output.step"
    gate = run([sys.executable, str(args.check), str(step)], timeout=300)
    (trial / "gate.txt").write_text(gate)
    report = json.loads((trial / "report.json").read_text())
    visual = report.get("visualSelection")
    review = bool(
        visual and (visual["conflicts"] or visual["response"]["result"]["conflicts"])
    )
    dest = args.run / ("review" if review else "results") / directory.name
    dest.mkdir(parents=True)
    shutil.copyfile(step, dest / "output.step")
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
