"""Local OCP regressions. The two archive checks run when the samples exist."""
import json
import math
from pathlib import Path
import sys
import unittest

import OCP
from OCP.BRep import BRep_Builder
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakePolygon
from OCP.BRepOffsetAPI import BRepOffsetAPI_ThruSections
from OCP.BRepPrimAPI import (BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCone, BRepPrimAPI_MakeCylinder,
                             BRepPrimAPI_MakeSphere, BRepPrimAPI_MakeTorus)
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader
from OCP.TopAbs import TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Shell, TopoDS_Solid
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec, gp_Vec2d

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from independent_step_topology import extract_solid, inspect_solid, prepare_solid, TrimDeviation
from OCP.BRep import BRep_Tool
from OCP.BRepCheck import BRepCheck_Analyzer
from unittest.mock import patch


def tank(version):
    path = ROOT.parents[1] / "归档" / "储罐评审-1218" / version / "AIR_TANK.step"
    if not path.is_file():
        raise unittest.SkipTest(f"Local {version} sample not installed")
    reader = STEPControl_Reader()
    if reader.ReadFile(str(path)) != IFSelect_RetDone or reader.TransferRoots() != 1:
        raise AssertionError("STEP transfer failed")
    return TopoDS.Solid_s(reader.OneShape())


def cut(a, b):
    result = BRepAlgoAPI_Cut(a, b).Shape()
    it = TopExp_Explorer(result, TopAbs_SOLID)
    body = TopoDS.Solid_s(it.Current())
    it.Next()
    if it.More():
        raise AssertionError("Expected one solid")
    return body


def drilled(spherical, shift=0.0):
    stock = BRepPrimAPI_MakeSphere(18) if spherical else BRepPrimAPI_MakeCylinder(18, 24)
    axis = gp_Ax2(gp_Pnt(3, -30, 7), gp_Dir(0, 1, 0))
    solid = cut(stock.Solid(), BRepPrimAPI_MakeCylinder(axis, 3, 65).Solid())
    if shift:
        # Local UV defect between the stations of OCCT's sampled check.
        data = extract_solid(solid)
        h = next(h for h in data.halfedges if h.face == 0 and
                 h.pcurve.DynamicType().Name() == "Geom2d_BSplineCurve")
        pc = h.pcurve.Copy()
        a, b = h.interval
        for fraction in (.011, .015, .019):
            pc.InsertKnot(a+(b-a)*fraction, pc.Degree(), 1e-12)
        index = min(range(1, pc.NbPoles()+1),
                    key=lambda i: pc.Pole(i).Distance(pc.Value(a+(b-a)*.015)))
        pc.SetPole(index, pc.Pole(index).Translated(gp_Vec2d(shift, 0)))
        edge = data.edges[h.edge].shape
        BRep_Builder().UpdateEdge(edge, pc, data.faces[h.face].shape, BRep_Tool.Tolerance_s(edge))
    return solid


class TopologyTests(unittest.TestCase):
    def test_drilled_parts(self):
        for spherical in (True, False):
            with self.subTest(spherical=spherical):
                good = drilled(spherical)
                same, report = prepare_solid(good)
                self.assertTrue(same.IsSame(good))
                self.assertEqual(report["repaired_pcurves"], 0)
                part = drilled(spherical, 1e-5)
                with self.assertRaises(TrimDeviation):
                    inspect_solid(part)
                fixed, report = prepare_solid(part)
                self.assertEqual(report["repaired_pcurves"], 1)
                self.assertFalse(fixed.IsSame(part))
                self.assertTrue(BRepCheck_Analyzer(fixed, True, False, True).IsValid())
                with self.assertRaises(TrimDeviation):
                    inspect_solid(part)

    def test_refuse_large_gap_and_budget(self):
        with self.assertRaises(ValueError):
            prepare_solid(drilled(False, .01))
        part = drilled(False, 1e-5)
        with patch("independent_step_topology._MAX_POINTS", 10):
            with self.assertRaisesRegex(ValueError, "budget"):
                prepare_solid(part)

    def test_prepare_tanks(self):
        for version in ("published", "candidate"):
            solid = tank(version)
            fixed, info = prepare_solid(solid)
            self.assertTrue(BRepCheck_Analyzer(fixed, True, False, True).IsValid())
            self.assertLess(info["max_deviation_mm"], 1e-6)
            if OCP.__version__ == "7.9.3.1":
                self.assertEqual(info["repaired_pcurves"], 15 if version == "published" else 20)
                self.assertFalse(BRepCheck_Analyzer(solid, True, False, True).IsValid())
            json.dumps(info, allow_nan=False)

    def test_tank_candidate(self):
        info = inspect_solid(tank("candidate"))
        print(json.dumps(info, allow_nan=False))
        self.assertEqual((info["faces"], info["edges"], info["shells"]), (33, 88, 1))
        self.assertEqual(info["halfedges"], 176)
        self.assertEqual(info["surfaces"]["revolution"], 4)
        self.assertEqual(info["curves"]["bspline"], 16)

    def test_tank_published(self):
        # The default 7.9.3.1 transfer has erroneous spherical pcurves between
        # sample stations. Other readers may supply genuinely aligned curves.
        solid = tank("published")
        if OCP.__version__ == "7.9.3.1":
            with self.assertRaisesRegex(ValueError, r"PCurve deviation.*4 invalid sides.*0[.]01152") as error:
                inspect_solid(solid)
            print("Published transfer refused:", error.exception)
            return
        try:
            info = inspect_solid(solid)
        except ValueError as exc:
            print("Published transfer refused:", exc)
            self.assertRegex(str(exc), "PCurve deviation")
            return
        self.assertEqual((info["faces"], info["edges"]), (35, 88))
        self.assertLessEqual(info["max_deviation_mm"], 1e-4)

    def test_seams_and_poles(self):
        for maker, name, seams, poles in (
                (BRepPrimAPI_MakeCylinder(3, 8), "cylinder", 1, 0),
                (BRepPrimAPI_MakeSphere(4), "sphere", 1, 2),
                (BRepPrimAPI_MakeCone(3, 0, 6), "cone", 1, 1),
                (BRepPrimAPI_MakeTorus(10, 2), "torus", 2, 0)):
            with self.subTest(name=name):
                info = inspect_solid(maker.Solid())
                self.assertEqual(info["seams"], seams)
                self.assertEqual(info["surfaces"][name], 1)
                self.assertEqual(info["curves"].get("degenerate", 0), poles)
                self.assertEqual(info["halfedges"], 2 * info["edges"] - poles)

    def test_located_through_bore(self):
        blank = BRepPrimAPI_MakeBox(12, 14, 5).Solid()
        axis = gp_Ax2(gp_Pnt(5, 6, -1), gp_Dir(0, 0, 1))
        body = cut(blank, BRepPrimAPI_MakeCylinder(axis, 2, 7).Solid())
        location = gp_Trsf()
        location.SetTranslation(gp_Vec(120, 400, -5))
        data = extract_solid(body.Moved(TopLoc_Location(location)))
        self.assertEqual(sum(not loop.outer for f in data.faces for loop in f.loops), 2)
        for i, h in enumerate(data.halfedges):
            other = data.halfedges[h.twin]
            self.assertEqual((other.twin, other.sign, other.end), (i, -h.sign, h.start))
            t = sum(h.interval)/2
            uv = h.pcurve.Value(t)
            point = data.faces[h.face].surface.Value(uv.X(), uv.Y())
            self.assertGreaterEqual(point.X(), 120)
            self.assertLess(point.Distance(data.edges[h.edge].curve.Value(t)), 1e-7)
            if h.face == other.face:
                self.assertAlmostEqual(uv.Distance(other.pcurve.Value(t)), 2*math.pi)

    def test_sealed_cavity(self):
        body = cut(BRepPrimAPI_MakeBox(20, 20, 20).Solid(),
                   BRepPrimAPI_MakeSphere(gp_Pnt(10, 10, 10), 4).Solid())
        self.assertEqual(inspect_solid(body)["shells"], 2)

    def test_asymmetric_loft(self):
        loft = BRepOffsetAPI_ThruSections(True, False)
        for z, dx, scale in [(0, 0, 1), (3, 1, 1.3), (6, -1, .9), (9, 0, .7)]:
            wire = BRepBuilderAPI_MakePolygon()
            for x, y in [(0, 0), (6, 0), (8, 3), (4, 7), (0, 4)]:
                wire.Add(gp_Pnt(dx+x*scale, y*scale, z))
            wire.Close()
            loft.AddWire(wire.Wire())
        loft.Build()
        info = inspect_solid(loft.Shape())
        self.assertEqual(info["surfaces"], {"bspline": 5, "plane": 2})
        self.assertEqual(info["halfedges"], 30)

    def test_bad_solid(self):
        box = BRepPrimAPI_MakeBox(2, 3, 4)
        for shape in (None, TopoDS_Solid(), box.Shell(), BRepPrimAPI_MakeBox(2, 3, 4).Solid().Reversed()):
            with self.assertRaises(ValueError):
                inspect_solid(shape)

    def test_open_duplicate_and_reversed_face(self):
        faces = [f.shape for f in extract_solid(BRepPrimAPI_MakeBox(2, 3, 4).Solid()).faces]
        for items in (faces[1:], faces + faces[:1], [faces[0].Reversed()] + faces[1:]):
            builder = BRep_Builder()
            solid, shell = TopoDS_Solid(), TopoDS_Shell()
            builder.MakeShell(shell)
            for face in items:
                builder.Add(shell, face)
            builder.MakeSolid(solid)
            builder.Add(solid, shell)
            with self.assertRaises(ValueError):
                inspect_solid(solid)

    def test_intersecting_shells(self):
        builder = BRep_Builder()
        body = TopoDS_Solid()
        builder.MakeSolid(body)
        builder.Add(body, BRepPrimAPI_MakeBox(10, 10, 10).Shell())
        # A reversed cavity crosses the stock boundary.
        builder.Add(body, BRepPrimAPI_MakeBox(gp_Pnt(2, 2, 5), 4, 4, 8).Shell().Reversed())
        with self.assertRaises(ValueError):
            inspect_solid(body)

    def test_duplicate_seam_side(self):
        shape = BRepPrimAPI_MakeCylinder(3, 6).Solid()
        data = extract_solid(shape)
        h = next(h for h in data.halfedges if data.halfedges[h.twin].face == h.face)
        BRep_Builder().UpdateEdge(data.edges[h.edge].shape, h.pcurve, h.pcurve,
                                  data.faces[h.face].shape, 1e-7)
        with self.assertRaises(ValueError):
            inspect_solid(shape)

    def test_wrong_same_parameter_flag(self):
        shape = BRepPrimAPI_MakeBox(1, 2, 3).Solid()
        edge = extract_solid(shape).edges[0].shape
        BRep_Builder().SameParameter(edge, False)
        with self.assertRaises(ValueError):
            inspect_solid(shape)

    def test_damaged_pcurve(self):
        shape = BRepPrimAPI_MakeBox(2, 3, 4).Solid()
        data = extract_solid(shape)
        h = data.halfedges[0]
        pc = h.pcurve.Translated(gp_Vec2d(0.1, 0.1))
        BRep_Builder().UpdateEdge(data.edges[h.edge].shape, pc, data.faces[h.face].shape, 1e-7)
        with self.assertRaises(ValueError):
            inspect_solid(shape)


if __name__ == "__main__":
    unittest.main()
