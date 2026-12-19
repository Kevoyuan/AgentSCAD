import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace
import run


class WarmDispatchContract(unittest.TestCase):
    def test_injected_builtin_workers_do_not_bypass_gate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); source=root/"input";source.mkdir()
            (source/"part.step").write_bytes(b"fixture")
            calls=[]
            def dispatch(cmd,timeout):
                calls.append((cmd,timeout))
                if cmd[1].endswith("edit.py"):
                    trial=Path(cmd[4]);(trial/"output.step").write_bytes(b"candidate")
                    (trial/"report.json").write_text("{}")
                    return ""
                raise ValueError("STEP_INVALID_BREP")
            args=SimpleNamespace(run=root/"run",check=Path(run.__file__).with_name("workspace.py"),
                                 no_edit_vision=True,step_preview=False,native_runner=dispatch)
            with patch("run.run", side_effect=AssertionError("unexpected cold call")):
                with self.assertRaisesRegex(ValueError,"STEP_INVALID_BREP"):
                    run.editing_sample(args,source,"Edit fixture")
            self.assertEqual(len(calls),2)
            self.assertEqual(calls[0][1],300)
            self.assertIn("--step-without-preview",calls[1][0])
            self.assertFalse((args.run/"results").exists())

    def test_warm_worker_protocol_is_opt_in(self):
        from warm_workspace import eligible
        self.assertTrue(eligible({"editing": True, "vision": False}))
        for invalid in ({"editing": False}, {"editing": True,"vision": True},
                        {"editing": True,"inspect": True}, {"editing": True,"host": {}}):
            self.assertFalse(eligible(invalid))


    def test_native_checker_timeout_retires_worker_and_rechecks_in_new_process(self):
        import subprocess
        import sys
        from build123d import Box, export_step
        from warm_workspace import NativeRunner
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "original.step"
            export_step(Box(10,12,4),source)
            cmd=[sys.executable,str(Path(run.__file__).with_name("workspace.py")),
                 "--step-without-preview",str(source)]
            runner=NativeRunner()
            try:
                original=runner.workers["check"][0].pid
                with self.assertRaises(subprocess.TimeoutExpired):
                    runner(cmd, timeout=0)
                self.assertNotIn("check",runner.workers)
                gate=json.loads(runner(cmd,timeout=10))
                self.assertEqual(gate["solidCount"],1)
                self.assertNotEqual(runner.workers["check"][0].pid,original)
            finally:
                runner.close()
