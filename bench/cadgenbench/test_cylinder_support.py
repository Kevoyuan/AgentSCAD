"""Trimmed analytic cylinders are not missing axis/radius measurements."""
import math
import unittest
from unittest.mock import patch

from build123d import Box, Face, GeomType, Plane, Solid
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
from OCP.Geom import Geom_CylindricalSurface, Geom_RectangularTrimmedSurface
from OCP.gp import gp_Ax3, gp_Dir, gp_Pnt

from bore_relations import bore_relations
from edit import cylinders, inspect_features


def trimmed(angle):
    frame = gp_Ax3(gp_Pnt(4, -2, 8), gp_Dir(0, 0, -1))
    surface = Geom_CylindricalSurface(frame, 3.)
    patch_surface = Geom_RectangularTrimmedSurface(surface, 0., angle, 1., 5.)
    return Face(BRepBuilderAPI_MakeFace(patch_surface, 1e-7).Face())


def two_bores():
    return Box(40, 20, 10).cut(*(
        Solid.make_cylinder(2, 12, Plane(origin=(x, 0, -6))) for x in (-7, 7)
    ))


class CylinderSupportTest(unittest.TestCase):
    def test_real_rectangular_trim_keeps_extent_and_area_not_just_support(self):
        for angle, kind in [(math.pi, 'partial cylinder'), (math.tau, 'boss')]:
            with self.subTest(angle=angle):
                face = trimmed(angle)
                self.assertEqual(face.geom_type, GeomType.CYLINDER)
                self.assertAlmostEqual(face.area, angle * 3 * 4)
                row, = cylinders(face)
                self.assertEqual(row['kind'], kind)
                self.assertEqual(row['axis'], 'Z')
                self.assertEqual(row['center'], [4, -2, 0])
                self.assertAlmostEqual(row['diameter'], 6)
                self.assertAlmostEqual(row['start'], 3, places=6)
                self.assertAlmostEqual(row['end'], 7, places=6)
                self.assertAlmostEqual(row['coverage'], angle / math.tau, places=6)

    def test_missing_wrapper_data_preserves_both_competing_candidates_and_rims(self):
        shape = two_bores()
        baseline = inspect_features(shape)
        self.assertEqual([x['kind'] for x in baseline], ['bore', 'bore'])
        relations = bore_relations(shape, baseline)
        self.assertEqual(len(relations['bores']), 2)
        with patch.object(Face, 'axis_of_rotation', None), patch.object(Face, 'radius', None):
            features = inspect_features(shape)
            self.assertEqual(features, baseline)
            self.assertEqual(bore_relations(shape, features), relations)

    def test_one_unreadable_support_must_not_make_other_bore_unique(self):
        from OCP.BRepAdaptor import BRepAdaptor_Surface
        shape = two_bores()
        faces = shape.faces().filter_by(GeomType.CYLINDER)
        native = BRepAdaptor_Surface(faces[0].wrapped)
        with patch('cylinder_support.BRepAdaptor_Surface', side_effect=[native, RuntimeError('missing')]):
            with self.assertRaisesRegex(ValueError, 'CYLINDER_SUPPORT_UNVERIFIED'):
                inspect_features(shape)

    def test_nonfinite_or_zero_radius_cannot_be_a_measured_diameter(self):
        with patch('cylinder_support.BRepAdaptor_Surface') as adaptor:
            from OCP.GeomAbs import GeomAbs_Cylinder
            adaptor.return_value.GetType.return_value = GeomAbs_Cylinder
            face = trimmed(math.tau)
            native = adaptor.return_value.Cylinder.return_value
            native.Axis.return_value = face.geom_adaptor().BasisSurface().Cylinder().Axis()
            for radius in (0., float('nan'), float('inf')):
                native.Radius.return_value = radius
                with self.assertRaisesRegex(ValueError, 'CYLINDER_SUPPORT_UNVERIFIED'):
                    cylinders(face)
