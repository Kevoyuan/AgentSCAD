import unittest
from step_compound_review import compile_clauses
class Obligations(unittest.TestCase):
 def setUp(self):
  self.clauses=[dict(text="Fill the Z hole at Y=-0.5 cm. ",kind="fill",axis="Z",direction=None,roles=["Y"]),
                dict(text="Extend the X cap at Y=3 mm by 1.5 mm.",kind="extend",axis="X",direction=1,roles=["Y","distance"])]
  self.raw="".join(c["text"] for c in self.clauses)
 def test_build(self):
  op,_=compile_clauses(self.raw,self.clauses);self.assertEqual(op["actions"][0]["selector"]["coordinateMm"],{"Y":-5.0});self.assertEqual(op["actions"][1]["mutation"]["distanceMm"],1.5)
 def test_omission(self):
  with self.assertRaises(ValueError):compile_clauses(self.raw,self.clauses[:1])
 def test_untyped_amount(self):
  self.clauses[-1]["roles"]=["Y"]
  with self.assertRaises(ValueError):compile_clauses(self.raw,self.clauses)
 def test_wrong_axis(self):
  self.clauses[0]["roles"]=["X"]
  with self.assertRaises(ValueError):compile_clauses(self.raw,self.clauses)
 def test_unitless(self):
  self.clauses[1]["text"]=self.clauses[1]["text"].replace("1.5 mm","1.5")
  with self.assertRaises(ValueError):compile_clauses("".join(c["text"] for c in self.clauses),self.clauses)
 def test_protection_is_not_mutation(self):
  self.clauses[0]["kind"]="keepBore"
  op,keeps=compile_clauses(self.raw,self.clauses);self.assertEqual((len(keeps),len(op["actions"])),(1,1))
 def test_source_unit_not_a_count(self):
  self.clauses[0]["roles"]=["count"]
  with self.assertRaises(ValueError):compile_clauses(self.raw,self.clauses)
