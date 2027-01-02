"""Check actual STEP placement, including equal-volume mistakes invisible in aggregate metrics."""
from dataclasses import replace
import math
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

from OCP.BRep import BRep_Builder
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
from OCP.TopoDS import TopoDS_Compound
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from independent_brep import _body, verify_material
from independent_model import Feature


class MaterialTest(unittest.TestCase):
    def step(self, shape):
        writer = STEPControl_Writer()
        self.assertEqual(writer.Transfer(shape, STEPControl_AsIs), IFSelect_RetDone)
        with TemporaryDirectory() as folder:
            path = Path(folder) / 'part.step'
            self.assertEqual(writer.Write(str(path)), IFSelect_RetDone)
            return path.read_bytes()

    def test_small_bore_shift_below_material_floor_away_from_seam(self):
        stock = BRepPrimAPI_MakeBox(100, 100, 5).Shape()
        axis = gp_Ax2(gp_Pnt(12, 17, 4.995), gp_Dir(0, 0, 1))
        cut = BRepAlgoAPI_Cut(stock, BRepPrimAPI_MakeCylinder(axis, .1, .01).Shape()).Shape()
        data = self.step(cut)
        blank = Feature('Pad', 'box', (100, 100), 5, 50, 50)
        bore = Feature('Pocket', 'cylinder', (.1,), .005, 12, 17, 4.995)
        verify_material(data, [blank, replace(bore, y=17.00009)])
        with self.assertRaisesRegex(ValueError, 'boundary'):
            verify_material(data, [blank, replace(bore, y=17.0002)])

    def test_local_recess_checks_both_directions(self):
        stock = BRepPrimAPI_MakeBox(100, 100, 5).Shape()
        tool = BRepPrimAPI_MakeBox(gp_Pnt(12, 17, 4.999), .02, .02, .002).Shape()
        cut = BRepAlgoAPI_Cut(stock, tool).Shape()
        blank = Feature('Pad', 'box', (100, 100), 5, 50, 50)
        recess = Feature('Pocket', 'box', (.02, .02), .001, 12.01, 17.01, 4.999)
        for actual, claimed in [(stock, [blank, recess]), (cut, [blank])]:
            with self.subTest(features=len(claimed)), self.assertRaisesRegex(ValueError, 'boundary'):
                verify_material(self.step(actual), claimed)

    def test_diagonal_corner_shift_exceeds_limit_only_at_endpoints(self):
        stock = BRepPrimAPI_MakeBox(100, 100, 5).Shape()
        tool = BRepPrimAPI_MakeBox(gp_Pnt(12, 17, 4.99), .2, .2, .02).Shape()
        data = self.step(BRepAlgoAPI_Cut(stock, tool).Shape())
        blank = Feature('Pad', 'box', (100, 100), 5, 50, 50)
        recess = Feature('Pocket', 'box', (.2, .2), .01, 12.1, 17.1, 4.99)
        verify_material(data, [blank, replace(recess, x=12.10008)])
        with self.assertRaisesRegex(ValueError, 'boundary'):
            verify_material(data, [blank, replace(recess, x=12.10008, y=17.10008)])

    def test_split_circular_rims_and_rotated_seams_are_the_same_boundary(self):
        halves = []
        for sign in (-1, 1):
            axis = gp_Ax2(gp_Pnt(2, 4, -3), gp_Dir(0, 0, 1), gp_Dir(0, sign, 0))
            halves.append(BRepPrimAPI_MakeCylinder(axis, 7, 8, math.pi).Shape())
        data = self.step(BRepAlgoAPI_Fuse(*halves).Shape())
        verify_material(data, [Feature('Pad', 'cylinder', (7,), 8, 2, 4, -3)])

    def test_temporary_compounds_require_one_child_at_each_level(self):
        def compound(*children):
            builder = BRep_Builder()
            result = TopoDS_Compound()
            builder.MakeCompound(result)
            for child in children:
                builder.Add(result, child)
            return result

        solid = BRepPrimAPI_MakeBox(2, 3, 4).Shape()
        self.assertTrue(_body(compound(compound(solid))).IsSame(solid))
        with self.assertRaisesRegex(ValueError, 'Empty STEP body'):
            _body(compound(compound()))
        with self.assertRaisesRegex(ValueError, 'Expected one solid without other components'):
            _body(compound(compound(solid, BRepPrimAPI_MakeBox(1, 2, 3).Shape())))

    def test_small_top_blind_hole_on_shifted_stock(self):
        stock = BRepPrimAPI_MakeBox(gp_Pnt(-430, -510, 13), 1000, 1000, 1000).Shape()
        axis = gp_Ax2(gp_Pnt(-11, 17, 1014), gp_Dir(0, 0, -1))
        cut = BRepAlgoAPI_Cut(stock, BRepPrimAPI_MakeCylinder(axis, 1.8, 9).Shape()).Shape()
        data = self.step(cut)
        blank = Feature('Pad', 'box', (1000, 1000), 1000, 70, -10, 13)
        pocket = Feature('Pocket', 'cylinder', (1.8,), 8, -11, 17, 1005)
        result = verify_material(data, [blank, pocket])
        self.assertLess(result['extra_mm3'] + result['missing_mm3'], 1e-6)
        for wrong in (replace(pocket, x=11), replace(pocket, start=13)):
            with self.subTest(wrong=wrong), self.assertRaisesRegex(ValueError, 'material distribution'):
                verify_material(data, [blank, wrong])


if __name__ == '__main__':
    unittest.main()
