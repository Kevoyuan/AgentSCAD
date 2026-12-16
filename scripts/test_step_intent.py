"""Contract tests for the optional coding-agent bridge (stdlib only)."""
import copy
import unittest

import step_intent as s


def part():
    return dict(sourceSha256="a"*64, sourceStatus={"eligibleForSingleSolidEdit": True},
                features=[dict(id=i, axis="Z", kind="bore", diameter=6, inside=True,
                               start=-2, end=2, center=[x, y, 0])
                          for i, (x, y) in enumerate([(-10,-5),(10,-5),(-10,5),(10,5)])],
                boreRelations={"bores": [dict(stageIds=[i], access="through",
                    ends=[dict(kind="planarOpening")]*2) for i in range(4)]},
                extremeFaces=[dict(axis=a, direction=d, positionMm=d*b, planarFaceCount=1)
                              for a,b in zip("XYZ",(40,25,2)) for d in (-1,1)])


class Intent(unittest.TestCase):
    def setUp(self):
        self.raw = "Pitch 20 to 2.8 cm at Y=5 mm. Fix X=-10 mm."
        self.p = s.packet(part(),self.raw)
        self.a = dict(contextSha256=self.p["contextSha256"], frame="native",
                      kind="relocateBorePair", axis="Z", spacingAxis="X", featureIds=[2,3],
                      anchor="fixed", roles=["before","target","Y","fixed"],
                      protections=[], assumptions=[], clauses=[dict(text=self.raw[:30],role="operation"),
                                               dict(text=self.raw[30:],role="anchor")])

    def test_numeric_spans(self):
        self.assertEqual([x["mm"] for x in self.p["numbers"]],[20,28,5,-10])
        for number in self.p["numbers"]:
            self.assertEqual(number["text"], self.raw[number["start"]:number["end"]])

    def test_plan_from_source(self):
        plan = s.bind(self.p, self.a)["operation"]
        self.assertEqual(plan["targetSpacingMm"],28)
        self.assertEqual(plan["fixedFeatureId"],2)

    def test_refuse_decoys(self):
        for bad in (dict(featureIds=[0,1]),dict(featureIds=[3,3]),dict(frame="mapped"),
                    dict(anchor="midpoint"),dict(contextSha256="b"*64),dict(roles=["before"]),
                    dict(roles=["target","before","Y","fixed"]),dict(axis="X"),
                    dict(roles=["before","target","fixed","Y"]),
                    dict(allowMissing=True),dict(clauses=self.a["clauses"][:1])):
            with self.subTest(bad=bad), self.assertRaises(s.Refusal):
                s.bind(self.p,{**self.a,**bad})

    def test_context_hash(self):
        for p in (s.packet(part(),self.raw + " "),s.packet({**part(),"sourceSha256":"c"*64},self.raw)):
            with self.assertRaises(s.Refusal):
                s.bind(p,self.a)

    def test_no_selector_disambiguation_by_id(self):
        text = "Set the pitch to 28 mm symmetrically."
        p = s.packet(part(),text)
        with self.assertRaises(s.Refusal):
            s.bind(p,{**self.a,"contextSha256":p["contextSha256"],"roles":["target"],
                      "anchor":"midpoint","assumptions":["pair"],"clauses":[dict(role="operation",text=text)]})


    def test_numeric_gaps_and_duplicate_keys(self):
        with self.assertRaises(s.Refusal):
            s.parse('{"roles":["X"],"roles":["target"]}')
        with self.assertRaises(s.Refusal):
            s.parse('{"a":NaN}')
        with self.assertRaises(s.Refusal):
            s.bind(self.p, {**self.a, "clauses":[{"text":self.raw,"role":"unresolved"}]})

    def test_same_volume_wrong_row_and_lost_anchor(self):
        # Both rows are identical and every perturbation preserves net volume.
        def shifted(indices,shifts):
            after = copy.deepcopy(self.p)
            for i,dx in zip(indices,shifts):
                after["features"][i]["center"][0] += dx
            return after
        ok = shifted([3],[8])
        ok["features"].reverse()
        self.assertEqual(s.readback(self.p,self.a,ok)["numericPostconditions"],"PASS")
        for changed in (shifted([1],[8]),shifted([2,3],[-4,4]),shifted([3,1],[8,1])):
            with self.assertRaises(s.Refusal):
                s.readback(self.p,self.a,changed)

    def test_missing_proof_cannot_publish(self):
        op = s.bind(self.p,self.a)
        record = {"reviewRequired":False,"diagnostics":{
            "structuredPlan":op,"stepReadbackGate":{"solidCount":1,"shellCount":1},
            "verification":"full","outsideChangeMm3":0}}
        self.assertEqual(s.proof(record,op)["outsideChangeMm3"],0)
        for k,v in (("structuredPlan",{}),("outsideChangeMm3",.01),
                    ("outsideChangeMm3",None),("verification","")):
            with self.assertRaises(s.Refusal):
                s.proof({**record,"diagnostics":{**record["diagnostics"],k:v}},op)

    def test_all_other_operators_use_bound_values(self):
        cases=[
            ("Plug X=10 Y=-5", s.FILL,"center",["X","Y"],[1]),
            ("X=-10 Y=5 diameter to 8 mm", s.RESIZE,"center",["X","Y","target"],[2]),
            ("Mill 4 mm to 3 mm.", s.TRIM,"max",["before","target"],[]),
        ]
        for raw,kind,anchor,roles,ids in cases:
            ctx = s.packet(part(),raw)
            p = {**self.a,"contextSha256":ctx["contextSha256"],"kind":kind,
                 "spacingAxis":None,"anchor":anchor,"roles":roles,"featureIds":ids,
                 "clauses":[{"text":raw,"role":"operation"}],
                 "assumptions":["keep max"] if kind==s.TRIM else []}
            op = s.bind(ctx,p)["operation"]
            self.assertEqual(op["kind"],kind)
            if kind==s.TRIM:
                self.assertEqual((op["targetMinMm"],op["targetMaxMm"]),(-1,2))
            else:
                self.assertEqual(op["featureId"],ids[0])

    def test_bad_output_handling(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as tmp:
            work=Path(tmp)
            (work/"existing").write_text("unchanged")
            with self.assertRaises(s.Refusal):
                s.draft(work,self.p,self.a,work/"existing")
            self.assertEqual((work/"existing").read_text(),"unchanged")
            (work/"alias").symlink_to(work/"new")
            with self.assertRaises(s.Refusal):
                s.draft(work,self.p,self.a,work/"alias")


    def test_pair_fill_with_protection(self):
        raw = "Close 2 holes at Y=5. Leave the pair at Y=-5 on 20 mm pitch."
        ctx = s.packet(part(),raw)
        p = {**self.a, "contextSha256":ctx["contextSha256"],"kind":s.FILL_PAIR,
             "anchor":"center", "roles":["count","Y","keep0.Y","keep0.before"],
             "clauses":[{"role":"operation","text":raw[:23]},
                        {"role":"preserve","text":raw[23:]}],
             "protections":[dict(kind="pair",axis="Z",spacingAxis="X",featureIds=[0,1])]}
        op = s.bind(ctx,p)["operation"]
        self.assertEqual(op["sharedCoordinateAxis"],"Y")
        after = copy.deepcopy(ctx)
        after["features"] = after["features"][:2]
        self.assertEqual(len(s.readback(ctx,p,after)["protectionChecks"]),1)
        for bad in (dict(protections=[]),dict(roles=["count","Y","keep0.X","keep0.before"]),
                    dict(clauses=[{"role":"operation","text":raw}]),
                    dict(protections=[{**p["protections"][0],"featureIds":[2,3]}])):
            with self.assertRaises(s.Refusal):
                s.bind(ctx,{**p,**bad})
        for wrong in ("Close 3","Close 2"):
            msg = raw.replace("Close 2",wrong).replace("20 mm","19 mm" if wrong=="Close 2" else "20 mm")
            changed = s.packet(part(),msg)
            with self.assertRaises(s.Refusal):
                s.bind(changed,{**p,"contextSha256":changed["contextSha256"],
                               "clauses":[{"role":"operation","text":msg[:23]},
                                          {"role":"preserve","text":msg[23:]}]})

    def test_relative_target_computed_from_source(self):
        for role,mm,expected in [("decrease","0.1 cm",5),("increase","1",7),("delta","-0.5",5.5)]:
            raw=f"Edit X=-10 Y=5 by {mm}."
            ctx=s.packet(part(),raw)
            p={**self.a,"contextSha256":ctx["contextSha256"],"kind":s.RESIZE,
               "featureIds":[2],"spacingAxis":None,"anchor":"center",
               "roles":["X","Y",role],"clauses":[dict(role="operation",text=raw)]}
            self.assertEqual(s.bind(ctx,p)["operation"]["targetDiameterMm"],expected)
        with self.assertRaises(s.Refusal):
            s.bind(ctx,{**p,"roles":["X","Y","increase"]})

    def test_refuse_truncated_inventory(self):
        shape=part()
        shape["boreRelations"]["truncated"]=True
        with self.assertRaises(s.Refusal):
            s.packet(shape,"Inspect")

    def test_conflicting_target_and_relative(self):
        self.assertEqual(s.resolve_target(5,{"increase":3,"target":8}),8)
        for claims in ({"decrease":2,"target":7},{"decrease":5},{"delta":-9}):
            with self.assertRaises(s.Refusal):
                s.resolve_target(5,claims)

    def test_preservation_is_not_a_volume_comparison(self):
        rule=dict(kind="pair",axis="Z",spacingAxis="X",featureIds=[0,1])
        p={**self.a,"protections":[rule]}
        actual=copy.deepcopy(self.p)
        actual["features"][0]["center"][0]-=1
        actual["features"][1]["center"][0]-=1
        with self.assertRaises(s.Refusal):
            s.protections(self.p,p,[{"Y":-5,"before":20}],actual)
        with self.assertRaises(s.Refusal):
            s.protections(self.p,p,[{"Y":-5,"before":19}])
        with self.assertRaises(s.Refusal):
            s.protections(self.p,p,[{"Y":5}])

    def test_trim_protected_axis(self):
        spec=dict(kind="extent",axis="Y",spacingAxis=None,featureIds=[])
        p={**self.a,"kind":s.TRIM,"protections":[spec]}
        self.assertEqual(s.protections(self.p,p,[{"before":50}])[0]["boundsMm"],[-25,25])
        with self.assertRaises(s.Refusal):
            s.protections(self.p,{**p,"axis":"Y"},[{"before":50}])
        with self.assertRaises(s.Refusal):
            changed=copy.deepcopy(self.p)
            changed["extremeFaces"][2]["positionMm"]+=.3
            s.protections(self.p,p,[{}],changed)

    def test_rotated_relative_pitch(self):
        raw = "Raise Y pitch at Z=-10 by 1.5 cm, centered."
        fixture=part()
        for f in fixture["features"]:
            f["axis"]="X"
            x, y, z = f["center"]
            f["center"]=[0,y,x]
        ctx=s.packet(fixture,raw)
        p={**self.a,"contextSha256":ctx["contextSha256"],"axis":"X","spacingAxis":"Y",
           "featureIds":[0,2],"anchor":"midpoint","roles":["Z","increase"],
           "clauses":[dict(role="operation",text=raw[:-9]),dict(role="anchor",text=raw[-9:])]}
        self.assertEqual(s.bind(ctx,p)["operation"]["targetSpacingMm"],25)
        after=copy.deepcopy(ctx)
        after["features"][0]["center"][1]=-12.5
        after["features"][2]["center"][1]=12.5
        self.assertEqual(s.readback(ctx,p,after)["numericPostconditions"],"PASS")


if __name__ == "__main__":
    unittest.main()
