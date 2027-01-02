"""Focused connection sampling checks for the packaged CAD interpreter."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.gp import gp_Pnt

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "resources/parametric"))
import change_evidence as evidence


def box(x):
    return BRepPrimAPI_MakeBox(gp_Pnt(x, 0, 0), 10, 10, 10).Shape()


def inspect(after, before=None, pairs=None):
    def load(shapes):
        root = evidence.cad.TopoDS_Compound()
        builder = evidence.cad.BRep_Builder()
        builder.MakeCompound(root)
        for shape in shapes:
            builder.Add(root, shape)
        return {"input_units": ["mm"]}, evidence.cad.index_shape_rbrepmodel(root)

    with patch.object(evidence.cad, "load_step", load):
        return evidence.evidence(after, before, pairs)


class Connections(unittest.TestCase):
    def test_distinguishes_a_moved_flat_part_from_a_curved_replacement(self):
        flat = inspect([box(5)], [box(0)])["changes"]
        self.assertTrue(flat["changedFacesAllPlanar"])
        self.assertTrue(flat["sameVolumeAreaPairs"])
        curved = inspect([BRepPrimAPI_MakeCylinder(4, 10).Shape()], [box(0)])["changes"]
        self.assertFalse(curved["changedFacesAllPlanar"])
        self.assertFalse(curved["sameVolumeAreaPairs"])

    def test_reordered_solids_lose_a_touch_and_gain_an_overlap(self):
        result = inspect([box(30), box(21), box(0)], [box(0), box(10), box(30)])
        samples = {s["kind"]: s for s in result["connections"]["samples"]}
        self.assertEqual(samples["lostContact"]["beforePair"], [2, 1])
        self.assertEqual(samples["lostContact"]["pair"], [2, 3])
        self.assertAlmostEqual(samples["lostContact"]["distance_mm"], 11)
        self.assertAlmostEqual(samples["newOverlap"]["intersection_mm3"], 100)
        self.assertEqual(result["coverage"]["candidatePairs"], 1)
        self.assertTrue(result["coverage"]["complete"])

    def test_rotating_clearance_is_only_a_distance_observation(self):
        shaft = BRepPrimAPI_MakeCylinder(4, 10).Shape()
        sleeve = evidence.cad.BRepAlgoAPI_Cut(BRepPrimAPI_MakeCylinder(8, 10).Shape(),
                                            BRepPrimAPI_MakeCylinder(5, 10).Shape()).Shape()
        result = inspect([shaft, sleeve])
        sample, = result["connections"]["samples"]
        self.assertEqual(sample["kind"], "gap")
        self.assertAlmostEqual(sample["distance_mm"], 1)
        self.assertNotIn("warning", result)

    def test_remaining_gap_and_explicit_pair_scope(self):
        shapes = [box(0), box(11)]
        result = inspect(shapes, [box(0), box(12)])
        sample, = result["connections"]["samples"]
        self.assertEqual(sample["kind"], "remainingGap")
        self.assertAlmostEqual(sample["beforeDistanceMm"], 2)
        self.assertAlmostEqual(sample["distance_mm"], 1)
        explicit = inspect(shapes, pairs=[[2, 1]])
        self.assertEqual(explicit["contacts"][0]["pair"], [2, 1])
        self.assertNotIn("coverage", explicit)
        self.assertNotIn("connections", explicit)

    def test_split_and_equidistant_repeats_leave_mapping_unknown(self):
        for before in ([box(0), box(10)], [box(0), box(-10), box(10)]):
            result = inspect([box(0), box(20), box(20)], before)
            self.assertEqual(result["connections"]["mapping"], "unknown")
            self.assertEqual(result["connections"]["samples"], [])

    def test_initial_gaps_do_not_expand_overlap_coverage(self):
        result = inspect([box(0), box(10), box(41), box(51)])
        self.assertEqual(result["coverage"]["checkedPairs"], 0)
        self.assertAlmostEqual(result["connections"]["samples"][0]["distance_mm"], 21)
        with patch.object(evidence, "AUTO_SECONDS", 0):
            limited = inspect([box(0), box(20)])
        self.assertTrue(limited["connections"]["timedOut"])
        self.assertEqual(limited["connections"]["samples"], [])


if __name__ == "__main__":
    unittest.main()
