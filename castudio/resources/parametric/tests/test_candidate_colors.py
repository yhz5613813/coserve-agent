"""Check STEP presentation colors on a mixed, partially styled candidate."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from OCP.BRep import BRep_Builder
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.gp import gp_Pnt
from OCP.IFSelect import IFSelect_RetDone
from OCP.Quantity import Quantity_Color, Quantity_TOC_sRGB
from OCP.STEPCAFControl import STEPCAFControl_Writer
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDocStd import TDocStd_Document
from OCP.TopoDS import TopoDS_Compound
from OCP.XCAFDoc import XCAFDoc_ColorGen, XCAFDoc_DocumentTool
from PIL import Image, ImageChops

PARAMETRIC = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PARAMETRIC))
from reference_views import candidate_colors, load_candidate, render_reference_views
from reference_file import display_colors


class CandidateColorsTest(unittest.TestCase):
    def test_palette_excludes_fallback_and_bounds_the_number_of_display_colors(self):
        self.assertEqual(display_colors(None)["colors"], [])
        palette = display_colors({i: (i / 255, 0, 0, 1) for i in range(12)})
        self.assertEqual((palette["distinct"], len(palette["colors"])), (12, 8))

    def test_solid_face_and_missing_style(self):
        boxes = [BRepPrimAPI_MakeBox(gp_Pnt(x, 0, -2), 4, 2, 4) for x in (-8, -2, 4)]
        compound = TopoDS_Compound()
        builder = BRep_Builder()
        builder.MakeCompound(compound)
        for box in boxes:
            builder.Add(compound, box.Shape())
        doc = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
        shapes = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
        palette = XCAFDoc_DocumentTool.ColorTool_s(doc.Main())
        root = shapes.AddShape(compound, False)
        red, green, blue = (0.8, 0.2, 0.1), (0.1, 0.7, 0.2), (0.2, 0.3, 0.9)
        for shape, rgb in [(boxes[0].Shape(), red), (boxes[0].TopFace(), blue), (boxes[2].Shape(), green)]:
            palette.SetColor(shapes.AddSubShape(root, shape), Quantity_Color(*rgb, Quantity_TOC_sRGB), XCAFDoc_ColorGen)
        writer = STEPCAFControl_Writer()
        self.assertTrue(writer.Transfer(doc))
        with tempfile.TemporaryDirectory() as folder:
            job = Path(folder)
            source = job / "source.step"
            self.assertEqual(writer.Write(str(source)), IFSelect_RetDone)
            model, styles = load_candidate(source)
            colors = candidate_colors(model.root, styles)
            self.assertCountEqual([tuple(round(v, 4) for v in c[:3]) for c in colors.values()],
                                  [red] * 5 + [blue] + [green] * 6)
            self.assertIsNone(candidate_colors(model.bodies[1], styles))
            overview = render_reference_views(model.root, job / "overview.png", view_set="opposite", face_colors=colors)
            with Image.open(overview) as image:
                baseline = image.convert("RGB")
                r, g, _ = image.crop((0, 600, 800, 1150)).convert("RGB").split()
                self.assertGreater(ImageChops.subtract(r, g).getextrema()[1], 60)
                self.assertGreater(ImageChops.subtract(g, r).getextrema()[1], 60)
            marked = render_reference_views(model.root, job / "labels.png", view_set="opposite", face_colors=colors,
                                            labels={3: model.bodies[2]})
            with Image.open(marked) as image:
                changes = ImageChops.difference(baseline, image.convert("RGB")).getbbox()
                self.assertIsNotNone(changes)
                left, top, right, bottom = changes
                self.assertLess(right - left, 80)
                self.assertLess(bottom - top, 80)
                r, g, _ = baseline.crop(changes).split()
                self.assertGreater(ImageChops.subtract(g, r).getextrema()[1], 60)
            camera = dict(position=[0, -30, 0], target=[0, 0, 0], up=[0, 0, 1], height=24)
            (job / "camera.json").write_text(json.dumps(camera), encoding="utf-8")
            subprocess.run([sys.executable, "-B", str(PARAMETRIC / "reference_file.py"),
                            "--candidate-views", "detail", "--include-bodies", "3", "2", "1"], cwd=job, check=True)
            appearance = json.loads((job / "appearance.json").read_text())
            self.assertEqual(appearance["material"], "unknown")
            self.assertEqual(appearance["distinct"], 3)
            self.assertEqual(appearance["colors"], display_colors(colors)["colors"])
            with Image.open(job / "views.png") as image:
                left, middle, right = [image.getpixel((x, 600)) for x in (500, 800, 1100)]
                self.assertGreater(left[0], left[1] + 60)
                self.assertGreater(middle[2], middle[0] + 10)
                self.assertGreater(right[1], right[0] + 60)


if __name__ == "__main__":
    unittest.main()
