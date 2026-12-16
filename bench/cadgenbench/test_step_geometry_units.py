"""STEP shell surgery must use the active representation length unit."""
import unittest

from step_graft import UnsupportedStepGraft, _entities

BASE = """ISO-10303-21;
HEADER;
ENDSEC;
DATA;
#1=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#2=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));
#3=(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT());
#4=(GEOMETRIC_REPRESENTATION_CONTEXT(3)
 GLOBAL_UNIT_ASSIGNED_CONTEXT((#1,#2,#3))
 REPRESENTATION_CONTEXT('source','geometry'));
#5=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#6),#4);
#6=MANIFOLD_SOLID_BREP('',#7);
#7=CLOSED_SHELL('',(#8));
#8=ADVANCED_FACE('',(#10),#11,.T.);
ENDSEC;
END-ISO-10303-21;"""
METRE = "#20=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT($,.METRE.));"
WITH_VOLUME = METRE + "\n#21=DERIVED_UNIT_ELEMENT(#20,3.);\n#22=DERIVED_UNIT((#21));"


def extra(contents, lines):
    return contents.replace("ENDSEC;\nEND-ISO", lines + "\nENDSEC;\nEND-ISO")


class StepGeometryUnits(unittest.TestCase):
    def test_derivation_volume_unit_is_not_geometry_length_unit(self):
        table = _entities(extra(BASE, WITH_VOLUME))
        self.assertIn("SI_UNIT($,.METRE.)", table[20])
        self.assertEqual(table[21], "DERIVED_UNIT_ELEMENT(#20,3.)")

    def test_metres_actually_assigned_to_geometry_remain_unsupported(self):
        data = extra(BASE, WITH_VOLUME).replace("((#1,#2,#3))", "((#20,#2,#3))")
        with self.assertRaises(UnsupportedStepGraft):
            _entities(data)

    def test_mixed_geometrical_contexts_remain_unsupported(self):
        other = ("#30=(GEOMETRIC_REPRESENTATION_CONTEXT(3)"
                 "GLOBAL_UNIT_ASSIGNED_CONTEXT((#20,#2,#3))"
                 "REPRESENTATION_CONTEXT('other','geometry'));")
        with self.assertRaises(UnsupportedStepGraft):
            _entities(extra(BASE, WITH_VOLUME + "\n" + other))

    def test_two_length_units_in_an_active_context_are_not_guessed(self):
        other_mm = "#20=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));"
        data = extra(BASE, other_mm).replace("((#1,#2,#3))", "((#1,#20,#2,#3))")
        with self.assertRaises(UnsupportedStepGraft):
            _entities(data)

    def test_missing_units_or_references_do_not_use_nearby_millimetres(self):
        for text in (BASE.replace("((#1,#2,#3))", "((#2,#3))"),
                     BASE.replace("((#1,#2,#3))", "((#999,#2,#3))"),
                     BASE.replace("GLOBAL_UNIT_ASSIGNED_CONTEXT((#1,#2,#3))", "")):
            with self.subTest(text=text):
                with self.assertRaises(UnsupportedStepGraft):
                    _entities(text)

    def test_conversion_based_inch_in_active_context_stays_unsupported(self):
        inch = ("#20=(CONVERSION_BASED_UNIT('INCH',#21)LENGTH_UNIT()NAMED_UNIT(*));"
                "#21=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(25.4),#1);")
        data = extra(BASE, inch).replace("((#1,#2,#3))", "((#20,#2,#3))")
        with self.assertRaises(UnsupportedStepGraft):
            _entities(data)

    def test_representations_cannot_supply_a_non_geometry_context(self):
        data = extra(BASE, "#22=REPRESENTATION_CONTEXT('not geometry','');")
        data = data.replace("(#6),#4", "(#6),#22")
        with self.assertRaises(UnsupportedStepGraft):
            _entities(data)


if __name__ == "__main__":
    unittest.main()
