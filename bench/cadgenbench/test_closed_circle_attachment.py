"""One seam point and antipode do not determine the circular support plane."""
import unittest

from step_graft import UnsupportedStepGraft, _attachment


def closed_circle(first, normal, radius=5):
    references = dict(orient=first, edge=first + 1, seam=first + 2, point=first + 3,
                      curve=first + 4, placement=first + 5, center=first + 6, axis=first + 7)
    entities = {
        "orient": "ORIENTED_EDGE('',*,*,#{edge},.T.)",
        "edge": "EDGE_CURVE('',#{seam},#{seam},#{curve},.T.)",
        "seam": "VERTEX_POINT('',#{point})",
        "point": "CARTESIAN_POINT('',(5.,0.,0.))",
        "curve": "CIRCLE('',#{placement},%.9f)" % radius,
        "placement": "AXIS2_PLACEMENT_3D('',#{center},#{axis},$)",
        "center": "CARTESIAN_POINT('',(0.,0.,0.))",
        "axis": "DIRECTION('',(%g,%g,%g))" % normal,
    }
    return {references[key]: item.format(**references) for key, item in entities.items()}


class ClosedCircleAttachmentTest(unittest.TestCase):
    def test_reverse_direction_changes_binding_orientation(self):
        old = closed_circle(1, (0, 0, 1))
        new = closed_circle(21, (0, 0, -1))
        match, reversed_edges = _attachment(old, [1], new, [21])
        self.assertEqual(match, {22: 2, 23: 3})
        self.assertEqual(reversed_edges, {22})

    def test_same_seam_and_antipode_on_a_different_plane_do_not_match(self):
        old = closed_circle(1, (0, 0, 1))
        new = closed_circle(21, (0, 1, 0))
        with self.assertRaises(UnsupportedStepGraft):
            _attachment(old, [1], new, [21])

    def test_false_seam_radius_is_invalid(self):
        old = closed_circle(1, (0, 0, 1))
        new = closed_circle(21, (0, 0, 1), radius=4.5)
        with self.assertRaises(UnsupportedStepGraft):
            _attachment(old, [1], new, [21])
