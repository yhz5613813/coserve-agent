"""STEP boundary for the independent lab writer. Requires the workbench OCP environment."""
import hashlib
import math
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from OCP.BRep import BRep_Builder
from OCP.TopoDS import TopoDS_Shell

from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
from OCP.gp import gp_Ax3, gp_Cylinder, gp_Dir, gp_Pln, gp_Pnt

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from independent_sheet_source import checked_sheet


class SourceTests(unittest.TestCase):
    def read(self, face, *, stale=False):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'input.step'
            writer = STEPControl_Writer()
            self.assertEqual(writer.Transfer(face, STEPControl_AsIs), IFSelect_RetDone)
            self.assertEqual(writer.Write(str(path)), IFSelect_RetDone)
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            record = dict(source_sha256='stale' if stale else digest, geometry_kind='surface')
            return checked_sheet(record, path)

    def test_translated_plane_and_cylinder_with_offset_parameters(self):
        pos = gp_Ax3(gp_Pnt(8, -5, 14), gp_Dir(1, 2, -4), gp_Dir(2, -1, 0))
        for carrier, radius in [(gp_Pln(pos), None), (gp_Cylinder(pos, 13.25), 13.25)]:
            for u in (.43, 3.82, 6.11):
                face = BRepBuilderAPI_MakeFace(carrier, .05, u+.05, -1.75, 24.).Face()
                patch, corners = self.read(face)
                # Plane U follows the first STEP boundary, which may swap width and height.
                self.assertAlmostEqual(patch['width']*patch['height'], u*(radius or 1)*25.75, places=6)
                if radius:
                    self.assertAlmostEqual(patch['width'], u*radius, places=7)
                self.assertAlmostEqual(math.dist(corners[0][0], corners[1][0]), 2*radius*math.sin(u/2) if radius else patch['width'])
                self.assertAlmostEqual(math.dist(corners[0][0], corners[0][1]), patch['height'])

    def test_reverse_normal_and_reject_more_than_one_face(self):
        axes=gp_Ax3(gp_Pnt(-4,7,2),gp_Dir(3,-2,1))
        face=BRepBuilderAPI_MakeFace(gp_Pln(axes),1.,5.,2.,9.).Face()
        reversed_plane,_=self.read(face.Reversed())
        direction=gp_Dir(*reversed_plane['x_axis']).Crossed(gp_Dir(*reversed_plane['y_axis']))
        self.assertAlmostEqual(direction.Dot(axes.Direction()),-1.)
        cylinder=BRepBuilderAPI_MakeFace(gp_Cylinder(axes,2.),0.,3.,2.,9.).Face()
        with self.assertRaisesRegex(ValueError,'outward'):
            self.read(cylinder.Reversed())
        shell=TopoDS_Shell()
        builder=BRep_Builder()
        builder.MakeShell(shell)
        builder.Add(shell,face)
        builder.Add(shell,cylinder)
        with self.assertRaisesRegex(ValueError,'one STEP face'):
            self.read(shell)

    def test_reject_other_trims_stale_and_solid(self):
        trap = BRepBuilderAPI_MakePolygon(gp_Pnt(0,0,0), gp_Pnt(3,0,0), gp_Pnt(3,4,0), gp_Pnt(1,4,0), True)
        face = BRepBuilderAPI_MakeFace(trap.Wire()).Face()
        with self.assertRaisesRegex(ValueError, 'matching'):
            self.read(face, stale=True)
        with self.assertRaisesRegex(ValueError, 'rectangular'):
            self.read(face)
        with self.assertRaises(ValueError):
            self.read(BRepPrimAPI_MakeBox(3., 4., 5.).Shape())


if __name__ == '__main__':
    unittest.main()

