"""Offline CLI checks with CATRE_CHECKOUT. Replace only the OCCT boundaries."""
import json
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

tests = Path(__file__).resolve().parent
solid = runpy.run_path(str(tests / 'independent-solid-edits-cli.py'))
spline = runpy.run_path(str(tests / 'independent-spline-edits.py'))
invoke = solid['SolidCommand'].invoke
publication = solid['publication']
from test_independent_design import reverse_cut, shared


class ReadEdits(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.edited = self.root / 'saved copy.CATPart'
        self.flags = ['--read-edits', '--link-parameters', '--edited-catpart', self.edited]

    def read(self, *args, error=None):
        before = {p: p.read_bytes() for p in self.root.iterdir()}
        with patch('catre.mounting_io.publish', side_effect=AssertionError('Unexpected CATPart publication')):
            result = invoke(*self.flags, *args, error=error)
        self.assertEqual({p: p.read_bytes() for p in self.root.iterdir()}, before)
        return result

    def test_solid_json_can_drive_an_independent_revision(self):
        source = publication(self.root, 'source', reverse_cut())
        target = publication(self.root, 'target', reverse_cut(1.25, 4, 3))
        settings = ['--reference-skeleton', '--pocket-origin', '-30', '-20']
        invoke('--link-parameters', *settings, *target, self.edited)
        changes, verified = self.read(*settings, *source)
        self.assertEqual(verified, [b'source'])
        self.assertEqual(changes, {'Stock': 1.25, 'Feed': 3})
        path = self.root / 'changes.json'
        path.write_text(json.dumps(changes), encoding='utf-8')
        report, _ = invoke('--link-parameters', *settings, '--changes', path, '--target-step', target[0],
                           '--target-manifest', target[1], *source, self.root / 'revised.CATPart')
        self.assertEqual(report['revision']['changes']['Stock']['after'], 1.25)
        self.read(*settings, *target, error='No changed solid parameters')
        self.read(*settings, source[0], target[1], error='STEP does not match')
        self.edited.write_bytes(self.edited.read_bytes()[:-1])
        self.read(*settings, *source, error='not a V5 document')

    def test_partial_solid_keeps_unbound_inputs_out_of_changes(self):
        source = publication(self.root, 'source', shared(19, 7))
        target = publication(self.root, 'target', shared(22, 7))
        report, _ = invoke('--link-parameters', *target, self.edited)
        self.assertIn('Overrun', report['parameter_links']['unavailable'])
        self.assertEqual(self.read(*source)[0], {'Pitch': 22})
        malformed = shared(19, 7)
        malformed['nodes'][2]['parameter_refs']['height'].append('missing')
        bad = publication(self.root, 'bad', malformed)
        self.read(*bad, error='Unknown or duplicate parameter reference')

    def test_linked_sheet_reads_source_names_and_checks_affine_update(self):
        record, net = spline['fixtures']['publication']()
        _, _, links = spline['reference']()
        self.edited.write_bytes(spline['saved'](links, lift=-.75))
        manifest = self.root / 'source.json'
        manifest.write_text(json.dumps(record), encoding='utf-8')
        args = ['--spline-sheet', '--reference-skeleton', self.root / 'source.step', manifest]
        check = Mock(return_value=net)
        with patch.dict(sys.modules, independent_sheet_source=SimpleNamespace(checked_spline=check)):
            self.assertEqual(self.read(*args)[0], {'LENGTH': -.75})
            check.assert_called_once_with(record, args[-2])
            report, _ = invoke('--link-parameters', '--edited-catpart', self.edited, *args, self.root / 'revised.CATPart')
            self.assertEqual(report['revision']['edit_source'], 'catia-reference-dimensions')
            self.assertEqual(report['revision']['changes']['LENGTH']['after'], -.75)
            record['parameter_overrides'] = {'LENGTH': 100}
            manifest.write_text(json.dumps(record), encoding='utf-8')
            self.read(*args, error='Stale parameter override')

    def test_set_checks_fixed_supports_and_seams_in_step_order(self):
        record, patches = spline['fixtures']['with_fixed_sheet']()
        patches.reverse()
        _, _, links = spline['reference'](many=True)
        self.edited.write_bytes(spline['saved'](links, .95, -3.25, many=True))
        manifest = self.root / 'set.json'
        manifest.write_text(json.dumps(record), encoding='utf-8')
        args = ['--spline-set', '--reference-skeleton', self.root / 'set.step', manifest]
        source = SimpleNamespace(checked_spline_set=Mock(return_value=patches))
        with patch.dict(sys.modules, independent_sheet_source=source), patch('independent_spline_seams.check_seams', return_value=0) as seams:
            self.assertEqual(self.read(*args)[0], {'LENGTH': .95, 'travel': -3.25})
            self.assertEqual(seams.call_args.args[:3], (record, args[-2], patches))
            seams.side_effect = ValueError('Split seam')
            self.read(*args, error='Split seam')

            def move_fixed_sheet(original, moved, bindings, aliases):
                original[1][0][0][0][2] += 1

            self.edited.write_bytes(spline['saved'](links, many=True, alter=move_fixed_sheet))
            self.read(*args, error='supports differ')

    def test_no_generation_or_validation_bypass(self):
        source = publication(self.root, 'source', reverse_cut())
        for flags in (['--analytic-only'], ['--analytic-sheet'], ['--regenerate-spline'],
                      ['--target-step', 'x'], ['--target-manifest', 'x']):
            with self.subTest(flags=flags):
                self.read(*flags, *source, error='--read-edits requires')
        for flags in (['--spline-sheet'], ['--spline-set'], ['--spline-set', '--spline-sheet', '--reference-skeleton'],
                      ['--spline-sheet', '--reference-skeleton', '--positioned-pockets']):
            with self.subTest(flags=flags):
                self.read(*flags, *source, error='requires OCCT and excludes other geometry modes')
        for flags in (['--changes', 'missing.json'], ['--set', 'Stock=2']):
            self.read(*flags, *source, error='not allowed')
        self.read(*source, self.root / 'output.CATPart', error='--read-edits requires')
        invoke('--read-edits', '--link-parameters', *source, error='--read-edits requires')
        invoke('--read-edits', '--edited-catpart', self.edited, *source, error='--read-edits requires')
        invoke(*source, error='output CATPart is required')


if __name__ == '__main__':
    unittest.main()
