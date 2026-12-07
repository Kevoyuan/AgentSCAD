"""Generate reviewable claim spans in baseline Git coordinates."""

import concurrent.futures
import json

from run import BASE, OUT, chat, git

paths = git("ls-tree", "-r", "--name-only", BASE).decode().splitlines()


def classify(path):
    lines = git("show", BASE + ":" + path).decode().splitlines()
    result = []
    for start in range(0, len(lines), 90):
        chunk = lines[start : start + 90]
        prompt = """Classify every claim in this excerpt. Return JSON array of [first line,last line,class] covering all supplied lines without gaps. Split mixed claims on the same line into overlapping records if needed. Classes R restates code/types, E mechanically enforceable, J judgment, D descriptive human documentation/history/examples or formatting. No deletion decisions. Use absolute line numbers below."""
        msg = (
            prompt
            + "\n"
            + path
            + "\n"
            + "\n".join(f"{i}: {s}" for i, s in enumerate(chunk, start + 1))
        )
        for attempt in range(3):
            try:
                raw = chat([{"role": "user", "content": msg}], "deepseek-flash")
                rows = json.loads(
                    raw.strip().removeprefix("```json").removesuffix("```").strip()
                )
                covered = set()
                for a, b, c in rows:
                    assert start < a <= b <= start + len(chunk) and c in (
                        "R",
                        "E",
                        "J",
                        "D",
                    )
                    covered.update(range(a, b + 1))
                assert len(covered) == len(chunk)
                break
            except (ValueError, TypeError, AssertionError):
                rows = []
        result.extend(rows)
    dest = OUT / (path.replace("/", "__") + ".json")
    dest.write_text(json.dumps(result))


with concurrent.futures.ThreadPoolExecutor(8) as pool:
    list(pool.map(classify, [p for p in paths if p.endswith((".md", ".mdc"))]))
