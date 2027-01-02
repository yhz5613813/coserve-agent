"""Offline spline revision checks. CATRE_CHECKOUT enables fresh-file write and readback."""
from bisect import bisect_right
from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
import io
from itertools import product
import json
import os
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from zipfile import ZipFile

scripts = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(scripts))
cli = scripts / 'experimental-catpart.py'
from independent_spline_design import plan
from independent_spline_revision import checked_links, checked_revision, checked_set_links, checked_set_revision


def publication(lift=0.6, travel=9, *, swap=False, ru=False, rv=False):
    frame = dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1])
    poles = [[[12*i, 7*j, i+j] for j in range(3)] for i in range(5)]
    poles[0][0][2] = 10*lift
    poles[1][1][2] = 5*lift-travel+4
    poles[2][0][2] = travel/3
    poles[3][2][2] = 2*lift-1
    weights = [[1+0.03*(i+j) for j in range(3)] for i in range(5)]
    basis = dict(u_degree=2, u_knots=[-1, 0, 3, 6], u_mults=[3, 1, 1, 3],
                 v_degree=2, v_knots=[2, 4], v_mults=[3, 3])
    a, b, c, d = [f'control_points.{i}.{j}.2' for i, j in ((0, 0), (1, 1), (2, 0), (3, 2))]
    face = dict(id='skin', id_source='name', label='skin', op='make_bspline_surface_rface', inputs=[], frame=frame,
                params=dict(control_points=poles, weights=weights, **basis),
                parameter_refs={a: ['LENGTH'], b: ['LENGTH', 'travel'], c: ['travel'], d: ['LENGTH']},
                direct_parameters={a: 'LENGTH'},
                parameter_combinations={b: dict(terms=[dict(parameter='LENGTH', scale=.5),
                                                       dict(parameter='travel', scale=-1)], offset_mm=4)},
                parameter_scales={c: dict(parameter='travel', op='divide', constant=3)},
                parameter_affines={d: dict(parameter='LENGTH', scale=.2, offset_mm=-1)})
    move = dict(id='placed', id_source='auto', op='make_translate_rshape', inputs=['skin'], frame=frame,
                params=dict(vector=[travel, -5, 0]), parameter_refs={'vector.0': ['travel']},
                direct_parameters={'vector.0': 'travel'})
    params = [dict(name='LENGTH', value=lift, unit='cm', unit_scale=10), dict(name='travel', value=travel),
              dict(name='unused', value=7)]
    design = dict(version=2, engine='GraphSession', root='placed', parameters=params, nodes=[face, move])
    record = dict(design_record=design, design_status='captured', parameters=dict(values=[dict(name='LENGTH', value=lift, unit='cm')]),
                  source_sha256=f'test-{lift}-{travel}')

    def orient(grid):
        rows = [row[::-1] if rv else row for row in (grid[::-1] if ru else grid)]
        return list(map(list, zip(*rows))) if swap else rows

    actual = {}
    for axis, dest, reverse in zip('uv', 'vu' if swap else 'uv', (ru, rv)):
        sign = -1 if reverse else 1
        actual[dest+'_degree'] = basis[axis+'_degree']
        actual[dest+'_knots'] = [7+sign*3*k for k in basis[axis+'_knots'][::sign]]
        actual[dest+'_mults'] = basis[axis+'_mults'][::sign]
    points = orient([[(x+travel, y-5, z) for x, y, z in row] for row in poles])
    return record, (points, orient([[2*w for w in row] for row in weights]), actual)


def refined(net, knot, *, swap=False, ru=False, rv=False):
    """Insert one U knot and elevate the single V span once in homogeneous coordinates."""
    points, weights, basis = net
    if basis is None:
        basis = {f'{axis}_{key}': value for axis, n in zip('uv', (len(points), len(points[0])))
                 for key, value in [('degree', n-1), ('knots', [0, 1]), ('mults', [n, n])]}
    p, q = basis['u_degree'], basis['v_degree']
    knots, mults = basis['u_knots'][:], basis['u_mults'][:]
    full = [t for t, m in zip(knots, mults) for _ in range(m)]
    span = bisect_right(full, knot)-1
    pos = bisect_right(knots, knot)
    knots.insert(pos, knot)
    mults.insert(pos, 1)

    def blend(a, b, alpha):
        return tuple((1-alpha)*x + alpha*y for x, y in zip(a, b))

    rows = [[(x*w, y*w, z*w, w) for (x, y, z), w in zip(row, factors)] for row, factors in zip(points, weights)]
    inserted = []
    for i in range(span-p+1, span+1):
        alpha = (knot-full[i])/(full[i+p]-full[i])
        inserted.append([blend(a, b, alpha) for a, b in zip(rows[i-1], rows[i])])
    rows = rows[:span-p+1] + inserted + rows[span:]
    rows = [[row[0], *(blend(row[j], row[j-1], j/(q+1)) for j in range(1, q+1)), row[-1]] for row in rows]
    actual = {}
    axes = [(p, knots, mults), (q+1, basis['v_knots'], [q+2, q+2])]
    for axis, (degree, ticks, counts), reverse in zip('vu' if swap else 'uv', axes, (ru, rv)):
        actual[axis+'_degree'] = degree
        actual[axis+'_knots'] = [-x for x in ticks[::-1]] if reverse else ticks
        actual[axis+'_mults'] = counts[::-1] if reverse else counts
    rows = [row[::-1] if rv else row for row in (rows[::-1] if ru else rows)]
    if swap:
        rows = list(zip(*rows))
    return ([[(x/w, y/w, z/w) for x, y, z, w in row] for row in rows],
            [[w for x, y, z, w in row] for row in rows], actual)


class Revision(unittest.TestCase):
    def test_placement_with_a_folded_offset_near_zero(self):
        def placed(t, factor=.4, a=1.2, b=2):
            record, (grid, weights, basis) = publication(travel=t)
            move = record['design_record']['nodes'][-1]
            shift = t*factor - a - b
            move['params']['vector'][0] = shift
            del move['direct_parameters']
            move['parameter_affines'] = {'vector.0': dict(parameter='travel', scale=factor, offset_mm=-a-b)}
            net = [[(x-t+shift, y, z) for x, y, z in row] for row in grid]
            return record, (net, weights, basis)

        old, before = placed(8)
        for t in (7.999, 8.1, 8.2, 20):
            new, after = placed(t)
            checked_revision(old, new, {'travel': t}, before, after)
            old, before = new, after
        for t, scale, a, b in ((3, .1, .1, .2), (25013.1, 1, 25000.7, 12.4)):
            old, before = placed(t, scale, a, b)
            new, after = placed(t+2, scale, a, b)
            checked_revision(old, new, {'travel': t+2}, before, after)
        bad, net = placed(8)
        bad['design_record']['nodes'][-1]['params']['vector'][0] += 1e-8
        with self.assertRaisesRegex(ValueError, 'binding disagrees'):
            checked_links(bad, net)

    def test_rational_revision_counts_source_and_target_and_keeps_native_drivers(self):
        old, before = publication()
        new, after = publication(.9)
        for old_knot, new_knot in ((None, 10), (13, None), (13, 10)):
            source = refined(before, old_knot) if old_knot else before
            orientations = product((False, True), repeat=3) if new_knot else [(False, False, False)]
            for swap, ru, rv in orientations:
                with self.subTest(old=old_knot, new=new_knot, swap=swap, ru=ru, rv=rv):
                    def target_basis(net):
                        return refined(net, new_knot, swap=swap, ru=ru, rv=rv) if new_knot else net

                    target = target_basis(after)
                    args = old, new, {'LENGTH': .9}, source, target
                    if swap ^ ru ^ rv:
                        with self.assertRaisesRegex(ValueError, 'face changed orientation'):
                            checked_revision(*args)
                        continue
                    report, (values, links) = checked_revision(*args)
                    self.assertEqual(values, {'LENGTH': 9, 'travel': 9})
                    self.assertEqual(report['affected_source_poles'], 3)
                    self.assertEqual(report['affected_poles'], 10 if new_knot else 3)
                    # Edit both native mm lengths again in the target basis.
                    expected = target_basis(publication(.7, 12)[1])[0]
                    result = [[list(point) for point in row] for row in target[0]]
                    for (u, v, axis), link in links.items():
                        terms = link.get('terms', [link])
                        value = sum(t['scale']*{'LENGTH': 7, 'travel': 12}[t['name']] for t in terms)
                        result[u-1][v-1]['XYZ'.index(axis)] = value + link['offset_mm']
                    for row, actual in zip(expected, result, strict=True):
                        for xyz, point in zip(row, actual, strict=True):
                            for x, y in zip(xyz, point, strict=True):
                                self.assertAlmostEqual(x, y, places=11)

    def test_refined_revision_rejects_stale_interior_poles_weights_knots_and_parameters(self):
        old, before = publication()
        new, after = publication(.9)
        for case in ('old', 'new', 'weight', 'knot', 'parameter'):
            source = refined(before, 13)
            target = refined(after, 10)
            rebuilt = deepcopy(new)
            if case == 'old':
                source[0][2][1] = refined(after, 13)[0][2][1]
            elif case == 'new':
                target[0][2][1] = refined(before, 10)[0][2][1]
            elif case == 'weight':
                target[1][2][1] *= 1.00001
            elif case == 'knot':
                target[2]['u_knots'][2] += .01
            else:
                rebuilt['parameters']['values'][0]['value'] = .6
            with self.subTest(case=case), self.assertRaises(ValueError):
                checked_revision(old, rebuilt, {'LENGTH': .9}, source, target)

    def test_two_lengths_and_all_step_orientations(self):
        for source_ru, swap, ru, rv in product((False, True), repeat=4):
            with self.subTest(source_ru=source_ru, swap=swap, ru=ru, rv=rv):
                old, before = publication(ru=source_ru)
                new, after = publication(.9, 11, swap=swap, ru=ru, rv=rv)
                args = old, new, {'LENGTH': .9, 'travel': 11}, before, after
                saved = deepcopy(args)
                if source_ru ^ swap ^ ru ^ rv:
                    with self.assertRaisesRegex(ValueError, 'face changed orientation'):
                        checked_revision(*args)
                    self.assertEqual(args, saved)
                    continue
                report, (values, bindings) = checked_revision(*args)
                self.assertEqual(args, saved)
                self.assertEqual(values, {'LENGTH': 9, 'travel': 11})
                self.assertEqual(report['affected_poles'], 15)
                self.assertEqual(len(report['changes']['travel']['uses']), 3)
                self.assertEqual(report['changes']['LENGTH']['unit'], 'cm')
                self.assertEqual(len(bindings), 19)
                self.assertEqual(sum('terms' in b for b in bindings.values()), 1)

    def test_two_valid_designs_cannot_hide_unrequested_edits(self):
        old, before = publication()
        for case in ('constant', 'inactive', 'weight', 'knot', 'name', 'rule', 'unused', 'unrequested'):
            with self.subTest(case=case):
                new, (points, weights, basis) = publication(.8, 12 if case == 'unrequested' else 9)
                design = new['design_record']
                face = design['nodes'][0]
                if case == 'constant':
                    face['params']['control_points'][2][1][2] += 1
                    points[2][1] = (33, 2, 4)
                elif case == 'inactive':
                    face['parameter_scales']['control_points.2.0.2']['constant'] = 1.5
                    face['params']['control_points'][2][0][2] = 6
                    points[2][0] = (33, -5, 6)
                elif case == 'weight':
                    face['params']['weights'][1][2] = 1.5
                    weights[1][2] = 3
                elif case == 'knot':
                    face['params']['u_knots'][1] = 1
                    basis['u_knots'][1] = 10
                elif case == 'name':
                    face['label'] = 'other'
                elif case == 'rule':
                    face['parameter_affines']['control_points.3.2.2'].update(scale=.4, offset_mm=-2.6)
                elif case == 'unused':
                    design['parameters'][-1]['value'] = 8
                plan(design, points, weights, basis)
                with self.assertRaises(ValueError):
                    checked_revision(old, new, {'LENGTH': .8}, before, (points, weights, basis))

    def test_uv_reversal_cannot_disguise_an_unchanged_step(self):
        def symmetric(width):
            points = [[[sign*width, y, 0] for y in (0, 10)] for sign in (-1, 1)]
            refs = {f'points.{i}.{j}.0': ['width'] for i, j in product(range(2), repeat=2)}
            rules = {path: dict(parameter='width', op='multiply', constant=sign)
                     for path, sign in zip(refs, (-1, -1, 1, 1))}
            face = dict(id='strip', id_source='auto', op='bezier_surface', inputs=[], params=dict(points=points),
                        frame=dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1]),
                        parameter_refs=refs, parameter_scales=rules)
            design = dict(version=2, engine='Model', root='strip', nodes=[face], parameters=[dict(name='width', value=width)])
            return dict(design_record=design, source_sha256='unchanged'), (points, [[1, 1], [1, 1]], None)
        old, before = symmetric(4)
        new, _ = symmetric(-4)
        with self.assertRaisesRegex(ValueError, 'original publication'):
            checked_revision(old, new, {'width': -4}, before, before)
        new['source_sha256'] = 'only-the-file-header-changed'
        with self.assertRaisesRegex(ValueError, 'original publication'):
            checked_revision(old, new, {'width': -4}, before, before)

    def test_notebook_snapshot_and_initial_link_validation(self):
        record, net = publication()
        record.update(schema_version=1, geometry_kind='surface', engine='cadflow 0.2.0',
                      parameters={'LENGTH': .6, 'travel': 9})
        self.assertEqual(checked_links(record, net)[0], {'LENGTH': 6, 'travel': 9})
        for change in (dict(parameters={'LENGTH': .6}), dict(parameters={'LENGTH': 6, 'travel': 9}),
                       dict(design_status='failed'), dict(engine='other'), dict(source_sha256=None)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                checked_links(dict(record, **change), net)

    def test_two_valid_step_roundings_are_compared_with_the_design(self):
        old, before = publication()
        new, after = publication(.9)
        for net, delta in ((before, 8e-9), (after, -8e-9)):
            x, y, z = net[0][0][0]
            net[0][0][0] = (x, y, z+delta)
        report, _ = checked_revision(old, new, {'LENGTH': .9}, before, after)
        self.assertTrue(report['sheet_regenerated'])

    def test_stale_or_missing_evidence(self):
        for case in ('old', 'new', 'failed', 'missing', 'snapshot', 'weight', 'knot', 'unresolved', 'stale'):
            with self.subTest(case=case), self.assertRaises(ValueError):
                old, before = publication()
                new, after = publication(.9)
                face = new['design_record']['nodes'][0]
                if case == 'old':
                    before[0][0][0] = (9, -5, 9)
                elif case == 'new':
                    after[0][2][1] = (33, 2, 0)
                elif case == 'failed':
                    old['design_status'] = 'failed'
                elif case == 'missing':
                    del new['design_record']
                elif case == 'snapshot':
                    new['parameters']['values'][0]['value'] = .6
                elif case == 'weight':
                    after[1][2][1] += .01
                elif case == 'knot':
                    after[2]['u_knots'][2] += .01
                elif case == 'unresolved':
                    del face['direct_parameters']
                else:
                    face['params']['control_points'][0][0][2] = 6
                checked_revision(old, new, {'LENGTH': .9}, before, after)

    def test_unknown_inactive_nonfinite_and_unresolved_motion(self):
        old, before = publication()
        for edits in ({}, {'unknown': 4}, {'unused': 10}, {'LENGTH': .6}, {'LENGTH': True}, {'LENGTH': float('nan')},
                      {'LENGTH': .6+1e-12}):
            with self.subTest(edits=edits), self.assertRaises(ValueError):
                new, after = publication(.6+1e-12)
                checked_revision(old, new, edits, before, after)

    def test_cancelled_combination_cannot_reissue_the_same_sheet(self):
        def difference(a, b):
            points = [[[0, 0, a-b], [0, 5, 1]], [[7, 0, 0], [7, 5, 0]]]
            path = 'points.0.0.2'
            combo = dict(terms=[dict(parameter='a', scale=1), dict(parameter='b', scale=-1)], offset_mm=0)
            face = dict(id='panel', id_source='auto', op='bezier_surface', inputs=[], params=dict(points=points),
                        frame=dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1]),
                        parameter_refs={path: ['a', 'b']}, parameter_combinations={path: combo})
            design = dict(version=2, engine='Model', root='panel', nodes=[face],
                          parameters=[dict(name='a', value=a), dict(name='b', value=b)])
            return dict(design_record=design, source_sha256=str(a)), (points, [[1, 1], [1, 1]], None)
        old, before = difference(2, 1)
        new, after = difference(3, 2)
        with self.assertRaisesRegex(ValueError, 'no resolvable'):
            checked_revision(old, new, {'a': 3, 'b': 2}, before, after)
        new, after = difference(3, 1)
        report, _ = checked_revision(old, new, {'a': 3}, before, after)
        self.assertEqual(report['affected_poles'], 1)


def sewn(record, patches, inputs):
    design = record['design_record']
    design['root'] = 'shell'
    design['nodes'].append(dict(id='shell', id_source='auto', op='sew_faces_rshell', inputs=inputs,
                                frame=design['nodes'][0]['frame'], parameter_refs={},
                                params=dict(face_count=len(inputs), tolerance=1e-6)))
    record.update(engine='cadflow', design_status='captured', sourceHash='a'*64)
    return record, patches


def with_fixed_sheet(lift=.6, travel=9, **orientation):
    record, net = publication(lift, travel, **orientation)
    fixed = [[[i, j, 20+i*j] for j in range(3)] for i in range(2)]
    nodes = record['design_record']['nodes']
    nodes.append(dict(id='fixed', id_source='auto', op='make_bezier_surface_rface', inputs=[],
                      frame=nodes[0]['frame'], params=dict(control_points=deepcopy(fixed)), parameter_refs={}))
    return sewn(record, [net, (fixed, [[1]*3]*2, None)], ['placed', 'fixed'])


def array_publication(offsets):
    frame = dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1])
    points = [[[i, j, i*j] for j in range(2)] for i in range(2)]
    nodes = [dict(id='leaf', id_source='auto', op='make_bezier_surface_rface', inputs=[], frame=frame,
                  params=dict(control_points=points), parameter_refs={})]
    patches, parameters, inputs = [], [], []
    for i, x in enumerate(offsets):
        name = f'offset{i}'
        parameters.append(dict(name=name, value=x))
        inputs.append(f'place{i}')
        nodes.append(dict(id=inputs[-1], id_source='auto', op='make_translate_rshape', inputs=['leaf'], frame=frame,
                          params=dict(vector=[x, 0, 0]), parameter_refs={'vector.0': [name]},
                          direct_parameters={'vector.0': name}))
        patches.append(([[(u+x, v, z) for u, v, z in row] for row in points], [[1, 1], [1, 1]], None))
    design = dict(version=2, engine='GraphSession', nodes=nodes, parameters=parameters)
    return sewn(dict(design_record=design, source_sha256=str(offsets)), patches, inputs)


class SetRevision(unittest.TestCase):
    def test_swapping_low_and_elevated_design_leaves_is_not_a_new_shape(self):
        def mixed(xs):
            record, patches = array_publication(xs)
            nodes = record['design_record']['nodes']
            face = deepcopy(nodes[0])
            face['id'] = 'elevated'
            g = face['params']['control_points']
            g.insert(1, [[.5, j, .5*j] for j in range(2)])
            nodes[2]['inputs'] = [face['id']]
            nodes.insert(1, face)
            patches[1] = ([[[x+xs[1], y, z] for x, y, z in row] for row in g], [[1, 1]]*3, None)
            return record, patches

        old, before = mixed([0, 20])
        new, after = mixed([20, 0])
        with self.assertRaisesRegex(ValueError, 'original publication'):
            checked_set_revision(old, new, {'offset0': 20, 'offset1': 0}, before, after[::-1])

    def test_reused_rational_surface_tracks_each_refinement_and_orientation(self):
        def repeated(lift):
            record, placed = publication(lift)
            points, weights, basis = placed
            leaf = [[(x-9, y+5, z) for x, y, z in row] for row in points], weights, basis
            return sewn(record, [placed, leaf], ['placed', 'skin'])

        old, before = repeated(.6)
        new, (placed, leaf) = repeated(.9)
        before[0] = refined(before[0], 10, swap=True, rv=True)
        after = [refined(leaf, 12, ru=True, rv=True), placed]
        report, (_, links, matches) = checked_set_revision(old, new, {'LENGTH': .9}, before, after)
        self.assertEqual([m['path'] for m in matches], [['shell', 'skin'], ['shell', 'placed', 'skin']])
        self.assertEqual([(s['previous_sheet'], s['affected_source_poles'], s['affected_poles'])
                          for s in report['sheets']], [(2, 3, 10), (1, 3, 3)])
        self.assertEqual((report['affected_source_poles'], report['affected_poles']), (6, 13))
        self.assertEqual({sheet for sheet, _, _, axis in links if axis == 'X'}, {2})
        for change in ('reverse', 'duplicate', 'stale'):
            bad = deepcopy(after)
            if change == 'reverse':
                bad[0] = refined(leaf, 12, rv=True)
            elif change == 'duplicate':
                bad[0] = refined(after[1], 12)
            else:
                bad[0] = refined(before[1], 12)
            with self.subTest(change=change), self.assertRaises(ValueError):
                checked_set_revision(old, new, {'LENGTH': .9}, before, bad)

    def test_recycled_occurrences_cannot_hide_behind_different_step_bases(self):
        old, before = array_publication([0, 5, 10])
        new, after = array_publication([5, 0, 10])
        edits = {'offset0': 5, 'offset1': 0}
        for a, b in ((None, .75), (.25, .75), (.25, None)):
            source = [refined(p, a) for p in before] if a else before
            target = [refined(p, b, swap=True, ru=True) for p in after] if b else after
            with self.subTest(old=a, new=b), self.assertRaisesRegex(ValueError, 'original publication'):
                checked_set_revision(old, new, edits, source, target[::-1])
        new, after = array_publication([5, 15, 10])
        target = [refined(p, .75, swap=True, ru=True) for p in after]
        report, _ = checked_set_revision(old, new, dict(edits, offset1=15), before, target[::-1])
        self.assertEqual((report['affected_source_poles'], report['affected_poles']), (8, 18))

    def test_archived_multi_face_designs_across_two_revisions(self):
        archive = scripts.parents[2] / 'docs/design/M-004/V5-plugin-1.17.0-validation.zip'
        if not archive.is_file():
            self.skipTest('External validation archive is absent from this checkout')

        # These publications have world-frame leaves directly below a sew.
        # Supply their grids in alternating order without running an OCCT transfer.
        def nets(record):
            patches = []
            for node in record['design_record']['nodes'][:-1]:
                p = node['params']
                points = p['control_points']
                weights = p['weights'] or [[1]*len(row) for row in points]
                basis = {k: v for k, v in p.items() if k.startswith(('u_', 'v_'))}
                patches.append((points, weights, basis or None))
            return patches

        checked = 0
        with ZipFile(archive) as files:
            for name in files.namelist():
                if not name.endswith('/before/input.build.json') or name.replace('/before/', '/second/') not in files.namelist():
                    continue
                old = json.loads(files.read(name))
                if old['design_record']['nodes'][-1]['op'] != 'sew_faces_rshell':
                    continue
                before = nets(old)
                for stage in ('after', 'second'):
                    new = json.loads(files.read(name.replace('/before/', f'/{stage}/')))
                    after = nets(new)
                    if stage == 'after':
                        after.reverse()
                    edits = {k: v for k, v in new['parameters'].items() if old['parameters'][k] != v}
                    report, _ = checked_set_revision(old, new, edits, before, after)
                    self.assertEqual(report['changes'].keys(), edits.keys())
                    self.assertEqual(len(report['sheets']), len(after))
                    self.assertGreater(report['affected_poles'], 0)
                    old, before = new, after
                    checked += 1
        self.assertEqual(checked, 10)

    def test_reorder_and_reorient_moving_and_fixed_sheets(self):
        # The sewn moving face already opposes its design UV orientation.
        old, before = with_fixed_sheet(rv=True)
        before[0][0][0][-1] = (9, -5, 6+8e-9)
        before[0][1][2][1] *= 1+1.5e-11
        for swap, ru, rv in product((False, True), repeat=3):
            with self.subTest(swap=swap, ru=ru, rv=rv):
                new, after = with_fixed_sheet(.9, 11, swap=swap, ru=ru, rv=rv)
                points = after[0][0]
                # The center weight is within the design budget in each
                # transfer, but the two rounded values disagree by more.
                weights = after[0][1]
                weights[len(weights)//2][len(weights[0])//2] *= 1-1.5e-11
                for row in points:
                    if (11, -5, 9) in row:
                        row[row.index((11, -5, 9))] = (11, -5, 9-8e-9)
                fixed, weights, _ = after[1]
                after[1] = [row[::-1] for row in fixed[::-1]], [row[::-1] for row in weights[::-1]], None
                args = old, new, {'LENGTH': .9, 'travel': 11}, before, after[::-1]
                saved = deepcopy(args)
                if not (swap ^ ru ^ rv):
                    with self.assertRaisesRegex(ValueError, 'face changed orientation'):
                        checked_set_revision(*args)
                    self.assertEqual(args, saved)
                    continue
                report, (values, bindings, matches) = checked_set_revision(*args)
                self.assertEqual(args, saved)
                self.assertEqual(values, {'LENGTH': 9, 'travel': 11})
                self.assertEqual(len(bindings), 19)
                self.assertEqual({key[0] for key in bindings}, {2})
                self.assertEqual([m['path'] for m in matches], [['shell', 'fixed'], ['shell', 'placed', 'skin']])
                self.assertEqual(report['affected_poles'], 15)
                self.assertEqual([(s['sheet'], s['previous_sheet'], s['affected_poles']) for s in report['sheets']],
                                 [(1, 2, 0), (2, 1, 15)])
                self.assertEqual({u['node'] for u in report['changes']['travel']['uses']}, {'placed', 'skin'})
                self.assertEqual(report['changes']['LENGTH']['unit'], 'cm')
                json.dumps(report, allow_nan=False)

    def test_reversed_undriven_sheet_is_rejected_after_reordering(self):
        old, before = with_fixed_sheet()
        new, after = with_fixed_sheet(.9)
        fixed, weights, _ = after[1]
        after[1] = fixed[::-1], weights[::-1], None
        with self.assertRaisesRegex(ValueError, 'face changed orientation'):
            checked_set_revision(old, new, {'LENGTH': .9}, before, after[::-1])

    def test_equal_driver_changes_leave_a_linked_sheet_stationary(self):
        old, before = array_publication([5, 12, 7])
        new, after = array_publication([5, 13, 8])
        for record in (old, new):
            design = record['design_record']
            design['parameters'].pop(0)
            placement = design['nodes'][1]
            del placement['direct_parameters']
            names = ['offset1', 'offset2']
            terms = [dict(parameter=name, scale=sign) for name, sign in zip(names, (1, -1))]
            placement.update(parameter_refs={'vector.0': names},
                             parameter_combinations={'vector.0': dict(terms=terms, offset_mm=0)})
        report, (_, bindings, _) = checked_set_revision(old, new, {'offset1': 13, 'offset2': 8}, before, after)
        self.assertEqual([s['affected_poles'] for s in report['sheets']], [0, 4, 4])
        self.assertEqual(len(bindings[1, 1, 1, 'X']['terms']), 2)
        after[0][0].reverse()
        with self.assertRaisesRegex(ValueError, 'face changed orientation'):
            checked_set_revision(old, new, {'offset1': 13, 'offset2': 8}, before, after)

    def test_shared_leaf_can_move_into_vacated_position_but_cannot_recycle_old_sheets(self):
        old, before = array_publication([0, 5, 10])
        for offsets in ([5, 10, 0], [5, 0, 10], [5, 0, 10+1e-12]):
            new, after = array_publication(offsets)
            with self.subTest(offsets=offsets), self.assertRaisesRegex(ValueError, 'original publication'):
                checked_set_revision(old, new, {f'offset{i}': x for i, x in enumerate(offsets)}, before, after[::-1])
        new, after = array_publication([5, 15, 10])
        report, _ = checked_set_revision(old, new, {'offset0': 5, 'offset1': 15}, before, after[::-1])
        self.assertEqual([s['affected_poles'] for s in report['sheets']], [0, 4, 4])
        self.assertEqual(report['sheets'][0]['path'], ['shell', 'place2', 'leaf'])

    def test_subset_can_trade_positions_when_another_sheet_changes(self):
        old, before = array_publication([0, 5, 10])
        new, after = array_publication([5, 0, 15])
        edits = {'offset0': 5, 'offset1': 0, 'offset2': 15}
        report, (_, bindings, matches) = checked_set_revision(old, new, edits, before, after[::-1])
        self.assertEqual(report['affected_poles'], 12)
        self.assertEqual([s['previous_sheet'] for s in report['sheets']], [3, 2, 1])
        self.assertEqual([m['path'][1] for m in matches], ['place2', 'place1', 'place0'])
        self.assertEqual([bindings[i, 1, 1, 'X']['name'] for i in (1, 2, 3)], ['offset2', 'offset1', 'offset0'])

    def test_agent_and_notebook_snapshots(self):
        record, patches = with_fixed_sheet()
        missing = deepcopy(record)
        del missing['design_status']
        item = record['parameters']['values'][0]
        notebook = dict(record, engine='cadflow 0.2.0', schema_version=1, geometry_kind='surface',
                        parameters={'LENGTH': .6, 'travel': 9}, parameter_overrides={'travel': 9})
        del notebook['design_status']
        self.assertEqual(checked_set_links(record, patches), checked_set_links(notebook, patches))
        for bad in (missing, dict(record, design_status='failed'), dict(record, engine='other'),
                    dict(record, parameters=dict(values=[item, item])),
                    dict(record, parameters=dict(values=[dict(item, unit='mm')])),
                    dict(notebook, parameters={'LENGTH': .6}), dict(notebook, parameter_overrides={'travel': 10})):
            with self.assertRaises(ValueError):
                checked_set_links(bad, patches)

    def test_incomplete_stale_and_undeclared_changes(self):
        old, before = with_fixed_sheet()
        for case in ('missing', 'duplicate', 'stale', 'digest', 'inactive', 'typo', 'omitted', 'fixed', 'sew', 'tiny'):
            new, after = with_fixed_sheet(.6+1e-12 if case == 'tiny' else .9)
            changes = {'LENGTH': new['design_record']['parameters'][0]['value']}
            if case == 'missing':
                after.pop()
            elif case == 'duplicate':
                after[1] = after[0]
            elif case == 'stale':
                after[0] = before[0]
            elif case == 'digest':
                new['source_sha256'] = old['source_sha256']
            elif case in ('inactive', 'typo'):
                changes['unused' if case == 'inactive' else 'bad'] = 3
            elif case == 'omitted':
                new, after = with_fixed_sheet(.9, 11)
            elif case == 'fixed':
                new['design_record']['nodes'][2]['params']['control_points'][1][1][2] += 1
                after[1][0][1][1][2] += 1
                checked_set_links(new, after)
            elif case == 'sew':
                new['design_record']['nodes'][-1]['params']['tolerance'] *= 2
            with self.subTest(case=case), self.assertRaises(ValueError):
                checked_set_revision(old, new, changes, before, after)


@unittest.skipUnless(os.environ.get('CATRE_CHECKOUT'), 'Requires the isolated catre checkout')
class Command(unittest.TestCase):
    def test_anonymous_sheets_replay_only_complete_title_generations(self):
        edits = runpy.run_path(str(Path(__file__).with_name('independent-spline-edits.py')))
        export = edits['cli']['export']

        def anonymous(lift=.6, travel=9):
            record, patches = with_fixed_sheet(lift, travel, swap=True, ru=True)
            leaf, move = record['design_record']['nodes'][:2]
            del leaf['label']
            leaf.update(id='auto::make_bspline_surface_rface:3', id_source='auto')
            move['inputs'] = [leaf['id']]
            return record, patches

        record, patches = anonymous()
        source = SimpleNamespace(checked_spline_set=lambda *_: patches)
        # The two independent patches have no STEP file or shared seams.
        with TemporaryDirectory() as folder, patch.dict(edits['fixtures'], with_fixed_sheet=anonymous), \
                patch.dict(sys.modules, independent_sheet_source=source), patch('independent_spline_seams.check_seams', return_value=0):
            root = Path(folder)
            manifest = root / 'source.json'
            manifest.write_text(json.dumps(record), encoding='utf-8')
            original, _, links = edits['reference'](many=True)
            current = [s['name'] for s in edits['reader'].read(original).unsupported]
            self.assertEqual(current, ['Surface.1 - Spline [CS_LENGTH, CS_travel]', 'Surface.2 - Spline'])
            previous = ['Surface.1 - auto::make_bspline_surface_rface:3 [CS_LENGTH, CS_travel]', 'Surface.2 - fixed']

            def recover(titles):
                def rename(patches, moved, bindings, aliases):
                    aliases[:] = titles
                saved = root / 'saved.CATPart'
                saved.write_bytes(edits['saved'](links, lift=.8, many=True, alter=rename))
                return json.loads(export(Path(os.environ['CATRE_CHECKOUT']), root / 'source.step', manifest,
                                         brep=True, spline_set=True, reference_skeleton=True, link_parameters=True,
                                         edited_catpart=saved, read_edits=True))

            for titles in (current, previous):
                self.assertEqual(recover(titles), {'LENGTH': .8})
            with self.assertRaisesRegex(ValueError, 'Spline surface names differ'):
                recover([current[0], previous[1]])

    def test_named_occurrences_follow_the_graph_across_step_reordering(self):
        export = runpy.run_path(str(cli))['export']
        record, patches = array_publication([4, 10, 16])
        design = record['design_record']
        leaf, first, second, third, shell = design['nodes']
        leaf.update(id_source='name', label='蒙皮 Ø8')
        first.update(id_source='section', label='左\\侧`A')
        second.update(id_source='name', label=first['label'])
        third.update(id_source='name', label='弧'*200)
        shell.update(id_source='name', label='组件')
        design['parameters'][0]['name'] = '跨度'
        first['parameter_refs']['vector.0'] = ['跨度']
        first['direct_parameters']['vector.0'] = '跨度'
        with TemporaryDirectory() as folder:
            root = Path(folder)
            manifest = root / 'input.json'
            manifest.write_text(json.dumps(record), encoding='utf-8')

            def write(order, filename):
                source = SimpleNamespace(checked_spline_set=lambda *_: [patches[i] for i in order])
                with patch.dict(sys.modules, independent_sheet_source=source):
                    report = export(Path(os.environ['CATRE_CHECKOUT']), root / 'input.step', manifest, root / filename,
                                    brep=True, spline_set=True, reference_skeleton=True, link_parameters=True)
                return json.loads(report)['surfaces']

            entries = write([2, 0, 1], 'ordered.CATPart')
            reordered = write([1, 2, 0], 'reordered.CATPart')
            self.assertEqual([s['step_face'] for s in entries], [2, 3, 1])
            self.assertEqual([s['step_face'] for s in reordered], [3, 1, 2])
            for field in ('name', 'reference_sets', 'source_path', 'source_labels', 'reference_drivers'):
                self.assertEqual([s[field] for s in entries], [s[field] for s in reordered])

            import b33_datums_reader as reader
            from independent_sheet_part import inspect_sheets
            from independent_relations import read
            data = (root / 'ordered.CATPart').read_bytes()
            doc, graph = reader.read(data), read(data)
            self.assertEqual([s['object'] for s in inspect_sheets(doc)], [s['object'] for s in entries])
            for i, (entry, placement, parameter) in enumerate(zip(entries, (first, second, third), design['parameters'], strict=True)):
                driver = 'CS_' + parameter['name']
                self.assertEqual(entry['sheet'], i+1)
                self.assertEqual(entry['reference_drivers'], [driver])
                self.assertEqual(entry['source_path'], ['shell', placement['id'], 'leaf'])
                self.assertEqual(entry['source_labels'], ['组件', placement['label'], leaf['label']])
                self.assertEqual(entry['name'], doc.unsupported[i]['name'])
                poles, lines = doc.sets[2*i:2*i+2]
                self.assertEqual(entry['reference_sets'], [poles['name'], lines['name']])
                self.assertEqual(poles['name'], entry['name'] + ' poles')
                self.assertLessEqual(len(poles['name'].encode()), 512)
                self.assertNotIn('\\', entry['name'])
                self.assertNotIn('`', entry['name'])
                self.assertIn(driver, entry['name'])
                if i < 2:
                    self.assertIn('蒙皮 Ø8', entry['name'])
                features = {int(p['id']) for p in poles['items']}
                inputs = [f['inputs'] for target, f in graph['formulas'].items() if graph['lengths'][target]['feature'] in features]
                self.assertEqual(inputs, [[graph['parameters'][driver]]]*4)
            with self.assertRaisesRegex(ValueError, 'Repeated spline occurrence'):
                write([0, 0, 2], 'refused.CATPart')
            self.assertFalse((root / 'refused.CATPart').exists())

            mixed, patches = with_fixed_sheet()
            manifest.write_text(json.dumps(mixed), encoding='utf-8')
            driven, fixed = write([1, 0], 'mixed.CATPart')
            self.assertEqual(driven['reference_drivers'], ['CS_LENGTH', 'CS_travel'])
            self.assertEqual(fixed['reference_drivers'], [])
            self.assertEqual(fixed['name'], 'Surface.2 - Spline')
            self.assertEqual(fixed['source_path'][-1], 'fixed')
            self.assertEqual(reader.read((root / 'mixed.CATPart').read_bytes()).unsupported[1]['name'], fixed['name'])

    def test_cli_writes_only_checked_target_poles_and_formulas(self):
        old, before = publication()
        new, native = publication(.9, 11, swap=True, ru=True)
        elevated = refined(publication(.9, 11)[1], 10, swap=True, ru=True)
        with TemporaryDirectory() as folder:
            root = Path(folder)
            source, target, edits = (root / name for name in ('before.json', 'after.json', 'changes.json'))
            source.write_text(json.dumps(old), encoding='utf-8')
            target.write_text(json.dumps(new), encoding='utf-8')
            edits.write_text('{"LENGTH":0.9,"travel":11}', encoding='utf-8')
            args = [str(cli), '--catre', os.environ['CATRE_CHECKOUT'], '--spline-sheet', '--reference-skeleton',
                    '--link-parameters', '--target-step', 'after.step', '--target-manifest', str(target)]
            # Only the OCCT boundary is replaced. The writer, relation reader
            # and exclusive publication run against the isolated checkout.
            def checked(record, path):
                self.assertEqual(record, old if path.name == 'before.step' else new)
                return before if path.name == 'before.step' else after

            def run(flags, out):
                stdout = io.StringIO()
                argv = [*args, *flags, 'before.step', str(source), str(out)]
                with patch.object(sys, 'argv', argv), redirect_stdout(stdout), redirect_stderr(io.StringIO()), \
                        patch.dict(sys.modules, independent_sheet_source=SimpleNamespace(checked_spline=checked)):
                    runpy.run_path(str(cli), run_name='__main__')
                    import b33_datums_reader as reader
                    from independent_relations import read
                    from independent_spline_relations import _poles
                    data = out.read_bytes()
                    self.assertEqual(_poles(reader.read(data)), after[0])
                    graph = read(data)
                    self.assertEqual(len(graph['formulas']), formula_count)
                    self.assertEqual({name: graph['lengths'][i]['value_mm'] for name, i in graph['parameters'].items()},
                                     {'CS_LENGTH': 9, 'CS_travel': 11})
                report = json.loads(stdout.getvalue())
                entry, = report['surfaces']
                doc = reader.read(data)
                self.assertEqual(entry['name'], doc.unsupported[0]['name'])
                self.assertEqual(entry['name'], 'Surface - skin [CS_LENGTH, CS_travel]')
                self.assertEqual(entry['reference_sets'], [group['name'] for group in doc.sets[:-1]])
                self.assertEqual(entry['source_path'], ['placed', 'skin'])
                self.assertEqual(entry['source_labels'], [None, 'skin'])
                self.assertEqual(entry['reference_drivers'], ['CS_LENGTH', 'CS_travel'])
                return report

            cases = [(['--changes', str(edits)], native, 19, 15),
                     (['--set', 'LENGTH=0.9', '--set', 'travel=11'], elevated, 37, 24)]
            for i, (flags, after, formula_count, moved) in enumerate(cases):
                report = run(flags, root / f'new{i}.CATPart')
                self.assertEqual(report['revision']['previous_sha256'], old['source_sha256'])
                self.assertEqual(report['revision']['affected_source_poles'], 15)
                self.assertEqual(report['revision']['affected_poles'], moved)
                self.assertEqual(report['source_sha256'], new['source_sha256'])
                self.assertTrue(report['revision']['sheet_regenerated'])
                self.assertEqual(report['parameter_linkage'], 'reference-poles-only')
                self.assertFalse(report['sheet_parametric'] or report['sheet_follows_datums'] or report['catia_verified'])
            rejected = root / 'rejected.CATPart'
            edits.write_text('{"LENGTH":0.6,"LENGTH":0.9,"travel":11}', encoding='utf-8')
            for flags in (['--changes', str(edits)], ['--set', 'LENGTH=0.9'], ['--set', 'travel=11', '--set', 'travel=11'],
                          ['--changes', str(edits), '--set', 'LENGTH=0.9'], []):
                with self.subTest(flags=flags), self.assertRaises(SystemExit) as failure:
                    run(flags, rejected)
                self.assertEqual(failure.exception.code, 2)
                self.assertFalse(rejected.exists())


if __name__ == '__main__':
    unittest.main()
