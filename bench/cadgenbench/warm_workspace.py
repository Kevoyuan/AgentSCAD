"""Optional local STEP executor: one serial editor and an independent checker.

The workspace runner still owns staging, verification, publication and errors.
Only the two fixed offline subprocess commands may reuse an interpreter.
"""
import json
import multiprocessing as mp
import os
from pathlib import Path
import subprocess
import sys

MAX_JOBS = 32
STARTUP_SECONDS = 20


def eligible(config):
    return (config.get("editing") is True and config.get("vision") is not True
            and not config.get("inspect") and config.get("host") is None
            and config.get("retainReviewCandidate") is not True)


def _worker(conn, role):
    # Only the coordinator writes protocol frames to stdout. Native OCCT logging
    # (including from C++) goes to stderr, not into the response stream.
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    try:
        if role == "edit":
            from edit import edit_with_failure_record
        else:
            from workspace import check_step
            from build123d import import_step  # prewarm the checker's dependencies
            from OCP.BRepCheck import BRepCheck_Shell
        conn.send({"ready": True, "pid": os.getpid()})
        while True:
            job = conn.recv()
            if job is None:
                break
            try:
                if role == "edit":
                    source, text, dest = job
                    edit_with_failure_record(Path(source), text, Path(dest))
                    value = ""
                else:
                    value = json.dumps(check_step(Path(job[0]), expected_solid_count=1, preview=False))
                conn.send({"ok": True, "value": value})
            except Exception as exc:
                reuse = (role == "edit" and (Path(job[2]) / "ambiguous.json").is_file()
                         and not (Path(job[2]) / "output.step").exists())
                conn.send({"ok": False, "error": f"{type(exc).__name__}: {exc}"[-800:], "reuse": reuse})
                if not reuse:
                    break
    except (EOFError, BrokenPipeError):
        pass
    finally:
        conn.close()


class NativeRunner:
    def __init__(self):
        self.workers = {}
        self.ctx = mp.get_context("spawn")
        self.start("edit")
        try:
            self.start("check")
        except BaseException:
            self.close()
            raise

    def stop(self, role):
        pair = self.workers.pop(role, None)
        if pair:
            proc, conn = pair
            conn.close()
            if proc.is_alive():
                proc.terminate()
            proc.join(2)
            if proc.is_alive():
                proc.kill()
                proc.join(2)
            proc.close()

    def close(self):
        for role in list(self.workers):
            self.stop(role)

    def start(self, role):
        parent, child = self.ctx.Pipe()
        proc = self.ctx.Process(target=_worker, args=(child, role), daemon=True)
        proc.start()
        child.close()
        self.workers[role] = (proc, parent)
        try:
            if not parent.poll(STARTUP_SECONDS):
                raise TimeoutError("CAD worker startup timed out")
            ready = parent.recv()
            if not ready.get("ready"):
                raise RuntimeError("CAD worker failed to initialize")
            return ready
        except BaseException:
            self.stop(role)
            raise

    def __call__(self, cmd, timeout=300):
        script = Path(cmd[1]).resolve()
        here = Path(__file__).resolve().parent
        if script == here / "edit.py" and len(cmd) == 5:
            role, args = "edit", cmd[2:]
        elif script == here / "workspace.py" and len(cmd) == 4 and cmd[2] == "--step-without-preview":
            role, args = "check", cmd[3:]
        else:
            raise ValueError("Warm runner accepts only fixed offline edit and structural check commands")
        if role not in self.workers:
            self.start(role)
        proc, conn = self.workers[role]
        try:
            conn.send(args)
            if not conn.poll(timeout):
                raise subprocess.TimeoutExpired(cmd, timeout)
            response = conn.recv()
        except (EOFError, OSError, subprocess.TimeoutExpired) as exc:
            self.stop(role)
            if isinstance(exc, subprocess.TimeoutExpired):
                raise
            raise ValueError("CAD worker exited without validation evidence") from exc
        if not response.get("ok"):
            if not response.get("reuse"):
                self.stop(role)
            raise ValueError(response.get("error", "CAD worker failed"))
        return response["value"]


def _reply(obj):
    print(json.dumps(obj), flush=True)


def main():
    from workspace import workspace
    runner = NativeRunner()
    try:
        _reply({"ready": True, "version": 1})
        for i, line in enumerate(sys.stdin):
            ident = None
            try:
                request = json.loads(line)
                ident = request["id"]
                root = Path(request["root"])
                if not eligible(json.loads((root / "settings.json").read_text())):
                    raise ValueError("Warm workspace supports only offline STEP edits")
                workspace(root, native_runner=runner)
                _reply({"id": ident, "ok": True})
            except Exception as exc:
                _reply({"id": ident, "ok": False, "error": f"{type(exc).__name__}: {exc}"[-800:]})
            if i + 1 >= MAX_JOBS:
                break
    finally:
        runner.close()


if __name__ == "__main__":
    main()
