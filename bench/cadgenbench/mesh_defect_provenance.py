"""Opt-in, read-only provenance for observed non-manifold mesh edges.

Uses the external evaluator's existing tessellator and edge checker without
changing either. Never runs as an edit/acceptance gate and never makes or
repairs a STEP, sets an official result, or certifies material correctness.
"""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
import math
import multiprocessing
from pathlib import Path
import sys


VERSION = "mesh-edge-provenance/1"
MAX_INPUT_BYTES = 20_000_000
MAX_TRIANGLES = 250_000
MAX_WITNESSES = 64
MAX_INCIDENCE = 16
MAX_BOXES = 8
MAX_RUNGS = 4
MEMORY_LIMIT_BYTES = 3 * 2**30
CLI_TIMEOUT_MAX_S = 90


class DiagnosticLimit(ValueError):
    """No complete witness is available under this diagnostic's limits."""


def incidence_witnesses(mesh):
    """Exact unordered spatial endpoints + multiset of directed incidences."""
    import numpy as np

    v, t = np.asarray(mesh.vertices), np.asarray(mesh.triangles)
    if (v.ndim != 2 or v.shape[1] != 3 or len(v) > 3 * MAX_TRIANGLES
            or t.ndim != 2 or t.shape[1] != 3 or len(t) > MAX_TRIANGLES
            or t.dtype.kind not in "iu" or not np.isfinite(v).all()
            or (t.size and (t.min() < 0 or t.max() >= len(v) or
                            np.any(t[:, 0] == t[:, 1]) or np.any(t[:, 1] == t[:, 2]) or
                            np.any(t[:, 2] == t[:, 0])))):
        raise DiagnosticLimit("Mesh arrays are invalid or exceed the diagnostic budget")
    a = t[:, [0, 1, 2]].reshape(-1).astype(np.int64)
    b = t[:, [1, 2, 0]].reshape(-1).astype(np.int64)
    c = t[:, [2, 0, 1]].reshape(-1).astype(np.int64)
    n = len(v)
    keys = np.minimum(a, b) * n + np.maximum(a, b)
    distinct, counts = np.unique(keys, return_counts=True)
    mask = counts > 2
    if mask.sum() > MAX_WITNESSES or (mask.any() and counts[mask].max() > MAX_INCIDENCE):
        raise DiagnosticLimit("The complete non-manifold edge witness set exceeds the diagnostic budget")

    def point(index):
        return tuple(float(x) for x in v[index])

    result = []
    for key in distinct[mask]:
        rows = np.flatnonzero(keys == key)
        p, q = sorted((point(key // n), point(key % n)))
        if p == q:
            raise DiagnosticLimit("Coincident spatial endpoints cannot identify the edge")
        result.append(((p, q), tuple(sorted(
            (1 if point(a[row]) == p else -1, point(c[row])) for row in rows
        ))))
    return tuple(sorted(result))


def compare_replays(source, candidate):
    """Compare only identical absolute deflections, with unambiguous multiplicity."""
    by_rung = {(r["divisor"], r["deflectionMm"]): r for r in source}
    comparisons, shared, new, skipped = [], 0, 0, False
    known = {"nonmanifold_edge", "mesh_check_clean"}
    for c in candidate:
        ref = by_rung.get((c["divisor"], c["deflectionMm"]))
        if ref is None or c["state"] not in known or ref["state"] not in known:
            skipped = True
            continue
        a, b = Counter(ref["edgeWitnesses"]), Counter(c["edgeWitnesses"])
        if any(n != 1 for n in (*a.values(), *b.values())):
            # Distinct topological edges with indistinguishable geometry
            # cannot establish one-to-one provenance under this signature.
            skipped = True
            continue
        matched, unmatched = tuple(sorted(a.keys() & b.keys())), tuple(sorted(b.keys() - a.keys()))
        shared += len(matched)
        new += len(unmatched)
        comparisons.append({"divisor": c["divisor"], "deflectionMm": c["deflectionMm"],
                            "matchedCount": len(matched), "candidateUnmatchedCount": len(unmatched),
                            "candidateUnmatched": unmatched})
    if new:
        status = ("shared_and_new_or_changed_edge_incidence_observed" if shared
                  else "new_or_changed_edge_incidence_observed")
    elif skipped:
        status = "inconclusive"
    elif shared and all(r["state"] == "nonmanifold_edge" for r in candidate):
        status = "same_edge_incidence_observed"
    elif candidate and candidate[-1]["state"] == "mesh_check_clean":
        status = "no_rejection_at_a_replayed_mesh_rung"
    else:
        status = "inconclusive"
    return {"status": status, "rungs": comparisons, "uncomparedRungs": skipped}


def outside_boxes(witness, boxes):
    """Enclose all incident triangles, not just the two edge endpoints."""
    points = (*witness[0], *(entry[1] for entry in witness[1]))
    local_low, local_high = tuple(map(min, zip(*points))), tuple(map(max, zip(*points)))
    return all(any(a > d or b < c for a, b, c, d in zip(low, high, local_low, local_high))
               for low, high in boxes)


def _digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _snapshot(path):
    if not path.is_file() or path.suffix.lower() not in {".step", ".stp"}:
        raise DiagnosticLimit("Expected a readable regular STEP file")
    before = path.stat()
    if not 0 < before.st_size <= MAX_INPUT_BYTES:
        raise DiagnosticLimit("STEP file is empty or exceeds the diagnostic byte budget")
    sha = _digest(path)
    after = path.stat()
    attributes = ("st_dev", "st_ino", "st_size", "st_mtime_ns")
    if any(getattr(before, n) != getattr(after, n) for n in attributes):
        raise DiagnosticLimit("The STEP file changed while being read")
    return {"sha256": sha, "bytes": before.st_size}


def _replay(shape, mesh, validity, measurements):
    from OCP.BRepCheck import BRepCheck_Analyzer

    native = shape.wrapped
    if not BRepCheck_Analyzer(native).IsValid() or not validity._is_watertight(native):
        return [{"divisor": 1, "deflectionMm": None, "state": "source_brep_gate_not_met",
                 "edgeWitnesses": ()}]
    requested = mesh.deflection_for_bbox(measurements._compute_bbox(native).diagonal)
    ladder = mesh.DEFLECTION_LADDER
    if not 0 < len(ladder) <= MAX_RUNGS or not math.isfinite(requested) or requested <= 0:
        raise DiagnosticLimit("Evaluator mesh schedule is outside the diagnostic budget")
    evidence = []
    for divisor in ladder:
        actual = requested / divisor
        row = {"divisor": divisor, "deflectionMm": actual, "edgeWitnesses": ()}
        evidence.append(row)
        signatures = ()
        try:
            result = mesh.tessellate_shape(native, actual)
            signatures = incidence_witnesses(result)
            row["triangleCount"] = len(result.triangles)
            mesh.validate_mesh(result)
        except mesh.MeshSanityError as exc:
            row["evaluatorMeshCheckMessage"] = str(exc)[:384]
            # Do not infer this failure category from the presence of
            # triangle witnesses alone if the unchanged checker disagreed.
            if signatures and row["evaluatorMeshCheckMessage"].startswith("mesh non-manifold: edge ("):
                row.update(state="nonmanifold_edge", edgeWitnesses=signatures)
            else:
                row["state"] = "other_check_failure"
        else:
            if signatures:
                raise DiagnosticLimit("The incidence inventory and evaluator mesh check disagree")
            row["state"] = "mesh_check_clean"
            break
    return evidence


def _validated_boxes(boxes):
    if len(boxes) > MAX_BOXES:
        raise DiagnosticLimit("Too many edit boxes for exact boundary verification")
    result = []
    for box in boxes:
        if len(box) != 6 or not all(math.isfinite(x) for x in box):
            raise DiagnosticLimit("Expected finite XYZ lower and upper edit-box coordinates")
        low, high = box[:3], box[3:]
        if any(a >= b for a, b in zip(low, high)):
            raise DiagnosticLimit("Expected a positive-width edit box")
        result.append((low, high))
    return result


def _diagnose(source, candidate, boxes):
    from build123d import import_step
    from cadgenbench.common import mesh, measurements, validity
    from step_boundary import BoundaryProofError, verify_unchanged_boundary_outside

    boxes = _validated_boxes(boxes)
    files = [_snapshot(path) for path in (source, candidate)]
    original, edited = (import_step(path) for path in (source, candidate))
    boundary = None
    if boxes:
        try:
            boundary = verify_unchanged_boundary_outside(original, edited, boxes)
        except BoundaryProofError as exc:
            boundary = {"notProven": str(exc)[:384]}

    o, c = (_replay(shape, mesh, validity, measurements) for shape in (original, edited))
    comparison = compare_replays(o, c)
    if comparison["status"] == "same_edge_incidence_observed" and boxes and "notProven" not in boundary:
        verified = all(outside_boxes(witness, boxes)
                       for row in c for witness in row["edgeWitnesses"])
        verified &= all(outside_boxes(witness, boxes) for row in o for witness in row["edgeWitnesses"]
                        if any(witness in peer["edgeWitnesses"] for peer in c
                               if peer["divisor"] == row["divisor"]))
        if verified and len(c) == len(mesh.DEFLECTION_LADDER):
            comparison["status"] = "inherited_nonmanifold_edge_outside_verified_edit"

    if files != [_snapshot(path) for path in (source, candidate)]:
        raise DiagnosticLimit("A STEP input changed during replay")
    return {**comparison, "source": {**files[0], "replay": o},
            "candidate": {**files[1], "replay": c},
            "exactOrientedBoundary": boundary, "editBoxesMm": boxes,
            "evaluator": {"meshSha256": _digest(Path(mesh.__file__)),
                          "validitySha256": _digest(Path(validity.__file__)),
                          "deflectionDivisors": mesh.DEFLECTION_LADDER}}


def _worker(sender, source, candidate, boxes):
    sys.dont_write_bytecode = True
    try:
        # The killable process is the wall-clock bound; also constrain native
        # allocation before tessellation wherever POSIX provides RLIMIT_AS.
        try:
            import resource
            _, hard = resource.getrlimit(resource.RLIMIT_AS)
            cap = MEMORY_LIMIT_BYTES if hard == resource.RLIM_INFINITY else min(hard, MEMORY_LIMIT_BYTES)
            resource.setrlimit(resource.RLIMIT_AS, (cap, hard))
        except (ImportError, OSError, ValueError):
            pass
        sender.send(_diagnose(source, candidate, boxes))
    except Exception as exc:
        sender.send({"status": "inconclusive", "reason": f"{type(exc).__name__}: {exc}"[:384]})
    finally:
        sender.close()


def run_bounded(source, candidate, boxes, timeout):
    if not 1 <= timeout <= CLI_TIMEOUT_MAX_S:
        raise ValueError(f"Expected a timeout of 1–{CLI_TIMEOUT_MAX_S} seconds")
    context = multiprocessing.get_context("spawn")
    receive, send = context.Pipe(duplex=False)
    process = context.Process(target=_worker, args=(send, source, candidate, boxes), daemon=True)
    process.start()
    send.close()
    try:
        if receive.poll(timeout):
            try:
                return receive.recv()
            except EOFError:
                return {"status": "inconclusive", "reason": "Diagnostic worker ended without evidence"}
        return {"status": "inconclusive", "reason": "Diagnostic wall-clock budget expired"}
    finally:
        receive.close()
        if process.is_alive():
            process.terminate()
        process.join(0.5)
        if process.is_alive():
            process.kill()
            process.join()
        process.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--edit-box", type=float, nargs=6, action="append", default=[],
                        metavar=("XMIN", "YMIN", "ZMIN", "XMAX", "YMAX", "ZMAX"))
    parser.add_argument("--timeout-s", type=float, default=45)
    args = parser.parse_args()
    if not 1 <= args.timeout_s <= CLI_TIMEOUT_MAX_S:
        parser.error(f"--timeout-s must be in [1, {CLI_TIMEOUT_MAX_S}]")
    payload = run_bounded(args.source, args.candidate, args.edit_box, args.timeout_s)
    print(json.dumps({"version": VERSION, "diagnosticOnly": True, "officialResult": "not_assessed",
                      **payload}, allow_nan=False))
    return 0  # Successful reporting of a diagnostic is not STEP acceptance.


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    raise SystemExit(main())
