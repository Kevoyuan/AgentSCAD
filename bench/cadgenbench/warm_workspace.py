"""Optional local STEP executor with isolated inspection, editor and checker.

The workspace runner still owns staging, verification, publication and errors.
Only fixed offline requests reuse imported interpreters, never shapes/results.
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
            and config.get("host") is None and config.get("retainReviewCandidate") is not True
            and not (config.get("inspect") and
                     (config.get("materialSelfCheck") or config.get("circularTransitions"))))


def _worker(conn, role):
    # Only the coordinator writes protocol frames to stdout. Native OCCT logging
    # (including from C++) goes to stderr, not into the response stream.
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    try:
        if role == "edit":
            from edit import edit_with_failure_record
        elif role == "inspect":
            from workspace import workspace
            from build123d import import_step
            from edit import inspect_features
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
                elif role == "inspect":
                    workspace(Path(job[0]))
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
    def __init__(self, start_roles=("edit","check")):
        self.workers = {}
        self.ctx = mp.get_context("spawn")
        try:
            for role in start_roles:
                self.start(role)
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
        return self._dispatch(role,args,timeout,cmd)

    def inspect(self,root,timeout=300):
        config=json.loads((root / "settings.json").read_text())
        if config.get("inspect") is not True or not eligible(config):
            raise ValueError("Warm inspector accepts only regular offline STEP inspection")
        return self._dispatch("inspect",[str(root)],timeout,["inspect",str(root)])

    def _dispatch(self,role,args,timeout,cmd):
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
    # Start only the roles needed by the first request. Inspection-only hosts
    # should never spend two full interpreter imports starting edit/check.
    runner = NativeRunner(start_roles=())
    try:
        _reply({"ready": True, "version": 1})
        for i, line in enumerate(sys.stdin):
            ident = None
            try:
                request = json.loads(line)
                ident = request["id"]
                root = Path(request["root"])
                config=json.loads((root / "settings.json").read_text())
                if not eligible(config):
                    raise ValueError("Warm workspace supports only regular offline STEP requests")
                if config.get("inspect") is True:
                    runner.inspect(root)
                else:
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
