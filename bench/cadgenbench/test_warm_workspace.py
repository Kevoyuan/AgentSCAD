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
        self.assertTrue(eligible({"editing": True,"inspect": True,"vision": False}))
        for invalid in ({"editing": False}, {"editing": True,"vision": True},
                        {"editing": True,"inspect": True,"materialSelfCheck":True},
                        {"editing": True,"inspect": True,"circularTransitions":True},
                        {"editing": True,"inspect": True,"host":{}},
                        {"editing": True,"host": {}}):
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


    def test_inspection_isolated_and_fresh_without_edit_or_checker_startup(self):
        from build123d import Box, export_step
        from warm_workspace import NativeRunner
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            def make(name,x):
                d=root/name;d.mkdir();(d/"input").mkdir()
                export_step(Box(x,12,4),d/"input"/"source.step")
                (d/"settings.json").write_text(json.dumps({"editing":True,"inspect":True,"vision":False}))
                return d
            a,b=make("first",10),make("second",22)
            runner=NativeRunner(start_roles=())
            try:
                self.assertEqual(runner.workers,{})
                runner.inspect(a)
                pid=runner.workers["inspect"][0].pid
                original=json.loads((a/"summary.json").read_text())
                runner.inspect(b)
                self.assertEqual(set(runner.workers),{"inspect"})
                self.assertEqual(pid,runner.workers["inspect"][0].pid)
                changed=json.loads((b/"summary.json").read_text())
                self.assertEqual(original["sizeMm"],[10,12,4])
                self.assertEqual(changed["sizeMm"],[22,12,4])
                self.assertNotEqual(original["sourceSha256"],changed["sourceSha256"])
                # Same staging path now different source bytes; never cache the previous result.
                export_step(Box(33,12,4),a/"input"/"source.step")
                runner.inspect(a)
                newest=json.loads((a/"summary.json").read_text())
                self.assertEqual(newest["sizeMm"],[33,12,4])
                self.assertNotEqual(newest["sourceSha256"],original["sourceSha256"])
            finally:
                runner.close()

    def test_compound_review_reuses_only_inspector_and_rebinds_exact_source(self):
        import hashlib
        from build123d import Box, Cylinder, Pos, export_step
        from warm_workspace import NativeRunner
        sha=lambda b:hashlib.sha256(b).hexdigest()
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);(root/"input").mkdir();source=root/"input/source.step"
            # Household peg-rail: change both outer dowel holes, preserve the center.
            board=Box(40,18,6)
            for x in (-10,0,10): board=board-(Pos(x,0,0)*Cylinder(2,8))
            export_step(board,source); original=source.read_bytes()
            parts=["Resize the Z peg hole at X=-10 mm to 5 mm.",
                   " Keep the Z hole at X=0 mm unchanged.",
                   " Resize the Z peg hole at X=10 mm to 6 mm."]
            raw="".join(parts);bound=dict(sourceSha256=sha(original),requestSha256=sha(raw.encode()))
            clauses=[dict(text=s,kind=k,axis="Z",direction=None,roles=r) for s,k,r in
                zip(parts,["resize","keepBore","resize"],[["X","toDiameter"],["X"],["X","toDiameter"]])]
            plan=dict(version=1,sourceSha256=bound["sourceSha256"],operation=dict(kind="composeStepEdits",actions=[
                dict(family="bore",selector=dict(axis="Z",coordinateMm=dict(X=x)),expectedCount=1,
                     mutation=dict(kind="resize",targetDiameterMm=d)) for x,d in [(-10,5),(10,6)]]))
            packet=dict(request=raw,reader={**bound,"clauses":clauses},proposal={**bound,"plan":plan})
            (root/"settings.json").write_text(json.dumps(dict(editing=True,inspect=True,compoundReview=packet)))
            runner=NativeRunner(start_roles=())
            try:
                def inspect():
                    runner.inspect(root); return json.loads((root/"summary.json").read_text())
                r=inspect();self.assertEqual(r["typedPlanAgreement"],"MATCH");self.assertFalse(r["accepted"])
                self.assertEqual(r["geometryVerification"],"NOT_RUN")
                self.assertEqual(r["reasonClass"],"AGREES_WITH_EVIDENCE")
                # Same unedited board. Explicit preservation can be contradictory,
                # ambiguous among measured targets, or merely unrepresentable.
                def check_guard(text,roles,expected_reason):
                    guard=clauses[1];old_text,old_roles=guard["text"],guard["roles"]
                    guard.update(text=text,roles=roles);changed_raw="".join(c["text"] for c in clauses)
                    packet["request"]=changed_raw
                    for role in ("reader","proposal"):packet[role]["requestSha256"]=sha(changed_raw.encode())
                    config=root/"settings.json";original_config=config.read_bytes()
                    try:
                        config.write_text(json.dumps(dict(editing=True,inspect=True,compoundReview=packet)))
                        decision=inspect()
                        self.assertEqual(decision["typedPlanAgreement"],"NOT_ESTABLISHED")
                        self.assertEqual(decision["reasonClass"],expected_reason)
                        self.assertFalse(decision["accepted"])
                    finally:
                        guard.update(text=old_text,roles=old_roles);packet["request"]=raw
                        for role in ("reader","proposal"):packet[role]["requestSha256"]=bound["requestSha256"]
                        config.write_bytes(original_config)
                check_guard(" Keep the Z hole at X=-10 mm unchanged.",["X"],"BOUND_OBLIGATIONS_CONFLICT")
                check_guard(" Keep the 4 mm Z hole unchanged.",["fromDiameter"],"BOUND_TARGET_AMBIGUOUS")
                check_guard(" Keep the spare Z hole unchanged.",[],"EVIDENCE_UNREPRESENTABLE")
                pid=runner.workers["inspect"][0].pid
                export_step(Box(33,14,3),source)
                self.assertEqual(inspect()["typedPlanAgreement"],"NOT_ESTABLISHED")
                source.write_bytes(original);self.assertEqual(inspect()["typedPlanAgreement"],"MATCH")
                self.assertEqual(set(runner.workers),{"inspect"})
                self.assertEqual(runner.workers["inspect"][0].pid,pid)
                self.assertEqual(sorted(x.name for x in root.iterdir()),["input","settings.json","summary.json"])
            finally:
                runner.close()

    def test_bad_inspection_retires_only_inspector_and_next_read_is_fresh(self):
        from build123d import Box, export_step
        from warm_workspace import NativeRunner
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); (root/"input").mkdir()
            source=root/"input"/"source.step"
            (root/"settings.json").write_text(json.dumps({"editing": True,"inspect": True,"vision": False}))
            export_step(Box(10,12,4),source)
            runner=NativeRunner(start_roles=())
            try:
                runner.inspect(root)
                old=runner.workers["inspect"][0].pid
                (root/"summary.json").unlink()
                source.write_text("invalid STEP")
                # An invalid file can produce a truthful source-status report
                # (rather than an exception), matching the cold inspector.
                runner.inspect(root)
                invalid=json.loads((root/"summary.json").read_text())
                self.assertFalse(invalid["sourceStatus"]["eligibleForSingleSolidEdit"])
                self.assertEqual(old,runner.workers["inspect"][0].pid)
                (root/"summary.json").unlink()
                source.unlink()
                with self.assertRaises(ValueError):
                    runner.inspect(root)
                self.assertNotIn("inspect",runner.workers)
                self.assertFalse((root/"summary.json").exists())
                export_step(Box(20,12,4),source)
                runner.inspect(root)
                self.assertNotEqual(old,runner.workers["inspect"][0].pid)
                self.assertEqual(json.loads((root/"summary.json").read_text())["sizeMm"],[20,12,4])
            finally:
                runner.close()
