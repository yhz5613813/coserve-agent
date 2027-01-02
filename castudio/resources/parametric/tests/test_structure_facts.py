import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.gp import gp_Ax1, gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(Path(__file__).resolve().parent)]
import structure_facts as facts
from test_cad_inspect import compound, write_step


def box(x, y, z, dx, dy, dz):
    return BRepPrimAPI_MakeBox(gp_Pnt(x, y, z), dx, dy, dz).Solid()


def turned(shape, degrees):
    move = gp_Trsf()
    move.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(0, 0, 1)), degrees * 3.141592653589793 / 180)
    return BRepBuilderAPI_Transform(shape, move, True).Shape()


class StructureFactsTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)

    def measure(self, shapes, seconds=10):
        path = Path(self.directory.name) / "part.step"
        write_step(compound(*shapes), path)
        return facts.facts(str(path), seconds)

    def test_repeated_pairs_are_all_counted_from_one_measurement(self):
        rail = box(0, 0, 0, 2000, 40, 40)
        posts = [box(50 + 100 * i, 10, 20, 20, 20, 300) for i in range(18)]
        result = self.measure([rail, *posts])["structure"]
        overlaps = result["overlaps"]
        self.assertEqual((overlaps["pairs"], overlaps["candidatePairs"], overlaps["complete"]), (18, 18, True))
        self.assertAlmostEqual(overlaps["totalMm3"], 18 * 20 * 20 * 20, delta=1)
        self.assertEqual(result["groups"]["count"], 1)

    def test_equal_posts_share_one_family(self):
        plates = [box(100 * i, 0, 0, 60, 60, 10) for i in range(12)]
        pins = [BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(100 * i + 30, 30, -5), gp_Dir(0, 0, 1)), 4, 30).Solid() for i in range(12)]
        overlaps = self.measure([*plates, *pins])["structure"]["overlaps"]
        self.assertEqual((overlaps["pairs"], overlaps["measuredPairs"], overlaps["top"][0]["same"]), (12, 1, 12))

    def test_opposite_slants_of_equal_size_are_measured_separately(self):
        base = box(-5, -400, 0, 10, 20, 50)
        slants = [turned(box(-5, -300, 0, 10, 600, 20), a) for a in (30, -30)]
        rows = self.measure([base, *slants])
        self.assertEqual([r["dir"][2] for r in rows["layout"][1:]], [0, 0])
        self.assertNotEqual(rows["layout"][1]["dir"], rows["layout"][2]["dir"])
        self.assertEqual(rows["structure"]["overlaps"]["pairs"], 1)

    def test_sliding_clearance_is_a_separate_group_with_its_gap(self):
        outer = BRepAlgoAPI_Cut(box(0, 0, 0, 80, 400, 64), box(6, -1, 6, 68, 402, 52)).Shape()
        inner = box(9, 0, 9, 62, 500, 46)
        groups = self.measure([outer, inner])["structure"]["groups"]
        self.assertEqual((groups["count"], groups["complete"]), (2, True))
        self.assertAlmostEqual(groups["items"][0]["nearest"]["gapMm"], 3, places=3)

    def test_running_out_of_time_reports_partial_coverage(self):
        result = self.measure([box(0, 0, 0, 100, 100, 100), box(50, 50, 50, 100, 100, 100)], seconds=0)["structure"]
        self.assertEqual((result["overlaps"]["checkedPairs"], result["overlaps"]["candidatePairs"]), (0, 1))
        self.assertFalse(result["overlaps"]["complete"])
        self.assertFalse(result["groups"]["complete"])

    def test_stdin_report(self):
        path = Path(self.directory.name) / "part.step"
        write_step(box(0, 0, 0, 10, 10, 10), path)
        run = subprocess.run([sys.executable, "-B", str(ROOT / "structure_facts.py")], capture_output=True, check=True,
                             input=json.dumps(dict(after=str(path), seconds=5)).encode())
        report = json.loads(run.stdout.decode().splitlines()[-1])
        self.assertEqual(report["structure"]["groups"]["count"], 1)
        self.assertEqual(report["layout"][0]["max"], [10, 10, 10])


if __name__ == "__main__":
    unittest.main()
