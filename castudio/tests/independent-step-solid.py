"""Run with the internal OCCT Python. Optional arguments are known-good STEP files."""
from io import BytesIO
from pathlib import Path
import math
import re
import sys
import unittest
from unittest.mock import patch

from OCP.BRep import BRep_Builder
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder, BRepPrimAPI_MakeSphere, BRepPrimAPI_MakeTorus
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
from OCP.TopoDS import TopoDS_Compound
from OCP.gp import gp_Ax1, gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'scripts'), str(ROOT / 'resources/catpart/08ee0785dff2818c22aef735969b19c8c355eb3d')]
from catre.check_document import read_regions
from independent_step_solid import geometry_only
from tools.mixed55 import Experiment
from tools.bore56 import trims


def step(shape):
    writer = STEPControl_Writer()
    stream = BytesIO()
    if writer.Transfer(shape, STEPControl_AsIs) != IFSelect_RetDone or writer.WriteStream(stream) != IFSelect_RetDone:
        raise RuntimeError('Test STEP generation failed')
    return stream.getvalue()


def cylinder(x, y, z, radius, height, direction=(0, 0, 1)):
    axis = gp_Ax2(gp_Pnt(x, y, z), gp_Dir(*direction))
    return BRepPrimAPI_MakeCylinder(axis, radius, height).Shape()


def plate():
    return BRepPrimAPI_MakeBox(gp_Pnt(-40, -25, 0), 80, 50, 10).Shape()


def cut(stock, *tools):
    for tool in tools:
        stock = BRepAlgoAPI_Cut(stock, tool).Shape()
    return stock


def grid(count, *, round_stock=False):
    stock = cylinder(0, 0, 0, 44, 10) if round_stock else plate()
    return cut(stock, *(cylinder(-28+i%5*14, -18+i//5*12, -1, 2, 12) for i in range(count)))


class IndependentSolid(unittest.TestCase):
    def supported(self, data, name):
        fail = AssertionError('dry run invoked a document writer')
        with (patch('independent_step_solid.generate', side_effect=fail),
              patch('independent_shaft.build', side_effect=fail),
              patch('independent_closed_solid.generate_closed', side_effect=fail),
              patch('independent_face_solid.generate_faces', side_effect=fail),
              patch('independent_outline.emit', side_effect=fail)):
            self.assertEqual(geometry_only(data, write=False), b'')
        raw = geometry_only(data, write=True)
        self.assertIsInstance(raw, bytes)
        self.assertEqual(read_regions(raw)[3].name, 'CATIA1')
        print('PASSED', name, len(raw), 'bytes')
        return raw

    def direct(self, data, name):
        """Keep the old compiler's refusal and independently check a real static document."""
        from independent_step_solid import _feature_or_revolution, _transfer
        from independent_brep import verify_target
        from independent_face_solid import _reconstruct
        from b33_datums_reader import History, streams
        shape, count = _transfer(data)
        with self.assertRaises(ValueError):
            _feature_or_revolution(data, shape, count)
        raw = self.supported(data, name)
        document = streams(raw)
        history = History(document['history'])
        restored, info = _reconstruct(document['geometry'], history.by_feature[15].body)
        self.assertEqual(info['faces'], len(history.by_feature[15].cells))
        difference = verify_target(data, restored, 1.)
        self.assertLessEqual(max(difference['extra_mm3'], difference['missing_mm3']), 1e-6)
        return raw

    def rejected(self, data, name):
        for write in (False, True):
            with self.subTest(case=name, write=write), self.assertRaises(ValueError):
                geometry_only(data, write=write)

    def test_pocket_dictionary_capacity(self):
        for disk in (False, True):
            with self.subTest(round_stock=disk):
                for count in (13, 18):
                    self.supported(step(grid(count, round_stock=disk)), f'{count} through holes')
                self.direct(step(grid(19, round_stock=disk)), 'exhausted pocket dictionary')

    def checked_reference(self, shape, name):
        from independent_brep import verify_target
        from independent_face_solid import reference_step
        from independent_step_solid import _transfer

        data = step(shape)
        raw = self.direct(data, name)
        restored, _ = _transfer(reference_step(raw), investigate=True)
        difference = verify_target(data, restored, 1.)
        self.assertLessEqual(max(difference['extra_mm3'], difference['missing_mm3']), 1e-6)

    def test_angled_prism_and_socket(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakePolygon, BRepBuilderAPI_MakeFace
        from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
        from OCP.gp import gp_Vec

        def prism(points, z, length):
            poly = BRepBuilderAPI_MakePolygon()
            for x, y in points:
                poly.Add(gp_Pnt(x, y, z))
            poly.Close()
            return BRepPrimAPI_MakePrism(BRepBuilderAPI_MakeFace(poly.Wire()).Face(), gp_Vec(0, 0, length)).Shape()

        z = prism([(-42,-12),(42,-12),(42,-8),(6,-8),(-8,28),(-42,28),(-42,24),(-11,24),
                   (2,-8),(-42,-8)], 0, 20)
        self.checked_reference(cut(z, cylinder(28,-20,10,3,18,(0,1,0))), 'angled Z with transverse bore')
        vertices = [(8*math.cos(i*math.pi/3+.4), 8*math.sin(i*math.pi/3+.4)) for i in range(6)]
        self.checked_reference(cut(cylinder(0,0,0,20,18), prism(vertices,10,12)), 'hexagonal socket')

    def test_large_shell(self):
        self.checked_reference(cut(plate(), *(cylinder(9*i-31.5,9*j-18,-1,1.5,12)
                                              for j in range(5) for i in range(8))), '40 bore plate')

    def test_conical_rims(self):
        from OCP.BRepPrimAPI import BRepPrimAPI_MakeCone

        def cone(z, r, R, h):
            return BRepPrimAPI_MakeCone(gp_Ax2(gp_Pnt(0,0,z),gp_Dir(0,0,1)), r, R, h).Shape()

        transform = gp_Trsf()
        transform.SetRotation(gp_Ax1(gp_Pnt(-5, 10, 4), gp_Dir(1, 3, -2)), math.radians(27))
        sink = cut(plate(), cylinder(0,0,-1,3,12), cone(7,3,8,5))
        self.checked_reference(BRepBuilderAPI_Transform(sink, transform, True).Shape(), 'tilted countersink')
        self.checked_reference(cone(0,20,10,30), 'taper')
        self.checked_reference(cut(cylinder(0,0,0,22,20),cylinder(0,0,-2,7,24),cone(0,10,7,3),
                                   cone(17,7,10,3)), 'opposing bevels')
        self.rejected(step(cone(0,0,20,30)), 'isolated two-face cone')
        from OCP.ShapeUpgrade import ShapeUpgrade_ShapeDivideClosed
        tip = cut(plate(), cylinder(0,0,4,3,8), cone(2.2,0,3,1.8))
        self.checked_reference(tip, 'drill tip')
        divided = ShapeUpgrade_ShapeDivideClosed(tip)
        self.assertTrue(divided.Perform())
        self.checked_reference(divided.Result(), 'drill tip split on opposite meridians')
        self.checked_reference(cut(plate(), cylinder(0,0,-1,3,7), cone(6,3,0,1.8)), 'opposite drill tip')

    def test_partial_cones(self):
        from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet, BRepFilletAPI_MakeChamfer
        from OCP.BRepAdaptor import BRepAdaptor_Curve
        from OCP.TopTools import TopTools_IndexedMapOfShape
        from OCP.TopExp import TopExp
        from OCP.TopAbs import TopAbs_EDGE
        from OCP.TopoDS import TopoDS

        def edges(shape, vertical):
            mapped = TopTools_IndexedMapOfShape()
            TopExp.MapShapes_s(shape, TopAbs_EDGE, mapped)
            for i in range(mapped.Extent()):
                edge = TopoDS.Edge_s(mapped.FindKey(i+1))
                curve = BRepAdaptor_Curve(edge)
                a, b = [curve.Value(t).Z() for t in (curve.FirstParameter(),curve.LastParameter())]
                if (abs(a-b) > 1e-8) == vertical:
                    yield edge

        stock = plate()
        rounding = BRepFilletAPI_MakeFillet(stock)
        for edge in edges(stock, True):
            rounding.Add(5., edge)
        filleted = rounding.Shape()
        finish = BRepFilletAPI_MakeChamfer(filleted)
        for edge in edges(filleted, False):
            finish.Add(1., edge)
        self.checked_reference(finish.Shape(), 'bevels on both sides of a rounded profile')

    def test_circular_finish_and_capture(self):
        from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet
        from OCP.BRepAdaptor import BRepAdaptor_Curve
        from OCP.GeomAbs import GeomAbs_Circle
        from OCP.TopTools import TopTools_IndexedMapOfShape
        from OCP.TopExp import TopExp
        from OCP.TopAbs import TopAbs_EDGE
        from OCP.TopoDS import TopoDS
        from independent_step_solid import geometry_result
        from test_independent_design import node, record

        def finish(stock, r, z=None):
            edges = TopTools_IndexedMapOfShape()
            TopExp.MapShapes_s(stock, TopAbs_EDGE, edges)
            op = BRepFilletAPI_MakeFillet(stock)
            selected = []
            for i in range(edges.Extent()):
                edge = TopoDS.Edge_s(edges.FindKey(i+1))
                curve = BRepAdaptor_Curve(edge)
                if curve.GetType() != GeomAbs_Circle:
                    continue
                c = curve.Circle()
                center = list(c.Location().Coord())
                if abs(c.Radius()-r) > 1e-8 or z is not None and abs(center[2]-z) > 1e-8:
                    continue
                endpoints = [list(curve.Value(t).Coord()) for t in (curve.FirstParameter(),curve.LastParameter())]
                selected.append(dict(index=i, center=center, length=2*math.pi*r, endpoints=endpoints))
                op.Add(2., edge)
            return op.Shape(), selected

        collar = BRepAlgoAPI_Fuse(cylinder(0,0,0,24,10), cylinder(0,0,10,12,22)).Shape()
        self.checked_reference(finish(collar,12,10)[0], 'concave shoulder')
        groove = BRepPrimAPI_MakeTorus(gp_Ax2(gp_Pnt(0,0,12),gp_Dir(0,0,1)),23,2).Shape()
        self.checked_reference(cut(cylinder(0,0,0,23,24),groove), 'half circle groove')
        disk, selected = finish(cylinder(0,0,0,25,8),25)
        self.checked_reference(disk, 'two rounded rims')
        args = dict(radius=2, edges=[e['index'] for e in selected], edge_indices=None, selected_edges=selected)
        design = record(node('base','cylinder',dict(radius=25,height=8)), node('end','fillet',args,'base'))
        data = step(disk)
        self.assertTrue(geometry_result(data, write=True, axis_design=design)[0])
        design['nodes'][-1]['params']['selected_edges'][0]['length'] -= .5
        with self.assertRaisesRegex(ValueError,'Stale fillet'):
            geometry_result(data, write=False, axis_design=design)

    def test_replay_profiles_and_placements(self):
        from independent_step_solid import geometry_result
        from test_independent_design import node, record

        design = record(node('outline','circle_profile',dict(center=[4,0,0],normal=[0,0,1],radius=2)),
                        node('face','face',{},'outline'),
                        node('stock','extrude',dict(x=0,y=0,z=10),'face'),
                        node('zoom','scale',dict(center=[0,0,0],factor=2),'stock'),
                        node('flip','mirror',dict(origin=[0,0,0],normal=[1,0,0]),'zoom'))
        data = step(cylinder(-8,0,0,4,20))
        self.assertTrue(geometry_result(data, write=True, axis_design=design)[0])
        design['nodes'][0]['params']['center'][0] = 5
        with self.assertRaisesRegex(ValueError, 'disagree'):
            geometry_result(data, write=False, axis_design=design)
        design = record(node('outline','make_rectangle_face',dict(center=[0,0,0],normal=[0,0,1],width=50,height=80)),
                        node('stock','make_extrude_rsolid',dict(direction=[0,0,1],distance=10),'outline'))
        self.assertTrue(geometry_result(step(plate()), write=True, axis_design=design)[0])

    def test_read_earlier_bored_stock(self):
        from independent_brep import verify_target
        from independent_face_solid import reference_step
        from independent_step_solid import _transfer
        from b33_datums_reader import Geometry, streams

        for shape in (cut(plate(), cylinder(0,0,6,6,6)),
                      cut(cylinder(0,0,0,22,65), cylinder(0,0,-1,17,68))):
            data = step(shape)
            document = geometry_only(data, write=True)
            self.assertFalse(Geometry(streams(document)['geometry']).modern)
            read, _ = _transfer(reference_step(document), investigate=True)
            report = verify_target(data, read, 1.)
            self.assertEqual((report['extra_mm3'],report['missing_mm3']), (0.,0.))

    def test_placed_planar_loops_and_independent_bores(self):
        transform = gp_Trsf()
        transform.SetRotation(gp_Ax1(gp_Pnt(9, 12, 0), gp_Dir(3, 4, 5)), math.radians(37))
        block = cut(plate(), cylinder(-50, -12, 5, 2, 100, (1, 0, 0)),
                    cylinder(14, 12, -1, 3, 12), cylinder(14, 12, 7, 5, 4))
        disk = cylinder(0, 0, 0, 29, 12)
        for x, y, r in [(13, -8, 2), (-12, -7, 3), (1, 17, 2.5)]:
            disk = cut(disk, cylinder(x, y, -1, r+2, 5), cylinder(x, y, 13, r, 14, (0, 0, -1)))
        for shape, name in [(block, 'side and stepped bores'), (disk, 'off-axis stepped bores')]:
            with self.subTest(name=name):
                data = step(BRepBuilderAPI_Transform(shape, transform, True).Shape())
                self.direct(data, name)
                if b'RATIONAL_B_SPLINE_CURVE' in data:
                    # Reject a different conic before the STEP reader can
                    # discard the inconsistent pcurve and rebuild it.
                    changed, count = re.subn(rb'(RATIONAL_B_SPLINE_CURVE\s*\(\s*\(\s*)[-+0-9.E]+',
                                             rb'\g<1>0.123456', data, count=1)
                    self.assertEqual(count, 1)
                    with patch('independent_step_solid.STEPControl_Reader', side_effect=AssertionError('passed screen')):
                        self.rejected(changed, 'incorrect conic weight')

    def test_boundary_integrity_and_wall_thickness(self):
        from b33_datums_reader import Geometry, History, streams
        from independent_brep import verify_target
        from independent_face_solid import _reconstruct

        def bore(y):
            return cylinder(-50, y, 5, 2, 100, (1, 0, 0))

        self.rejected(step(cut(plate(), bore(-12), bore(-7.995))), 'thin web between side bores')
        doc = streams(self.direct(step(cut(plate(), bore(-12))), 'single side bore'))
        geometry = doc['geometry']
        body = History(doc['history']).by_feature[15].body
        restored, _ = _reconstruct(geometry, body)
        # Moving this bore does not change the area, volume or bounding box.
        with self.assertRaises(ValueError):
            verify_target(step(cut(plate(), bore(-11))), restored, 1.)
        inner = next(r.data for r in Geometry(geometry).records.values() if r.kind == 0x62 and r.data[-3] == 80)
        wrong = geometry.replace(inner, inner[:-3] + bytes([65]) + inner[-2:], 1)
        with self.assertRaisesRegex(ValueError, 'Invalid face loop'):
            _reconstruct(wrong, body)

    def test_writes(self):
        disk = cylinder(5, 2, -3, 25, 12)
        for name, shape in [
            ('plate', plate()), ('cylinder', cylinder(0, 0, 0, 10, 40)), ('placed disk', disk),
            ('ring', cut(disk, cylinder(5, 2, -4, 6, 14))),
            ('disk top blind', cut(disk, cylinder(10, 2, 3, 4, 9))),
            ('12 holes', grid(12)),
            ('opposed blind', cut(plate(), cylinder(0, 0, -1, 4, 4), cylinder(0, 0, 6, 4, 5))),
            ('placed top blind', cut(BRepPrimAPI_MakeBox(gp_Pnt(20, 10, -4), 60, 30, 10).Shape(),
                                     cylinder(32, 20, 0, 5, 8))),
            ('through', cut(plate(), cylinder(0, 0, -1, 4, 12))),
            ('bottom blind', cut(plate(), cylinder(-6, 0, -1, 3, 5))),
            ('top blind', cut(plate(), cylinder(3, 5, 4, 5, 8))),
            ('mixed', cut(plate(), cylinder(-22, 0, -1, 4, 12), cylinder(0, 0, -1, 3, 5),
                          cylinder(20, 5, 4, 5, 8))),
        ]:
            with self.subTest(name=name):
                self.supported(step(shape), name)

    def test_shafts(self):
        for offset in (0, 2):
            # Negative cylinder directions and reverse construction order.
            tip = cylinder(8+offset, -4, 19, 5, 7, (0, 0, -1))
            middle = cylinder(8, -4, 12, 11, 10, (0, 0, -1))
            base = cylinder(8-offset, -4, 2, 21, 9, (0, 0, -1))
            shaft = BRepAlgoAPI_Fuse(BRepAlgoAPI_Fuse(tip, middle).Shape(), base).Shape()
            raw = self.supported(step(shaft), f'three Pads offset {offset}')
            self.assertEqual([op.kind for op in Experiment(raw).chain], ['Pad']*3)
            self.assertEqual(sorted((w['radius'], w['xy'], w['trim_z']) for w in trims(raw)),
                             [(5, [8+offset, -4], [12, 19]), (11, [8, -4], [2, 12]),
                              (21, [8-offset, -4], [-7, 2])])
        for name, upper in [('inverted', cylinder(0, 0, 5, 19, 8)),
                            ('overhang', cylinder(8, 0, 5, 6, 8))]:
            # A complete circular shoulder is writable. A partially
            # overlapping rim would require arbitrary intersection trims.
            verify = self.direct if name == 'inverted' else self.rejected
            verify(step(BRepAlgoAPI_Fuse(cylinder(0, 0, 0, 12, 5), upper).Shape()), name)

    def test_steps(self):
        for x, y in [(0, 0), (-9, 3)]:
            part = cut(plate(), cylinder(x, y, -1, 7, 4), cylinder(x, y, -1, 3, 9))
            raw = self.supported(step(part), f'counterbore {x},{y}')
            self.assertEqual([op.kind for op in Experiment(raw).chain], ['Pad', 'Hole'])
            self.assertEqual(sorted((w['radius'], w['xy'], w['trim_z']) for w in trims(raw)),
                             [(3, [x, y], [3, 8]), (7, [x, y], [0, 3])])
        large = BRepPrimAPI_MakeBox(gp_Pnt(-200, -200, 0), 400, 400, 10).Shape()
        self.direct(step(cut(large, cylinder(0, 0, -1, 130, 4), cylinder(0, 0, -1, 100, 9))),
                      'counterbore display overflow')
        head = cylinder(0, 0, -1, 7, 4)
        for name, tools in [
            ('top entry', [cylinder(0, 0, 7, 7, 4), cylinder(0, 0, 2, 3, 9)]),
            ('stepped through', [head, cylinder(0, 0, -1, 3, 12)]),
            ('shifted pilot', [head, cylinder(1, 0, -1, 3, 9)]),
            ('third diameter', [head, cylinder(0, 0, -1, 4, 6), cylinder(0, 0, -1, 2, 9)]),
        ]:
            self.direct(step(cut(plate(), *tools)), name)

    def test_profiles(self):
        right = BRepPrimAPI_MakeBox(gp_Pnt(10, 0, -1), 40, 30, 12).Shape()
        left = BRepPrimAPI_MakeBox(gp_Pnt(-50, 0, -1), 40, 30, 12).Shape()
        for name, tools in [('L', [right]), ('T', [left, right])]:
            raw = self.supported(step(cut(plate(), *tools)), name)
            self.assertEqual([op.kind for op in Experiment(raw).chain], ['Pad'])
        raised = BRepPrimAPI_MakeBox(gp_Pnt(-40, -25, 1), 80, 50, 9).Shape()
        self.direct(step(cut(raised, right)), 'offset datum')
        self.direct(step(cut(plate(), right, cylinder(0, 0, -1, 4, 12))), 'profile with hole')

    def test_rectangles(self):
        for x, y in [(0, 0), (9, -4)]:
            def box(z, h):
                return BRepPrimAPI_MakeBox(gp_Pnt(x-10, y-6, z), 20, 12, h).Shape()

            for name, shape in [
                ('window', cut(plate(), box(-1, 12))),
                ('boss', BRepAlgoAPI_Fuse(plate(), box(10, 6)).Shape()),
            ]:
                with self.subTest(name=name, x=x):
                    raw = self.supported(step(shape), f'{name} at {x},{y}')
                    expected = 'Pocket' if name == 'window' else 'Pad'
                    self.assertEqual([op.kind for op in Experiment(raw).chain], ['Pad', expected])
            if x == y == 0:
                raw = self.supported(step(cut(plate(), box(-1, 7))), 'centered bottom recess')
                self.assertEqual([op.kind for op in Experiment(raw).chain], ['Pad', 'Pocket'])
            self.direct(step(cut(plate(), box(4, 7))), 'top recess')

    def test_torus_split_into_four_patches(self):
        from OCP.gp import gp_Torus, gp_Ax3
        from OCP.TopoDS import TopoDS
        from OCP.BRepBuilderAPI import (BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeSolid,
                                        BRepBuilderAPI_Sewing)

        sewing = BRepBuilderAPI_Sewing()
        torus = gp_Torus(gp_Ax3(),22,4)
        for i in range(2):
            for j in range(2):
                sewing.Add(BRepBuilderAPI_MakeFace(torus, i*math.pi, (i+1)*math.pi,
                                                  j*math.pi, (j+1)*math.pi).Face())
        sewing.Perform()
        data = step(BRepBuilderAPI_MakeSolid(TopoDS.Shell_s(sewing.SewedShape())).Solid())
        self.assertEqual(data.count(b'ADVANCED_FACE'),4)
        self.supported(data, 'four patches of one torus')

    def test_closed_analytics(self):
        from independent_closed_solid import _readback
        from independent_face_solid import reference_step
        from independent_step_solid import _transfer
        from independent_brep import verify_target
        from b33_datums_reader import Geometry, streams
        center = (12.7, -20., 30.5)
        sphere = step(BRepPrimAPI_MakeSphere(gp_Pnt(*center), 29.1).Shape())
        raw = self.supported(sphere, 'offset sphere')
        verify_target(sphere, _transfer(reference_step(raw), investigate=True)[0], 1.)
        geometry = Geometry(streams(raw)['geometry'])
        # Reversing the sphere's second chart erroneously leaves a file which
        # opens in CATIA but loses part of the solid on export.
        loop = next(r for r in geometry.records.values() if r.kind == 0x62 and r.data.endswith(bytes.fromhex('82412c01')))
        bad = raw.replace(loop.raw, loop.raw[:-2]+bytes([0x3e])+loop.raw[-1:])
        self.assertNotEqual(bad, raw)
        with self.assertRaises(ValueError):
            _readback(bad, 'sphere', center, (29.1,), None)
        with self.assertRaises(ValueError):
            reference_step(bad)
        for vec in ((1, 0, 0), (-3, 4, 12)):
            ring = BRepPrimAPI_MakeTorus(gp_Ax2(gp_Pnt(*center), gp_Dir(*vec)), 31., 7.).Shape()
            data = step(ring)
            raw = self.supported(data, f'ring {vec}')
            verify_target(data, _transfer(reference_step(raw), investigate=True)[0], 1.)

    def test_tangent_ends(self):
        for start, vec, radius in [((-21.2, 12.3, -1.2), (60, 30, 20), 12.), ((6.5, -3, 7), (9, 0, 0), 27.)]:
            end = tuple(a+b for a, b in zip(start, vec))
            stock = cylinder(*start, radius, math.hypot(*vec), vec)
            for pole in (start, end):
                stock = BRepAlgoAPI_Fuse(stock, BRepPrimAPI_MakeSphere(gp_Pnt(*pole), radius).Shape()).Shape()
            self.supported(step(stock), f'tangent caps {vec}')
            self.rejected(step(cut(stock, cylinder(*start, 1, radius*2))), 'pierced spherical end')
            boss = BRepPrimAPI_MakeBox(gp_Pnt(*start), radius, radius, radius).Shape()
            self.rejected(step(BRepAlgoAPI_Fuse(stock, boss).Shape()), 'attached boss')

    def test_different_cap_radii(self):
        # Crossed centres, one sphere which intersects both rims, tilted
        # non-symmetric ends, and a hemisphere paired with a shallow cap.
        for vec, r, left, right in [((42, 0, 0), 25, 75, 51), ((60, 30, 20), 12, 20, 37),
                                    ((22, 33, -66), 15, 15, 39), ((0, 100, 0), 35, 91, 91)]:
            start = (-17., 22., -3.)
            length = math.hypot(*vec)
            stock = cylinder(*start, r, length, vec)
            for i, R in enumerate((left, right)):
                offset = math.sqrt(R**2-r**2)
                center = tuple(x+v*((length-offset) if i else offset)/length for x,v in zip(start, vec))
                a = math.acos(r/R)
                limits = (a, math.pi/2) if i else (-math.pi/2, -a)
                cap = BRepPrimAPI_MakeSphere(gp_Ax2(gp_Pnt(*center), gp_Dir(*vec)), R, *limits).Shape()
                stock = BRepAlgoAPI_Fuse(stock, cap).Shape()
            self.supported(step(stock), f'caps {left}/{right} on {vec}')
            self.rejected(step(cut(stock, cylinder(*start, r/4, length/2, vec))), 'blind bore at rim')

    def test_meridian_ends_follow_real_adjacency(self):
        # A single spherical end, an arbitrary shoulder and a blind hole.
        # The same outside envelope must not let us discard an internal cut.
        from independent_step_solid import geometry_result
        from independent_closed_solid import _readback
        from independent_step_solid import _recognize
        import struct

        for normal in ((0, 0, 1), (2, -3, 4)):
            def frame(z):
                p = [x + d*z/math.hypot(*normal) for x, d in zip((7, 8, -22), normal)]
                return gp_Ax2(gp_Pnt(*p), gp_Dir(*normal))

            def cylinder_at(z, r, h):
                return BRepPrimAPI_MakeCylinder(frame(z), r, h).Shape()

            cap = BRepPrimAPI_MakeSphere(frame(44), 17, math.acos(8/17), math.pi/2).Shape()
            shaft = BRepAlgoAPI_Fuse(cylinder_at(0, 8, 59), cap).Shape()
            shoulder = BRepAlgoAPI_Fuse(shaft, cylinder_at(13, 11, 5)).Shape()
            counts = []
            for shape in (shaft, shoulder, cut(shoulder, cylinder_at(-4, 3, 18))):
                data = step(shape)
                self.assertEqual(geometry_only(data, write=False), b'')
                raw, result = geometry_result(data, write=True)
                self.assertEqual(read_regions(raw)[3].name, 'CATIA1')
                counts.append(result['faces'])
            self.assertEqual(counts, [5, 11, 14])
            # A pole cannot be shortened or extended after writing.
            pole = math.pi * 17 / 2
            altered = raw.replace(struct.pack('<d',pole),struct.pack('<d',pole-.5),1)
            self.assertNotEqual(raw, altered)
            with self.assertRaises(ValueError):
                _readback(altered, *_recognize(data).args)

    def test_annular_profiles(self):
        # Both chambers open onto the exterior. A through bore and a larger
        # internal void must survive as different shapes with the same envelope.
        for start, vec, r, bore in [((0., 0., 0.), (0., 0., 80.), 20., 6.),
                                    ((-4., 17., 36.), (-50., 75., -150.), 24., 4.25)]:
            length = math.hypot(*vec)
            def point(t):
                return tuple(x+v*t/length for x, v in zip(start, vec))

            def body(t):
                wall = cylinder(*point(t), r-t, length-2*t, vec)
                for pole in (point(t), point(length-t)):
                    wall = BRepAlgoAPI_Fuse(wall, BRepPrimAPI_MakeSphere(gp_Pnt(*pole), r-t).Shape()).Shape()
                return wall

            port = cylinder(*point(-2*r), bore, length+4*r, vec)
            drilled = cut(body(0), port)
            self.supported(step(drilled), f'axial bore {vec}')
            hollow = cut(drilled, body(3))
            raw = self.supported(step(hollow), f'open hollow body {vec}')
            from b33_datums_reader import History, streams
            history = History(streams(raw)['history'])
            self.assertEqual([history.cells[k][1] for k in history.by_feature[15].cells], list(range(1, 17)))
            if vec == (0., 0., 80.):
                # Start at an inward spherical face instead of the outside wall.
                data = step(hollow)
                faces = re.findall(rb"(#\d+)\s*=\s*ADVANCED_FACE\s*\('[^']*',\s*\([^)]*\),\s*(#\d+),\s*\.F\.\)",data)
                spheres = set(re.findall(rb'(#\d+)\s*=\s*SPHERICAL_SURFACE',data))
                first = next(key for key, support in faces if support in spheres)
                shell = re.search(rb"CLOSED_SHELL\s*\('',\s*\(([^)]*)\)\)",data)
                ids = re.findall(rb'#\d+',shell[1])
                ids.remove(first)
                data = data[:shell.start(1)] + b','.join([first, *ids]) + data[shell.end(1):]
                self.supported(data, 'inside wall first')
            self.rejected(step(cut(body(0), body(3))), 'sealed cavity')
            cross = cylinder(*point(length/2), 2., 2*r, (1, 0, 0))
            opening = step(cut(hollow, cross))
            if vec == (0., 0., 80.):
                self.supported(opening, 'side port through chamber')
            else:
                self.rejected(opening, 'mixed spline and isoline on rotated chamber')

    def test_archived_parts_never_lose_trimmed_features(self):
        for version in ('published', 'candidate'):
            sample = ROOT.parents[1] / '归档' / '储罐评审-1218' / version / 'AIR_TANK.step'
            if not sample.exists():
                raise unittest.SkipTest('Local samples are optional')
            self.rejected(sample.read_bytes(), 'intersecting trims '+version)

    def test_stepped_revolutions(self):
        from independent_closed_solid import _readback
        from independent_step_solid import _recognize
        from b33_datums_reader import Geometry, streams
        def frame(z):
            return gp_Ax2(gp_Pnt(*(a + b*z/math.hypot(*axis) for a, b in zip((17., -3., 12.), axis))), gp_Dir(*axis))

        def tube(r, a, b):
            return BRepPrimAPI_MakeCylinder(frame(a), r, b-a).Shape()

        # Mix millimetre offsets, reversed axes, an internal shoulder, and
        # two different numbers of annular end faces on the same jacket.
        for axis, ports, hollow in [((0, 0, 1), 2, True), ((2, 3, -6), 1, True), ((1, 0, 0), 2, False)]:
            def jacket(t):
                result = tube(25-t, t, 90-t)
                for z in (t, 90-t):
                    result = BRepAlgoAPI_Fuse(result, BRepPrimAPI_MakeSphere(frame(z), 25-t).Shape()).Shape()
                return result

            shape = jacket(0)
            for a, b in [(-36, -15), (105, 131)][:ports]:
                shape = BRepAlgoAPI_Fuse(shape, tube(10, a, b)).Shape()
            shape = cut(shape, tube(6, -40, 140))
            if hollow:
                shape = cut(shape, jacket(3))
            data = step(shape)
            raw = self.supported(data, f'ported shell {axis}, {ports}, hollow={hollow}')
            if ports == 2 and hollow:
                # A reversed inner loop silently fills the opening in some readers.
                g = Geometry(streams(raw)['geometry'])
                loop = next(row for row in g.records.values() if row.kind == 0x62 and row.data[-3] == 80)
                damaged = raw.replace(loop.data, loop.data[:-3] + bytes([65]) + loop.data[-2:], 1)
                self.assertNotEqual(raw, damaged)
                with self.assertRaises(ValueError):
                    _readback(damaged, *_recognize(data).args)

        for axis, steps in [((3, 4, 5), 0), ((0, 0, 1), 1), ((0, -1, 0), 2)]:
            shape = tube(25, 0, 90)
            for a, b in [(-8, 10), (71, 103)][:steps]:
                shape = BRepAlgoAPI_Fuse(shape, tube(31, a, b)).Shape()
            shape = cut(shape, tube(6, -40, 140))
            if steps == 2:
                shape = cut(shape, tube(21, 10, 74))
            self.supported(step(shape), f'stepped sleeve {axis}, {steps}')

        # An eccentric passage needs separate axes for the bore and stock.
        ring = BRepAlgoAPI_Fuse(cylinder(0, 0, 0, 12, 32), cylinder(0, 0, 15, 16, 3)).Shape()
        self.direct(step(cut(ring, cylinder(2, 1, -2, 4, 37))), 'eccentric pipe')

    def test_annular_band_capacity(self):
        shaft = cylinder(17, -3, 12, 17, 12)
        pilot = cylinder(17, -3, -28, 6, 206)
        for i in range(1, 10):
            section = cylinder(17, -3, 12 + 12*i, (17, 24, 19, 27)[i % 4], 12)
            shaft = BRepAlgoAPI_Fuse(shaft, section).Shape()
            if i == 8:
                self.supported(step(cut(shaft, pilot)), 'twenty-band spindle')
        self.direct(step(cut(shaft, pilot)), 'spindle beyond meridian capacity')

    def test_disk_ends_on_rotated_profiles(self):
        from b33_datums_reader import Geometry, History, streams
        from independent_closed_solid import _readback
        from independent_step_solid import _recognize

        for axis in [(1, 0, 0), (0, -1, 0), (3, 4, -6)]:
            def section(z):
                p = tuple(o + z * v / math.hypot(*axis) for o, v in zip((9, 2, 17), axis))
                return gp_Ax2(gp_Pnt(*p), gp_Dir(*axis))

            def tube(z, r, h):
                return BRepPrimAPI_MakeCylinder(section(z), r, h).Shape()

            blank = tube(0, 20, 30)
            for label, shape, expected in [
                ('plain', blank, 4),
                ('stepped', BRepAlgoAPI_Fuse(blank, tube(30, 12, 27)).Shape(), 7),
                ('blind', cut(blank, tube(15, 10, 24)), 7),
                ('opposed', cut(blank, tube(12, 10, 24), tube(-1, 5, 7)), 10),
            ]:
                with self.subTest(axis=axis, label=label):
                    data = step(shape)
                    raw = self.supported(data, f'disk ends {label} {axis}')
                    parsed = streams(raw)
                    geometry = Geometry(parsed['geometry'])
                    # Two disks, each with one outer loop, and no edge,
                    # vertex or zero-radius cylindrical support on the axis.
                    history = History(parsed['history'])
                    faces = [history.cells[k][2] for k in history.by_feature[15].cells]
                    self.assertEqual(len(faces), expected)
                    disks = 0
                    for key in faces:
                        face = geometry.get(key, 0x5F)
                        links = geometry.links(face, face.data[0] - 128)[0]
                        if geometry.records[links[0]].kind == 0x27 and len(links) == 2:
                            disks += 1
                    self.assertEqual(disks, 2)
                    if label == 'plain':
                        args = _recognize(data).args
                        self.assertEqual(_readback(raw, *args)['vertices'], 4)
                        wall = next(row for row in geometry.records.values() if row.kind == 0x28)
                        payload = bytearray(wall.data)
                        payload[32] ^= 0x80  # flip first nonzero radial component
                        damaged = raw.replace(wall.data, bytes(payload), 1)
                        self.assertNotEqual(raw, damaged)
                        with self.assertRaisesRegex(ValueError, 'Wrong cylinder frame'):
                            _readback(damaged, *args)

            self.rejected(step(cut(blank, tube(-1, 5, 8), tube(7.005, 6, 25))), 'thin axial web')

        # Two flat port ends joined through curved zones, with both blind
        # sockets preserved. A lateral drill must never be dropped.
        axis = (3, 4, -6)
        shape = tube(0, 20, 55)
        for z in (0, 55):
            shape = BRepAlgoAPI_Fuse(shape, BRepPrimAPI_MakeSphere(section(z), 20).Shape()).Shape()
        for neck in (tube(-33, 11, 26), tube(61, 8, 23)):
            shape = BRepAlgoAPI_Fuse(shape, neck).Shape()
        shape = cut(shape, tube(-40, 5, 31), tube(70, 4, 24))
        self.supported(step(shape), 'spherical zones with opposed sockets')
        center = section(25).Location().Coord()
        self.supported(step(cut(shape, cylinder(*center, 3, 60, (4, -3, 0)))), 'lateral opening')

    def test_captured_rotated_cylinder_matches_the_final_placement(self):
        from independent_step_solid import geometry_result
        from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
        from OCP.gp import gp_Ax1, gp_Trsf

        pose = gp_Trsf()
        pose.SetRotation(gp_Ax1(gp_Pnt(9, 12, 0), gp_Dir(3, 4, 5)), math.radians(40))
        data = step(BRepBuilderAPI_Transform(cylinder(0, 0, 0, 22, 65), pose, True).Shape())
        frame = dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1])
        common = dict(frame=frame, id_source='auto', parameter_refs={})
        nodes = [
            dict(**common, id='rod', op='cylinder', inputs=[], params=dict(radius=22, height=65)),
            dict(**common, id='pose', op='rotate', inputs=['rod'],
                 params=dict(origin=[9, 12, 0], axis=[3, 4, 5], degrees=40)),
        ]
        design = dict(version=2, engine='Model', nodes=nodes, parameters=[], root='pose')
        self.assertEqual(geometry_result(data, write=False, axis_design=design), (b'', None))
        self.assertEqual(geometry_result(data, write=True, axis_design=design)[1]['faces'], 4)
        nodes[1]['params']['degrees'] = 39
        for write in (False, True):
            with self.assertRaisesRegex(ValueError, 'disagree'):
                geometry_result(data, write=write, axis_design=design)

    def test_intersection_arcs_preserve_curvature_at_small_diameters(self):
        from independent_intersection_solid import _arc_count, MIN_SAGITTA_MM
        for radius, sweep in [(2., math.pi), (3., -math.pi), (3.2, 1.19), (14., -.83)]:
            count = _arc_count(sweep, radius)
            self.assertLessEqual(abs(sweep/count), math.pi/12+1e-9)
            self.assertGreaterEqual(radius*(1-math.cos(sweep/(2*count))), MIN_SAGITTA_MM)
        with self.assertRaisesRegex(ValueError, 'too flat'):
            _arc_count(.01, 3.)

    def test_cross_drilling_and_near_tangency(self):
        from independent_step_solid import refusal_reason
        rod = cylinder(0, 0, 0, 20, 70)
        for r, offset in [(19.999, 0), (5, 14.999)]:
            with self.subTest(radius=r, offset=offset):
                data = step(cut(rod, cylinder(offset, -32, 32, r, 64, (0, 1, 0))))
                self.rejected(data, 'cross drilling')
                self.assertIn(refusal_reason(data), ('trim-deviation', 'curved-trims'))
        for r, offset in [(6, 0), (5, 3)]:
            with self.subTest(radius=r, offset=offset):
                self.supported(step(cut(rod, cylinder(offset, -32, 32, r, 64, (0, 1, 0)))), 'transverse bore')

    def test_scalar_and_spline_intersections_have_independent_checks(self):
        from independent_step_solid import geometry_result
        from independent_intersection_solid import _decode_trim
        from b33_datums_reader import Geometry, streams
        from struct import pack
        data = step(cut(cylinder(0, 0, 0, 32, 114), cylinder(0, -50, 48, 6, 102, (0, 1, .16))))
        raw, report = geometry_result(data, write=True)
        self.assertGreater(report['intersection_segments'], 0)
        self.assertEqual((report['missing_mm3'], report['extra_mm3']), (0., 0.))
        geometry = Geometry(streams(raw)['geometry'])
        curve = next(r for r in geometry.records.values() if r.kind == 0x20)
        _, offset = geometry.links(curve, 1, counted=False)
        payload = curve.data[offset:]
        with self.assertRaisesRegex(ValueError, 'Invalid spline domain'):
            _decode_trim(payload[:11]+pack('<d', -1.)+payload[19:])
        with self.assertRaisesRegex(ValueError, 'Invalid spline domain'):
            _decode_trim(payload[:-26]+pack('<d', math.inf)+payload[-18:])
        original = _decode_trim

        def moved(payload):
            evaluate = original(payload)
            return lambda t: (evaluate(t)[0]+.001, evaluate(t)[1])

        with patch('independent_intersection_solid._decode_trim', side_effect=moved):
            self.rejected(data, 'a displaced pcurve cannot be written')
        from OCP.Standard import Standard_RangeError
        with patch('independent_intersection_solid._divide', side_effect=Standard_RangeError('invalid trim')):
            with self.assertRaisesRegex(ValueError, 'Invalid STEP intersection geometry'):
                geometry_result(data, write=False)
        detached = (b"#9999=B_SPLINE_CURVE_WITH_KNOTS('',2,(#12,#12,#12),.UNSPECIFIED.,"
                    b".F.,.F.,(3,3),(0.,1.),.PIECEWISE_BEZIER_KNOTS.);")
        with patch('independent_step_solid.STEPControl_Reader', side_effect=AssertionError('passed screen')):
            self.rejected(data.replace(b'DATA;', b'DATA;'+detached), 'unowned spline')

    def test_side_nozzle_opens_into_a_capped_chamber(self):
        def jacket(t):
            result = cylinder(0, 0, t, 32-t, 115-2*t)
            for z in (t, 115-t):
                sphere = BRepPrimAPI_MakeSphere(gp_Pnt(0, 0, z), 32-t).Shape()
                result = BRepAlgoAPI_Fuse(result, sphere).Shape()
            return result

        body = jacket(0)
        for z in (-42, 137):
            body = BRepAlgoAPI_Fuse(body, cylinder(0, 0, z, 9, 20)).Shape()
        stub = cylinder(0, 27, 49.45, 10, 16, (0, 1, 0))
        tank = cut(BRepAlgoAPI_Fuse(body, stub).Shape(), jacket(4), cylinder(0, 0, -48, 5.4, 211),
                   cylinder(0, 0, 49.45, 5.2, 57, (0, 1, 0)))
        self.supported(step(tank), 'side nozzle with axial ports and two spherical heads')

    def test_planar_mounting_lugs_and_spherical_caps(self):
        from independent_step_solid import geometry_result
        from independent_intersection_solid import _straight

        def fuse(a, b):
            return BRepAlgoAPI_Fuse(a, b).Shape()

        def jacket(offset):
            r, radius = 32-offset, 49-offset
            cylinder_end = 115-offset
            depth = math.sqrt(radius**2-r**2)
            body = cylinder(0, 0, offset, r, cylinder_end-offset)
            for z, start in [(offset+depth, offset-49), (cylinder_end-depth, cylinder_end)]:
                sphere = BRepPrimAPI_MakeSphere(gp_Pnt(0, 0, z), radius).Shape()
                clip = BRepPrimAPI_MakeBox(gp_Pnt(-49, -49, start), 98, 98, 49).Shape()
                body = fuse(body, BRepAlgoAPI_Common(sphere, clip).Shape())
            return body

        body = jacket(0)
        depth = 49-math.sqrt(49**2-32**2)
        for z in (-depth-10, 115+depth-10):
            body = fuse(body, cylinder(0, 0, z, 9, 20))
        body = fuse(body, cylinder(0, 27, 49.45, 10, 16, (0, 1, 0)))
        body = cut(body, jacket(4), cylinder(0, 0, -depth-16, 5.4, 147+2*depth),
                   cylinder(0, 0, 49.45, 5.2, 57, (0, 1, 0)))
        for z in (25, 90):
            foot = BRepPrimAPI_MakeBox(gp_Pnt(-25.6, -46, z), 51.2, 16, 4).Shape()
            for x in (-19.52, 19.52):
                foot = cut(foot, cylinder(x, -39, z-1, 2.3, 6))
            body = fuse(body, foot)
        data = step(body)
        raw, report = geometry_result(data, write=True)
        self.assertEqual(read_regions(raw)[3].name, 'CATIA1')
        self.assertEqual((report['extra_mm3'], report['missing_mm3']), (0., 0.))
        self.assertGreater(report['intersection_segments'], 0)
        # A displaced planar contact must fail even when the cylinder pair is intact.
        def shifted(side, radius, length):
            from struct import pack, unpack_from
            payload = _straight(side, radius, length)
            u, = unpack_from('<d', payload, 29)
            return payload[:29]+pack('<d', u+.01)+payload[37:]

        with patch('independent_intersection_solid._straight', side_effect=shifted):
            with self.assertRaisesRegex(ValueError, 'Trim changed'):
                geometry_result(data, write=False)

    def test_nonlinear_span(self):
        data = step(plate())
        curve = (b"#9999=B_SPLINE_CURVE_WITH_KNOTS('',2,(#12,#12,#12),.UNSPECIFIED.,"
                 b".F.,.F.,(3,3),(0.,1.),.PIECEWISE_BEZIER_KNOTS.);")
        with patch('independent_step_solid.STEPControl_Reader', side_effect=AssertionError('passed screen')):
            self.rejected(data.replace(b'DATA;', b'DATA;' + curve), 'quadratic span')

    def test_environment_errors(self):
        data = step(plate())
        for target, error in [('generate', RuntimeError), ('verify_material', OSError),
                              ('check_capacity', ImportError)]:
            with patch('independent_step_solid.' + target, side_effect=error('broken runtime')):
                with self.assertRaisesRegex(error, 'broken runtime'):
                    geometry_only(data, write=True)

    def test_separate_face_loops(self):
        for name, shape in [
            ('side bore', cut(plate(), cylinder(-50, 0, 5, 2, 100, (1, 0, 0)))),
            ('edge notch', cut(plate(), cylinder(40, 0, -1, 4, 12))),
            ('edge slot', cut(plate(), BRepPrimAPI_MakeBox(gp_Pnt(30, -6, -1), 20, 12, 12).Shape())),
            ('two windows', cut(plate(), *(BRepPrimAPI_MakeBox(gp_Pnt(x, 0, -1), 8, 6, 12).Shape()
                                          for x in (-20, 12)))),
            ('rectangular pocket', cut(plate(), BRepPrimAPI_MakeBox(4, 5, 6).Shape())),
        ]:
            with self.subTest(name=name):
                self.direct(step(shape), name)

    def test_sector_and_reference(self):
        from independent_face_solid import reference_step
        from independent_brep import verify_target
        from independent_step_solid import _transfer

        for sweep, start in [(17, 2), (52, 359.999), (37, 342), (117, 67), (180, 0), (243, 271), (330, 0)]:
            with self.subTest(sweep=sweep, start=start):
                q = math.radians(start)
                axis = gp_Ax2(gp_Pnt(-10, 7, 5), gp_Dir(0, 0, 1), gp_Dir(math.cos(q), math.sin(q), 0))
                data = step(BRepPrimAPI_MakeCylinder(axis, 21.0, 7.0, math.radians(sweep)).Shape())
                raw = self.direct(data, f'sector {sweep} degrees')
                recovered, _ = _transfer(reference_step(raw), investigate=True)
                verify_target(data, recovered, 1.0)
        with self.assertRaises(ValueError):
            reference_step(raw[:-10])

    def test_bent_flange_with_slot(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
        from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet
        from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
        from OCP.BRepAdaptor import BRepAdaptor_Curve
        from OCP.TopExp import TopExp_Explorer
        from OCP.TopAbs import TopAbs_EDGE
        from OCP.TopoDS import TopoDS
        from OCP.gp import gp_Vec
        from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
        from independent_face_solid import reference_step
        from independent_step_solid import _transfer
        from independent_brep import verify_target

        outline = BRepBuilderAPI_MakePolygon()
        for x, z in [(0, 50), (92, 50), (92, 4), (180, 4), (180, 0), (88, 0), (88, 46), (0, 46)]:
            outline.Add(gp_Pnt(x, 0, z))
        outline.Close()
        sheet = BRepPrimAPI_MakePrism(BRepBuilderAPI_MakeFace(outline.Wire()).Face(), gp_Vec(0, 50, 0)).Shape()
        bends = BRepFilletAPI_MakeFillet(sheet)
        edges = TopExp_Explorer(sheet, TopAbs_EDGE)
        radii = {(92, 50): 7.0, (88, 46): 3.0, (92, 4): 3.0, (88, 0): 7.0}
        while edges.More():
            edge = TopoDS.Edge_s(edges.Current())
            curve = BRepAdaptor_Curve(edge)
            a, b = [curve.Value(t) for t in (curve.FirstParameter(), curve.LastParameter())]
            key = (a.X(), a.Z())
            if abs(a.Y() - b.Y()) > 49.9 and key in radii:
                bends.Add(radii.pop(key), edge)
            edges.Next()
        self.assertFalse(radii)
        body = bends.Shape()
        for x in [15, 165]:
            body = cut(
                body,
                BRepPrimAPI_MakeBox(gp_Pnt(x - 4, 22, -2), 8, 6, 56).Shape(),
                cylinder(x, 22, -2, 4, 56),
                cylinder(x, 28, -2, 4, 56),
            )
        for x in (29, 42, 55, 69):
            body = cut(body, cylinder(x, 25, -2, 3, 56), cylinder(180 - x, 25, -2, 3, 56))
        unify = ShapeUpgrade_UnifySameDomain(body, True, True, False)
        unify.Build()
        tr = gp_Trsf()
        tr.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(1, 2, 3)), 0.671)
        for shape in [unify.Shape(), BRepBuilderAPI_Transform(unify.Shape(), tr, True).Shape()]:
            data = step(shape)
            raw = self.direct(data, 'bent flanges with slots')
            restored, _ = _transfer(reference_step(raw), investigate=True)
            verify_target(data, restored, 1.0)

    def test_unsupported(self):
        compound = TopoDS_Compound()
        builder = BRep_Builder()
        builder.MakeCompound(compound)
        builder.Add(compound, plate())
        builder.Add(compound, cylinder(100, 0, 0, 10, 10))
        for name, shape in [
            ('two solids', compound), ('radial bore', cut(BRepPrimAPI_MakeSphere(10).Shape(), cylinder(3, 0, -12, 2, 25))),
            ('cut ring', cut(BRepPrimAPI_MakeTorus(22, 4).Shape(), cylinder(-22, 0, -12, 1, 25))),
            ('enclosed void', cut(plate(), cylinder(0, 0, 3, 2, 4))),
            ('too thin', BRepPrimAPI_MakeBox(8, 8, .001).Shape()),
        ]:
            self.rejected(step(shape), name)

    def test_spline_edge_requires_ordered_collinear_poles(self):
        from independent_step_solid import _check_linear_splines
        links = {'edge':['start','end','curve'], 'curve':['a','b','c']}
        for middle in ('0.2,0.,0.','0.2,0.0001,0.','1.2,0.,0.'):
            records = {k:('CARTESIAN_POINT', f"'',({v})")
                       for k,v in zip('abc', ('0.,0.,0.',middle,'1.,0.,0.'))}
            if middle == '0.2,0.,0.':
                _check_linear_splines(['curve'], {'EDGE_CURVE':['edge']}, records, links)
            else:
                with self.assertRaisesRegex(ValueError,'straight segment'):
                    _check_linear_splines(['curve'], {'EDGE_CURVE':['edge']}, records, links)
        with self.assertRaisesRegex(ValueError,'3D edge'):
            _check_linear_splines(['curve'], {'EDGE_CURVE':[]}, records, links)

    def test_bad_exchange(self):
        from independent_step_solid import refusal_reason
        self.assertEqual(refusal_reason(step(cut(plate(), cylinder(0,0,3,2,4)))), 'sealed-void')
        data = step(plate())
        commented = data.replace(b'DATA;', b"DATA; /* peer's note; #1=EXTERNAL_SOURCE(); */")
        self.supported(commented, 'STEP with comments')
        missing = re.sub(rb"(CLOSED_SHELL\('[^']*',\()#\d+,", rb"\1", data)
        self.assertNotEqual(missing, data)
        for kind in (b'ORIENTED_EDGE', b'FACE_BOUND'):
            flipped = re.sub(kind + rb'\([^;]*?\.[FT]\.', lambda m: m[0][:-2] + (
                b'F.' if m[0].endswith(b'T.') else b'T.'), data, count=1)
            self.assertNotEqual(flipped, data)
            self.rejected(flipped, kind)
        for name, bad in [
            ('unterminated comment', data.replace(b'DATA;', b'DATA; /* peer')),
            ('empty', b''), ('size', b' ' * 2_000_001), ('truncated', data[:-40]),
            ('missing face', missing), ('duplicate', data.replace(b'DATA;', b'DATA;#1=PLANE(\'\',#5);')),
            ('external', data.replace(b'DATA;', b"DATA;#9999=EXTERNAL_SOURCE('file:///outside');")),
            ('reference', data.replace(b'DATA;', b'REFERENCE;#555=<outside>;ENDSEC;DATA;')),
            ('cycle', data.replace(b'DATA;', b"DATA;#9999=PLANE('',#9999);")),
            ('unit', data.replace(b'.MILLI.', b'.CENTI.')),
        ]:
            self.rejected(bad, name)


if __name__ == '__main__':
    for filename in sys.argv[1:]:
        IndependentSolid().supported(Path(filename).read_bytes(), filename)
    unittest.main(argv=sys.argv[:1])
