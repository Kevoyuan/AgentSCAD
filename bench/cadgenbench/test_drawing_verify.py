"""Adversarial fresh-read checks against real STEP solids and the R2000 exporter."""
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from build123d import Box, Cylinder, Pos, chamfer, export_step
import ezdxf

import drawing_generate as generate
from drawing_verify import verify_dxf, verify_geometry
from test_drawing_generate import SPEC, SECTION, bored_bracket, bushing, mounting_plate


class ReadbackTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "source.step"

    def sheet(self, part, section=None):
        export_step(part, self.path)
        sha = hashlib.sha256(self.path.read_bytes()).hexdigest()
        solid, bounds = generate.read_single_solid_step(self.path)
        spec = dict(SPEC, requestedViews=["front", "top", "right"], dimensioning={"mode": "auto"})
        views = generate.project_views(solid, spec)
        bases = {v["name"]: v["basis"] for v in views}
        features = generate.extract_brep_features(solid, bounds)
        dims = generate.select_dimensions(features, spec, bases, sha, views)
        sheet = dict(sourceSha256=sha, modelBoundsMm=bounds, features=features, dimensions=dims,
                     centers=generate.center_features(features, bases), unit="mm", views=views,
                     dimensioning=spec["dimensioning"])
        if section:
            sheet["section"] = generate.project_section_view(solid, bounds, section, bases)
        return json.loads(json.dumps(sheet))

    def test_plate(self):
        result = verify_geometry(self.path, self.sheet(mounting_plate()))
        self.assertEqual(result["dimensions"], 9)
        self.assertEqual(result["maxError"]["mm"], 0)

    def test_section(self):
        result = verify_geometry(self.path, self.sheet(bored_bracket(), SECTION))
        self.assertGreater(result["hatchSegments"], 0)
        self.assertEqual(result["dimensions"], 9)

    def test_bushing(self):
        cut = dict(SECTION, planeAxis="z", positionMm=0, parentView="front")
        result = verify_geometry(self.path, self.sheet(bushing(), cut))
        self.assertGreater(result["hatchSegments"], 0)

    def test_bevel_angle(self):
        box = Box(30, 20, 12)
        edge, = [e for e in box.edges() if e.center().X > 14 and e.center().Z > 5]
        sheet = self.sheet(chamfer(edge, 3))
        verify_geometry(self.path, sheet)
        angle, = (d for d in sheet["dimensions"] if d["kind"] == "angle")
        angle.update(nominalValue=44, label="44°")
        with self.assertRaisesRegex(ValueError, "nominal mismatch"):
            verify_geometry(self.path, sheet)

    def test_stale_digest(self):
        sheet = self.sheet(mounting_plate())
        self.path.write_bytes(self.path.read_bytes()+b" ")
        with self.assertRaisesRegex(ValueError, "sourceSha256"):
            verify_geometry(self.path, sheet)

    def test_diameter(self):
        sheet = self.sheet(mounting_plate())
        bore, = (d for d in sheet["dimensions"] if d["kind"] == "bore")
        bore["label"] = "Ø14 THRU"
        with self.assertRaisesRegex(ValueError, "label"):
            verify_geometry(self.path, sheet)
        bore["nominalValue"] = 14
        bore["anchor"]["radiusMm"] = 7
        with self.assertRaisesRegex(ValueError, "Cylinder anchor"):
            verify_geometry(self.path, sheet)

    def test_location(self):
        sheet = self.sheet(mounting_plate())
        dim, = (d for d in sheet["dimensions"] if d["id"] == "bore_location_x")
        dim.update(nominalValue=25, label="25")
        with self.assertRaisesRegex(ValueError, "nominal mismatch"):
            verify_geometry(self.path, sheet)
        dim["anchor"]["pointsMm"][1][0] = 25
        dim["anchor"]["centerMm"][0] = 12.5
        with self.assertRaisesRegex(ValueError, "location anchor"):
            verify_geometry(self.path, sheet)

    def test_false_through(self):
        sheet = self.sheet(Box(50, 36, 20) - Pos(0, 0, 7)*Cylinder(5, 10))
        verify_geometry(self.path, sheet)
        bore, = (d for d in sheet["dimensions"] if d["kind"] == "bore")
        bore["anchor"].pop("blindDepthMm")
        bore["anchor"]["passageVerified"] = True
        bore["label"] = "Ø10 THRU"
        with self.assertRaisesRegex(ValueError, "THRU ends"):
            verify_geometry(self.path, sheet)

    def test_hatch_in_void(self):
        sheet = self.sheet(bored_bracket(), SECTION)
        hatch = sheet["section"]["hatch"][0]
        hatch.update(x1=37, x2=39, y1=2, y2=4)
        with self.assertRaisesRegex(ValueError, "midpoint"):
            verify_geometry(self.path, sheet)
        hatch.update(x1=10, x2=50, y1=3, y2=3)
        with self.assertRaisesRegex(ValueError, "crosses"):
            verify_geometry(self.path, sheet)

    def test_invalid_cut(self):
        sheet = self.sheet(bored_bracket(), SECTION)
        sheet["section"]["positionMm"] = 80
        with self.assertRaisesRegex(ValueError, "section plane"):
            verify_geometry(self.path, sheet)

    def test_missing_and_ambiguous_anchor(self):
        sheet = self.sheet(mounting_plate())
        feature = sheet["features"].pop(0)
        for count in (0, 2):
            sheet["features"].extend([feature]*count)
            with self.assertRaisesRegex(ValueError, f"feature anchor: expected one match, found {count}"):
                verify_geometry(self.path, sheet)

    def export_dxf(self, sheet):
        script = """
import {layoutViews} from "./src/lib/core/direct/drawing-sheet";
import {renderDrawingDxf} from "./src/lib/core/direct/drawing-dxf";
const dir = process.argv.at(-1);
const p = await Bun.file(dir+"/projection.json").json();
const s = layoutViews({schemaVersion:"drawing-spec/2",sheet:{size:"A3",orientation:"landscape"},
  requestedViews:["front","top","right"],projectionConvention:"third-angle",scale:"auto",unit:"mm",
  dimensioning:p.dimensioning,sourceSha256:p.sourceSha256},p,"a".repeat(64));
await Bun.write(dir+"/sheet.json",JSON.stringify(s));
await Bun.write(dir+"/sheet.dxf",renderDrawingDxf(s));
"""
        (self.root/"projection.json").write_text(json.dumps(sheet), encoding="utf8")
        subprocess.run(["bun", "-e", script, str(self.root)], check=True,
                       cwd=Path(__file__).resolve().parents[2], timeout=30)
        layout = json.loads((self.root/"sheet.json").read_text(encoding="utf8"))
        path = self.root/"sheet.dxf"
        measured = {}
        verify_geometry(self.path, layout, measured)
        return path, layout, measured

    def test_real_dxf_roundtrip(self):
        path, layout, measured = self.export_dxf(self.sheet(bored_bracket(), SECTION))
        result = verify_dxf(path, layout, measured)
        self.assertGreater(result["nativeDimensions"]["byKind"]["radius"], 0)
        doc = ezdxf.readfile(path)
        self.assertTrue(any(e.dxf.text == "R6" and e.dimtype == 4 for e in doc.modelspace().query("DIMENSION")))
        self.assertEqual(result["total"], len(doc.modelspace()))
        self.assertEqual(result["layers"]["HATCH"], len(layout["section"]["hatch"]))
        self.assertEqual(set(result["entities"]), {"LINE", "CIRCLE", "ARC", "LWPOLYLINE", "TEXT", "DIMENSION"})
        self.assertEqual(result["layers"]["BRANDING"], 1)
        doc.modelspace().delete_entity(doc.modelspace().query("ARC")[0])
        doc.saveas(path)
        with self.assertRaisesRegex(ValueError, "layer counts"):
            verify_dxf(path, layout, measured)

    def test_native_plate(self):
        path, layout, measured = self.export_dxf(self.sheet(mounting_plate()))
        result = verify_dxf(path, layout, measured)
        doc = ezdxf.readfile(path)
        audit = doc.audit()
        self.assertFalse(audit.errors or audit.fixes)
        self.assertEqual(result["nativeDimensions"]["count"], 9)
        self.assertEqual(result["nativeDimensions"]["byKind"],
                         dict(overall=3, step=3, location=2, bore=1))
        style, = result["dimstyles"]
        self.assertAlmostEqual(doc.dimstyles.get(style).dxf.dimlfac,
                               layout["scale"]["denominator"]/layout["scale"]["numerator"])
        self.assertEqual(len(result["dimensionBlocks"]), 9)
        for name in result["dimensionBlocks"]:
            self.assertTrue(name.startswith("*D") and len(doc.blocks[name]))
        self.assertFalse(any(t.dxf.text == "80" for t in doc.modelspace().query("TEXT")))

    def test_native_cylinder_and_blind_depth(self):
        result = verify_dxf(*self.export_dxf(self.sheet(bushing())))
        self.assertGreater(result["nativeDimensions"]["byKind"]["cylinder"], 0)
        blind = Box(50, 36, 20) - Pos(0, 0, 7)*Cylinder(5, 10) - Pos(22, 0, 9)*Box(10, 40, 8)
        args = self.export_dxf(self.sheet(blind))
        self.assertEqual(verify_dxf(*args)["nativeDimensions"]["byKind"]["bore"], 1)

    def test_angle_fallback(self):
        box = Box(30, 20, 12)
        edge, = [e for e in box.edges() if e.center().X > 14 and e.center().Z > 5]
        args = self.export_dxf(self.sheet(chamfer(edge, 3)))
        angle, = verify_dxf(*args)["unsupportedDimensions"]
        self.assertEqual(angle["kind"], "angle")

    def test_corrupt_native_entities(self):
        path, layout, measured = self.export_dxf(self.sheet(mounting_plate()))
        for mutation in ("scale", "point", "text", "block", "duplicate", "type"):
            with self.subTest(mutation=mutation):
                doc = ezdxf.readfile(path)
                model = doc.modelspace()
                dim = model.query("DIMENSION")[0].dxf
                if mutation == "scale":
                    doc.dimstyles.get(dim.dimstyle).dxf.dimlfac *= 2
                elif mutation == "point":
                    dim.defpoint += (1, 0, 0)
                elif mutation == "text":
                    dim.text = "wrong"
                elif mutation == "block":
                    doc.blocks.delete_block(dim.geometry, safe=False)
                elif mutation == "duplicate":
                    model.add_text(dim.text, dxfattribs={"layer": "TEXT"})
                else:
                    dim.dimtype = 33
                bad = self.root/"bad.dxf"
                doc.saveas(bad)
                with self.assertRaises(ValueError):
                    verify_dxf(bad, layout, measured)


if __name__ == "__main__":
    unittest.main()
