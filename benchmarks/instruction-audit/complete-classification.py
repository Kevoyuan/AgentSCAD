"""Fill missing claim spans and retain checkpoints for interrupted runs."""

import concurrent.futures
import csv
import json
import re
from pathlib import Path

from run import BASE, OUT, chat, git


def classify(item):
    path, lines = item
    cache = OUT / (path.replace("/", "__") + f".{lines[0][0]}.labels")
    if cache.exists():
        return json.loads(cache.read_text())
    labels = {}
    for attempt in range(3):
        pending = [(i, s) for i, s in lines if i not in labels]
        if not pending:
            break
        prompt = (
            "Classify each supplied line as R implementation restatement, E mechanically enforceable, J judgment, D human documentation, measured history, examples or layout. "
            "Output one line per entry, formatted exactly like '123 R'.\n"
            + path
            + "\n"
            + "\n".join(f"{i} {s}" for i, s in pending)
        )
        try:
            raw = chat([{"role": "user", "content": prompt}], "deepseek-flash")
            valid = {i for i, _ in pending}
            labels.update(
                {
                    int(i): c
                    for i, c in re.findall(r"(?m)^\s*(\d+)[\s:.-]+([REJD])\b", raw)
                    if int(i) in valid
                }
            )
        except (OSError, ValueError):
            continue
    rows = [(path, i, i, labels.get(i, "UNRESOLVED")) for i, _ in lines]
    if len(labels) == len(lines):
        cache.write_text(json.dumps(rows))
    return rows


rows = []
requests = []
for path in git("ls-tree", "-r", "--name-only", BASE).decode().splitlines():
    if not path.endswith((".md", ".mdc")):
        continue
    f = OUT / (path.replace("/", "__") + ".json")
    spans = json.loads(f.read_text()) if f.exists() else []
    rows.extend((path, a, b, c) for a, b, c in spans)
    covered = {i for a, b, c in spans for i in range(a, b + 1)}
    missing = []
    for i, line in enumerate(git("show", BASE + ":" + path).decode().splitlines(), 1):
        if i not in covered:
            if line.strip():
                missing.append((i, line))
            else:
                rows.append((path, i, i, "D"))
    requests.extend((path, missing[i : i + 40]) for i in range(0, len(missing), 40))
with concurrent.futures.ThreadPoolExecutor(8) as pool:
    for group in pool.map(classify, requests):
        rows.extend(group)
with Path(__file__).with_name("claim-spans.tsv").open("w") as out:
    w = csv.writer(out, delimiter="\t", lineterminator="\n")
    w.writerow(["baseline_path", "first_line", "last_line", "classification"])
    w.writerows(sorted(rows))
