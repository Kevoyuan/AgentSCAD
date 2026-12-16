"""Diagnostic edge witnesses must not follow mesh IDs or hide fresh defects."""
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from mesh_defect_provenance import DiagnosticLimit, compare_replays, incidence_witnesses, outside_boxes


V = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, -1, 0],
              [0, 0, 1], [0, 0, -1]], dtype=float)
F = np.array([[0, 1, 2], [1, 0, 3], [0, 1, 4], [1, 0, 5]], dtype=int)


def witnesses(vertices=V, triangles=F):
    return incidence_witnesses(SimpleNamespace(vertices=vertices, triangles=triangles))


def rung(signature=(), d=0.1, error=None):
    return {"divisor": 1, "deflectionMm": d,
            "state": error or ("nonmanifold_edge" if signature else "mesh_check_clean"),
            "edgeWitnesses": signature}


class ProvenanceTest(unittest.TestCase):
    def test_exact_spatial_directed_match_ignores_vertex_and_triangle_order(self):
        permutation = np.array([4, 1, 2, 0, 5, 3])
        reverse = np.argsort(permutation)
        reordered = np.roll(reverse[F[::-1]], 1, axis=1)
        self.assertEqual(witnesses(), witnesses(V[permutation], reordered))
        record = compare_replays([rung(witnesses())], [rung(witnesses(V[permutation], reordered))])
        self.assertEqual(record["status"], "same_edge_incidence_observed")
        self.assertEqual(record["rungs"][0]["matchedCount"], 1)

    def test_same_mesh_index_position_but_different_directed_incidence_is_new(self):
        moved = V.copy()
        moved[5] = [0, 0, -2]
        changed = witnesses(moved)
        self.assertEqual(witnesses()[0][0], changed[0][0])
        for decoy in (changed, witnesses(V, F[:, ::-1])):
            out = compare_replays([rung(witnesses())], [rung(decoy)])
            self.assertEqual(out["status"], "new_or_changed_edge_incidence_observed")

    def test_detect_new_defect_even_when_an_inherited_one_remains(self):
        combined = witnesses(np.r_[V, V + [10, 0, 0]], np.r_[F, F + len(V)])
        out = compare_replays([rung(witnesses())], [rung(combined)])
        self.assertEqual(out["status"], "shared_and_new_or_changed_edge_incidence_observed")
        self.assertEqual(out["rungs"][0]["matchedCount"], 1)
        self.assertEqual(out["rungs"][0]["candidateUnmatchedCount"], 1)

    def test_source_clean_versus_candidate_defect_is_new_not_inherited(self):
        out = compare_replays([rung()], [rung(witnesses())])
        self.assertEqual(out["status"], "new_or_changed_edge_incidence_observed")

    def test_different_deflections_and_unclassified_states_fail_closed(self):
        self.assertEqual(compare_replays([rung(witnesses(), 0.1)],
                         [rung(witnesses(), 0.2)])["status"], "inconclusive")
        self.assertEqual(compare_replays([rung(error="other_check_failure")],
                         [rung(witnesses())])["status"], "inconclusive")

    def test_coincident_distinct_topological_edges_do_not_get_unique_match(self):
        duplicated = witnesses(np.r_[V, V], np.r_[F, F + len(V)])
        self.assertEqual(len(duplicated), 2)
        out = compare_replays([rung(duplicated)], [rung(duplicated)])
        self.assertEqual(out["status"], "inconclusive")

    def test_bound_is_a_failure_not_a_partial_witness_list(self):
        with patch("mesh_defect_provenance.MAX_WITNESSES", 1):
            with self.assertRaises(DiagnosticLimit):
                witnesses(np.r_[V, V + [10, 0, 0]], np.r_[F, F + len(V)])
        with self.assertRaises(DiagnosticLimit):
            witnesses(V, np.array([[0, 100, 1]]))

    def test_localization_checks_entire_incident_patch_not_only_endpoints(self):
        self.assertTrue(outside_boxes(witnesses()[0], [([5, -1, -1], [6, 1, 1])]))
        # This edit box misses both defective edge endpoints, but intersects
        # an incident triangle's envelope and cannot certify separation.
        self.assertFalse(outside_boxes(witnesses()[0], [([-.1, .7, -.1], [.2, 1.1, .1])]))


if __name__ == "__main__":
    unittest.main()
