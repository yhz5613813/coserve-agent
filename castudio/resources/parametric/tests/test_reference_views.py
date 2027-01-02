"""Exercise the shipped offscreen renderer on a real flange with three holes."""
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from OCP.BRep import BRep_Builder
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.gp import gp_Dir, gp_Pln, gp_Pnt
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader
from OCP.TopoDS import TopoDS_Compound
from PIL import Image, ImageChops

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from reference_views import render_detail, render_reference_views

STEP = Path(__file__).resolve().parents[3] / "tests/fixtures/stepped-boss.step"


class ReferenceViewsTest(unittest.TestCase):
    def test_labels_follow_rolled_bottom_and_perspective(self):
        shape = TopoDS_Compound()
        builder = BRep_Builder()
        builder.MakeCompound(shape)
        for x in (-10, 4):
            plate = BRepPrimAPI_MakeBox(gp_Pnt(x, -3, 0), 6, 6, 0.2).Shape()
            builder.Add(shape, plate)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            camera = dict(position=[0, 0, 40], target=[0, 0, 0], up=[0, 1, 0], viewAngle=30)
            for render, options, center in [
                (render_reference_views, dict(view_set="opposite"), (1385, 300)),
                (render_detail, dict(camera=camera), (1194, 600)),
            ]:
                plain = render(shape, root / f"{render.__name__}.png", **options)
                marked = render(shape, root / f"{render.__name__}-marked.png", labels={2: plate}, **options)
                with Image.open(plain) as before, Image.open(marked) as after:
                    changes = ImageChops.difference(before.convert("RGB"), after.convert("RGB"))
                    x, y = center
                    self.assertIsNotNone(changes.crop((x-8, y-8, x+8, y+8)).getbbox())
                    left, top, right, bottom = changes.getbbox()
                    self.assertGreater(left, x-12)
                    self.assertLess(right, x+55)
                    self.assertGreater(top, y-55)
                    self.assertLess(bottom, y+12)

    def test_flange_projections(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "views.png"
            reader = STEPControl_Reader()
            self.assertEqual(reader.ReadStream("reference.step", io.BytesIO(STEP.read_bytes())), IFSelect_RetDone)
            self.assertGreater(reader.TransferRoots(), 0)
            render_reference_views(reader.OneShape(), output)
            with Image.open(output) as image:
                self.assertEqual((image.format, image.size), ("PNG", (1600, 1200)))
                bounds = []
                for x, y in ((0, 0), (800, 0), (0, 600), (800, 600)):
                    tile = image.crop((x, y, x + 800, y + 550)).convert("L")
                    background = tile.crop((0, 0, 1, tile.height)).resize(tile.size)
                    left, top, right, bottom = ImageChops.difference(tile, background).point(lambda v: 255 if v > 10 else 0).getbbox()
                    bounds.append((right - left, bottom - top))
                iso, top, front, right = bounds
                self.assertGreater(top[1], iso[1])
                self.assertGreater(iso[1], front[1])
                self.assertGreater(front[0], right[0])
                self.assertAlmostEqual(front[1], right[1], delta=2)
                # The central bore is open from above and occluded from the front.
                gray = image.convert("L")
                self.assertAlmostEqual(gray.getpixel((1200, 300)), gray.getpixel((800, 300)), delta=3)
                self.assertLess(gray.getpixel((400, 900)), gray.getpixel((0, 900)) - 10)

    def test_edge_on_sheet(self):
        plane = gp_Pln(gp_Pnt(), gp_Dir(0, 0, 1))
        sheet = BRepBuilderAPI_MakeFace(plane, 0, 100, 0, 60).Shape()
        with tempfile.TemporaryDirectory() as folder:
            render_reference_views(sheet, Path(folder) / "sheet.png")

    def test_missing_right_view(self):
        with tempfile.TemporaryDirectory() as folder, patch("reference_views.render_shape_views_rpath") as render:
            output = Path(folder) / "views.png"
            frame = Image.linear_gradient("L").resize((1600, 1200)).convert("RGB")
            for point in ((400, 300), (1200, 300), (400, 900), (820, 1180)):
                frame.putpixel(point, (0, 0, 0))
            render.side_effect = lambda *args, **kwargs: frame.save(output)
            with self.assertRaisesRegex(ValueError, "right"):
                render_reference_views(object(), output)


if __name__ == "__main__":
    unittest.main()
