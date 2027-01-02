"""Run with OCP for STEP topology and reversed-face cases, or alone for the span certificates."""
from copy import deepcopy
import hashlib
from importlib.util import find_spec
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from independent_spline_seams import _boundary, _certify, check_seams


def strip(xs, weights, height=0, basis=None):
    points = [[(x, y, height) for y in (0, 2)] for x in xs]
    return points, [[w, w] for w in weights], basis


class BoundaryTests(unittest.TestCase):
    def test_different_rational_denominators_and_reversed_elevated_axis(self):
        # The quadratic represents the line x=t with denominator 1+t.
        a = strip([0, 1], [1, 1])
        b = strip([1, 1/3, 0], [2, 1.5, 1])
        left = _boundary(a, strip([0, 1], [1, 1], 4), (0, 0, False))
        moved = strip([1, 1/3, 0], [2, 1.5, 1], 4)
        _certify(left, _boundary(b, moved, (0, 0, True)), 1)
        moved[0][1][0] = (1/3, 0, 4.00001)
        with self.assertRaisesRegex(ValueError, 'edge 1'):
            _certify(left, _boundary(b, moved, (0, 0, True)), 1)

    def test_coincident_endpoints_and_same_locus_do_not_prove_correspondence(self):
        a = strip([0, 1], [1, 1])
        b = strip([0, 0, 1], [1, 1, 1])
        left = _boundary(a, a, (0, 0, False))
        with self.assertRaisesRegex(ValueError, 'edge 2'):
            _certify(left, _boundary(b, b, (0, 0, False)), 2)

    def test_new_breaks_and_a_local_gap_inside_a_short_span(self):
        basis = dict(u_degree=2, u_knots=[0, .37, .37000001, 1], u_mults=[3, 2, 2, 3],
                     v_degree=1, v_knots=[0, 1], v_mults=[2, 2])
        xs = [0, .185, .37, .370000005, .37000001, .685000005, 1]
        a = strip([0, 1], [1, 1])
        b = strip(xs, [1]*7, basis=basis)
        left = _boundary(a, a, (0, 0, False))
        _certify(left, _boundary(b, b, (0, 0, False)), 3)
        moved = deepcopy(b)
        moved[0][3][0] = (xs[3], 0, .1)
        with self.assertRaisesRegex(ValueError, 'edge 3'):
            _certify(left, _boundary(b, moved, (0, 0, False)), 3)


@unittest.skipUnless(find_spec('OCP'), 'Requires OCP for STEP transfer')
class SharedTopologyTests(unittest.TestCase):
    def publication(self, *, sewn):
        from OCP.BRep import BRep_Builder
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_Sewing
        from OCP.Geom import Geom_BezierSurface
        from OCP.GeomConvert import GeomConvert
        from OCP.IFSelect import IFSelect_RetDone
        from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
        from OCP.TColgp import TColgp_Array2OfPnt
        from OCP.TColStd import TColStd_Array2OfReal
        from OCP.TopoDS import TopoDS_Compound
        from OCP.gp import gp_Pnt
        from independent_sheet_source import checked_spline_set

        faces = []
        for start in (-10, 0):
            points = TColgp_Array2OfPnt(1, 2, 1, 4)
            weights = TColStd_Array2OfReal(1, 2, 1, 4)
            for i, x in enumerate((start, start+10), 1):
                for j, (z, w) in enumerate(((0, 1), (3, .75), (-1, 1.25), (2, 1)), 1):
                    points.SetValue(i, j, gp_Pnt(x, 4*j, z+x/10))
                    weights.SetValue(i, j, w)
            spline = GeomConvert.SurfaceToBSplineSurface_s(Geom_BezierSurface(points, weights))
            if start == 0:
                spline.IncreaseDegree(2, 4)
                spline.InsertVKnot(.23, 2, 0.)
                spline.ExchangeUV()
            faces.append(BRepBuilderAPI_MakeFace(spline, 1e-7).Face())
        if sewn:
            sewing = BRepBuilderAPI_Sewing()
            for face in faces:
                sewing.Add(face)
            sewing.Perform()
            self.assertEqual(sewing.NbContigousEdges(), 1)
            shape = sewing.SewedShape()
        else:
            builder, shape = BRep_Builder(), TopoDS_Compound()
            builder.MakeCompound(shape)
            for face in faces:
                builder.Add(shape, face)
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        step = Path(folder.name) / 'shared.step'
        writer = STEPControl_Writer()
        self.assertEqual(writer.Transfer(shape, STEPControl_AsIs), IFSelect_RetDone)
        self.assertEqual(writer.Write(str(step)), IFSelect_RetDone)
        data = step.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        record = dict(engine='cadflow', source_sha256=digest, sourceHash='a'*64,
                      artifacts=[dict(path=step.name, size=len(data), hash=digest)])
        return record, step, checked_spline_set(record, step)

    def test_sewn_rational_sides_accept_common_motion_and_reject_an_interior_gap(self):
        record, step, patches = self.publication(sewn=True)
        moved = deepcopy(patches)
        for points, _, _ in moved:
            for row in points:
                for j, (x, y, z) in enumerate(row):
                    row[j] = (x, y, z+2+y/4)
        self.assertEqual(check_seams(record, step, patches, moved), 1)
        for patch in moved:
            broken = deepcopy(patch)
            for row in broken[0]:
                for j, (x, y, z) in enumerate(row):
                    if abs(x) < 1e-9 and 4.001 < y < 15.999:
                        row[j] = (x, y, z+.1)
            with self.assertRaisesRegex(ValueError, 'Shared spline edge'):
                check_seams(record, step, patches, [broken if item is patch else item for item in moved])
        with self.assertRaisesRegex(ValueError, 'reordered'):
            check_seams(record, step, patches[::-1], moved[::-1])
        changed = deepcopy(moved)
        changed[0][1][0][0] *= 2
        with self.assertRaisesRegex(ValueError, 'weights'):
            check_seams(record, step, patches, changed)

    def test_unsewn_adjacent_sheets_have_no_topological_constraint(self):
        record, step, patches = self.publication(sewn=False)
        moved = deepcopy(patches)
        for row in moved[0][0]:
            for j, (x, y, z) in enumerate(row):
                row[j] = (x, y, z+1)
        self.assertEqual(check_seams(record, step, patches, moved), 0)


if __name__ == '__main__':
    unittest.main()
