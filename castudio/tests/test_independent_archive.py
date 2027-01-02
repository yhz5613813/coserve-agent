"""Publication boundary of the offline CATPart CLI. No CAD runtime required."""
import gzip
import hashlib
import json
from pathlib import Path
import runpy
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


cli = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts/experimental-catpart.py'))
read = cli['_read_manifest']


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.step = self.root / 'part.step'
        self.path = self.root / 'studio-build-manifest.json'
        self.sidecar = self.root / 'studio-design.json.gz'
        self.summary = dict(source_sha256='a' * 64, design_status='captured')
        self.record = dict(self.summary, design_record={'label': '长' * 710000})
        self.raw = json.dumps(self.record, ensure_ascii=False, separators=(',', ':')).encode()
        self.stored = gzip.compress(self.raw)

    def publish(self, stored, size, **changes):
        self.sidecar.write_bytes(stored)
        descriptor = dict(version=1, encoding='gzip', sha256=hashlib.sha256(stored).hexdigest(),
                          bytes=size, stored_bytes=len(stored))
        descriptor.update(changes)
        index = dict(self.summary, design_archive=descriptor)
        self.path.write_text(json.dumps(index))
        return index

    def test_retained_fields_only_for_trimmed_capture(self):
        self.publish(self.stored, len(self.raw), retained=[])
        with self.assertRaises(ValueError):
            read(self.path)
        self.summary['trim'] = 'stock'
        for capture, expected in [(None, []), ({'version': 1, 'parameters': []}, ['version']),
                                  ({'version': 1, 'parameters': ['Width']}, ['parameters', 'version'])]:
            record = dict(self.summary, design_capture=capture)
            raw = json.dumps(record).encode()
            stored = gzip.compress(raw)
            self.publish(stored, len(raw), retained=expected)
            self.assertEqual(read(self.path), record)
            for invalid in (expected + ['parameters'], expected[:-1] if expected else None, 'version'):
                self.publish(stored, len(raw), retained=invalid)
                with self.assertRaises(ValueError):
                    read(self.path)

    def test_both_revision_inputs_reach_geometry_checks(self):
        self.publish(self.stored, len(self.raw))
        target = self.root / 'parametric/exports/run/part.step'
        target.parent.mkdir(parents=True)
        self.sidecar = target.with_name('studio-design.json.gz')
        self.path = target.with_name('part.build.json')
        self.summary.update(source_sha256='b' * 64, notebook_sha256='c' * 64)
        revised = dict(self.record, **self.summary)
        raw = json.dumps(revised, ensure_ascii=False, separators=(',', ':')).encode()
        index = self.publish(gzip.compress(raw), len(raw))
        checked = []

        def checked_build(record, step, *, brep):
            checked.append((record, step, brep))
            if len(checked) == 2:
                raise ValueError('Reached target geometry check')
            return [], None, {}

        with patch.dict(sys.modules, independent_model=SimpleNamespace(checked_build=checked_build)):
            with self.assertRaisesRegex(ValueError, 'Reached target geometry check'):
                cli['export'](target.parent, self.step, self.root / 'studio-build-manifest.json', self.root / 'out.CATPart',
                              brep=True, changes={'Width': 3}, target_step=target, target_manifest=self.path)
        self.assertEqual(checked, [(self.record, self.step, True), (revised, target, True)])
        for key in ('source_sha256', 'notebook_sha256'):
            self.path.write_text(json.dumps({**index, key: 'd' * 64}))
            with self.assertRaises(ValueError):
                read(self.path)
        del index['notebook_sha256']
        self.path.write_text(json.dumps(index))
        with self.assertRaises(ValueError):
            read(self.path)

    def test_expanded_and_legacy(self):
        self.path.write_bytes(self.raw)
        self.assertEqual(read(self.path), self.record)
        self.path.write_text('{"native_tree":{}}')
        self.assertEqual(read(self.path), {'native_tree': {}})

    def test_refuse_damaged_or_redirected_archive(self):
        duplicate = self.raw[:-1] + b',"design_record":{}}'
        invalid = self.raw[:-1] + b',"value":NaN}'
        for stored, size, changes in [
                (self.stored, len(self.raw), {'sha256': '0' * 64}),
                (self.stored, len(self.raw), {'stored_bytes': len(self.stored) + 1}),
                (self.stored, len(self.raw), {'path': '../other.gz'}),
                (self.stored, 64 * 1024 * 1024 + 1, {}),
                (self.stored, len(self.raw) - 1, {}),
                (self.stored + gzip.compress(b''), len(self.raw), {}),
                (self.stored[:-1], len(self.raw), {}),
                (gzip.compress(invalid), len(invalid), {}),
                (gzip.compress(duplicate), len(duplicate), {})]:
            with self.subTest(size=size, changes=changes):
                self.publish(stored, size, **changes)
                with self.assertRaises(ValueError):
                    read(self.path)
        index = self.publish(self.stored, len(self.raw))
        self.path.write_text(json.dumps(index)[:-1] + ',"design_archive":null}')
        with self.assertRaises(ValueError):
            read(self.path)
        self.path.write_text(json.dumps(index))
        self.sidecar.symlink_to(self.sidecar.rename(self.root / 'other.gz'))
        with self.assertRaises(ValueError):
            read(self.path)


if __name__ == '__main__':
    unittest.main()
