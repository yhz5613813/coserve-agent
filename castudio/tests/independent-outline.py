"""Run with CATRE_CHECKOUT set to the pinned offline runtime. No CATIA needed."""

import os
from pathlib import Path
from struct import pack
import subprocess
import sys
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path[:0] = [os.environ['CATRE_CHECKOUT'], str(SCRIPTS)]

import independent_outline as outline
from b33_datums_reader import Features
from catre import construct, display_mesh, lineage, spec_stream
from catre.check_document import read_regions
from catre.foundation import compact
from catre.scope import read_graph, allocations

L = [(3.25, 2.0), (53.25, 2.0), (53.25, 12.0), (18.25, 12.0), (18.25, 42.0), (3.25, 42.0)]


def stairs(n):
    k = n // 2 - 1
    return [(3.0, 4.0), (3.0 + k, 4.0)] + [(3.0 + k - i - j, 5.0 + i) for i in range(k) for j in range(2)]


class Outline(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw, cls.info = outline.emit(L, 7.0)
        cls.regions = read_regions(cls.raw)

    def test_isolated_preflight(self):
        code = (
            """import sys
sys.path[:0]=sys.argv[1:]
import independent_outline as o
assert o._validate(%r,7.)==6650.
assert not {'numpy','scipy','OCP','independent_preview'}.intersection(sys.modules)
"""
            % L
        )
        subprocess.run(
            [sys.executable, '-I', '-S', '-B', '-c', code, os.environ['CATRE_CHECKOUT'], str(SCRIPTS)],
            cwd=SCRIPTS,
            check=True,
        )

    def test_history_and_fresh_document(self):
        spec, history = self.regions[16].payload, self.regions[23].payload
        (step,) = lineage.confirmed(spec, history)
        reader = Features(spec)
        self.assertEqual([step.kind, step.prior], ['Pad', None])
        self.assertEqual(
            self.info['expected_history'], [reader.alias(reader.target(k)) for k in (step.sketch, step.operation)]
        )
        self.assertEqual(self.info['algorithm_versions'], reader.versions())
        self.assertEqual(self.info['volume_mm3'], 6650)
        self.assertEqual(self.info['operations'], ['Pad'])
        self.assertEqual(self.info['backend'], 'OutlinePad')
        self.assertEqual(self.info['parameter_linkage'], 'none')
        self.assertTrue(self.info['offline_only'])
        self.assertFalse(self.info['reference_skeleton'] or self.info['catia_verified'])
        other, _ = outline.emit(L, 7.0)
        changed = read_regions(other)
        self.assertNotEqual(changed[2].name, self.regions[2].name)
        self.assertNotEqual(
            Features(changed[16].payload).target(step.operation).ident, reader.target(step.operation).ident
        )
        self.assertEqual(changed[41].payload, self.regions[41].payload)
        self.assertTrue(changed[41].payload.startswith(bytes(4) + b'\xff\xd8'))
        self.assertTrue(changed[41].payload.endswith(b'\xff\xd9'))

    def test_multiple_reflex_corners_and_capacity(self):
        for n in (8, 16, 40):
            with self.subTest(n=n):
                ring = stairs(n)
                ring = ring[3:] + ring[:3]
                raw, info = outline.emit(ring, 3.0)
                k = n // 2 - 1
                self.assertEqual(info['volume_mm3'], 3 * k * (k + 1) / 2)
                mesh, _, _ = outline._model(raw, ring, 3.0)
                _, vertices, edges, uses, faces, _, _ = mesh
                self.assertEqual((len(vertices), len(edges), len(faces)), (2 * n, 3 * n, n + 2))
                self.assertTrue(all(len(set(pair)) == 2 for pair in uses.values()))
                # Integrate z times the signed projected area of the actual display triangles.
                volume = 0
                for strips in faces.values():
                    for strip in strips:
                        for (x, y, z), (a, b, c), (u, v, w) in display_mesh.triangles(strip):
                            volume += ((a - x) * (v - y) - (u - x) * (b - y)) * (z + c + w) / 6
                self.assertEqual(volume, info['volume_mm3'])
        self.assertEqual(outline.MAX_EDGES, 40)
        with self.assertRaisesRegex(ValueError, 'large payload'):
            outline._journal(stairs(42), 3.0).encode()
        with self.assertRaisesRegex(ValueError, 'capacity'):
            outline._validate(stairs(42), 3.0)

    def test_negative_decimal_offsets(self):
        # Midpoint + half-length does not recover both original endpoints.
        for scale in (0.1, 4.0):
            ring = [(x*scale - 290.1, y*scale - 280.3) for x, y in L]
            h = 14.5*scale
            raw, info = outline.emit(ring, h)
            mesh, _, _ = outline._model(raw, ring, h)
            expected = {display_mesh.f32((x, y, z)) for x, y in ring for z in (0, h)}
            self.assertEqual(set(mesh[1].values()), expected)
            self.assertAlmostEqual(info['volume_mm3'], 950*scale**2*h)
            self.assertEqual(len(mesh[4]), len(ring)+2)

    def test_invalid(self):
        for points in (
            L[::-1],
            L + [L[0]],
            L[:-1] + [(3.25, 41.0)],
            L[:-1] + [L[1]],
            [(0, 0), (9, 0), (9, 6), (3, 6), (3, -2), (6, -2), (6, 4), (0, 4)],
            [(0, 0), (4, 0), (4, 5), (2, 5), (2, 0), (0, 0)],
            [(0, 0), (1, 0), (1, 1), (float('nan'), 1)],
            [(5000.0, 0), (5000.000001, 0), (5000.000001, 7), (5000.0, 7)],
        ):
            with self.subTest(points=points), self.assertRaises(ValueError):
                outline._validate(points, 7.0)
        for height in (False, 0, -1, float('inf'), float('nan'), 1e-50):
            with self.subTest(height=height), self.assertRaises(ValueError):
                outline._validate(L, height)

    def test_corrupt_streams(self):
        def corrupt(region, at, old, new, reason):
            start = self.regions[region].offset + at
            self.assertEqual(self.raw[start : start + len(old)], old)
            self.assertEqual(len(old), len(new))
            raw = self.raw[:start] + new + self.raw[start + len(old) :]
            with self.assertRaisesRegex(ValueError, reason):
                outline._verify(raw, L, 7.0)

        data = self.regions[16].payload
        spec = spec_stream.parse(data)
        p = 21 + len(L)
        for i, key, old, new, reason in [
            (21, 'StartPoint', p + 12, p + 13, 'endpoint links'),
            (p + 8, 'ProfileList', 15, 16, 'profile selection'),
        ]:
            row = spec.rows[i - 1]
            at = (
                row.link_end
                - 1
                - len(row.data)
                + len(spec_stream.ref(spec.words, key))
                + (2 if key == 'ProfileList' else 0)
            )
            corrupt(16, at, compact(old), compact(new), reason)
        pos = data.index(construct.CONFIG) + len(construct.CONFIG) - 4
        corrupt(16, pos, data[pos : pos + 4], pack('<I', 555), 'algorithm')
        scopes, cells, _ = read_graph(self.regions[23].payload)
        sketch, pad, solid = list(scopes.values())[-3:]
        wall = cells[pad.nodes[-1]]
        corrupt(23, wall.offset + 16, pack('<I', sketch.nodes[0]), pack('<I', sketch.nodes[1]), 'cell label or parent')
        cgm = self.regions[20].payload
        body = next(a for a in allocations(cgm) if a.tag == solid.body)
        corrupt(20, body.end - 6, pack('<f', 7.1), pack('<f', 9.1), 'body bounds')
        for i, reason in ((36, 'display'), (41, 'thumbnail')):
            payload = self.regions[i].payload
            at = len(payload) // 2
            corrupt(i, at, payload[at : at + 1], bytes([payload[at] ^ 1]), reason)
        with self.assertRaisesRegex(ValueError, 'Pad height'):
            outline._verify(self.raw, L, 9.0)


if __name__ == '__main__':
    unittest.main()
