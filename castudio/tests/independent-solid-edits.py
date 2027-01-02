"""Offline linked-solid edit recovery. Set CATRE_CHECKOUT to the isolated writer."""
from copy import deepcopy
import os
from pathlib import Path
import sys
import unittest

sys.path[:0] = [os.environ['CATRE_CHECKOUT'], str(Path(__file__).resolve().parents[1] / 'scripts')]

from catre.check_document import read_regions
from catre.lineage import confirmed

import b33_datums_part as part
import b33_datums_reader as reader
from b33_datums_design import skeleton
from independent_design import compile_design
from independent_relations import _links, read, verify_edit
from independent_relations_writer import attach_design
from independent_revision import checked_revision
from independent_solid_edits import _constraint_flag, _constraint_kind, _structure, checked_changes
from independent_writer import generate
from test_independent_design import centered, node, record, reverse_cut, shared


def linked(design, *, references=False):
    """Generate both states separately. These fixtures do not simulate native serialization."""
    features, metadata = compile_design(design)
    data, _ = generate(features, provenance=metadata)
    if references:
        data, _ = part.attach(data, skeleton(features, metadata))
    return attach_design(data, features, metadata)


class SolidEdits(unittest.TestCase):
    def test_expanded_catalog_preserves_constraint_kind_and_dictionary_binding(self):
        # V5 rewrites a local sketch reference to a catalog ID and can
        # reorder the string dictionary. The mode and constraint must survive.
        desc = bytes.fromhex('e53b000000110309dc64110000011e35dc47a100000001140000001200021009dc64110000011e35dc47a900000035000c00000000000000000000041a019960')
        self.assertEqual(_constraint_kind(desc), 50)
        self.assertEqual(_constraint_kind(desc[:46] + b'\x34' + desc[47:]), 49)
        with self.assertRaises(ValueError):
            _constraint_kind(desc[:46] + b'\x03' + desc[47:])
        spec = reader.read(self.original).spec
        row = next(r for r in spec.rows.values() if r.kind == 'ConstraintDYS')
        flag = spec.fields(row)['mode_integer'][2]
        self.assertEqual(_constraint_flag(spec, flag)[0], 'mode')
        self.assertNotEqual(_constraint_flag(spec, flag), _constraint_flag(spec, flag[:-1] + b'\x82'))

    @classmethod
    def setUpClass(cls):
        cls.source, cls.target = reverse_cut(), reverse_cut(1.2, 5, 3)
        cls.original, cls.links = linked(cls.source, references=True)
        cls.edited, _ = linked(cls.target, references=True)

    def test_combined_upper_entry_and_skeleton_in_declared_units(self):
        before = deepcopy((self.source, self.links))
        changes = checked_changes(self.original, self.edited, self.source, self.links)
        self.assertEqual(changes, {'Stock': 1.2, 'Allowance': 5, 'Feed': 3})
        revision = checked_revision(self.source, self.target, changes, link_report=self.links)
        self.assertTrue(revision['sketch_offsets_checked'])
        self.assertEqual(revision['affected_features'], [0, 1])
        self.assertEqual(before, (self.source, self.links))

    def test_matching_aliases_do_not_validate_coordinates_or_edges(self):
        from independent_solid_edits import _features, replay_skeleton
        features, meta = compile_design(self.target)
        doc = reader.read(self.edited)
        items = doc.sets[0]['items']
        point = next(i for i in items if i['type'] == 'point')
        original = point['at']
        point['at'] = [original[0] + 1, *original[1:]]
        selected = replay_skeleton(features, meta, doc.sets)
        with self.assertRaisesRegex(ValueError, 'skeleton point'):
            _features(doc, (), features, selected)
        point['at'] = original
        first, last = [i for i in items if i['type'] == 'plane']
        last['normal'] = first['normal']
        with self.assertRaisesRegex(ValueError, 'normal'):
            _features(doc, (), features, selected)

    def test_shared_tool_without_skeleton_only_returns_changed_linked_roots(self):
        source, target = shared(19, 7), shared(22, 8.5)
        original, links = linked(source)
        edited, _ = linked(target)
        self.assertIn('Overrun', links['unavailable'])
        changes = checked_changes(original, edited, source, links)
        self.assertEqual(changes, {'Pitch': 22, 'Diameter': 8.5})
        checked_revision(source, target, changes, link_report=links)

    def test_rectangular_boss_and_pocket(self):
        for op in ('union', 'cut'):
            tool = node('tool', 'box', dict(width=30, depth=18, height=4))
            tool.update(parameter_refs={'height': ['H']}, direct_parameters={'height': 'H'})
            move = node('place', 'translate', dict(x=-15, y=-9, z=9 if op == 'union' else 0), 'tool')
            source = record(*centered(), tool, move, node('result', op, {}, 'stock', 'place'))
            source['parameters'] = [dict(name='H', value=4)]
            target = deepcopy(source)
            target['parameters'][0]['value'] = target['nodes'][2]['params']['height'] = 5
            original, links = linked(source)
            edited, _ = linked(target)
            with self.subTest(operation=op):
                self.assertEqual(checked_changes(original, edited, source, links), {'H': 5})

    def test_no_edit_stale_source_and_wrong_formula_report(self):
        with self.assertRaisesRegex(ValueError, 'No changed'):
            checked_changes(self.original, self.original, self.source, self.links)
        with self.assertRaisesRegex(ValueError, 'Stale original'):
            checked_changes(self.original, self.edited, self.target, self.links)
        wrong = deepcopy(self.links)
        wrong['bindings'][0]['offset_mm'] += 1
        with self.assertRaisesRegex(ValueError, 'binding'):
            checked_changes(self.original, self.edited, self.source, wrong)
        other = deepcopy(self.source)
        other['nodes'][1]['params']['width'] += 2
        with self.assertRaisesRegex(ValueError, 'corners'):
            checked_changes(self.original, self.edited, other, self.links)

    def test_changed_equation_with_identical_current_values(self):
        different = deepcopy(self.target)
        rule = different['nodes'][0]['parameter_combinations']['height']
        rule['terms'][1]['scale'] += 1
        rule['offset_mm'] -= 3
        edited, _ = linked(different, references=True)
        self.assertEqual(read(edited)['lengths'], read(self.edited)['lengths'])
        with self.assertRaisesRegex(ValueError, 'dependency graph'):
            checked_changes(self.original, edited, self.source, self.links)

    def test_unrelated_edit_of_a_fixed_length(self):
        changed = deepcopy(self.target)
        changed['nodes'][0]['params']['radius'] += 1
        edited, _ = linked(changed, references=True)
        with self.assertRaisesRegex(ValueError, 'unrelated dimension'):
            checked_changes(self.original, edited, self.source, self.links)

    def test_replaced_sketch_constraint_with_unchanged_length_graph(self):
        spec = reader.read(self.edited).spec
        constraints = [r for r in spec.rows.values() if r.kind == 'ConstraintDYS']
        row = constraints[0]
        kind = _links(spec, row)['ftype']
        other = next(t for r in constraints if (t := _links(spec, r)['ftype']) != kind and len(t) == len(kind))
        packet = row.raw[1]
        self.assertEqual(self.edited.count(packet), 1)
        changed = self.edited.replace(packet, packet.replace(kind, other))
        self.assertEqual(read(changed), read(self.edited))
        with self.assertRaisesRegex(ValueError, 'features or history'):
            checked_changes(self.original, changed, self.source, self.links)

    def test_stale_solid_geometry_despite_valid_graph_and_sketch(self):
        source = shared(19, 7)
        original, links = linked(source)
        edited, _ = linked(shared(19, 8.5))
        index = part.locate(read_regions(edited), reader.streams(edited))
        stale = part.rebuild(edited, {index['geometry']: reader.streams(original)['geometry']})
        verify_edit(original, stale, {'Diameter': 8.5})
        with self.assertRaisesRegex(ValueError, 'cylinder'):
            checked_changes(original, stale, source, links)

    def test_extra_geometry_history_and_feature_edits(self):
        streams = reader.streams(self.original)
        chain = confirmed(streams['spec'], streams['history'])
        doc = reader.read(self.original)
        structure = _structure(doc, chain)
        body = doc.history.by_feature[chain[-1].result].body
        doc.geometry.records[-1] = doc.geometry.records[body]
        with self.assertRaisesRegex(ValueError, 'geometry body'):
            _structure(doc, chain)
        del doc.geometry.records[-1]
        doc.history.last = doc.history.by_feature[chain[0].result].key
        with self.assertRaisesRegex(ValueError, 'final solid'):
            _structure(doc, chain)
        doc.history.last = doc.history.by_feature[chain[-1].result].key
        doc.spec.rows[-1] = doc.spec.target(chain[0].operation)
        self.assertNotEqual(_structure(doc, chain), structure)


if __name__ == '__main__':
    unittest.main()
