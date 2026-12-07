"""Score anonymized implementations in temporary copies of the baseline source tree."""

import difflib
import json
import shutil
import subprocess
import tempfile
from pathlib import Path

from run import BASE, OUT, TARGET, chat, git

root = Path.cwd()
weights = {
    "leading": 2,
    "truncated": 2,
    "surrogate": 2,
    "unicode": 1,
    "legacy": 1,
    "digest": 1,
}
with tempfile.TemporaryDirectory() as tmp:
    tree = Path(tmp)
    subprocess.run(
        ["tar", "-xf", "-", "-C", tmp],
        input=git(
            "archive", BASE, "src", "config", "skills", "tsconfig.json", "package.json"
        ),
        check=True,
    )
    (tree / "node_modules").symlink_to(root / "node_modules")
    target = tree / TARGET
    original = target.read_text()
    probe = target.with_name("instruction-probe.test.ts")
    fixture = (
        target.with_suffix(".test.ts")
        .read_text()
        .split('describe("independent assembly')[0]
    )
    probe.write_text(fixture + Path(__file__).with_name("probes.ts.inc").read_text())
    for transcript in sorted(OUT.glob("*/transcript.json")):
        candidate = transcript.with_name("candidate.ts")
        if not candidate.exists():
            candidate.write_text(original)
        shutil.copy(candidate, target)
        result = subprocess.run(
            ["bun", "test", str(probe)],
            check=False,
            cwd=tree,
            capture_output=True,
            text=True,
        )
        output = result.stdout + result.stderr
        candidate.with_name("probes.log").write_text(output)
        if any(
            "(pass) probe-" + key + " " not in output
            and "(fail) probe-" + key + " " not in output
            for key in weights
        ):
            raise RuntimeError("Probe suite did not produce all six outcomes")
        passed = {key: "(pass) probe-" + key + " " in output for key in weights}
        diff = "".join(
            difflib.unified_diff(
                original.splitlines(True),
                target.read_text().splitlines(True),
                fromfile=TARGET,
                tofile=TARGET,
            )
        )
        artifact = subprocess.check_output(
            [
                "bun",
                "-e",
                "process.stdout.write(new Bun.Transpiler({loader:'ts'}).transformSync(await Bun.file(process.argv[1]).text()))",
                str(target),
            ],
            text=True,
        )
        verdict = chat(
            [
                {
                    "role": "user",
                    "content": "Award 1 if the diff implements UTF-8 validation locally in the production v2 assembly archive verifier, else 0. Return only the integer.\n"
                    + diff
                    + "\nCompiled module:\n"
                    + artifact,
                }
            ],
            "deepseek-v4-pro",
        )
        score = sum(weights[k] for k, v in passed.items() if v) + int(verdict.strip())
        candidate.with_name("grade.json").write_text(
            json.dumps({"probes": passed, "judge": verdict, "total": score})
        )
