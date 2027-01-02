"""Generated OCP cases. Set CATRE_CHECKOUT for the additional offline CLI write."""
from contextlib import redirect_stderr, redirect_stdout
import hashlib
from importlib.util import find_spec
import io
import json
import math
import os
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

scripts = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(scripts))
cli = scripts / 'experimental-catpart.py'


class CommandTests(unittest.TestCase):
    def test_parameterized_weights_are_static_and_dimensionless(self):
        from independent_spline_design import match_spline
        from independent_spline_revision import checked_links

        points = [[[0, 0, 0], [0, 5, 1]], [[3, 0, 2], [3, 5, 4]], [[8, 0, 0], [8, 5, 0]]]
        weights = [[1, .5], [1, .25], [1, 1]]
        net = (points, [[2*w for w in row] for row in weights], None)
        pole, direct, scaled = 'control_points.1.1.2', 'weights.0.1', 'weights.1.1'
        rule = dict(parameter='pull', op='divide', constant=2)
        face = dict(id='sheet', id_source='auto', op='make_bezier_surface_rface', inputs=[],
                    params=dict(control_points=points, weights=weights),
                    frame=dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1]),
                    parameter_refs={pole: ['rise'], direct: ['pull'], scaled: ['pull']},
                    direct_parameters={pole: 'rise', direct: 'pull'}, parameter_scales={scaled: rule})
        design = dict(version=2, engine='GraphSession', root='sheet', nodes=[face],
                      parameters=[dict(name='rise', value=4, unit='mm'), dict(name='pull', value=.5)])
        record = dict(engine='cadflow', design_status='captured', source_sha256='checked', design_record=design)
        for fields in (dict(value=.5), dict(value=.5, unit='1'), dict(value=50, unit='%', unit_scale=.01)):
            design['parameters'][1] = dict(name='pull', **fields)
            uses = []
            self.assertIsNone(match_spline(design, net, weight_uses=uses))
            self.assertEqual(uses, [
                dict(name='pull', sourceSlot=[1, 2], weight=.5, carrierSlot=[1, 2]),
                dict(name='pull', sourceSlot=[2, 2], weight=.25, carrierSlot=[2, 2]),
            ])
            with self.assertRaisesRegex(ValueError, 'numeric argument'):
                checked_links(record, net)
        prepare = runpy.run_path(str(cli))['_studio_reference_links']
        with TemporaryDirectory() as directory, patch.object(Path, 'cwd', return_value=Path(directory).resolve()):
            approved = set()
            manifest = Path.cwd() / 'manifest.json'
            self.assertIsNone(prepare(manifest, record, net, approved=approved))
            self.assertFalse(approved)
            (Path.cwd() / 'reference-inputs.json').write_text('["pull"]', encoding='utf-8')
            self.assertIsNone(prepare(manifest, record, net, approved=approved))
            self.assertEqual(approved, {'pull'})
        for swap in (False, True):
            for ru in (False, True):
                for rv in (False, True):
                    with self.subTest(swap=swap, ru=ru, rv=rv):
                        def orient(rows):
                            grid = list(zip(*rows)) if swap else rows
                            return [list(reversed(row) if rv else row) for row in (grid[::-1] if ru else grid)]

                        uses = []
                        match_spline(design, (orient(points), orient(net[1]), None), weight_uses=uses)
                        slots = [[2, 1], [2, 2]] if swap else [[1, 2], [2, 2]]
                        nu, nv = (2, 3) if swap else (3, 2)
                        self.assertEqual([use['carrierSlot'] for use in uses],
                                         [[nu+1-u if ru else u, nv+1-v if rv else v] for u, v in slots])
        for mapping, change in (
            (design['parameters'][1], dict(value=51)),
            (design['parameters'][1], dict(value=.5, unit='mm', unit_scale=1)),
            (design['parameters'][1], dict(value=.5, unit_scale=1)),
            (rule, dict(constant=3)), (rule, dict(constant=0)),
            (face['parameter_refs'], {direct: ['missing']}),
            (face['direct_parameters'], {scaled: 'pull'}),
            (face['params'], dict(weights=None)),
            (design['parameters'][0], dict(value=5)),
        ):
            with self.subTest(change=change), patch.dict(mapping, change), self.assertRaises(ValueError):
                match_spline(design, net)
        for path in ('weights.00.1', 'weights.3.1', 'weights.0.-1', 'weights.0.1.0'):
            with patch.dict(face['parameter_refs'], {path: ['pull']}), patch.dict(face['direct_parameters'], {path: 'pull'}):
                with self.assertRaisesRegex(ValueError, 'weight argument path'):
                    match_spline(design, net)
        net[1][1][1] += .01
        uses = []
        with self.assertRaisesRegex(ValueError, 'complete match'):
            match_spline(design, net, weight_uses=uses)
        self.assertFalse(uses)

    def test_refined_weights_keep_only_explicit_source_slots(self):
        from independent_spline_design import match_spline

        points = [[[0, 0, 0], [0, 4, 0]], [[6, 0, 2], [6, 4, 4]]]
        face = dict(id='sheet', id_source='auto', op='bezier_surface', inputs=[],
                    params=dict(points=points, weights=[[1, 1], [1, 1]]),
                    frame=dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1]),
                    parameter_refs={'weights.0.0': ['pull']}, direct_parameters={'weights.0.0': 'pull'})
        design = dict(version=2, engine='Model', root='sheet', nodes=[face], parameters=[dict(name='pull', value=1)])
        refined = [points[0], [[3, 0, 1], [3, 4, 2]], points[1]]
        inserted = dict(u_degree=1, u_knots=[0, .5, 1], u_mults=[2, 1, 2],
                        v_degree=1, v_knots=[0, 1], v_mults=[2, 2])
        for basis in (None, inserted):
            with self.subTest(basis=basis):
                uses = []
                match_spline(design, (refined, [[2, 2]]*3, basis), weight_uses=uses)
                self.assertEqual(uses, [dict(name='pull', sourceSlot=[1, 1], weight=1)])
        points[1] = points[0]
        uses = []
        with self.assertRaisesRegex(ValueError, 'Ambiguous spline UV orientation'):
            match_spline(design, (points, [[1, 1]]*2, None), weight_uses=uses)
        self.assertFalse(uses)

    def test_untraced_spline_matches_static_net_but_excludes_motion(self):
        from independent_spline_design import match_spline
        from independent_spline_revision import _checked_links, checked_links

        points = [[[0, 0, 0], [0, 5, 1]], [[3, 0, 2], [3, 5, 4]], [[8, 0, 0], [8, 5, 0]]]
        net = (points, [[1, 1] for _ in points], None)
        node = dict(id='sheet', id_source='auto', op='bezier_surface', inputs=[], params=dict(points=points),
                    frame=dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1]),
                    parameter_refs={'points.1.1.2': ['rise']}, direct_parameters={'points.1.1.2': 'rise'})
        design = dict(version=2, engine='Model', root='sheet', nodes=[node],
                      parameters=[dict(name='rise', value=4), dict(name='span', value=8)])
        record = dict(engine='cadflow', design_status='captured', source_sha256='checked', design_record=design)
        self.assertEqual(checked_links(record, net)[0], {'rise': 4})
        node['untraced_parameters'] = ['span']
        _checked_links(record, match_spline, net)
        with self.assertRaisesRegex(ValueError, 'untraced parameters'):
            checked_links(record, net)
        for invalid in (None, 'span', [], ['span', 'span'], ['unknown'], [[]]):
            node['untraced_parameters'] = invalid
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, 'Invalid untraced parameters'):
                _checked_links(record, match_spline, net)
        node['untraced_parameters'] = ['span']
        node['params']['weights'] = [[1, 1], [1, 2], [1, 1]]
        with self.assertRaisesRegex(ValueError, 'complete match'):
            _checked_links(record, match_spline, net)

    def test_static_spline_checks_evaluated_poles_and_placement_without_motion_rules(self):
        from independent_spline_design import match_spline
        from independent_spline_revision import checked_links

        points = [[[0, 0, 0], [0, 5, 1]], [[3, 0, 2], [3, 5, 4]], [[8, 0, 0], [8, 5, 0]]]
        world = [[[x+2, y-3, z+1] for x, y, z in row] for row in points]
        net = (world, [[1, 1] for _ in points], None)
        frame = dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1])
        face = dict(id='sheet', id_source='auto', op='bezier_surface', inputs=[], frame=frame,
                    params=dict(points=points), parameter_refs={'points.1.1.2': ['rise']},
                    direct_parameters={'points.1.1.2': 'rise'})
        shift = dict(id='placed', id_source='auto', op='translate', inputs=['sheet'], frame=frame,
                     params=dict(x=2, y=-3, z=1), parameter_refs={'x': ['offset']}, direct_parameters={'x': 'offset'})
        design = dict(version=2, engine='Model', root='placed', nodes=[face, shift],
                      parameters=[dict(name='rise', value=4), dict(name='offset', value=2)])
        record = dict(engine='cadflow', design_status='captured', source_sha256='checked', design_record=design)
        for node, name in ((face, 'rise'), (shift, 'offset')):
            with self.subTest(name=name):
                rule = node.pop('direct_parameters')
                match_spline(design, net)
                with self.assertRaisesRegex(ValueError, 'no proven linear rule'):
                    checked_links(record, net)
                node['untraced_parameters'] = [name]
                match_spline(design, net)
                with self.assertRaisesRegex(ValueError, 'untraced parameters'):
                    checked_links(record, net)
                del node['untraced_parameters']
                node['direct_parameters'] = rule
        shift['params']['x'] += 1
        with self.assertRaisesRegex(ValueError, 'binding disagrees'):
            match_spline(design, net)
        del shift['direct_parameters']
        with self.assertRaisesRegex(ValueError, 'complete match'):
            match_spline(design, net)

    def test_linked_surface_numbers_follow_occurrences_across_reordered_step(self):
        order = runpy.run_path(str(cli))['_ordered_set']
        design = dict(nodes=[dict(id=k) for k in ('leaf', 'z', 'a', 'b', 'root')])
        matches = [dict(path=['root', k, 'leaf']) for k in ('a', 'b', 'z')]
        revision = dict(sheets=[dict(sheet=i, previous_sheet=prev, affected_poles=int(i==1))
                                for i, prev in enumerate((3, 1, 2), 1)])
        links = ({'rise': 2}, {(1, 3, 2, 'Z'): dict(name='rise')}, matches)
        patches, (_, bindings, sorted_matches) = order(['a', 'b', 'z'], links, design, revision)
        self.assertEqual(patches, ['z', 'a', 'b'])
        self.assertEqual(list(bindings), [(2, 3, 2, 'Z')])
        self.assertEqual([m['step_face'] for m in sorted_matches], [3, 1, 2])
        self.assertEqual(revision['sheets'][1], dict(sheet=2, step_face=1, previous_step_face=3, affected_poles=1))

    def test_spline_mode_excludes_other_operations_before_reading_geometry(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            manifest = root / 'build.json'
            manifest.write_text('{}', encoding='utf-8')
            output = root / 'result.CATPart'
            conflicts = [['--analytic-only'], ['--analytic-sheet'], ['--link-parameters'],
                         ['--positioned-pockets'], ['--pocket-origin', '0', '0'], ['--changes', 'changes.json'],
                         ['--target-step', 'new.step'], ['--target-manifest', 'new.json']]
            cases = [(mode, args) for mode in ('--spline-sheet', '--spline-set') for args in conflicts]
            cases += [('--spline-set', ['--spline-sheet']), ('--spline-set', ['--analytic-only', '--reference-skeleton', '--link-parameters']),
                      ('--spline-set', ['--set', 'Pitch=2', '--target-step', 'new.step', '--target-manifest', 'new.json'])]
            for mode, args in cases:
                with self.subTest(mode=mode, args=args):
                    errors = io.StringIO()
                    argv = [str(cli), '--catre', str(scripts), mode, *args,
                            str(root / 'input.step'), str(manifest), str(output)]
                    with patch.object(sys, 'argv', argv), redirect_stderr(errors), self.assertRaises(SystemExit) as failure:
                        runpy.run_path(str(cli), run_name='__main__')
                    self.assertEqual(failure.exception.code, 2)
                    self.assertIn(f'{mode} requires OCCT', errors.getvalue())
                    self.assertFalse(output.exists())


MULTI = dict(u_degree=3, v_degree=2, u_knots=[-4., -3.5, -.25, 2.], v_knots=[5., 6.25, 10., 13.],
             u_mults=[4, 1, 2, 4], v_mults=[3, 1, 1, 3])


def set_manifest(step, *, notebook=False):
    data = step.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if notebook:
        return dict(schema_version=1, engine='cadflow 0.2.0', source_sha256=digest, geometry_kind='surface',
                    volume_mm3=0, template='example', notebook_sha256=hashlib.sha256(b'notebook').hexdigest(),
                    parameters={}, parameter_overrides={}, cells=[], timings={}, design_status='unavailable')
    return dict(engine='cadflow', source_sha256=digest, source='model.py', sourceHash=hashlib.sha256(b'model').hexdigest(),
                artifacts=[dict(path='published/model.STP', size=len(data), hash=digest)])


def surface(*, bezier=False, closed=False, rational=True, u_degree=2, v_degree=3,
            u_knots=(-4., 2.), v_knots=(5., 13.), u_mults=(3, 3), v_mults=(4, 4),
            control_points=None, control_weights=None):
    from OCP.Geom import Geom_BSplineSurface, Geom_BezierSurface
    from OCP.TColStd import TColStd_Array1OfInteger, TColStd_Array1OfReal, TColStd_Array2OfReal
    from OCP.TColgp import TColgp_Array2OfPnt
    from OCP.gp import gp_Pnt

    def vector(kind, values):
        array = kind(1, len(values))
        for index, value in enumerate(values, 1):
            array.SetValue(index, value)
        return array

    nu, nv = sum(u_mults)-u_degree-1, sum(v_mults)-v_degree-1
    poles = TColgp_Array2OfPnt(1, nu, 1, nv)
    weights = TColStd_Array2OfReal(1, nu, 1, nv)
    for i in range(nu):
        for j in range(nv):
            k = 0 if closed and j == nv-1 else j
            xyz = control_points[i][j] if control_points is not None else (8*i, 5*k, i*k + .25*k*k)
            w = control_weights[i][j] if control_weights is not None else 1. + (nv*i+k)/32.
            poles.SetValue(i+1, j+1, gp_Pnt(*xyz))
            weights.SetValue(i+1, j+1, w if rational else 1.)
    if bezier:
        return Geom_BezierSurface(poles, weights)
    return Geom_BSplineSurface(poles, weights, vector(TColStd_Array1OfReal, u_knots), vector(TColStd_Array1OfReal, v_knots),
                               vector(TColStd_Array1OfInteger, u_mults), vector(TColStd_Array1OfInteger, v_mults), u_degree, v_degree)


def bowed_face(patch_surface):
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeWire
    from OCP.BRepLib import BRepLib
    from OCP.GCE2d import GCE2d_MakeSegment
    from OCP.Geom2d import Geom2d_BezierCurve
    from OCP.TColgp import TColgp_Array1OfPnt2d
    from OCP.gp import gp_Pnt2d

    # The complete rectangle and this cut have identical corners and UV extrema.
    points = TColgp_Array1OfPnt2d(1, 3)
    for i, xy in enumerate([(0., 0.), (.5, .2), (1., 0.)], 1):
        points.SetValue(i, gp_Pnt2d(*xy))
    wire = BRepBuilderAPI_MakeWire()
    wire.Add(BRepBuilderAPI_MakeEdge(Geom2d_BezierCurve(points), patch_surface).Edge())
    corners = [(1., 0.), (1., 1.), (0., 1.), (0., 0.)]
    for a, b in zip(corners, corners[1:]):
        segment = GCE2d_MakeSegment(gp_Pnt2d(*a), gp_Pnt2d(*b)).Value()
        wire.Add(BRepBuilderAPI_MakeEdge(segment, patch_surface).Edge())
    outer = wire.Wire()
    assert BRepLib.BuildCurves3d_s(outer, 1e-7)
    return BRepBuilderAPI_MakeFace(patch_surface, outer, True).Face()


class SourceTests(unittest.TestCase):
    def publication(self, face):
        from OCP.IFSelect import IFSelect_RetDone
        from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer

        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        step = Path(folder.name) / 'input.step'
        writer = STEPControl_Writer()
        self.assertEqual(writer.Transfer(face, STEPControl_AsIs), IFSelect_RetDone)
        self.assertEqual(writer.Write(str(step)), IFSelect_RetDone)
        return dict(source_sha256=hashlib.sha256(step.read_bytes()).hexdigest()), step

    def test_world_poles_and_weights_follow_reversed_u(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
        from OCP.TopLoc import TopLoc_Location
        from OCP.TopoDS import TopoDS
        from OCP.gp import gp_Ax1, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec
        from independent_sheet_source import _spline_net

        move = gp_Trsf()
        move.SetRotation(gp_Ax1(gp_Pnt(), gp_Dir(1, 2, 3)), .72)
        move.SetTranslationPart(gp_Vec(51., -20., 7.))
        for bezier, rational in ((False, True), (True, True), (True, False)):
            s = surface(bezier=bezier, rational=rational)
            face = BRepBuilderAPI_MakeFace(s, 1e-7).Face().Moved(TopLoc_Location(move))
            points, weights, basis = _spline_net(TopoDS.Face_s(face.Reversed()))
            self.assertIsNone(basis)
            for i in range(3):
                for j in range(4):
                    expected = s.Pole(3-i, j+1).Transformed(move)
                    self.assertLess(expected.Distance(gp_Pnt(*points[i][j])), 1e-10)
                    self.assertEqual(weights[i][j], s.Weight(3-i, j+1))

    def test_occt_refinement_preserves_a_local_edit_across_multiple_target_poles(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
        from OCP.GeomConvert import GeomConvert
        from independent_sheet_source import checked_spline
        from independent_spline_design import plan

        def refined(poles, weights):
            face = surface(bezier=True, control_points=poles, control_weights=weights)
            spline = GeomConvert.SurfaceToBSplineSurface_s(face)
            spline.IncreaseDegree(4, 4)
            spline.InsertUKnot(.39, 2, 1e-10, True)
            spline.InsertVKnot(.61, 1, 1e-10, True)
            spline.ExchangeUV()
            spline.UReverse()
            record, step = self.publication(BRepBuilderAPI_MakeFace(spline, 1e-7).Face())
            return checked_spline(record, step)

        points = [[[8*i, 5*j, i*j+.25*j*j] for j in range(4)] for i in range(3)]
        weights = [[1+(4*i+j)/32 for j in range(4)] for i in range(3)]
        path = 'control_points.1.2.2'
        node = dict(id='skin', id_source='auto', op='make_bezier_surface_rface', inputs=[],
                    params=dict(control_points=points, weights=weights),
                    frame=dict(origin=[0,0,0], x_axis=[1,0,0], y_axis=[0,1,0], z_axis=[0,0,1]),
                    parameter_refs={path:['Crown']}, direct_parameters={path:'Crown'})
        design = dict(version=2, engine='GraphSession', root='skin', nodes=[node],
                      parameters=[dict(name='Crown', value=3)])
        initial = refined(points, weights)
        _, links = plan(design, *initial)
        self.assertGreater(len(links), 1)
        self.assertEqual({key[2] for key in links}, {'Z'})
        points[1][2][2] = 7
        edited, _, _ = refined(points, weights)
        for i, row in enumerate(edited, 1):
            for j, (_, _, height) in enumerate(row, 1):
                rule = links.get((i, j, 'Z'))
                expected = 7*rule['scale']+rule['offset_mm'] if rule else initial[0][i-1][j-1][2]
                self.assertAlmostEqual(height, expected, delta=1e-8)

    def test_nonuniform_spans_preserve_rational_geometry_and_reflect_only_u(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
        from OCP.TopoDS import TopoDS
        from independent_sheet_source import _spline_net

        for rational in (True, False):
            s = surface(**MULTI, rational=rational)
            face = BRepBuilderAPI_MakeFace(s, 1e-7).Face()
            for reverse in (False, True):
                with self.subTest(rational=rational, reverse=reverse):
                    points, weights, basis = _spline_net(TopoDS.Face_s(face.Reversed()) if reverse else face)
                    expected = dict(MULTI, u_knots=[-2., .25, 3.5, 4.], u_mults=[4, 2, 1, 4]) if reverse else MULTI
                    self.assertEqual(basis, expected)
                    self.assertEqual((len(points), len(points[0])), (7, 5))
                    rebuilt = surface(**basis, control_points=points, control_weights=weights)
                    for u in (-4., -3.875, -3.5, -1., -.25, 1.5, 2.):
                        for v in (5., 5.25, 6.25, 9., 10., 12., 13.):
                            actual = rebuilt.Value(-u if reverse else u, v)
                            self.assertLess(actual.Distance(s.Value(u, v)), 1e-10)

    def test_matched_step_and_explicit_mode(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
        from independent_sheet_source import checked_sheet, checked_spline

        for spec in ({}, MULTI):
            s = surface(**spec)
            record, step = self.publication(BRepBuilderAPI_MakeFace(s, 1e-7).Face())
            points, weights, basis = checked_spline(record, step)
            self.assertEqual(basis, spec or None)
            for i in range(s.NbUPoles()):
                for j in range(s.NbVPoles()):
                    for actual, expected in zip(points[i][j], s.Pole(i+1, j+1).Coord()):
                        self.assertAlmostEqual(actual, expected)
                    self.assertAlmostEqual(weights[i][j]/weights[0][0], s.Weight(i+1, j+1))
        with self.assertRaisesRegex(ValueError, 'planar and cylindrical'):
            checked_sheet(record, step)
        for bad in (dict(record, geometry_kind='solid'), dict(record, source_sha256='stale')):
            with self.assertRaisesRegex(ValueError, 'matching'):
                checked_spline(bad, step)

    def test_reject_loose_three_dimensional_boundary(self):
        from OCP.BRep import BRep_Builder, BRep_Tool
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
        from OCP.TopAbs import TopAbs_EDGE
        from OCP.TopExp import TopExp, TopExp_Explorer
        from OCP.TopoDS import TopoDS
        from independent_sheet_source import _spline_net

        for target in ('edge', 'vertex'):
            face = BRepBuilderAPI_MakeFace(surface(), 1e-7).Face()
            edge = TopoDS.Edge_s(TopExp_Explorer(face, TopAbs_EDGE).Current())
            if target == 'edge':
                BRep_Builder().UpdateEdge(edge, .002)
            else:
                vertex = TopExp.FirstVertex_s(edge)
                moved = BRep_Tool.Pnt_s(vertex)
                moved.SetZ(moved.Z()+.001)
                BRep_Builder().UpdateVertex(vertex, moved, .002)
            with self.assertRaisesRegex(ValueError, 'tolerance'):
                _spline_net(face)

    def test_reject_partial_bowed_closed_periodic_and_analytic(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
        from OCP.BRepTools import BRepTools
        from OCP.gp import gp_Pln
        from independent_sheet_source import _spline_net

        s = surface(bezier=True)
        bowed = bowed_face(s)
        for actual, limit in zip(BRepTools.UVBounds_s(bowed), s.Bounds()):
            self.assertAlmostEqual(actual, limit, delta=1e-6)
        with self.assertRaisesRegex(ValueError, 'isoparametric'):
            _spline_net(bowed)
        with self.assertRaisesRegex(ValueError, 'full-domain'):
            _spline_net(BRepBuilderAPI_MakeFace(s, 0., .78, 0., 1., 1e-7).Face())
        with self.assertRaisesRegex(ValueError, 'nonperiodic'):
            _spline_net(BRepBuilderAPI_MakeFace(surface(closed=True), 1e-7).Face())
        periodic = surface(closed=True)
        periodic.SetVPeriodic()
        with self.assertRaisesRegex(ValueError, 'nonperiodic'):
            _spline_net(BRepBuilderAPI_MakeFace(periodic, 1e-7).Face())
        with self.assertRaisesRegex(ValueError, 'B-spline or Bezier'):
            _spline_net(BRepBuilderAPI_MakeFace(gp_Pln(), 0., 2., 0., 3.).Face())

    def test_one_multispan_axis_and_rejected_knot_domains(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
        from independent_sheet_source import _axis_sensitivity, _spline_net

        split = surface()
        split.InsertUKnot(.1, 1, 0.)
        points, _, basis = _spline_net(BRepBuilderAPI_MakeFace(split, 1e-7).Face())
        self.assertEqual(len(points), 4)
        self.assertEqual(basis, dict(u_degree=2, v_degree=3, u_knots=[-4., .1, 2.], v_knots=[5., 13.],
                                     u_mults=[3, 1, 3], v_mults=[4, 4]))
        with self.assertRaisesRegex(ValueError, 'full-domain'):
            _spline_net(BRepBuilderAPI_MakeFace(split, -4., .1, 5., 13., 1e-7).Face())
        unclamped = surface(u_knots=(-5., -4., 2.), u_mults=(1, 2, 3))
        with self.assertRaisesRegex(ValueError, 'clamped'):
            _spline_net(BRepBuilderAPI_MakeFace(unclamped, 1e-7).Face())
        for interior in (0., 1e-13, 1., float('nan')):
            with self.subTest(interior=interior), self.assertRaisesRegex(ValueError, 'knot'):
                _axis_sensitivity(2, [0., interior, 1.], [3, 1, 3], 4)
        self.assertAlmostEqual(_axis_sensitivity(2, [0., 1e-6, 1.], [3, 1, 3], 4), 2e6)

    def test_spline_set_rejects_lost_faces_extra_geometry_and_stale_manifests(self):
        from OCP.BRep import BRep_Builder
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeVertex
        from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
        from OCP.TopAbs import TopAbs_INTERNAL
        from OCP.TopoDS import TopoDS_Compound
        from OCP.gp import gp_Pnt
        from independent_sheet_source import _sheet_faces, checked_spline_set

        face = BRepBuilderAPI_MakeFace(surface(), 1e-7).Face()
        bare, step = self.publication(face)
        record = set_manifest(step)
        notebook = set_manifest(step, notebook=True)
        for valid in (record, notebook):
            with self.assertRaisesRegex(ValueError, 'at least two'):
                checked_spline_set(valid, step)
        artifact = record['artifacts'][0]
        for bad in (bare, dict(bare, engine='cadflow'), dict(record, sourceHash='bad'),
                    dict(record, artifacts=[dict(artifact, hash='0'*64)]),
                    dict(record, artifacts=[dict(artifact, size=artifact['size']+1)]),
                    dict(record, artifacts=[dict(artifact, path='report.txt')]),
                    dict(notebook, schema_version=True), dict(notebook, schema_version=2),
                    dict(notebook, notebook_sha256='missing'), dict(notebook, volume_mm3=False),
                    {k: v for k, v in notebook.items() if k != 'volume_mm3'}):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, 'publication'):
                checked_spline_set(bad, step)
        for change in (dict(source_sha256='stale'), dict(geometry_kind='solid'), dict(engine='other'), dict(volume_mm3=2)):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, 'matching|publication'):
                checked_spline_set(dict(record, **change), step)
        with self.assertRaisesRegex(ValueError, 'orientation'):
            list(_sheet_faces(face.Oriented(TopAbs_INTERNAL)))
        builder = BRep_Builder()
        second = BRepBuilderAPI_MakeFace(surface(**MULTI), 1e-7).Face()
        for extra in (BRepBuilderAPI_MakeVertex(gp_Pnt(1, 2, 3)).Vertex(), BRepPrimAPI_MakeBox(1., 2., 3.).Shape(),
                      face.Reversed(), bowed_face(surface(bezier=True)), None):
            compound = TopoDS_Compound()
            builder.MakeCompound(compound)
            builder.Add(compound, face)
            builder.Add(compound, second)
            if extra is not None:
                builder.Add(compound, extra)
            # Model a dropped STEP face or a transferred shape carrying an
            # extra occurrence. Keep the topology and spline checks real.
            with patch('independent_sheet_source._transfer', return_value=(compound, 3)), self.assertRaises(ValueError):
                checked_spline_set(record, step)

    @unittest.skipUnless(os.environ.get('CATRE_CHECKOUT') and find_spec('cadflow'), 'Requires CadFlow and CATRE_CHECKOUT')
    def test_spline_set_cadflow_publications(self):
        import cadflow as cad
        from independent_sheet_source import checked_spline, checked_spline_set

        grid = [[(8*i, 6*j, i*j/2+i*i) for j in range(3)] for i in range(5)]
        island = [[(70-4*i, 5*j, 2+i*j/4) for j in range(3)] for i in range(5)]
        cluster = [[(x, 6*j, j*j) for j in range(3)] for x in (0, 10, 10.0005, 20)]
        with cad.GraphSession():
            left = cad.make_bezier_surface_rface(grid[:3])
            right = cad.make_bezier_surface_rface(grid[2:])
            joined = cad.sew_faces_rshell([left, right])
            clustered = cad.make_bezier_surface_rface(cluster)
            separate = cad.make_bspline_surface_rface(
                island, u_degree=2, v_degree=2, u_knots=[0, 2, 3, 8], v_knots=[0, 1],
                u_mults=[3, 1, 1, 3], v_mults=[3, 3], weights=[[1+.03*i+.02*j for j in range(3)] for i in range(5)])
        with TemporaryDirectory() as folder:
            for name, source, grids in (('joined', joined, [grid[:3], grid[2:]]),
                                        ('separate', [left, separate], [grid[:3], island]),
                                        ('cluster', [clustered, separate], [cluster, island]),
                                        ('mixed', [joined, separate], [grid[:3], grid[2:], island])):
                step = Path(folder) / f'{name}.step'
                cad.export_step(source, str(step))
                record = set_manifest(step, notebook=name in ('cluster', 'mixed'))
                if name == 'joined':
                    record.update(design_status='captured', design_record=cad.design_record(joined))
                manifest = step.with_suffix('.json')
                manifest.write_text(json.dumps(record), encoding='utf-8')
                with self.assertRaisesRegex(ValueError, 'one STEP face'):
                    checked_spline(record, step)
                patches = checked_spline_set(record, step)
                # These grids have distinct X extents. Match independently of
                # STEP component order, then check every oriented pole in mm.
                actual = sorted((p[0] for p in patches), key=lambda grid: min(row[0][0] for row in grid))
                for received, expected in zip(actual, grids, strict=True):
                    for row, original in zip(received, expected, strict=True):
                        for xyz, source_xyz in zip(row, original, strict=True):
                            self.assertLess(math.dist(xyz, source_xyz), 1e-9)
                for nets in (False, True):
                    output = step.with_suffix('.net.CATPart' if nets else '.CATPart')
                    argv = [str(cli), '--catre', os.environ['CATRE_CHECKOUT'], '--spline-set']
                    if nets:
                        argv.append('--reference-skeleton')
                    argv += [str(step), str(manifest), str(output)]
                    stdout = io.StringIO()
                    with patch.object(sys, 'argv', argv), redirect_stdout(stdout):
                        runpy.run_path(str(cli), run_name='__main__')
                    info = json.loads(stdout.getvalue())
                    self.assertEqual(info['source_sha256'], record['source_sha256'])
                    self.assertEqual((info['solids'], info['sheets'], info['parameter_linkage']), (0, len(grids), 'none'))
                    self.assertFalse(info['shared_topology'] or info['sewn'] or info['catia_verified'])
                    self.assertEqual(bool(info['reference_features']), nets)
                    import b33_datums_reader as reader
                    doc = reader.read(output.read_bytes())
                    self.assertEqual(len(doc.unsupported), len(grids))
                    if nets:
                        self.assertEqual(info['skipped_reference_lines'], 3 if name == 'cluster' else 0)
                        self.assertEqual(info['reference_features'], sum(len(group['items']) for group in doc.sets))
                        for i, (points, _, _) in enumerate(patches):
                            self.assertEqual([tuple(p['at']) for p in doc.sets[2*i]['items']], [p for row in points for p in row])
                            lines = len(doc.sets[2*i+1]['items'])
                            nu, nv = len(points), len(points[0])
                            self.assertEqual(info['surfaces'][i]['skipped_reference_lines'], (nu-1)*nv+nu*(nv-1)-lines)

    @unittest.skipUnless(os.environ.get('CATRE_CHECKOUT'), 'Set CATRE_CHECKOUT for offline writing')
    def test_cli_publishes_only_static_geometry(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace

        for spec, degrees in (({}, (2, 3)), (MULTI, (3, 2))):
            with self.subTest(degrees=degrees):
                record, step = self.publication(BRepBuilderAPI_MakeFace(surface(**spec), 1e-7).Face())
                self.check_static_export(record, step, degrees)

    def check_static_export(self, record, step, degrees):
        manifest = step.with_suffix('.json')
        manifest.write_text(json.dumps(record), encoding='utf-8')
        output = step.with_suffix('.CATPart')
        argv = [str(cli), '--catre', os.environ['CATRE_CHECKOUT'], '--spline-sheet', str(step), str(manifest), str(output)]
        stdout = io.StringIO()
        with patch.object(sys, 'argv', argv), redirect_stdout(stdout):
            runpy.run_path(str(cli), run_name='__main__')
        report = json.loads(stdout.getvalue())
        self.assertGreater(output.stat().st_size, 0)
        self.assertEqual(report['source_sha256'], record['source_sha256'])
        self.assertEqual((report['u_degree'], report['v_degree']), degrees)
        self.assertEqual(report['parameter_linkage'], 'none')
        self.assertIs(report['sheet_parametric'], False)
        self.assertIs(report['catia_verified'], False)


if __name__ == '__main__':
    unittest.main()
