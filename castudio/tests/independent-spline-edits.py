"""Offline edit recovery. Set CATRE_CHECKOUT to the pinned lab checkout."""
from copy import deepcopy
import math
import os
from pathlib import Path
import runpy
import struct
import sys
import unittest

tests = Path(__file__).resolve().parent
scripts = tests.parent / 'scripts'
sys.path[:0] = [os.environ['CATRE_CHECKOUT'], str(scripts)]

import b33_datums_reader as reader
from independent_relations import read, verify_edit
from independent_relations_writer import _attach
from independent_spline_edits import _sheet_structure, _support, checked_changes
from independent_spline_relations import attach, attach_many
from independent_spline_revision import checked_links, checked_set_links
from independent_spline_stream import _build, _reference_nets, _spline, build, build_many

cli = runpy.run_path(str(scripts / 'experimental-catpart.py'))
fixtures = runpy.run_path(str(tests / 'independent-spline-revision.py'))


def publication(lift=.6, travel=9, *, many=False):
    if many:
        record, patches = fixtures['with_fixed_sheet'](lift, travel)
        links = checked_set_links(record, patches)
        patches, links = cli['_ordered_set'](patches, links, record['design_record'], None)
    else:
        record, patch = fixtures['publication'](lift, travel)
        patches, links = [patch], checked_links(record, patch)
    design = record['design_record']
    aliases, _ = cli['_spline_sources'](design, links, many=many)
    return design, patches, links, aliases


def reference(many=False):
    design, patches, links, aliases = publication(many=many)
    if many:
        data, _ = build_many('base.CATPart', patches, reference_skeleton=True, surface_names=aliases)
    else:
        points, weights, basis = patches[0]
        data, _ = build('base.CATPart', points, weights=weights, basis=basis, reference_skeleton=True, surface_names=aliases)
    data, report = cli['_attach_spline_links'](data, *links[:2], attach_many if many else attach, surface_names=aliases)
    return data, design, report


def saved(report, lift=.8, travel=9, *, many=False, alter=None):
    # Emulate a save with new datum geometry but the original explicit supports.
    # Use the original target serials just as the linked document does.
    _, patches, _, aliases = publication(many=many)
    _, moved, links, _ = publication(lift, travel, many=many)
    values = cli['_parameter_names'](links[0])
    lengths = {values[k]: v for k, v in links[0].items()}
    bindings = {b['target']: {k: b[k] for k in ('name', 'scale', 'terms', 'offset_mm') if k in b}
                for b in deepcopy(report['bindings'])}
    if alter:
        alter(patches, moved, bindings, aliases)
    skeleton, _ = _reference_nets(moved, surface_names=aliases)
    base, _ = _build('saved.CATPart', [_spline(*p) for p in patches], skeleton, surface_names=aliases)
    return _attach(base, lengths, bindings, read(base), sheet=reader.read(base))[0]


class SplineEdits(unittest.TestCase):
    def test_added_body_geometry_and_history_cannot_be_discarded(self):
        data, _, _ = reference()
        doc = reader.read(data)
        _sheet_structure(doc)
        body = next(row for row in doc.spec.rows.values() if row.kind == 'HybridBody')
        doc.spec.rows[-1] = body
        with self.assertRaisesRegex(ValueError, 'empty main body'):
            _sheet_structure(doc)
        del doc.spec.rows[-1]
        geometry = doc.geometry.records
        geometry[-1] = geometry[next(iter(doc.history.steps.values())).body]
        with self.assertRaisesRegex(ValueError, 'geometry body'):
            _sheet_structure(doc)
        del geometry[-1]
        doc.history.steps.popitem()
        with self.assertRaisesRegex(ValueError, 'feature history'):
            _sheet_structure(doc)

    def test_uniform_weights_describe_the_same_polynomial_support(self):
        points = [[(i*6., j*5., i*j) for j in range(3)] for i in range(4)]
        no_weights = _support(_spline(points, None, None)[1])
        weighted = _support(_spline(points, [[2.]*3 for _ in points], None)[1])
        self.assertEqual(no_weights, weighted)

    def test_repeated_weights_in_two_and_longer_rows(self):
        for nv in (2, 3, 5):
            with self.subTest(columns=nv):
                points = [[(i*10., j*6., i*j) for j in range(nv)] for i in range(4)]
                factors = (1., .625, .875, 1.)
                payload = _spline(points, [[w]*nv for w in factors], None)[1]
                poles = b''.join(struct.pack('<3d', *p) for row in points for p in row)
                prefix, _, rest = payload.partition(poles)
                prefix += poles
                tail = rest[-struct.calcsize('<4B8d3B8dHHBB'):]

                def encoded(values, omitted):
                    rows = [struct.pack(f'<BH{nv-1}d', 1, 1, *([w]*(nv-1))) if omitted
                            else struct.pack(f'<B{nv}d', 0, *([w]*nv)) for w in values]
                    return prefix + b''.join(rows) + tail

                original = _support(payload)
                self.assertEqual(original, _support(encoded(factors, False)))
                self.assertEqual(original, _support(encoded(factors, True)))
                self.assertEqual(original, _support(encoded([2*w for w in factors], True)))
                changed = (1., math.nextafter(factors[1], 1.), *factors[2:])
                self.assertNotEqual(original, _support(encoded(changed, True)))
                for value in (0., -1., math.inf, math.nan):
                    with self.assertRaises(ValueError):
                        _support(encoded([value, *factors[1:]], True))
                compact = encoded(factors, True)
                self.assertNotEqual(original, _support(compact[:-1] + b'\x00'))
                self.assertNotEqual(original, _support(compact + b'\x00'))
                if nv > 2:
                    mixed = bytearray(compact)
                    struct.pack_into('<d', mixed, len(prefix)+3, .875)
                    with self.assertRaisesRegex(ValueError, 'ambiguous weight omission'):
                        _support(mixed)

    def test_axis_order_and_knot_values_are_significant(self):
        points = [[(i*6., j*5., i*j) for j in range(3)] for i in range(4)]
        basis = dict(u_degree=2, u_knots=[0, 1, 3], u_mults=[3, 1, 3],
                     v_degree=2, v_knots=[0, 1], v_mults=[3, 3])
        original = _support(_spline(points, None, basis)[1])
        self.assertNotEqual(original, _support(_spline(points[::-1], None, basis)[1]))
        self.assertNotEqual(original, _support(_spline(points, None, dict(basis, u_knots=[0, 2, 3]))[1]))

    def test_changed_values_only_in_declared_units(self):
        original, design, report = reference()
        edited = saved(report, lift=-.75)
        self.assertEqual(checked_changes(original, edited, design, report), {'LENGTH': -.75})
        with self.assertRaisesRegex(ValueError, 'No changed'):
            checked_changes(original, saved(report, .6), design, report)

    def test_several_edits_and_a_fixed_sheet(self):
        original, design, report = reference(many=True)
        edited = saved(report, .95, -3.25, many=True)
        self.assertEqual(checked_changes(original, edited, design, report), {'LENGTH': .95, 'travel': -3.25})

    def test_same_parameters_and_formulas_with_a_different_original_sheet(self):
        original, design, report = reference(many=True)

        def change_weight(patches, moved, bindings, aliases):
            patches[0][1][1][1] *= 1.05

        def change_fixed_sheet(patches, moved, bindings, aliases):
            patches[1][0][0][0][2] += 1

        for change in (change_weight, change_fixed_sheet):
            with self.subTest(change=change.__name__):
                edited = saved(report, many=True, alter=change)
                self.assertTrue(verify_edit(original, edited, {'CS_LENGTH': 8}))
                with self.assertRaisesRegex(ValueError, 'supports differ'):
                    checked_changes(original, edited, design, report)

    def test_disallow_changes_to_fixed_coordinates_names_and_equations(self):
        original, design, report = reference()

        def move_free_coordinate(patches, moved, bindings, aliases):
            x, y, z = moved[0][0][1][0]
            moved[0][0][1][0] = (x, y+1, z)

        def rename(patches, moved, bindings, aliases):
            aliases[0] += ' other'

        def rebind(patches, moved, bindings, aliases):
            # At this edit 8 mm and 9 mm - 1 mm agree numerically.
            rule = next(b for b in bindings.values() if b.get('name') == 'CS_LENGTH' and b['scale'] == 1)
            rule.update(name='CS_travel', offset_mm=-1)

        for change, error in ((move_free_coordinate, 'unrelated dimension'), (rename, 'references changed'),
                              (rebind, 'dependency graph')):
            with self.subTest(change=change.__name__):
                edited = saved(report, alter=change)
                with self.assertRaisesRegex(ValueError, error):
                    checked_changes(original, edited, design, report)

    def test_stale_publication_and_wrong_native_mapping(self):
        original, design, report = reference()
        edited = saved(report)
        stale, *_ = publication(.65)
        with self.assertRaisesRegex(ValueError, 'Stale original'):
            checked_changes(original, edited, stale, report)
        swapped = dict(report, source_parameters={'LENGTH': 'CS_travel', 'travel': 'CS_LENGTH'})
        with self.assertRaisesRegex(ValueError, 'parameter names'):
            checked_changes(original, edited, design, swapped)
        with self.assertRaises(ValueError):
            checked_changes(original, edited[:-1], design, report)


if __name__ == '__main__':
    unittest.main()
