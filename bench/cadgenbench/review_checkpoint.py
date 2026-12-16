"""Resumable evidence boundary for a measured but not yet certified edit."""

import hashlib
import json
import math

VERSION = "step-readback-checkpoint/1"


def _digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _dimensions_match(report, tolerance):
    actual, expected = report.get("measured"), report.get("expected")
    return (all(type(v) in (int, float) and math.isfinite(v) for v in (actual, expected))
            and abs(actual - expected) <= tolerance)


def record_readback_checkpoint(folder, report, tolerance):
    """Call only after native single-solid readback and target measurement."""
    if not _dimensions_match(report, tolerance):
        return
    target = folder / "readback-checkpoint.json"
    staged = target.with_suffix(".tmp")
    staged.write_text(json.dumps({
        "version": VERSION,
        "state": "MATERIAL_PROOF_PENDING",
        "candidateSha256": _digest(folder / "candidate.step"),
        "operation": report.get("operation"),
        "measured": report["measured"],
        "expected": report["expected"],
    }))
    staged.replace(target)


def pending_readback_checkpoint(folder, tolerance):
    try:
        record = json.loads((folder / "readback-checkpoint.json").read_text())
        if (isinstance(record, dict) and record.get("version") == VERSION
                and record.get("state") == "MATERIAL_PROOF_PENDING"
                and _dimensions_match(record, tolerance)
                and record.get("candidateSha256") == _digest(folder / "candidate.step")):
            return record
    except (OSError, ValueError, OverflowError):
        pass
    return None
