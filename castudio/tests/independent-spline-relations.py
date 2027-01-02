"""Offline spline reference-net tests. Set CATRE_CHECKOUT to the isolated lab checkout."""
import os
import runpy
from pathlib import Path
import struct
import sys
import unittest

sys.path[:0] = [os.environ['CATRE_CHECKOUT'], str(Path(__file__).resolve().parents[1] / 'scripts')]

import b33_datums_reader as reader
from b33_datums import dictionary_text
from independent_relations import read, verify_edit
from independent_sheet_part import inspect_sheet, inspect_sheets
from independent_spline_relations import attach, attach_many
from independent_spline_stream import _build, _reference_nets, _spline, build, build_many


def grid(rise):
    return [[(i*6., j*7., rise*(i-j)) for j in range(3)] for i in range(5)]


def adjacent_patches():
    # Coincident seam coordinates, distinct point features and unequal V counts.
    first = grid(2.)
    weights = [[1.+.02*i]*3 for i in range(5)]
    basis = dict(u_degree=2, v_degree=2, u_knots=[-1, 0, 4, 6], v_knots=[0, 1],
                 u_mults=[3, 1, 1, 3], v_mults=[3, 3])
    second = [[(x, j*7., 8.-2*j) for j in range(2)] for x in (24., 30., 30.0005, 36.)]
    return [(first, weights, basis), (second, None, None)]


class MultiPoleRelations(unittest.TestCase):
    def test_driver_survives_digest_for_an_unsafe_label_at_the_byte_limit(self):
        names = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts' / 'experimental-catpart.py'))['_spline_sources']
        design = dict(root='skin', nodes=[dict(id='skin', label='a'*481+'\\', inputs=[])])
        prepared = ({'rise': 10}, {(1, 1, 'Z'): dict(name='rise')})
        aliases, _ = names(design, prepared, many=False)
        self.assertIn('[CS_rise]', aliases[0])
        self.assertLessEqual(len((aliases[0]+' poles').encode()), 512)

    def test_named_sheet_and_pole_aliases_must_match_before_linking(self):
        names = ['Surface.1 - Rib [Pitch]', 'Surface.2 - Tip']
        patches = adjacent_patches()
        base, _ = build_many('named.CATPart', patches, reference_skeleton=True, surface_names=names)
        roots, bindings = dict(Pitch=6.), {(1, 2, 1, 'X'): dict(name='Pitch')}
        with self.assertRaisesRegex(ValueError, 'surface name or order'):
            attach_many(base, roots, bindings, surface_names=names[::-1])
        with self.assertRaisesRegex(ValueError, 'one alias'):
            attach_many(base, roots, bindings, surface_names=names[:1])
        # The unbound occurrence must still agree with the checked plan.
        for suffix in ('', ' poles', ' net'):
            alias = dictionary_text((names[1] + suffix).encode())
            self.assertIn(alias, base)
            stale = base.replace(alias, alias.replace(b'Tip', b'End'), 1)
            with self.subTest(suffix=suffix), self.assertRaises(ValueError):
                attach_many(stale, roots, bindings, surface_names=names)

    def test_edit_comparison_tracks_both_reference_sets(self):
        bindings = {(s, i+1, j+1, 'Z'): dict(name='Rise', scale=i-j)
                    for s in (1, 2) for i in range(5) for j in range(3) if i != j}
        states = []
        for rise in (2., 3.5):
            first = grid(rise)
            second = [[(x+35, y, z) for x, y, z in row] for row in first]
            base, _ = build_many('states.CATPart', [(first, None, None), (second, None, None)], reference_skeleton=True)
            data, report = attach_many(base, dict(Rise=rise), bindings)
            states.append(data)
        self.assertEqual(set(verify_edit(*states, dict(Rise=3.5))), {b['target'] for b in report['bindings']})
        with self.assertRaises(ValueError):
            verify_edit(*states, dict(Rise=2.5))

    def test_shared_native_lengths_and_independent_seam_poles(self):
        base, info = build_many('nets.CATPart', adjacent_patches(), reference_skeleton=True)
        self.assertEqual([s['skipped_reference_lines'] for s in info['surfaces']], [0, 2])
        roots = dict(Pitch=6., Rise=2.)
        terms = [dict(name='Rise', scale=1), dict(name='Pitch', scale=1)]
        bindings = {(2, 1, 1, 'Z'): dict(terms=terms, offset_mm=0),
                    (1, 5, 1, 'Z'): dict(name='Rise', scale=4),
                    (2, 3, 2, 'X'): dict(name='Pitch', scale=5, offset_mm=.0005),
                    (1, 1, 1, 'X'): dict(name='Pitch', offset_mm=-6),
                    (2, 1, 1, 'Y'): dict(name='Rise', offset_mm=-2)}
        data, report = attach_many(base, roots, bindings)
        self.assertEqual((report['formula_count'], report['combined_formula_count']), (5, 1))
        self.assertTrue(report['stored_values_verified'] and report['native_constraints'])
        self.assertFalse(report['sheet_parametric'] or report['sheet_follows_datums'] or report['catia_verified'])
        before, after = reader.read(base), reader.read(data)
        self.assertEqual(before.sets, after.sets)
        self.assertEqual(inspect_sheets(before), inspect_sheets(after))
        self.assertEqual([len(g['items']) for g in after.sets], [15, 22, 8, 8, 0])
        original, graph = read(base), read(data)
        self.assertEqual(graph['parameters'].keys(), roots.keys())
        self.assertEqual(set(after.driven), graph['formulas'].keys())
        self.assertEqual(len(after.driven), len(bindings))
        for key, record in zip(bindings, report['bindings'], strict=True):
            sheet, u, v, axis = key
            self.assertEqual(tuple(record[k] for k in ('sheet', 'u', 'v', 'axis')), key)
            serial = record['target']
            dim = graph['lengths'][serial]
            self.assertEqual(dim, original['lengths'][serial])
            self.assertEqual((dim['label'], dim['role']), (f'S{sheet}_P{u}_{v}', axis))
            self.assertTrue(after.spec.target(serial).ident)
            formula = graph['formulas'][serial]
            self.assertEqual(formula['serial'], record['relation'])
            inputs = bindings[key].get('terms', [bindings[key]])
            self.assertEqual(formula['inputs'], [graph['parameters'][t['name']] for t in inputs])
        with self.assertRaises(ValueError):
            attach_many(data, roots, bindings)

    def test_sparse_bindings_with_mixed_weight_rows_and_implicit_cubic_knots(self):
        points = [[(60.-i*3., j*8., 1.+i*j/8) for j in range(4)] for i in range(6)]
        weights = [[1.+i/16+(i%2)*j/32 for j in range(4)] for i in range(6)]
        basis = dict(u_degree=3, u_knots=[0, 1, 4, 7], u_mults=[4, 1, 1, 4],
                     v_degree=3, v_knots=[0, 1], v_mults=[4, 4])
        patches = [*adjacent_patches(), (points, weights, basis)]
        base, _ = build_many('sparse.CATPart', patches, reference_skeleton=True)
        bindings = {(3, 6, 4, 'X'): dict(name='Width')}
        data, report = attach_many(base, dict(Width=45.), bindings)
        record, = report['bindings']
        self.assertEqual(record['sheet'], 3)
        self.assertEqual(read(data)['lengths'][record['target']]['label'], 'S3_P6_4')
        self.assertEqual(reader.read(data).driven, [record['target']])
        # Reject a damaged rational row even when every Cartesian pole agrees.
        payload = _spline(*patches[2])[1]
        full_row = struct.pack('<B4d', 0, *(w/max(weights[-1]) for w in weights[1]))
        self.assertIn(full_row, payload)
        damaged = payload.replace(full_row, bytes(len(full_row)))
        with self.assertRaisesRegex(ValueError, 'weights'):
            attach_many(base.replace(payload, damaged), dict(Width=45.), bindings)

    def test_reject_wrong_sheet_coordinate_and_stale_value(self):
        patches = adjacent_patches()
        base, _ = build_many('nets.CATPart', patches, reference_skeleton=True)
        single, _ = build('one.CATPart', grid(2.), reference_skeleton=True)
        bare, _ = build_many('bare.CATPart', patches)
        roots, binding = dict(Height=8.), dict(name='Height')
        for bad in [(0, 1, 1, 'Z'), (3, 1, 1, 'Z'), (True, 5, 1, 'Z'), (2., 1, 1, 'Z'),
                    (2, True, 1, 'Z'), (2, 1, 1., 'Z'), (2, 5, 1, 'Z'), (2, 1, 3, 'Z'),
                    (1, 1, 'Z'), (2, 1, 1, 'z'), 'S2_P1_1']:
            with self.subTest(key=bad), self.assertRaises(ValueError):
                attach_many(base, roots, {bad: binding})
        with self.assertRaisesRegex(ValueError, 'formula result differs'):
            attach_many(base, roots, {(1, 1, 1, 'Z'): binding})
        for unsupported in (single, bare):
            with self.assertRaises(ValueError):
                attach_many(unsupported, roots, {(1, 5, 1, 'Z'): binding})
        with self.assertRaises(ValueError):
            attach(base, roots, {(5, 1, 'Z'): binding})

    def test_reject_changed_unbound_sheet_and_cross_net_line(self):
        patches = adjacent_patches()
        roots, bindings = dict(Pitch=6.), {(1, 2, 1, 'X'): dict(name='Pitch')}
        encoded = [_spline(*p) for p in patches]
        base, _ = build_many('nets.CATPart', patches, reference_skeleton=True)
        payload = encoded[1][1]
        changed = payload.replace(struct.pack('<d', 30.0005), struct.pack('<d', 30.0006))
        with self.assertRaises(ValueError):
            attach_many(base.replace(payload, changed), roots, bindings)
        # A line can have exactly the right geometry but reference the wrong
        # occurrence of a coincident seam pole. Check the actual feature links.
        skeleton, _ = _reference_nets(patches)
        line = skeleton['sets'][3]['items'][0]
        self.assertEqual(line['from'], 'S2_P1_1')
        line['from'] = 'S1_P5_1'
        crossed, _ = _build('crossed.CATPart', encoded, skeleton)
        with self.assertRaisesRegex(ValueError, 'from'):
            attach_many(crossed, roots, bindings)


class PoleRelations(unittest.TestCase):
    def test_static_inventory_uses_finished_net_and_checked_placement(self):
        from independent_spline_design import match_spline
        from independent_spline_relations import reference_inventory

        points = [[[0, 0, 0], [0, 8, 4]], [[6, 0, 1], [6, 8, 3]], [[12, 0, 0], [12, 8, 4]]]
        frame = dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1])
        face = dict(id='leaf', id_source='auto', op='bezier_surface', inputs=[], parameter_refs={}, frame=frame,
                    params=dict(points=points, weights=None))
        move = dict(id='placed', id_source='auto', op='translate', inputs=['leaf'], parameter_refs={},
                    params=dict(x=2, y=0, z=0), frame=frame)
        design = dict(version=2, engine='Model', root='placed', nodes=[face, move], parameters=[])
        world = [[[x+2, y, z] for x, y, z in row] for row in points]
        geometry = world, [[1, 1] for _ in world], None
        match_spline(design, geometry)
        document = runpy.run_path(str(Path(__file__).resolve().parents[1]/'scripts/experimental-catpart.py'))['_spline_document']
        data, info = document('placed.CATPart', dict(design_record=design), geometry, None, False, True, include_points=True)
        self.assertEqual(info['reference_issue'], 'unsupported')
        self.assertEqual(info['surfaces'][0]['source_path'], ['placed', 'leaf'])
        self.assertNotIn('reference_links', info)
        self.assertNotIn('parameter_links', info)
        items = reader.read(data).sets[0]['items']
        self.assertEqual(info['reference_points'], [[p['name'] for p in items[i:i+2]] for i in range(0, len(items), 2)])
        alias = dictionary_text(items[-1]['name'].encode())
        with self.assertRaises(ValueError):
            reference_inventory(data.replace(alias, alias.replace(b'P', b'Q'), 1))

    def test_cli_namespaces_catalog_lengths_and_keeps_source_mapping(self):
        net = [[[0, 0, 0], [0, 8, 4]], [[12, 0, 0], [12, 8, 4]]]
        base, _ = build('grid.CATPart', net, reference_skeleton=True)
        face = dict(id='wing', id_source='auto', op='bezier_surface', inputs=[],
                    frame=dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1]),
                    params=dict(points=net, weights=None), parameter_refs={'points.1.0.0': ['LENGTH']},
                    direct_parameters={'points.1.0.0': 'LENGTH'})
        design = dict(version=2, engine='Model', root='wing', nodes=[face], parameters=[dict(name='LENGTH', value=12)])
        cli = runpy.run_path(str(Path(__file__).resolve().parents[1]/'scripts/experimental-catpart.py'))
        linked, report = cli['_link_spline'](base, design, net, [[1, 1], [1, 1]], None)
        self.assertEqual(report['source_parameters'], {'LENGTH': 'CS_LENGTH'})
        self.assertEqual(set(read(linked)['parameters']), {'CS_LENGTH'})
        self.assertFalse(report['sheet_follows_datums'])

    def test_weighted_multiple_spans_and_shared_drivers(self):
        points = grid(2.)
        weights = [[1.+.02*(i+j) for j in range(3)] for i in range(5)]
        basis = dict(u_degree=2, v_degree=2, u_knots=[-1, 0, 4, 6], v_knots=[0, 1],
                     u_mults=[3, 1, 1, 3], v_mults=[3, 3])
        base, _ = build('weighted.CATPart', points, weights=weights, basis=basis, reference_skeleton=True)
        roots = dict(Rise=2., Pitch=6., Shift=2.)
        terms = [dict(name='Shift', scale=-2), dict(name='Rise', scale=2)]
        bindings = {(1, 2, 'X'): dict(name='Pitch', offset_mm=-6),
                    (3, 3, 'Z'): dict(terms=terms, offset_mm=0),
                    (2, 1, 'X'): dict(name='Pitch'), (1, 3, 'Z'): dict(name='Rise', scale=-2),
                    (5, 3, 'Y'): dict(name='Pitch', scale=2, offset_mm=2)}
        data, report = attach(base, roots, bindings)
        self.assertEqual((report['formula_count'], report['combined_formula_count']), (5, 1))
        self.assertTrue(report['stored_values_verified'])
        self.assertFalse(report['sheet_follows_datums'] or report['sheet_parametric'] or report['catia_verified'])
        before, after = reader.read(base), reader.read(data)
        self.assertEqual(inspect_sheet(before), inspect_sheet(after))
        self.assertEqual(before.sets, after.sets)
        a, b = reader.streams(base), reader.streams(data)
        for key in ('geometry', 'visible', 'history'):
            self.assertEqual(a[key], b[key])
        original, graph = read(base), read(data)
        self.assertEqual(set(graph['parameters']), roots.keys())
        self.assertEqual(set(after.driven), graph['formulas'].keys())
        for binding in report['bindings']:
            u, v, axis = (binding[k] for k in ('u', 'v', 'axis'))
            serial = binding['target']
            dim = original['lengths'][serial]
            self.assertEqual((dim['label'], dim['role']), (f'P{u}_{v}', axis))
            self.assertEqual(graph['lengths'][serial], dim)
            self.assertTrue(after.spec.target(serial).ident)
            formula = graph['formulas'][serial]
            self.assertEqual(formula['serial'], binding['relation'])
            self.assertEqual(formula['inputs'], [graph['parameters'][t['name']] for t in binding.get('terms', [binding])])
        with self.assertRaises(ValueError):
            attach(data, roots, bindings)

    def test_large_net_and_all_three_implicit_zeros(self):
        points = [[(i*5., j*8., float(i-j)) for j in range(10)] for i in range(10)]
        base, _ = build('net.CATPart', points, reference_skeleton=True)
        bindings = {(i, j, axis): dict(name='Travel', offset_mm=value-1)
                    for i, row in enumerate(points, 1) for j, xyz in enumerate(row, 1)
                    for axis, value in zip('XYZ', xyz)}
        data, report = attach(base, dict(Travel=1), bindings)
        self.assertEqual(report['formula_count'], 300)
        doc = reader.read(data)
        self.assertEqual([len(s['items']) for s in doc.sets], [100, 180, 0])
        self.assertEqual(len({doc.spec.target(s).ident for s in doc.driven}), 300)
        self.assertEqual(set(doc.driven), read(base)['lengths'].keys())

    def test_promoted_x_precedes_existing_y_and_uses_fixed_decimal_units(self):
        base, _ = build('net.CATPart', grid(2.), reference_skeleton=True)
        binding = dict(name='Travel', scale=1e-9, offset_mm=-1e-9)
        data, report = attach(base, dict(Travel=1), {(1, 2, 'X'): binding})
        spec = reader.read(data).spec
        length = spec.target(report['bindings'][0]['target'])
        point = spec.target(length.parents[0])
        order = spec.links(point)['Values']
        self.assertEqual(order[0], (length.serial, length.ident))
        self.assertGreater(length.ident, order[1][1])
        self.assertEqual(spec.fields(point)['Values'][0], length.ident)
        from independent_relations_writer import _body
        self.assertEqual(_body([binding], -1e-9), '((#1_) * (0.000000001)) - (0.000000001mm)')

    def test_edit_comparison_tracks_only_linked_poles(self):
        # Two independently generated states exercise the offline graph comparison.
        # Native regeneration and static sheet preservation need a host edit.
        bindings = {(i+1, j+1, 'Z'): dict(name='Rise', scale=i-j)
                    for i in range(5) for j in range(3) if i != j}
        states = []
        for rise in (2., 3.5):
            base, _ = build('state.CATPart', grid(rise), reference_skeleton=True)
            data, report = attach(base, dict(Rise=rise), bindings)
            states.append(data)
        self.assertEqual(set(verify_edit(*states, dict(Rise=3.5))), {b['target'] for b in report['bindings']})
        with self.assertRaises(ValueError):
            verify_edit(*states, dict(Rise=2.5))

    def test_missing_net_wrong_coordinate_and_stale_equations(self):
        base, _ = build('net.CATPart', grid(2.), reference_skeleton=True)
        bare, _ = build('bare.CATPart', grid(2.))
        roots, binding = dict(Rise=2.), dict(name='Rise')
        key = (2, 1, 'Z')
        with self.assertRaises(ValueError):
            attach(bare, roots, {key: binding})
        for bad in [(0, 1, 'Z'), (2, 4, 'Z'), (2, True, 'Z'), (2., 1, 'Z'), (2, 1, 'z'), 'P2_1']:
            with self.subTest(key=bad), self.assertRaises(ValueError):
                attach(base, roots, {bad: binding})
        for source, equation in [(dict(Rise=3.), binding), (dict(Rise=2., Unused=1.), binding),
                                 (roots, dict(name='Unknown')), (roots, dict(name='Rise', scale=0)),
                                 (roots, dict(terms=[binding, binding], offset_mm=0))]:
            with self.subTest(source=source, equation=equation), self.assertRaises(ValueError):
                attach(base, source, {key: equation})
        # A relative tolerance on the terms alone can hide a 2 mm discrepancy.
        cancellation = [dict(name='A', scale=1e7), dict(name='B', scale=-1e7)]
        with self.assertRaisesRegex(ValueError, 'formula result differs'):
            attach(base, dict(A=1e6, B=1e6), {key: dict(terms=cancellation, offset_mm=0)})

    def test_damaged_carrier_and_coordinate_identifier(self):
        base, _ = build('net.CATPart', grid(2.), reference_skeleton=True)
        doc = reader.read(base)
        payload = doc.geometry.get(inspect_sheet(doc)['carrier'], 0x34).data
        xyz = struct.pack('<3d', *grid(2.)[3][1])
        altered = payload.replace(xyz, struct.pack('<3d', 18., 7., 5.))
        with self.assertRaises(ValueError):
            attach(base.replace(payload, altered), dict(Rise=2.), {(2, 1, 'Z'): dict(name='Rise')})
        data, report = attach(base, dict(Rise=2.), {(1, 1, 'Z'): dict(name='Rise', offset_mm=-2)})
        spec = reader.read(data).spec
        length = spec.target(report['bindings'][0]['target'])
        row = spec.target(length.parents[0])
        marker = struct.pack('<BI', 0x80, length.ident)
        damaged = row.raw[0].replace(marker, struct.pack('<BI', 0x80, row.ident))
        with self.assertRaisesRegex(ValueError, 'coordinate identifier'):
            read(data.replace(row.raw[0], damaged))


if __name__ == '__main__':
    unittest.main()
