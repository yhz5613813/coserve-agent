"""Check screen directions, framing and occlusion from rendered geometry."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
from PIL import Image, ImageChops

WORKER = Path(__file__).resolve().parents[1] / "reference_file.py"


def offset_part(path, radius=8):
    block = BRepPrimAPI_MakeBox(gp_Pnt(-50, -40, -30), 100, 80, 60).Shape()
    for start, direction in [((-24, -50, 14), (0, 1, 0)), ((21, -18, -40), (0, 0, 1)), ((-60, 18, -12), (1, 0, 0))]:
        axis = gp_Ax2(gp_Pnt(*start), gp_Dir(*direction))
        block = BRepAlgoAPI_Cut(block, BRepPrimAPI_MakeCylinder(axis, 5, 120).Shape()).Shape()
    button = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(-24, -50, -12), gp_Dir(0, 1, 0)), radius, 10)
    part = BRepAlgoAPI_Fuse(block, button.Shape()).Shape()
    writer = STEPControl_Writer()
    if writer.Transfer(part, STEPControl_AsIs) != IFSelect_RetDone or writer.Write(str(path)) != IFSelect_RetDone:
        raise RuntimeError("Could not write offset fixture")


class CandidateViewsTest(unittest.TestCase):
    def detail(self, root, name, camera, error=None, bodies=None, extra=()):
        job = root / name
        job.mkdir()
        (job / "source.step").write_bytes((root / "source.step").read_bytes())
        (job / "camera.json").write_text(json.dumps(camera), encoding="utf-8")
        selection = [] if bodies is None else ["--include-bodies", *map(str, bodies)]
        result = subprocess.run([sys.executable, "-B", str(WORKER), "--candidate-views", "detail", *selection, *extra],
                                cwd=job, capture_output=True, text=True)
        self.assertFalse((job / "geometry.json").exists())
        if error:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)
            self.assertFalse((job / "views.png").exists())
            return
        self.assertEqual(result.returncode, 0, result.stderr)
        with Image.open(job / "views.png") as image:
            self.assertEqual((image.format, image.size), ("PNG", (1600, 1200)))
            return image.convert("L")

    def test_isolate_occluded_bodies_in_model_coordinates(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            writer = STEPControl_Writer()
            # A foreground plate covers two blocks centered at X=94 and X=106.
            for x, y, width in [(80, -10, 40), (92, 0, 4), (104, 0, 4)]:
                box = BRepPrimAPI_MakeBox(gp_Pnt(x, y, 48), width, 2, 4).Shape()
                self.assertEqual(writer.Transfer(box, STEPControl_AsIs), IFSelect_RetDone)
            self.assertEqual(writer.Write(str(root / "source.step")), IFSelect_RetDone)
            camera = dict(position=[100, -30, 50], target=[100, 0, 50], up=[0, 0, 1], height=24)
            full = self.detail(root, "full", camera)
            pair = self.detail(root, "pair", camera, bodies=[3, 2])
            single = self.detail(root, "single", camera, bodies=[3])
            for view, expected in [(full, [True, True, True]), (pair, [True, False, True]), (single, [False, False, True])]:
                background = view.getpixel((800, 100))
                self.assertEqual([view.getpixel((x, 600)) < background - 10 for x in (500, 800, 1100)], expected)
            self.detail(root, "missing", camera, "outside this STEP", bodies=[2, 4])
            filtered = self.detail(root, "filtered", camera, extra=["--exclude-bodies", "1"])
            self.assertIsNone(ImageChops.difference(pair, filtered).getbbox())
            marked = self.detail(root, "marked", camera, extra=["--exclude-bodies", "1", "--label-bodies", "3"])
            changed = ImageChops.difference(filtered, marked)
            self.assertIsNotNone(changed.crop((1090, 590, 1110, 610)).getbbox())
            self.assertIsNone(changed.crop((0, 0, 1000, 1200)).getbbox())
            self.detail(root, "covered", camera, "not visible", extra=["--label-bodies", "1", "3"])
            self.detail(root, "none", camera, "No bodies left", extra=["--exclude-bodies", "1", "2", "3"])
            self.detail(root, "wrong", camera, "outside this STEP", extra=["--label-bodies", "4"])
            self.detail(root, "excluded", camera, "within the selected", extra=["--exclude-bodies", "1", "--label-bodies", "1"])
            self.detail(root, "duplicate", camera, "unique positive", extra=["--label-bodies", "2", "2"])
            self.detail(root, "negative", camera, "unique positive", extra=["--exclude-bodies", "-1"])

    def test_detail(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            offset_part(root / "source.step")
            pose = dict(position=[-24, -110, -12], target=[-24, -50, -12], up=[0, 0, 1])
            front = self.detail(root, "front", dict(pose, height=24))
            # At 50 pixels/mm the circular rim crosses the center row 400 pixels either side.
            for x in (400, 1200):
                self.assertLess(front.crop((x - 4, 598, x + 4, 602)).getextrema()[0], front.getpixel((800, 600)) - 20)
            rear = self.detail(root, "rear", dict(pose, position=[-24, 110, -12], height=24))
            lo, hi = rear.getextrema()
            self.assertLessEqual(hi - lo, 3)
            perspective = self.detail(root, "perspective", dict(pose, position=[4, -110, 8], viewAngle=24))
            self.assertIsNotNone(ImageChops.difference(front, perspective).getbbox())

    def test_detail_rejects_invalid_views(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            offset_part(root / "source.step")
            pose = dict(position=[0, -110, 0], target=[0, 0, 0], up=[0, 0, 1], height=10)
            self.detail(root, "empty", dict(pose, position=[100, -110, 0], target=[100, 0, 0]), "No candidate geometry")
            self.detail(root, "inside", dict(pose, position=[0, -10, 0]), "Move the camera back")
            self.detail(root, "parallel", dict(pose, up=[0, 1, 0]), "nonparallel")
            self.detail(root, "both", dict(pose, viewAngle=30), "exactly one")

    def test_worker_projections(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            offset_part(root / "source.step")
            for mode, sign in (("primary", 1), ("opposite", -1)):
                job = root / mode
                job.mkdir()
                (job / "source.step").write_bytes((root / "source.step").read_bytes())
                subprocess.run([sys.executable, "-B", str(WORKER), "--candidate-views", mode], cwd=job, check=True)
                self.assertFalse((job / "geometry.json").exists())
                with Image.open(job / "views.png") as image:
                    self.check_views(image, sign)

    def check_views(self, image, sign):
        # Bounding box center is (0, -5, 0). Measure scale from the projected width.
        for x, y, width, dx, up in [(800, 0, 100, 21, -13 * sign), (0, 600, 100, -24 * sign, 14),
                                    (800, 600, 90, 23 * sign, -12)]:
            tile = image.crop((x, y, x + 800, y + 550)).convert("L")
            background = tile.crop((0, 0, 1, 550)).resize(tile.size)
            diff = ImageChops.difference(tile, background)
            left, _, right, _ = diff.point(lambda v: 255 if v > 10 else 0).getbbox()
            scale = (right - left) / width
            u, v = round(400 + dx * scale), round(300 - up * scale)
            self.assertLessEqual(diff.getpixel((u, v)), 3)
            self.assertGreater(diff.getpixel((800 - u, v)), 10)
            self.assertGreater(diff.getpixel((u, 600 - v)), 10)
            if x == 0:
                # Only the front face has an offset button below the bore.
                z = round(300 + 12 * scale)
                radius = round(10 * scale)
                for center in (u, 800 - u):
                    lo, hi = tile.crop((center - radius, z - 2, center + radius, z + 2)).getextrema()
                    self.assertEqual(hi - lo > 10, sign == 1 and center == u)
