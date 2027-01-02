"""Contact dimension on real OCCT solids."""
import math
import unittest
from unittest.mock import patch

from test_cad_inspect import box, compound
import cad_inspect as cad
from contact_patch import contact_patch
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.gp import gp_Pnt


class ContactPatchTests(unittest.TestCase):
    def test_trimmed_face_counted_once_in_either_order(self):
        base = BRepPrimAPI_MakeBox(gp_Pnt(-3, -3, -1), 6, 6, 1).Shape()
        disk = BRepPrimAPI_MakeCylinder(2, 3).Shape()
        faces = cad._shapes(compound(base, disk), cad.TopAbs_FACE)
        support = [i for i, face in enumerate(faces) if cad._bbox(face)["min"][2] == cad._bbox(face)["max"][2] == 0]
        for pair in ((base, disk), (disk, base)):
            result = contact_patch(*pair, faces=faces)
            self.assertEqual(result["kind"], "face")
            self.assertAlmostEqual(result["areaMm2"], 4 * math.pi)
            self.assertEqual(result["facePair"], support if pair[0] is base else support[::-1])
        self.assertNotIn("facePair", contact_patch(base, disk, faces=[]))

    def test_partial_edge_and_corner(self):
        for z, kind in ((1, "edge"), (4, "point")):
            other = BRepPrimAPI_MakeBox(gp_Pnt(2, 3, z), 2, 3, 4).Shape()
            self.assertEqual(contact_patch(box(), other), dict(kind=kind, areaMm2=0.0))

    def test_gap_overlap_and_multiple_solids_are_inconclusive(self):
        for other in (box(shift=2.0000005), box(shift=1), compound(box(shift=2), box(shift=5))):
            self.assertEqual(contact_patch(box(), other), dict(kind="unknown", areaMm2=None))

    def test_unmeasurable_face_does_not_fall_through_to_edges(self):
        with patch("cad_inspect.measure_shape_mass_rtuple", return_value=(math.nan, None)):
            self.assertEqual(contact_patch(box(), box(shift=2)), dict(kind="unknown", areaMm2=None))


if __name__ == "__main__":
    unittest.main()
