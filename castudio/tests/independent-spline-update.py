"""Offline affine sheet regeneration. CATRE_CHECKOUT enables in-memory CATPart round trips."""
from copy import deepcopy
import json
import math
import os
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from independent_spline_update import checked_set_update, checked_update


FRAME = dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1])


def refined(points, weights):
    # Insert a quarter-span U knot and elevate V once in homogeneous coordinates.
    def blend(a, b, t):
        return tuple((1-t)*x+t*y for x, y in zip(a, b))

    rows = [[(w*x, w*y, w*z, w) for (x, y, z), w in zip(row, factors)] for row, factors in zip(points, weights)]
    inner = [[blend(a, b, .25) for a, b in zip(left, right)] for left, right in zip(rows, rows[1:])]
    rows = [[a, blend(a, b, 2/3), blend(b, c, 1/3), c] for a, b, c in [rows[0], *inner, rows[-1]]]
    rows = list(zip(*rows[::-1]))
    basis = dict(u_degree=3, u_knots=[0, 2], u_mults=[4, 4],
                 v_degree=4, v_knots=[-2, 1, 2], v_mults=[5, 1, 5])
    return ([[(x/w, y/w, z/w) for x, y, z, w in row] for row in rows],
            [[2*w for x, y, z, w in row] for row in rows], basis)


def publication(rise=.8, tip=8, shift=50, *, many=False):
    points = [[[15*i, 12*j, i+j] for j in range(3)] for i in range(5)]
    points[1][1][2] = 10*rise
    points[3][1][2] = tip
    points[2][0][2] = 5*rise-tip+3
    weights = [[1+(3*i+j)/32 for j in range(3)] for i in range(5)]
    a, b, c = [f'control_points.{i}.{j}.2' for i, j in ((1, 1), (3, 1), (2, 0))]
    tilt = dict(origin=[2, 5, 9], x_axis=[.6, 0, .8], y_axis=[0, 1, 0], z_axis=[-.8, 0, .6])
    terms = [dict(parameter='rise', scale=.5), dict(parameter='tip', scale=-1)]
    leaf = dict(id='surface', id_source='auto', op='make_bezier_surface_rface', inputs=[], frame=tilt,
                params=dict(control_points=points, weights=weights), parameter_refs={a: ['rise'], b: ['tip'], c: ['rise', 'tip']},
                direct_parameters={a: 'rise', b: 'tip'}, parameter_combinations={c: dict(terms=terms, offset_mm=3)})
    move = dict(id='copy', id_source='auto', op='make_translate_rshape', inputs=['surface'], frame=FRAME,
                params=dict(vector=[0, shift/2, 0]), parameter_refs={'vector.1': ['shift']},
                parameter_scales={'vector.1': dict(parameter='shift', op='divide', constant=2)})
    params = [dict(name='rise', value=rise, unit='cm', unit_scale=10), dict(name='tip', value=tip),
              dict(name='shift', value=shift), dict(name='unused', value=6)]
    design = dict(version=2, engine='GraphSession', root='copy', nodes=[leaf, move], parameters=params)
    record = dict(engine='cadflow', source_sha256='a'*64, design_record=design, design_status='captured',
                  parameters=dict(values=[dict(name='rise', value=rise, unit='cm')]))
    world = [[(2+.6*x-.8*z, 5+y, 9+.8*x+.6*z) for x, y, z in row] for row in points]
    placed = refined([[(x, y+shift/2, z) for x, y, z in row] for row in world], weights)
    if not many:
        return record, placed
    fixed = [[[u, v, 7] for v in (0, 10)] for u in (0, 10)]
    design['nodes'].extend([
        dict(id='fixed', id_source='auto', op='make_bezier_surface_rface', inputs=[], frame=FRAME,
             params=dict(control_points=fixed), parameter_refs={}),
        dict(id='sew', id_source='auto', op='sew_faces_rshell', inputs=['copy', 'fixed', 'surface'], frame=FRAME,
             params=dict(tolerance=1e-6, face_count=3), parameter_refs={})])
    design['root'] = 'sew'
    return record, [(world, weights, None), (fixed, [[1, 1], [1, 1]], None), placed]


class SplineUpdate(unittest.TestCase):
    def assertPatch(self, actual, expected):
        self.assertEqual(actual[1:], expected[1:])
        for row, wanted in zip(actual[0], expected[0], strict=True):
            for point, target in zip(row, wanted, strict=True):
                self.assertLess(math.dist(point, target), 1e-11)

    def test_refined_tilted_rational_sheet_and_independent_equal_lengths(self):
        record, net = publication()
        original = deepcopy((record, net))
        for edits in (dict(rise=1.1), dict(tip=11), dict(shift=62, rise=1.2, tip=6)):
            with self.subTest(edits=edits):
                report, (values, rules), result = checked_update(record, edits, net)
                expected = publication(**edits)[1]
                self.assertPatch(result, expected)
                self.assertEqual(values, dict(rise=10*edits.get('rise', .8), tip=edits.get('tip', 8), shift=edits.get('shift', 50)))
                self.assertEqual(report['affected_source_poles'], 15 if 'shift' in edits else 2)
                self.assertEqual(report['affected_poles'], 24 if 'shift' in edits else 7)
                self.assertEqual(report['changes'].keys(), edits.keys())
                self.assertFalse(report['sheet_parametric'] or report['catia_verified'])
                self.assertNotIn('target_sha256', report)
                json.dumps(report, allow_nan=False)
                for (i, j, axis), rule in rules.items():
                    terms = rule.get('terms', [rule])
                    predicted = sum(t['scale']*values[t['name']] for t in terms) + rule['offset_mm']
                    self.assertAlmostEqual(predicted, result[0][i-1][j-1]['XYZ'.index(axis)], places=11)
        self.assertEqual((record, net), original)

    def test_repeated_leaf_keeps_patch_order_basis_fixed_sheet_and_source_paths(self):
        record, patches = publication(many=True)
        old = deepcopy((record, patches))
        report, (values, rules, matches), revised = checked_set_update(record, dict(tip=6), patches)
        for actual, expected in zip(revised, publication(tip=6, many=True)[1], strict=True):
            self.assertPatch(actual, expected)
        self.assertEqual([s['affected_poles'] for s in report['sheets']], [2, 0, 7])
        self.assertEqual([s['affected_source_poles'] for s in report['sheets']], [2, 0, 2])
        self.assertEqual([m['path'] for m in matches], [['sew', 'surface'], ['sew', 'fixed'], ['sew', 'copy', 'surface']])
        self.assertEqual([s['path'] for s in report['sheets']], [m['path'] for m in matches])
        self.assertEqual({k[0] for k in rules}, {1, 3})
        self.assertEqual(values['tip'], 6)
        self.assertEqual(revised[1], patches[1])
        self.assertEqual((record, patches), old)

    def test_step_rounding_is_retained_on_bound_and_literal_coordinates(self):
        record, (points, weights, basis) = publication()
        x, y, z = points[0][0]
        points[0][0] = (x+3e-9, y-4e-9, z)
        _, (_, links), result = checked_update(record, dict(shift=70), (points, weights, basis))
        self.assertEqual(result[0][0][0], (x+3e-9, y-4e-9+10, z))
        self.assertAlmostEqual(links[1, 1, 'Y']['offset_mm'], 5-4e-9, places=12)

    def test_single_notebook_override_must_agree_with_the_checked_design(self):
        record, net = publication()
        record.update(engine='cadflow 0.2.0', schema_version=1, geometry_kind='surface',
                      parameters=dict(rise=.8, tip=8, shift=50), parameter_overrides=dict(rise=.8))
        self.assertPatch(checked_update(record, dict(rise=1), net)[2], publication(rise=1)[1])
        record['parameter_overrides']['rise'] = 1
        with self.assertRaisesRegex(ValueError, 'Stale'):
            checked_update(record, dict(rise=1), net)

    def test_invalid_inactive_unchanged_or_unresolvable_edits_fail_before_writing(self):
        record, net = publication()
        for edits in (None, [], {}, dict(nope=1), dict(unused=3), dict(rise=False), dict(rise='9'),
                      dict(rise=.8), dict(rise=.8, tip=7), dict(tip=8+1e-10, shift=42),
                      dict(shift=1e10), dict(tip=float('inf')), dict(shift=float('nan'))):
            with self.subTest(edits=edits), self.assertRaises(ValueError):
                checked_update(record, edits, net)

    def test_inconsistent_snapshot_grid_basis_or_untracked_dependency_fails(self):
        for case in ('value', 'override', 'formula', 'missing', 'inactive', 'basis', 'pole', 'weight', 'fixed'):
            record, patches = publication(many=True)
            leaf = record['design_record']['nodes'][0]
            if case == 'value':
                record['parameters']['values'][0]['value'] = 8
            elif case == 'override':
                record['parameter_overrides'] = dict(tip=9)
            elif case == 'formula':
                next(iter(leaf['parameter_combinations'].values()))['offset_mm'] = 2
            elif case == 'missing':
                del leaf['direct_parameters']
            elif case == 'inactive':
                record['design_status'] = 'unavailable'
            elif case == 'basis':
                patches[2][2]['v_knots'][1] = .5
            elif case == 'pole':
                patches[0][0][3][1] = (0, 0, 0)
            elif case == 'weight':
                patches[2][1][1][1] += .1
            else:
                patches.pop(1)
            with self.subTest(case=case), self.assertRaises(ValueError):
                checked_set_update(record, dict(tip=7), patches)

    def test_cancellation_duplicate_occurrence_and_reversal_of_same_geometry_fail(self):
        record, net = publication()
        leaf = record['design_record']['nodes'][0]
        for path in leaf.pop('direct_parameters'):
            del leaf['parameter_refs'][path]
        with self.assertRaises(ValueError):
            checked_update(record, dict(rise=1, tip=9), net)
        report, (lengths, _), moved = checked_update(record, dict(rise=1, tip=9, shift=60), net)
        self.assertEqual(lengths, dict(rise=10, tip=9, shift=60))
        self.assertEqual(set(report['changes']), set(lengths))
        self.assertPatch(moved, publication(shift=60)[1])
        record, patches = publication(many=True)
        move = record['design_record']['nodes'][1]
        move.pop('parameter_scales')
        move['parameter_affines'] = {'vector.1': dict(parameter='shift', scale=1, offset_mm=-25)}
        with self.assertRaisesRegex(ValueError, 'Ambiguous'):
            checked_set_update(record, dict(shift=25), patches)
        points = [[[x, y, 0] for y in (0, 5)] for x in (-10, 10)]
        scales = {f'points.{i}.{j}.0': dict(parameter='width', op='multiply', constant=2*i-1)
                  for i in range(2) for j in range(2)}
        node = dict(id='panel', id_source='auto', op='bezier_surface', inputs=[], params=dict(points=points),
                    frame=FRAME, parameter_refs={path: ['width'] for path in scales}, parameter_scales=scales)
        design = dict(version=2, engine='Model', root='panel', nodes=[node], parameters=[dict(name='width', value=10)])
        record = dict(design_record=design, source_sha256='b'*64, engine='cadflow', design_status='captured')
        for width in (-10, 1e-9):
            with self.subTest(width=width), self.assertRaises(ValueError):
                checked_update(record, dict(width=width), (points, [[1, 1], [1, 1]], None))

    def test_swapping_refined_and_unrefined_instances_does_not_create_new_geometry(self):
        record, patches = publication(many=True)
        design = record['design_record']
        move = design['nodes'][1]
        move.pop('parameter_scales')
        move['parameter_affines'] = {'vector.1': dict(parameter='shift', scale=1, offset_mm=-25)}
        design['parameters'].append(dict(name='second', value=25))
        other = dict(id='other', id_source='auto', op='make_translate_rshape', inputs=['surface'], frame=FRAME,
                     params=dict(vector=[0, 0, 0]), parameter_refs={'vector.1': ['second']},
                     parameter_affines={'vector.1': dict(parameter='second', scale=1, offset_mm=-25)})
        design['nodes'].insert(-1, other)
        design['nodes'][-1]['inputs'][-1] = 'other'
        with self.assertRaisesRegex(ValueError, 'original spline publication'):
            checked_set_update(record, dict(shift=25, second=50), patches)

    @unittest.skipUnless(os.environ.get('CATRE_CHECKOUT'), 'Requires the isolated catre checkout')
    def test_native_stream_readback_includes_changed_sheets_and_formula_targets(self):
        sys.path.insert(0, os.environ['CATRE_CHECKOUT'])
        import b33_datums_reader as reader
        from independent_relations import read
        from independent_spline_relations import _patch, attach, attach_many
        from independent_spline_stream import build, build_many

        for many in (False, True):
            record, old = publication(many=many)
            if many:
                _, (values, rules, _), patches = checked_set_update(record, dict(rise=1.1), old)
                data, _ = build_many('sheets.CATPart', patches, reference_skeleton=True)
                linked, info = attach_many(data, values, rules)
            else:
                _, (values, rules), net = checked_update(record, dict(rise=0), old)
                self.assertPatch(net, publication(rise=0)[1])
                patches = [net]
                data, _ = build('surface.CATPart', net[0], weights=net[1], basis=net[2], reference_skeleton=True)
                linked, info = attach(data, values, rules)
            graph = read(linked)
            self.assertEqual({name: graph['lengths'][serial]['value_mm'] for name, serial in graph['parameters'].items()}, values)
            self.assertEqual(len(graph['formulas']), len(rules))
            self.assertEqual(set(graph['formulas']), {r['target'] for r in info['bindings']})
            geometry = reader.read(linked).geometry
            decoded = [_patch(r.data)[0] for r in geometry.records.values() if r.kind == 0x34]
            self.assertEqual(decoded, [[list(map(tuple, row)) for row in p[0]] for p in patches])


if __name__ == '__main__':
    unittest.main()
