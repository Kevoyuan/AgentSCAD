import copy
import unittest
import step_intent as s
from test_step_intent import part

class AgreementTest(unittest.TestCase):
    def records(self):
        req="Set the upper end to Z=1 mm. Keep the low end fixed at Z=-2 mm."
        c=s.packet(part(),req); i=dict(contextSha256=c["contextSha256"],kind="axialTrimIntent",axis="Z",fixedEnd="min",through="none",roles=["targetCoordinate","fixedCoordinate"],clauses=[dict(text=req[:28],role="operation"),dict(text=req[28:],role="anchor")])
        p=dict(contextSha256=c["contextSha256"],plan=dict(version=1,sourceSha256=c["sourceSha256"],operation=dict(kind=s.TRIM,axis="Z",expectedMinMm=-2,expectedMaxMm=2,targetMinMm=-2,targetMaxMm=1)))
        return c,i,p
    def test_exact_agreement(self):
        c,i,p=self.records();self.assertEqual(s.agreement(c,i,p),p["plan"])
    def test_semantically_wrong_but_native_legal(self):
        for delta in [{"targetMaxMm":-1},{"targetMinMm":-1,"targetMaxMm":2}]:
            c,i,p=self.records();p["plan"]["operation"].update(delta)
            with self.assertRaises(s.Refusal):s.agreement(c,i,p)
    def test_stale_unit_anchor_and_coverage(self):
        c,i,p=self.records()
        for change in ({"contextSha256":"invalid"},{"fixedEnd":"max"},{"roles":["targetThickness","fixedCoordinate"]},{"clauses":i["clauses"][:1]},{"through":"all"}):
            with self.assertRaises(s.Refusal):s.agreement(c,{**i,**change},p)
        with self.assertRaises(s.Refusal):s.agreement(c,i,{"unresolved":"which end?","contextSha256":c["contextSha256"]})
        no=copy.deepcopy(c);no["numbers"][0]["text"]="1"
        with self.assertRaises(s.Refusal):s.agreement(no,i,p)
    def test_unknown_and_invalid(self):
        c,i,p=self.records()
        for bad in ({"extra":0},{"plan":{**p["plan"],"version":True}},{"plan":{**p["plan"],"sourceSha256":"b"*64}}):
            with self.assertRaises(s.Refusal):s.agreement(c,i,{**p,**bad})
        stale=copy.deepcopy(c);stale["extremeFaces"][-1]["planarFaceCount"]=2
        with self.assertRaises(s.Refusal):s.agreement(stale,i,p)
    def test_output_inventory(self):
        c,i,p=self.records();after=copy.deepcopy(c)
        after["extremeFaces"][-1]["positionMm"]=1
        for f in after["features"]:f["end"]=1
        self.assertEqual(len(s.agreement_readback(c,p["plan"],after)["openThroughBoreSourceIds"]),4)
        after["features"].pop()
        with self.assertRaises(s.Refusal):s.agreement_readback(c,p["plan"],after)
