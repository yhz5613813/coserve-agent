"""Offline solid CLI round trip with CATRE_CHECKOUT. Only OCCT material comparison is stubbed."""
from contextlib import redirect_stderr, redirect_stdout
from hashlib import sha256
from io import StringIO
import json
import math
import os
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

cli = Path(__file__).resolve().parents[1] / 'scripts' / 'experimental-catpart.py'
checkout = os.environ['CATRE_CHECKOUT']
sys.path[:0] = [str(cli.parent), checkout]

# Load the mesh writer's native SciPy and NumPy modules before patch.dict restores sys.modules.
import scipy.spatial
from independent_relations import read
from test_independent_design import reverse_cut, shared


def publication(root, name, design):
    step, manifest = root / (name + '.step'), root / (name + '.json')
    step.write_bytes(name.encode())
    manifest.write_text(json.dumps(dict(source_sha256=sha256(step.read_bytes()).hexdigest(), design_record=design)),
                        encoding='utf-8')
    return step, manifest


class SolidCommand(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name)
        cls.source = publication(cls.root, 'before', reverse_cut())
        cls.target = publication(cls.root, 'after', reverse_cut(1.2, 5, 3))
        cls.original, cls.edited = cls.root / 'original.CATPart', cls.root / 'edited.CATPart'
        cls.options = ['--link-parameters', '--reference-skeleton', '--pocket-origin', '-30', '-20']
        cls.targets = ['--target-step', cls.target[0], '--target-manifest', cls.target[1]]
        cls.edit = ['--edited-catpart', cls.edited]
        # Two independent offline publications stand in for the original and saved document.
        cls.invoke(*cls.options, *cls.source, cls.original)
        cls.invoke(*cls.options, *cls.target, cls.edited)

    @staticmethod
    def invoke(*args, error=None, workbench=False):
        argv = [str(cli), '--catre', checkout, *map(str, args)]
        out, err = StringIO(), StringIO()
        verify = Mock(return_value={})
        with patch.object(sys, 'argv', argv), patch.object(sys, 'path', sys.path.copy()), \
                patch.dict(sys.modules, independent_brep=SimpleNamespace(verify_material=verify)), \
                redirect_stdout(out), redirect_stderr(err):
            try:
                runpy.run_path(str(cli))['main'](workbench=workbench)
            except SystemExit as exc:
                if exc.code != 2 or not error or error not in err.getvalue():
                    raise AssertionError(err.getvalue()) from exc
                return
        if error:
            raise AssertionError(f'Expected rejection: {error}')
        return json.loads(out.getvalue()), [call.args[0] for call in verify.call_args_list]

    def test_placed_skeleton_replays_only_a_complete_namespace(self):
        from b33_datums_reader import read as read_datums

        def placed(pitch, labelled=()):
            design = shared(pitch, 6)
            raw, stock, tool, left, _, right, _ = design['nodes']
            tool['label'] = '偏心\\轴座 `A`' + '孔' * 180
            for node in (raw, stock, left, right):
                if node['id'] not in labelled:
                    node.update(id_source='auto')
                    del node['label']
            return design

        source = publication(self.root, 'placed', placed(18))
        options = ['--link-parameters', '--reference-skeleton']
        # Explicit placement labels reproduce the former ID aliases independently of the reader.
        for mode, labelled in [('current', ()), ('previous', ('stock', 'left', 'right')), ('mixed', ('left',))]:
            target = publication(self.root, 'placed-' + mode, placed(21, labelled))
            saved = self.root / ('placed-' + mode + '.CATPart')
            self.invoke(*options, *target, saved)
            axes = [i['name'] for i in read_datums(saved.read_bytes()).sets[0]['items'] if i['type'] == 'line']
            args = (*options, '--read-edits', '--edited-catpart', saved, *source)
            if mode == 'mixed':
                self.invoke(*args, error='Skeleton names differ')
                continue
            if mode == 'previous':
                self.assertEqual(axes, ['stock axis', 'left axis', 'right axis'])
            else:
                self.assertEqual(axes[0], 'Pad axis')
                self.assertNotEqual(axes[1], axes[2])
                self.assertTrue(all(name.startswith('偏心_轴座') for name in axes[1:]))
            changes, _ = self.invoke(*args)
            self.assertEqual(changes, {'Pitch': 21})

    def test_read_edits_requires_one_complete_root_mapping(self):
        workbench = self.root / 'workbench.CATPart'
        report, _ = self.invoke(*self.options, *self.target, workbench, workbench=True)
        names = {'Stock': 'Shared - plate - Stock thickness', 'Feed': 'Blind bore - depth driver',
                 'Allowance': 'Shared - plate - thickness driver'}
        self.assertEqual(report['parameter_links']['source_parameters'], names)
        self.assertEqual(read(workbench.read_bytes())['parameters'].keys(), set(names.values()))
        for saved in (self.edited, workbench):
            with self.subTest(saved=saved):
                changes, _ = self.invoke(*self.options, '--read-edits', '--edited-catpart', saved, *self.source)
                self.assertEqual(changes, {'Stock': 1.2, 'Allowance': 5, 'Feed': 3})

        # Older publications either kept an existing prefix or prefixed every source.
        def renamed(design, replacement):
            return json.loads(json.dumps(design).replace('"Feed"', json.dumps(replacement)))

        old = reverse_cut(1.2, 5, 3)
        for key in names:
            old = json.loads(json.dumps(old).replace(json.dumps(key), json.dumps('CS_' + key)))
        already = publication(self.root, 'prefixed', renamed(reverse_cut(), 'CS_Feed'))
        for native in ('CS_Feed', 'CS_CS_Feed', 'CS_CS_CS_Feed'):
            with self.subTest(native=native):
                legacy = json.loads(json.dumps(old).replace('"CS_Feed"', json.dumps(native)))
                old_file = self.root / (native + '.CATPart')
                self.invoke(*self.options, *publication(self.root, native, legacy), old_file)
                self.assertEqual(set(read(old_file.read_bytes())['parameters']), {'CS_Stock', 'CS_Allowance', native})
                args = (*self.options, '--read-edits', '--edited-catpart', old_file, *already)
                if native == 'CS_CS_CS_Feed':
                    self.invoke(*args, error='Solid parameter names differ')
                else:
                    changes, _ = self.invoke(*args)
                    self.assertEqual(changes, {'Stock': 1.2, 'Allowance': 5, 'CS_Feed': 3})

        # Generate valid graphs with identical dimensions but unrelated or mixed roots.
        for label, replacement in [('unknown', 'Other'), ('mixed', 'CS_Feed')]:
            with self.subTest(label=label):
                design = renamed(reverse_cut(1.2, 5, 3), replacement)
                other = publication(self.root, label, design)
                saved = self.root / (label + '.CATPart')
                self.invoke(*self.options, *other, saved)
                self.invoke(*self.options, '--read-edits', '--edited-catpart', saved, *self.source,
                            error='Solid parameter names differ')

    def test_prefix_chain_round_trips_combined_inputs(self):
        def renamed(design, keys):
            data = json.dumps(design)
            for old, new in zip(('Stock', 'Allowance', 'Feed'), keys, strict=True):
                data = data.replace(json.dumps(old), json.dumps(new))
            return json.loads(data)

        keys = ('W', 'CS_W', 'CS_CS_W')
        source = publication(self.root, 'chain-source', renamed(reverse_cut(), keys))
        changed = reverse_cut(1.2, 5, 3)
        for label, names in [('visible', keys), ('previous', ['CS_' + k for k in keys]),
                             ('forged', ['CS_W', 'CS_CS_W', 'CS_#abcdef'])]:
            target = publication(self.root, label, renamed(changed, names))
            saved = self.root / (label + '.CATPart')
            report, _ = self.invoke(*self.options, *target, saved, workbench=label == 'visible')
            if label == 'visible':
                aliases = report['parameter_links']['source_parameters']
                self.assertEqual(set(aliases), set(keys))
                self.assertEqual(set(aliases.values()), read(saved.read_bytes())['parameters'].keys())
            args = (*self.options, '--read-edits', '--edited-catpart', saved, *source)
            if label == 'forged':
                self.invoke(*args, error='Solid parameter names differ')
            else:
                changes, _ = self.invoke(*args)
                self.assertEqual(changes, {'W': 1.2, 'CS_W': 5, 'CS_CS_W': 3})

    def test_rebuild_from_linked_lengths(self):
        original, edited = self.original.read_bytes(), self.edited.read_bytes()
        output = self.root / 'revision.CATPart'
        report, verified = self.invoke(*self.options, *self.edit, *self.targets, *self.source, output)
        self.assertEqual(verified, [b'before', b'after'])
        revision = report['revision']
        self.assertEqual(revision['edit_source'], 'catia-solid-dimensions')
        self.assertEqual(revision['original_catpart_source'], 'regenerated')
        self.assertNotIn('original_catpart_sha256', revision)
        self.assertEqual(revision['edit_scope'], 'named-dimensions-only')
        self.assertFalse(revision['unrelated_manual_edits_preserved'])
        self.assertEqual(revision['edited_catpart_sha256'], sha256(edited).hexdigest())
        self.assertEqual(revision['previous_sha256'], sha256(b'before').hexdigest())
        self.assertEqual(report['source_sha256'], sha256(b'after').hexdigest())
        self.assertTrue(revision['sketch_offsets_checked'])
        self.assertEqual({k: v['after'] for k, v in revision['changes'].items()}, {'Stock': 1.2, 'Allowance': 5, 'Feed': 3})
        self.assertEqual(revision['changes']['Stock']['unit'], 'cm')
        graph = read(output.read_bytes())
        self.assertEqual(graph['lengths'][graph['parameters']['Stock']]['value_mm'], 12)
        self.assertEqual((self.original.read_bytes(), self.edited.read_bytes()), (original, edited))

    def test_declared_units_survive_mm_round_trip(self):
        target = publication(self.root, 'cm', reverse_cut(0.801))
        edited = self.root / 'cm.CATPart'
        self.invoke(*self.options, *target, edited)
        flags = ['--target-step', target[0], '--target-manifest', target[1]]
        report, _ = self.invoke(*self.options, '--edited-catpart', edited, *flags, *self.source, self.root / 'cm-rebuilt.CATPart')
        self.assertEqual(report['revision']['changes']['Stock']['after'], 0.801)
        self.invoke(*self.options, '--set', f'Stock={8.01 / 10}', *flags, *self.source, self.root / 'named.CATPart',
                    error='differs from the requested parameter edit')

    def test_mm_rounding_limit_at_small_scale(self):
        feed = 1e-5
        saved = publication(self.root, 'small', reverse_cut(feed=feed))
        edited = self.root / 'small.CATPart'
        self.invoke(*self.options, *saved, edited)
        for ulps in (4, 5):
            value = feed + ulps * math.ulp(feed)
            target = publication(self.root, f'ulp{ulps}', reverse_cut(feed=value))
            output = self.root / f'ulp{ulps}.CATPart'
            result = self.invoke(*self.options, '--edited-catpart', edited, '--target-step', target[0],
                                 '--target-manifest', target[1], *self.source, output,
                                 error='differs from the requested parameter edit' if ulps == 5 else None)
            if ulps == 4:
                self.assertEqual(result[0]['revision']['changes']['Feed']['after'], value)
            else:
                self.assertFalse(output.exists())

    def test_rounding_cannot_discard_an_edit_or_change_units(self):
        saved = publication(self.root, 'tiny-edit', reverse_cut(1.2, 5, math.nextafter(2, 3)))
        edited = self.root / 'tiny-edit.CATPart'
        self.invoke(*self.options, *saved, edited)
        different_unit = reverse_cut(1.2, 5, math.nextafter(2, 3))
        different_unit['parameters'][0].update(value=12, unit='mm', unit_scale=1)
        for name, design in [('unchanged-feed', reverse_cut(1.2, 5)), ('changed-unit', different_unit)]:
            target = publication(self.root, name, design)
            self.invoke(*self.options, '--edited-catpart', edited, '--target-step', target[0],
                        '--target-manifest', target[1], *self.source, self.root / f'{name}.CATPart',
                        error='differs from the requested parameter edit')

    def test_require_checked_target_and_consistent_edits(self):
        output = self.root / 'rejected.CATPart'
        for flags in (self.options[1:] + self.targets, self.options + self.targets[:2], self.options + self.targets[2:],
                      *(self.options + self.targets + [flag] for flag in ('--analytic-only', '--analytic-sheet', '--regenerate-spline'))):
            with self.subTest(flags=flags):
                self.invoke(*flags, *self.edit, *self.source, output, error='Solid --edited-catpart requires')
        for flag, value in (('--set', 'Stock=1.2'), ('--changes', 'changes.json')):
            self.invoke(*self.options, *self.edit, flag, value, *self.targets, *self.source, output, error='not allowed')
        self.invoke(*self.options, *self.edit, '--target-step', self.source[0], '--target-manifest', self.target[1],
                    *self.source, output, error='STEP does not match')
        wrong = publication(self.root, 'other', reverse_cut(1.3, 5, 3))
        self.invoke(*self.options, *self.edit, '--target-step', wrong[0], '--target-manifest', wrong[1],
                    *self.source, output, error='differs from the requested parameter edit')
        self.invoke(*self.options, '--edited-catpart', self.original, *self.targets, *self.source, output, error='No changed')
        self.assertFalse(output.exists())


if __name__ == '__main__':
    unittest.main()
