"""Pure Python checks of the spline reference length plan, without a CAD host."""
from copy import deepcopy
from itertools import product
import json
import math
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1] / 'scripts'))
from independent_spline_design import _orient, _shape, _source, _target, match_rectangle, match_spline, plan, plan_many


def node(op, params, *inputs):
    return dict(id=op, id_source='auto', op=op, params=params, inputs=list(inputs), parameter_refs={},
                frame=dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1]))


def direct(feature, path, name):
    feature['parameter_refs'][path] = [name]
    feature.setdefault('direct_parameters', {})[path] = name


def panel():
    points = [[[0, 0, 8], [0, 8, 0]], [[6, 0, 3], [6, 8, 12]], [[10, 0, 5], [10, 8, 8]]]
    face = node('bezier_surface', dict(points=deepcopy(points), weights=None))
    direct(face, 'points.0.0.2', 'lift')
    face['parameter_refs']['points.0.1.2'] = ['lift', 'fall']
    face['parameter_combinations'] = {'points.0.1.2': dict(terms=[dict(parameter='lift', scale=0.5),
                                                                 dict(parameter='fall', scale=-1)], offset_mm=4)}
    record = dict(version=2, engine='Model', root=face['id'], nodes=[face],
                  parameters=[dict(name='lift', value=0.8, unit='cm', unit_scale=10), dict(name='fall', value=8)])
    return record, points, [[1, 1] for _ in points], None


def multi():
    points = [[[i*10, j*6, i+j] for j in range(3)] for i in range(6)]
    weights = [[1+i*0.1, 1, 2] for i in range(6)]
    basis = dict(u_degree=2, u_knots=[-3, 1/3, 2, 7], u_mults=[3, 2, 1, 3],
                 v_degree=2, v_knots=[4, 11], v_mults=[3, 3])
    face = node('make_bspline_surface_rface', dict(control_points=deepcopy(points), weights=deepcopy(weights),
                                                   tag_prefix=None, **deepcopy(basis)))
    direct(face, 'control_points.2.1.2', 'peak')
    record = dict(version=2, engine='GraphSession', root=face['id'], nodes=[face],
                  parameters=[dict(name='peak', value=3)])
    return record, points, weights, basis


def sewn():
    record, points, weights, basis = multi()
    face = record['nodes'][0]
    shift = node('make_translate_rshape', dict(vector=[0, 10, 0]), face['id'])
    direct(shift, 'vector.1', 'gap')
    fixed_points = [[[0, 0, 12], [0, 1, 9]], [[2, 0, 8], [2, 1, 11]]]
    fixed = node('make_bezier_surface_rface', dict(control_points=fixed_points))
    sew = node('sew_faces_rshell', dict(face_count=3, tolerance=1e-6, tag_prefix=None),
               face['id'], fixed['id'], shift['id'])
    turn = node('make_rotate_rshape', dict(axis=[0, 0, 1], angle=90, origin=[0, 0, 0]), sew['id'])
    record['nodes'].extend([shift, fixed, sew, turn])
    record['parameters'].append(dict(name='gap', value=1, unit='cm', unit_scale=10))
    record['root'] = turn['id']

    def world(grid, gap=0):
        return [[[-y-gap, x, z] for x, y, z in row] for row in grid]

    # One STEP patch transposes the grid and reverses the source U direction.
    moved = [list(row) for row in zip(*world(points, 10)[::-1])]
    moved_weights = [[w*2 for w in row] for row in zip(*weights[::-1])]
    moved_basis = dict(u_degree=2, u_knots=[0, 1], u_mults=[3, 3], v_degree=2,
                       v_knots=[-7, -2, -1/3, 3], v_mults=[3, 1, 2, 3])
    return record, [(moved, moved_weights, moved_basis), (world(points), weights, basis),
                    (world(fixed_points), [[1, 1], [1, 1]], None)]


def refined_patch():
    points = [[[i*7+j, j*4, 2*i+j] for j in range(5)] for i in range(4)]
    weights = [[1+(i+2*j)%4 for j in range(5)] for i in range(4)]
    face = node('make_bspline_surface_rface', dict(control_points=points, weights=weights,
                u_degree=2, u_knots=[-1, 0, 3], u_mults=[3, 1, 3],
                v_degree=2, v_knots=[1, 4, 6], v_mults=[3, 2, 3]))
    direct(face, 'control_points.1.2.2', 'lift')
    direct(face, 'control_points.2.2.2', 'bend')
    record = dict(version=2, engine='GraphSession', root=face['id'], nodes=[face],
                  parameters=[dict(name='lift', value=.4, unit='cm', unit_scale=10), dict(name='bend', value=6)])

    # Split U at 1/4, elevate both quadratic pieces to cubics, remove the
    # redundant C1 join pole, then insert 5/8. V has two C0 quartic pieces.
    u = [(1, 0, 0, 0), (1/3, 2/3, 0, 0), (0, 11/12, 1/12, 0), (0, .5, .5, 0),
         (0, 1/8, 17/24, 1/6), (0, 0, 1/3, 2/3), (0, 0, 0, 1)]
    piece = [(1, 0, 0), (.5, .5, 0), (1/6, 2/3, 1/6), (0, .5, .5), (0, 0, 1)]
    v = [(*c, 0, 0) for c in piece] + [(0, 0, *c) for c in piece[1:]]
    net, rational, motion = [], [], []
    for row in u:
        net.append([])
        rational.append([])
        motion.append([])
        for col in v:
            factors = {(i, j): x*y*weights[i][j] for i, x in enumerate(row) for j, y in enumerate(col)}
            w = sum(factors.values())
            net[-1].append([sum(c*points[i][j][k] for (i, j), c in factors.items())/w for k in range(3)])
            rational[-1].append(3*w)
            motion[-1].append((factors[1, 2]/w, factors[2, 2]/w))
    basis = dict(u_degree=3, u_knots=[2, 4, 7, 10], u_mults=[4, 2, 1, 4],
                 v_degree=4, v_knots=[-6, 0, 4], v_mults=[5, 4, 5])
    return record, (net, rational, basis), motion


class SplineRefinement(unittest.TestCase):
    def test_elevation_does_not_drive_a_stationary_row(self):
        scales = [2, -3, 1]
        grid = [[[10*i, 7*j, 5*s+i] for j in range(2)] for i, s in enumerate(scales)]
        face = node('bezier_surface', dict(points=grid))
        face['parameter_affines'] = {}
        for i, s in enumerate(scales):
            for j in range(2):
                key = f'points.{i}.{j}.2'
                face['parameter_refs'][key] = ['height']
                face['parameter_affines'][key] = dict(parameter='height', scale=s, offset_mm=i)
        record = dict(version=2, engine='Model', root=face['id'], nodes=[face], parameters=[dict(name='height', value=5)])
        # Exact Bernstein coefficients of the degree-five representation.
        net = [[[4*i, 7*j, 5*s+0.4*i] for j in range(2)] for i, s in enumerate([2, 0, -1.1, -1.3, -.6, 1])]
        _, links = plan(record, net, [[1, 1] for _ in net], None)
        self.assertEqual(set(links), {(i, j, 'Z') for i in (1, 3, 4, 5, 6) for j in (1, 2)})

    def test_insertion_at_an_existing_break_leaves_the_other_axis_unchanged(self):
        record, points, weights, basis = multi()
        direct(record['nodes'][0], 'control_points.3.0.2', 'peak')
        # At U=2 only the new fifth row changes. Its two homogeneous
        # contributions are in the ratio 3:1 before applying source weights.
        row, factors = [], []
        for j in range(3):
            a, b = 3*weights[3][j], weights[4][j]
            row.append([(a*x+b*y)/(a+b) for x, y in zip(points[3][j], points[4][j])])
            factors.append((a+b)/4)
        points.insert(4, row)
        weights.insert(4, factors)
        basis['u_mults'][2] = 2
        basis['u_knots'][1] = round(1/3, 12)
        _, links = plan(record, points, weights, basis)
        self.assertEqual(len(links), 3)
        self.assertAlmostEqual(links[5, 1, 'Z']['scale'], 3*1.3/(3*1.3+1.4))
        self.assertAlmostEqual(links[5, 1, 'Z']['offset_mm'], 4*1.4/(3*1.3+1.4))
        basis['v_knots'] = [4, 6, 11]
        basis.update(v_degree=1, v_mults=[2, 1, 2])
        with self.assertRaisesRegex(ValueError, 'No complete match'):
            plan(record, points, weights, basis)

    def test_unequal_rational_axes_preserve_affine_drivers_and_parity(self):
        record, (points, weights, basis), motion = refined_patch()
        for swap, ru, rv in product((False, True), repeat=3):
            with self.subTest(swap=swap, ru=ru, rv=rv):
                def orient(grid):
                    rows = [row[::-1] if rv else row[:] for row in (grid[::-1] if ru else grid)]
                    return list(map(list, zip(*rows))) if swap else rows
                target = {}
                for src, dst, reverse in zip('uv', 'vu' if swap else 'uv', (ru, rv)):
                    step = -1 if reverse else 1
                    target[dst+'_degree'] = basis[src+'_degree']
                    target[dst+'_mults'] = basis[src+'_mults'][::step]
                    target[dst+'_knots'] = [step*k for k in basis[src+'_knots'][::step]]
                net, rational = orient(points), orient(weights)
                values, links = plan(record, net, rational, target)
                self.assertEqual(values, dict(lift=4, bend=6))
                source = _source(record, _shape(net))
                _, axes = _target(net, rational, target)
                grid, parity = _orient(*source[:3], net, rational, axes, with_parity=True)
                self.assertEqual(parity, swap ^ ru ^ rv)
                for i, row in enumerate(orient(motion)):
                    for j, (a, b) in enumerate(row):
                        if not (a or b):
                            continue
                        link = links.pop((i+1, j+1, 'Z'))
                        terms = {t['name']: t['scale'] for t in link.get('terms', [link])}
                        self.assertEqual(terms, grid[i][j][2].scales)
                        self.assertAlmostEqual(terms.get('lift', 0), a, places=14)
                        self.assertAlmostEqual(terms.get('bend', 0), b, places=14)
                        self.assertAlmostEqual(link['offset_mm'], net[i][j][2]-4*a-6*b, places=13)
                self.assertFalse(links)

    def test_shared_leaf_matches_different_step_bases_by_occurrence(self):
        record, (net, rational, basis), _ = refined_patch()
        face = record['nodes'][0]
        shift = node('make_translate_rshape', dict(vector=[0, 10, 0]), face['id'])
        direct(shift, 'vector.1', 'gap')
        sew = node('sew_faces_rshell', dict(face_count=2, tolerance=1e-6), face['id'], shift['id'])
        record['parameters'].append(dict(name='gap', value=10))
        record['nodes'].extend([shift, sew])
        record['root'] = sew['id']
        p = face['params']
        original = p['control_points'], p['weights'], {k: p[k] for k in basis}
        placed = [[(x, y+10, z) for x, y, z in row] for row in net], rational, basis
        _, links, matches = plan_many(record, [placed, original])
        self.assertEqual([m['path'] for m in matches], [[sew['id'], shift['id'], face['id']], [sew['id'], face['id']]])
        self.assertEqual([_shape(m['grid']) for m in matches], [(7, 9), (4, 5)])
        self.assertEqual(len([k for k in links if k[-1] == 'Y']), 63)
        self.assertAlmostEqual(links[1, 4, 5, 'Y']['scale'], 1)
        with self.assertRaisesRegex(ValueError, 'Repeated'):
            plan_many(record, [placed, placed])
        shift['params']['vector'][1] = record['parameters'][-1]['value'] = 0
        with self.assertRaisesRegex(ValueError, 'Ambiguous'):
            plan_many(record, [(net, rational, basis), original])

    def test_refinement_rejects_inconsistent_basis_weights_and_poles(self):
        for change in ('missing', 'multiplicity', 'ambiguous', 'lower', 'interior', 'weight', 'subnormal', 'target'):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, 'No complete match|Unresolved'):
                record, (net, weights, basis), _ = refined_patch()
                if change == 'missing':
                    basis['u_knots'][1] += .01
                elif change == 'multiplicity':
                    basis['u_mults'] = [4, 1, 2, 4]
                elif change == 'ambiguous':
                    basis['u_knots'][2] = 4+1.2e-11
                elif change == 'lower':
                    basis.update(u_degree=1, u_knots=list(range(7)), u_mults=[2, 1, 1, 1, 1, 1, 2])
                elif change == 'interior':
                    net[4][2][0] += .0001
                elif change == 'weight':
                    weights[2][3] *= 1.00001
                elif change == 'subnormal':
                    p = record['nodes'][0]['params']
                    p['weights'] = [[w*1e-316 for w in row] for row in p['weights']]
                    weights = [[w*1e-316 for w in row] for row in weights]
                else:
                    weights = [[w*1e-311 for w in row] for row in weights]
                plan(record, net, weights, basis)

    def test_max_degree_elevation_keeps_small_nonzero_motion(self):
        p, q = 12, 25
        points = [[[i, j, int(i == 1)] for j in range(2)] for i in range(p+1)]
        face = node('bezier_surface', dict(points=points))
        direct(face, 'points.1.0.2', 'height')
        record = dict(version=2, engine='Model', root=face['id'], nodes=[face], parameters=[dict(name='height', value=1)])
        net = [[[i*p/q, j, p*math.comb(q-p, i-1)/math.comb(q, i) if i else 0] for j in range(2)] for i in range(q+1)]
        _, links = plan(record, net, [[1, 1] for _ in net], None)
        self.assertEqual(len(links), q-p+1)
        for i in range(1, q-p+2):
            self.assertAlmostEqual(links[i+1, 1, 'Z']['scale'], net[i][0][2], places=15)


class SplineSetDesign(unittest.TestCase):
    def test_occurrence_paths_and_motion_follow_step_order(self):
        record, patches = sewn()
        patches[0][0][1][3][2] += 1e-9
        original = deepcopy((record, patches))
        face, shift, fixed, sew, turn = [n['id'] for n in record['nodes']]
        values, links, matches = plan_many(record, patches)
        self.assertEqual((record, patches), original)
        self.assertEqual(values, dict(peak=3, gap=10))
        self.assertEqual([m['path'] for m in matches],
                         [[turn, sew, shift, face], [turn, sew, face], [turn, sew, fixed]])
        self.assertEqual(len(links), 20)
        self.assertEqual(links[1, 2, 4, 'X'], dict(name='gap', scale=-1, offset_mm=-6))
        self.assertEqual(links[2, 3, 2, 'Z'], dict(name='peak', scale=1, offset_mm=0))
        self.assertEqual(links[1, 2, 4, 'Z'], dict(name='peak', scale=1, offset_mm=patches[0][0][1][3][2]-3))
        self.assertEqual([v.value for v in matches[0]['grid'][1][3]], [-16, 20, 3])
        self.assertEqual(matches[0]['grid'][1][3][2].constant, 0)
        self.assertEqual(matches[1]['grid'][2][1][0].scales, {})
        self.assertFalse(any(key[0] == 3 for key in links))
        other, reversed_links, reversed_matches = plan_many(record, patches[::-1])
        self.assertEqual(other, values)
        self.assertEqual(reversed_matches, matches[::-1])
        self.assertEqual(reversed_links, {(4-s, u, v, k): b for (s, u, v, k), b in links.items()})

    def test_weights_and_knots_distinguish_coincident_control_grids(self):
        for distinguish in ('weights', 'knots'):
            with self.subTest(distinguish=distinguish):
                record, points, weights, basis = multi()
                first = record['nodes'][0]
                second = dict(deepcopy(first), id='other')
                p = second['params']
                if distinguish == 'weights':
                    p['weights'][1][1] *= 2
                else:
                    p['u_knots'][1] = 0.25
                sew = node('sew_faces_rshell', dict(face_count=2, tolerance=1e-5), first['id'], second['id'])
                record.update(root=sew['id'], nodes=[first, second, sew])
                patches = [(points, p['weights'], {k: p[k] for k in basis}), (points, weights, basis)]
                _, _, matches = plan_many(record, patches)
                self.assertEqual([m['path'][-1] for m in matches], [second['id'], first['id']])
                second['params'] = deepcopy(first['params'])
                with self.assertRaisesRegex(ValueError, 'Ambiguous'):
                    plan_many(record, [patches[1], patches[1]])

    def test_incomplete_or_inconsistent_patch_sets_are_rejected(self):
        for change in ('single', 'missing', 'extra', 'repeat', 'fixed', 'weight', 'knot', 'orientation'):
            with self.subTest(change=change), self.assertRaises(ValueError):
                record, patches = sewn()
                if change == 'single':
                    patches = patches[:1]
                elif change == 'missing':
                    patches.pop()
                elif change == 'extra':
                    patches.append(patches[0])
                elif change == 'repeat':
                    patches[1] = patches[0]
                elif change == 'fixed':
                    patches[2][0][1][1][2] += 0.1
                elif change == 'weight':
                    patches[0][1][1][3] *= 1.001
                elif change == 'knot':
                    patches[0][2]['v_knots'][2] += 0.01
                else:
                    fixed = record['nodes'][2]['params']['control_points']
                    fixed[1] = fixed[0]
                    patches[2][0][1] = patches[2][0][0]
                plan_many(record, patches)

    def test_incomplete_or_untraced_history_is_rejected(self):
        for change in ('orphan', 'bad_id', 'cycle', 'count', 'tolerance', 'rule', 'untraced', 'placement'):
            with self.subTest(change=change), self.assertRaises(ValueError):
                record, patches = sewn()
                face, shift, fixed, sew, turn = record['nodes']
                if change == 'orphan':
                    record['nodes'].insert(0, dict(fixed, id='unused'))
                elif change == 'bad_id':
                    sew['inputs'][0] = 'missing'
                elif change == 'cycle':
                    shift['inputs'][0] = turn['id']
                elif change == 'count':
                    sew['params']['face_count'] = 2
                elif change == 'tolerance':
                    sew['params']['tolerance'] = 0
                elif change == 'rule':
                    direct(sew, 'tolerance', 'gap')
                elif change == 'untraced':
                    fixed['untraced_parameters'] = ['peak']
                else:
                    turn['inputs'].append(face['id'])
                plan_many(record, patches)

    def test_model_sew_reuses_single_sheet_formulas(self):
        record, points, weights, basis = panel()
        values, single = plan(record, points, weights, basis)
        mirror = node('mirror', dict(normal=[1, 0, 0], origin=[0, 0, 0]), record['root'])
        sew = node('sew', dict(tolerance=1e-6), record['root'], mirror['id'])
        record['nodes'].extend([mirror, sew])
        record['root'] = sew['id']
        reflected = [[(-x, y, z) for x, y, z in row] for row in points]
        actual, links, _ = plan_many(record, [(reflected, weights, basis), (points, weights, basis)])
        self.assertEqual(actual, values)
        self.assertEqual(links, {(s, *key): b for s in (1, 2) for key, b in single.items()})


class SplineDesign(unittest.TestCase):
    def test_studio_reference_inputs_keep_only_complete_observed_equations(self):
        prepare = runpy.run_path(str(HERE.parents[1] / 'scripts/experimental-catpart.py'))['_studio_reference_links']
        design, *geometry = panel()
        record = dict(engine='cadflow', design_status='captured', source_sha256='checked', design_record=design)
        with TemporaryDirectory() as directory, patch.object(Path, 'cwd', return_value=Path(directory).resolve()):
            manifest = Path.cwd() / 'manifest.json'
            inputs = Path.cwd() / 'reference-inputs.json'
            self.assertIsNone(prepare(manifest, record, geometry))
            inputs.write_text('["lift"]', encoding='utf-8')
            self.assertIsNone(prepare(manifest.with_name('other.json'), record, geometry))
            self.assertIsNone(prepare(manifest, record, geometry))
            inputs.write_text('["fall"]', encoding='utf-8')
            self.assertIsNone(prepare(manifest, record, geometry))
            inputs.write_text('["lift", "fall"]', encoding='utf-8')
            self.assertEqual(prepare(manifest, record, geometry), plan(design, *geometry))
            for invalid in (['lift', 'lift'], ['unknown'], [1], {'lift': True}):
                inputs.write_text(json.dumps(invalid), encoding='utf-8')
                with self.assertRaisesRegex(ValueError, 'reference input'):
                    prepare(manifest, record, geometry)

    def test_studio_withholds_transitively_connected_lengths_but_keeps_independent_motion(self):
        prepare = runpy.run_path(str(HERE.parents[1] / 'scripts/experimental-catpart.py'))['_studio_reference_links']
        design, *geometry = panel()
        face = design['nodes'][0]
        # lift also drives a pole alone. Its mixed equation with unobserved fall
        # must block lift, then reach through lift + reach, but never width.
        design['parameters'].extend([dict(name='reach', value=6), dict(name='width', value=8)])
        direct(face, 'points.1.0.0', 'reach')
        direct(face, 'points.1.1.1', 'width')
        face['parameter_refs']['points.1.1.2'] = ['lift', 'reach']
        face['parameter_combinations']['points.1.1.2'] = dict(
            terms=[dict(parameter='lift', scale=1), dict(parameter='reach', scale=1)], offset_mm=-2)
        record = dict(engine='cadflow', design_status='captured', source_sha256='checked', design_record=design)
        with TemporaryDirectory() as directory, patch.object(Path, 'cwd', return_value=Path(directory).resolve()):
            inputs = Path.cwd() / 'reference-inputs.json'
            inputs.write_text('["lift", "reach", "width"]', encoding='utf-8')
            values, bindings = prepare(Path.cwd() / 'manifest.json', record, geometry)
            self.assertEqual(values, {'width': 8})
            self.assertEqual(bindings, {(2, 2, 'Y'): dict(name='width', scale=1, offset_mm=0)})

    def test_static_spline_does_not_authorize_unproven_driver_links(self):
        record, points, weights, basis = multi()
        record['parameters'] = []
        face = record['nodes'][0]
        face['parameter_refs'] = {}
        del face['direct_parameters']
        match_spline(record, (points, weights, basis))
        with self.assertRaisesRegex(ValueError, 'driven spline'):
            plan(record, points, weights, basis)
        face['params']['weights'][1][1] += .01
        with self.assertRaisesRegex(ValueError, 'complete match'):
            match_spline(record, (points, weights, basis))

    def test_static_model_rectangle_checks_evaluated_lengths_and_declared_rules(self):
        points = [[0, 0, 0], [4, 3, 0], [1, 7, 5], [-3, 4, 5]]
        wire = node('polyline', dict(points=points, closed=True))
        wire['parameter_refs'] = {f'points.{i}.{j}': ['width', 'height'] for i in range(4) for j in range(3)}
        face = node('face', {}, wire['id'])
        move = node('translate', dict(x=2, y=0, z=0), face['id'])
        move['parameter_refs']['x'] = ['width']
        record = dict(version=2, engine='Model', root=move['id'], nodes=[wire, face, move],
                      parameters=[dict(name='width', value=5), dict(name='height', value=7)])
        corners = [[[2, 0, 0], [-1, 4, 5]], [[6, 3, 0], [3, 7, 5]]]
        original = deepcopy(record)
        match_rectangle(record, corners)
        self.assertEqual(record, original)
        move['params']['x'] += 1
        with self.assertRaisesRegex(ValueError, 'corner differs'):
            match_rectangle(record, corners)
        move['params']['x'] -= 1
        wire['parameter_refs']['points.1.0'] = ['unknown']
        with self.assertRaisesRegex(ValueError, 'Unknown or duplicate'):
            match_rectangle(record, corners)
        direct(wire, 'points.1.0', 'width')
        with self.assertRaisesRegex(ValueError, 'binding disagrees'):
            match_rectangle(record, corners)

    def test_explicit_plane_closure_keeps_the_last_point_binding_and_frame(self):
        points = [[2,0,0], [6,0,0], [6,3,0], [2,3,0], [2,0,0]]
        wire = node('polyline', dict(points=points, closed=False))
        wire['frame'].update(origin=[7,8,9], y_axis=[0,.6,.8], z_axis=[0,-.8,.6])
        direct(wire, 'points.4.0', 'endX')
        face = node('face', {}, wire['id'])
        record = dict(version=2, engine='Model', root=face['id'], nodes=[wire,face],
                      parameters=[dict(name='endX', value=2)])
        corners = [[[9,8,9], [9,9.8,11.4]], [[13,8,9], [13,9.8,11.4]]]
        for closed in (False, True):
            wire['params']['closed'] = closed
            original = deepcopy(record)
            match_rectangle(record, corners)
            self.assertEqual(record, original)
        record['parameters'][0]['value'] = 3
        with self.assertRaisesRegex(ValueError, 'binding disagrees'):
            match_rectangle(record, corners)
        wire['parameter_refs']['points.4.0'] = ['missing']
        with self.assertRaisesRegex(ValueError, 'Unknown or duplicate'):
            match_rectangle(record, corners)

    def test_explicit_plane_closure_requires_exact_endpoints_and_winding(self):
        a,b,c,d = [0,0,0], [4,0,0], [4,3,0], [0,3,0]
        wire = node('polyline', dict(closed=True))
        face = node('face', {}, wire['id'])
        record = dict(version=2, engine='Model', root=face['id'], nodes=[wire,face], parameters=[])
        for points in ([a,b,c,d,[1e-12,0,0]], [a,b,c,d,b], [a,b,c,d,a,a], [a,c,b,d,a], [a,d,c,b,a]):
            wire['params']['points'] = points
            with self.subTest(points=points), self.assertRaisesRegex(ValueError, 'polyline|boundary'):
                match_rectangle(record, [[a,d],[b,c]])

    def test_plane_checks_wire_edges_not_just_corner_set(self):
        a, b, c, d = [1, 2, 3], [4, 6, 3], [0, 9, 3], [-3, 5, 3]
        wire = node('polyline', dict(points=[a, b, c, d], closed=True))
        face = node('face', {}, wire['id'])
        record = dict(version=2, engine='Model', root=face['id'], nodes=[wire, face], parameters=[])
        corners = [[a, d], [b, c]]
        match_rectangle(record, corners)
        wire['params']['points'] = [a, c, b, d]
        with self.assertRaisesRegex(ValueError, 'boundary'):
            match_rectangle(record, corners)

    def test_equal_inputs_are_distinct_and_literals_stay_fixed(self):
        args = panel()
        original = deepcopy(args)
        values, bindings = plan(*args)
        self.assertEqual(args, original)
        self.assertEqual(values, {'lift': 8, 'fall': 8})
        self.assertEqual(bindings, {(1, 1, 'Z'): dict(name='lift', scale=1, offset_mm=0),
                                    (1, 2, 'Z'): dict(terms=[dict(name='lift', scale=0.5),
                                                             dict(name='fall', scale=-1)], offset_mm=4)})

    def test_step_rounding_affects_only_the_intercept(self):
        record, points, weights, basis = panel()
        points[0][0][2] += 1e-9
        _, bindings = plan(record, points, weights, basis)
        link = bindings[1, 1, 'Z']
        self.assertEqual((link['name'], link['scale']), ('lift', 1))
        self.assertEqual(8+link['offset_mm'], points[0][0][2])
        points[0][0][2] += 1e-4
        with self.assertRaises(ValueError):
            plan(record, points, weights, basis)

    def test_folded_pole_offset_is_checked_against_contribution_roundoff(self):
        record, points, weights, _ = panel()
        face = record['nodes'][0]
        path = 'points.1.0.2'
        face['parameter_refs'][path] = ['fall']
        face['parameter_affines'] = {path: dict(parameter='fall', scale=0.4, offset_mm=-3.2)}
        points[1][0][2] = face['params']['points'][1][0][2] = 8*0.4-1.2-2+math.ulp(1.)
        _, bindings = plan(record, points, weights, None)
        self.assertEqual(bindings[2, 1, 'Z'], dict(name='fall', scale=0.4, offset_mm=-3.2))
        face['params']['points'][1][0][2] += 1e-13
        with self.assertRaises(ValueError):
            plan(record, points, weights, None)

    def test_workplane_and_driven_translation_merge_in_world_mm(self):
        face = node('make_bezier_surface_rface', dict(control_points=[[[0, 0, 4], [0, 5, 1]],
                                                                      [[7, 0, 2], [7, 5, 6]]]))
        face['frame'] = dict(origin=[1, 2, 3], x_axis=[0, 1, 0], y_axis=[0, 0, 1], z_axis=[1, 0, 0])
        direct(face, 'control_points.0.0.2', 'height')
        path = 'control_points.1.0.2'
        face['parameter_refs'][path] = ['move']
        face['parameter_scales'] = {path: dict(parameter='move', op='divide', constant=3)}
        shift = node('make_translate_rshape', dict(vector=[6, -2, 0]), face['id'])
        direct(shift, 'vector.0', 'move')
        record = dict(version=2, engine='GraphSession', root=shift['id'], nodes=[face, shift],
                      parameters=[dict(name='height', value=4), dict(name='move', value=6)])
        points = [[(11, 0, 3), (8, 0, 8)], [(9, 7, 3), (13, 7, 8)]]
        _, bindings = plan(record, points, [[1, 1], [1, 1]], None)
        self.assertEqual(len(bindings), 4)
        self.assertEqual(bindings[1, 1, 'X'], dict(terms=[dict(name='move', scale=1), dict(name='height', scale=1)],
                                                   offset_mm=1))
        self.assertEqual(bindings[2, 1, 'X'], dict(name='move', scale=4/3, offset_mm=1))

    def test_fixed_rotation_mirror_and_scale_with_moving_center(self):
        record, points, weights, _ = panel()
        rotate = node('rotate', dict(axis=[0, 2, 0], origin=[0, 0, 0], degrees=90), record['root'])
        mirror = node('mirror', dict(normal=[1, 0, 0], origin=[0, 0, 0]), rotate['id'])
        scale = node('scale', dict(center=[8, 0, 0], factor=2), mirror['id'])
        direct(scale, 'center.0', 'fall')
        record['nodes'].extend([rotate, mirror, scale])
        record['root'] = scale['id']
        world = [[(-2*z-8, 2*y, -2*x) for x, y, z in row] for row in points]
        _, bindings = plan(record, world, weights, None)
        self.assertEqual(len(bindings), 6)
        self.assertEqual(bindings[1, 2, 'X'], dict(terms=[dict(name='fall', scale=1), dict(name='lift', scale=-1)],
                                                   offset_mm=-8))
        direct(rotate, 'degrees', 'angle')
        record['parameters'].append(dict(name='angle', value=90))
        with self.assertRaises(ValueError):
            plan(record, world, weights, None)

    def test_transposition_reflection_and_affine_knot_domains(self):
        record, points, weights, basis = multi()
        for swap, ru, rv in product((False, True), repeat=3):
            with self.subTest(swap=swap, ru=ru, rv=rv):
                target = {}
                for src, dst, reverse in zip('uv', 'vu' if swap else 'uv', (ru, rv)):
                    step = -1 if reverse else 1
                    target[dst+'_degree'] = basis[src+'_degree']
                    target[dst+'_mults'] = basis[src+'_mults'][::step]
                    target[dst+'_knots'] = [round(4+step*2*k, 12) for k in basis[src+'_knots'][::step]]
                def orient(grid):
                    rows = [row[::-1] if rv else row[:] for row in (grid[::-1] if ru else grid)]
                    return list(map(list, zip(*rows))) if swap else rows
                net = orient(points)
                rational = orient([[w*3 for w in row] for row in weights])
                _, bindings = plan(record, net, rational, target)
                u, v = (4 if ru else 3), 2
                key = (v, u, 'Z') if swap else (u, v, 'Z')
                self.assertEqual(bindings, {key: dict(name='peak', scale=1, offset_mm=0)})

    def test_matching_poles_cannot_turn_a_trimmed_surface_into_a_complete_patch(self):
        record, points, weights, basis = multi()
        record['nodes'][0]['params']['uv_outer'] = [[-2, 5], [6, 5], [4, 10], [-2, 5]]
        with self.assertRaises(ValueError):
            plan(record, points, weights, basis)

        record, patches = sewn()
        record['nodes'][0]['params']['uv_holes'] = [[[0, 6], [0, 8], [2, 6]]]
        with self.assertRaises(ValueError):
            plan_many(record, patches)

    def test_full_match_checks_interior_poles_weights_knots_and_degrees(self):
        for change in ('interior', 'weight', 'knot', 'mults', 'degree', 'missing', 'ragged', 'nan', 'close'):
            with self.subTest(change=change), self.assertRaises(ValueError):
                record, points, weights, basis = multi()
                if change == 'interior':
                    points[1][1][0] += 0.001
                elif change == 'weight':
                    weights[3][1] *= 1.001
                elif change == 'knot':
                    basis['u_knots'][1] += 0.0001
                elif change == 'mults':
                    basis['u_mults'] = [3, 1, 2, 3]
                elif change == 'degree':
                    basis.update(u_degree=3, u_mults=[4, 1, 1, 4])
                elif change == 'missing':
                    basis = None
                elif change == 'ragged':
                    points[2].pop()
                elif change == 'nan':
                    weights[1][0] = math.nan
                else:
                    basis['u_knots'][1] = 2-1e-10
                    record['nodes'][0]['params']['u_knots'][1] = 2-1.01e-10
                plan(record, points, weights, basis)

    def test_close_interior_knots_must_have_distinct_matches(self):
        record, points, weights, basis = multi()
        knots = [0, 0.45, 0.45+1.5e-12, 1]
        basis['u_knots'] = record['nodes'][0]['params']['u_knots'] = knots
        with self.assertRaisesRegex(ValueError, 'No complete match'):
            plan(record, points, weights, basis)

    def test_incomplete_unknown_or_structural_rules_are_rejected(self):
        for path in ('u_degree', 'v_knots.0', 'weights.0.0', 'u_mults.1', 'control_points.7.0.1',
                     'missing', 'untraced', 'periodic', 'fit', 'stale', 'extra', 'unit'):
            with self.subTest(path=path), self.assertRaises(ValueError):
                record, points, weights, basis = multi()
                face = record['nodes'][0]
                if path == 'missing':
                    del face['direct_parameters']
                elif path == 'untraced':
                    face['untraced_parameters'] = ['peak']
                elif path == 'periodic':
                    face['params']['u_periodic'] = True
                elif path == 'fit':
                    face['op'] = 'fit_point_grid_rface'
                elif path == 'stale':
                    record['parameters'][0]['value'] = 5
                elif path == 'extra':
                    record['nodes'].append(deepcopy(face))
                elif path == 'unit':
                    record['parameters'][0]['unit'] = 'deg'
                else:
                    direct(face, path, 'other')
                    record['parameters'].append(dict(name='other', value=1))
                plan(record, points, weights, basis)

    def test_ambiguous_or_motionless_drives_are_rejected(self):
        record, points, weights, _ = panel()
        points[-1] = points[0][:]
        record['nodes'][0]['params']['points'] = points
        with self.assertRaisesRegex(ValueError, 'Ambiguous'):
            plan(record, points, weights, None)
        record, points, weights, _ = panel()
        rotate = node('rotate', dict(axis=[0, 0, 1], degrees=90, origin=[0, 0, 4]), record['root'])
        direct(rotate, 'origin.2', 'axial')
        record['parameters'].append(dict(name='axial', value=4))
        record['root'] = rotate['id']
        record['nodes'].append(rotate)
        with self.assertRaisesRegex(ValueError, 'no pole motion'):
            plan(record, [[(-y, x, z) for x, y, z in row] for row in points], weights, None)

    def test_reverse_placements_do_not_drive_a_fixed_sheet(self):
        record, points, weights, _ = panel()
        record['parameters'].append(dict(name='pivot', value=12))
        for angle in (7, -7):
            turn = node('rotate', dict(axis=[1, 1, 0], degrees=angle, origin=[12, 0, 0]), record['root'])
            turn['id'] = record['root'] + '-turn'
            direct(turn, 'origin.0', 'pivot')
            record['nodes'].append(turn)
            record['root'] = turn['id']
        with self.assertRaisesRegex(ValueError, 'no pole motion'):
            plan(record, points, weights, None)

    def test_pivot_sliding_in_oblique_mirror_plane_is_motionless(self):
        record, points, weights, _ = panel()
        mirror = node('mirror', dict(normal=[1, 1, 0], origin=[4, -4, 0]), record['root'])
        direct(mirror, 'origin.0', 'slide')
        mirror['parameter_refs']['origin.1'] = ['slide']
        mirror['parameter_scales'] = {'origin.1': dict(parameter='slide', op='multiply', constant=-1)}
        record['parameters'].append(dict(name='slide', value=4))
        record['root'] = mirror['id']
        record['nodes'].append(mirror)
        with self.assertRaisesRegex(ValueError, 'no pole motion'):
            plan(record, [[(-y, -x, z) for x, y, z in row] for row in points], weights, None)

    def test_published_v2_records_against_recorded_plugin_targets(self):
        archive = HERE.parents[3] / 'docs/design/M-004/V5-plugin-1.14.0-validation.zip'
        if not archive.is_file():
            self.skipTest('External validation archive is absent from this checkout')
        checked = rejected = 0
        with ZipFile(archive) as files:
            for name in files.namelist():
                if not name.endswith('-control-net.CATPart.json'):
                    continue
                folder = name.rsplit('/', 1)[0]
                expected = json.loads(files.read(name))
                first = json.loads(files.read(folder+'/before/input.build.json'))['design_record']
                if len(expected['sources']) > 1:
                    with self.assertRaises(ValueError):
                        plan(first, *multi()[1:])
                    rejected += 1
                    continue
                formulas = {}
                for t in expected['targets']:
                    u, v = (int(part[1:]) for part in t['id'].split())
                    b = t['binding']
                    formulas[u, v, t['axis']] = dict(name=b['name'], scale=b['scale'], offset_mm=b.get('offset_mm', 0))
                for stage in ('before', 'after', 'second'):
                    record = json.loads(files.read(f'{folder}/{stage}/input.build.json'))['design_record']
                    face, = record['nodes']
                    frame, p = face['frame'], face['params']
                    axes = [frame[k] for k in ('x_axis', 'y_axis', 'z_axis')]
                    def world(point):
                        return tuple(o+sum(x*a for x, a in zip(point, row)) for o, row in zip(frame['origin'], zip(*axes)))
                    points = [[world(xyz) for xyz in row] for row in p['control_points']]
                    basis = {k: v for k, v in p.items() if k.startswith(('u_', 'v_'))}
                    values, bindings = plan(record, points, p['weights'], basis)
                    self.assertEqual(bindings, formulas)
                    self.assertEqual(values, {x['name']: x['value'] for x in record['parameters']})
                    checked += 1
        self.assertEqual((checked, rejected), (9, 1))


if __name__ == '__main__':
    unittest.main()
