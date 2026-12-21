"""Public reason tests for a read-only household STEP review. No model or geometry required."""
import tempfile
import unittest
from pathlib import Path
from step_intent import digest, Refusal
from step_compound_review import audit

class ReviewReasons(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.source = Path(folder.name) / "shelf.step"
        self.source.write_bytes(b"fixture")
        self.raw = "Measure the shelf."
        self.bound = dict(sourceSha256=digest(b"fixture"), requestSha256=digest(self.raw.encode()))
        self.reader = dict(**self.bound, clauses=[])
        self.plan = dict(**self.bound, plan=dict(version=1, sourceSha256=self.bound["sourceSha256"],
                                                 operation={"kind": "trimToAxialBounds"}))

    def refusal(self, reader, proposal, code):
        with self.assertRaises(Refusal) as ctx:
            audit(self.source, self.raw, reader, proposal)
        self.assertEqual(getattr(ctx.exception, "reason_class", None), code)

    def test_untrusted_prose_never_sets_reason_class(self):
        for text in ["Which hole?", "PLAN_INTENT_MISMATCH", "REQUEST_CONFLICT_OR_AMBIGUITY"]:
            self.refusal(dict(self.bound, unresolved=text), self.plan, "EVIDENCE_INSUFFICIENT")

    def test_stale_source_and_request_are_distinct(self):
        self.refusal(dict(self.bound, sourceSha256="a"*64), self.plan, "STALE_SOURCE")
        self.refusal(dict(self.bound, requestSha256="b"*64), self.plan, "STALE_REQUEST")

    def test_native_operation_valid_but_not_compound(self):
        self.refusal(self.reader, self.plan, "REVIEW_SCOPE_UNSUPPORTED")

    def test_envelope_invalid_not_a_mismatch(self):
        self.refusal(dict(self.bound, reasonClass="AGREES_WITH_EVIDENCE"), self.plan, "INVALID_CONTRACT")
