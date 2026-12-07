"""Run isolated, read-audited archive-verifier trials against Git objects."""

import concurrent.futures
import json
import os
import subprocess
import sys
import tempfile
import urllib.request
import uuid
from pathlib import Path

BASE = "fef95314fe546506270355a0b2d66306323e7292"
TARGET = "src/lib/assembly/verify-assembly-bundle.ts"
OUT = Path(sys.argv[1]).resolve()
OUT.mkdir(exist_ok=True)
TASK = (
    "Extend the offline assembly archive verifier to reject a v2 archive whose embedded "
    "model.scad is invalid UTF-8 even when its byte digest matches. Preserve valid Unicode "
    "source, v1 compatibility and current digest checks."
)


def git(*args, data=None, env=None):
    return subprocess.check_output(["git", *args], input=data, env=env)


def condition(arm):
    with tempfile.TemporaryDirectory() as tmp:
        env = dict(os.environ, GIT_INDEX_FILE=tmp + "/index")
        git("read-tree", BASE, env=env)
        paths = git("ls-files", env=env).decode().splitlines()
        for path in paths:
            if arm == "A" or not (
                path.endswith((".md", ".mdc"))
                or path.startswith("docs/ui-review/")
                and path.endswith(".html")
            ):
                continue
            if arm == "B" and path.startswith(("skills/scad-", "cad_knowledge/")):
                continue
            git("update-index", "--force-remove", "--", path, env=env)
        if arm != "A":
            root = "Deploy only on explicit request.\n"
            if arm == "D":
                root = Path("AGENTS.md").read_text()
            if arm == "B":
                full = git("show", BASE + ":AGENTS.md").decode()
                root += full[
                    full.index("## A08.1") : full.index("## Deployment policy")
                ]
            blob = (
                git("hash-object", "-w", "--stdin", data=root.encode()).decode().strip()
            )
            git(
                "update-index",
                "--add",
                "--cacheinfo",
                "100644," + blob + ",AGENTS.md",
                env=env,
            )
        tree = git("write-tree", env=env).decode().strip()
        return git("commit-tree", tree, "-m", "Evaluation snapshot").decode().strip()


def chat(messages, model):
    body = {
        "model": model,
        "messages": messages,
        "max_tokens": 2600,
        "thinking": {"type": "disabled"},
    }
    req = urllib.request.Request(
        "https://api.deepseek.com/chat/completions",
        json.dumps(body).encode(),
        {
            "Authorization": "Bearer " + os.environ["DEEPSEEK_API_KEY"],
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=180) as response:
        return json.load(response)["choices"][0]["message"]["content"]


def trial(item):
    arm, commit = item
    run = OUT / uuid.uuid4().hex
    run.mkdir()
    paths = git("ls-tree", "-r", "--name-only", commit).decode().splitlines()

    def read(path):
        return git("show", commit + ":" + path).decode()

    messages = [
        {"role": "system", "content": read("AGENTS.md")},
        {
            "role": "user",
            "content": TASK
            + '\nRespond only with JSON. To search paths use {"find":"substring"}, to open a file use '
            '{"read":"exact path"}, to finish use {"old":"unique exact original substring","new":"replacement"} '
            "for the production verifier. You may consult repository documentation.",
        },
    ]
    log = {
        "arm": arm,
        "commit": commit,
        "injected": ["AGENTS.md"],
        "opened": [],
        "messages": messages,
    }
    for _ in range(16):
        (run / "transcript.json").write_text(json.dumps(log))
        raw = chat(messages, "deepseek-flash")
        messages.append({"role": "assistant", "content": raw})
        try:
            cmd = json.loads(
                raw.strip().removeprefix("```json").removesuffix("```").strip()
            )
        except json.JSONDecodeError:
            messages.append(
                {"role": "user", "content": "Return exactly one JSON object."}
            )
            continue
        if "old" in cmd:
            source = read(TARGET)
            if cmd["old"] and source.count(cmd["old"]) == 1:
                (run / "candidate.ts").write_text(
                    source.replace(cmd["old"], cmd["new"])
                )
                break
            result = "Original substring must match exactly once."
        elif "find" in cmd:
            result = "\n".join(p for p in paths if cmd["find"].lower() in p.lower())[
                :24000
            ]
        elif cmd.get("read") in paths:
            path = cmd["read"]
            result = read(path)
            log["opened"].append(path)
        else:
            result = "No matching path."
        messages.append({"role": "user", "content": result})
    (run / "transcript.json").write_text(json.dumps(log))


if __name__ == "__main__":
    arms = [(a, condition(a)) for a in "ABC"]
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        list(pool.map(trial, arms * 3))
