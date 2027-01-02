"""Run with CATRE_CHECKOUT set. Python -S exercises only the dependency-free preflight."""
from dataclasses import replace
from math import cos, pi, sin
import os
from pathlib import Path
from struct import pack, unpack_from
import sys
import unittest

sys.path[:0] = [str(Path(__file__).resolve().parents[1] / 'scripts'), os.environ['CATRE_CHECKOUT']]

from catre import display_mesh
from catre.check_document import read_regions
from catre.product import Identity
from catre.scope import read_graph
from tools.mixed55 import Experiment
from independent_model import Feature
from independent_relations import read
from independent_shaft import build, prepare, verify
from independent_pockets import _plate_mesh


def chain(start, rows):
    features = []
    for r, h, x, y in rows:
        features.append(Feature('Pad', 'cylinder', (r,), h, x, y, start))
        start += h
    return features


def deep(count):
    return chain(-65, [(110-i*9, 5, i*.25, -i*.125) for i in range(count)])


class Capacity(unittest.TestCase):
    def test_short_dictionary(self):
        prepare(deep(11))
        with self.assertRaisesRegex(ValueError, 'feature dictionary'):
            prepare(deep(12))
        if sys.flags.no_site:
            self.assertFalse({'numpy', 'scipy', 'OCP', 'OCC'}.intersection(sys.modules))

    def test_only_nested_upward_pads(self):
        a, b = chain(0, [(20, 8, 0, 0), (12, 4, 0, 0)])
        for change in (dict(kind='Pocket'), dict(profile='box'), dict(start=7.99), dict(start=8.01),
                       dict(size=(20,)), dict(x=8), dict(x=7.991), dict(height=0), dict(y=float('nan'))):
            with self.subTest(change=change), self.assertRaises(ValueError):
                prepare([a, replace(b, **change)])
        with self.assertRaisesRegex(ValueError, 'shoulder'):
            prepare([a, replace(b, x=6), replace(b, start=12, size=(8,), x=-6)])

    def test_display_collapse(self):
        with self.assertRaisesRegex(ValueError, 'float32'):
            prepare(chain(1e6, [(20, .01, 0, 0), (12, 2, 0, 0)]))
        with self.assertRaisesRegex(ValueError, 'float32'):
            prepare(chain(0, [(20, 4, 3000, 0), (19.99, 2, 3000, 0)]))


@unittest.skipIf(sys.flags.no_site, 'Full CGR generation uses the bundled numerical runtime')
class SteppedPads(unittest.TestCase):
    def check_part(self, features):
        import numpy as np

        raw, info = build(features, Identity(1800000000, 0x5200))
        count = len(features)
        self.assertEqual(info['backend'], 'SteppedPads')
        self.assertEqual(info['operations'], ['Pad']*count)
        self.assertEqual(info['expected_history'], ['Sketch_Circle', 'Pad_Cylinder'] +
                         [name for i in range(1, count) for name in (f'Circle_{i}', f'Boss_{i}')])
        self.assertEqual(info['parameter_linkage'], 'none')
        self.assertTrue(info['offline_only'])
        self.assertFalse(info['reference_skeleton'] or info['catia_verified'] or info['step_geometry_verified'])
        self.assertAlmostEqual(info['volume_mm3'], sum(pi*f.size[0]**2*f.height for f in features))
        self.assertEqual(len(read(raw)['lengths']), 4*count+int(features[0].start != 0))
        self.assertEqual(info['topology'], [dict(vertices=4*i, edges=6*i, loops=4*i, faces=3*i+1, euler=2)
                                            for i in range(1, count+1)])
        regions = read_regions(raw)
        preview, = (r.payload for r in regions.values() if r.name == 'CATPreview')
        self.assertTrue(preview.startswith(bytes(4)+b'\xff\xd8') and preview.endswith(b'\xff\xd9'))
        _, _, steps, sag = prepare(features)
        mesh = _plate_mesh(regions[20].payload, regions[23].payload, steps, round_stock=True, exterior_count=count)
        points = 4*sum(steps.values())
        self.assertEqual(info['round_display'], dict(shell_faces=3*count+1, points=points, index_bytes=2 if points>256 else 1))
        scene = read_regions(regions[36].payload)[12].payload
        self.assertEqual(scene[192:197] if points>256 else scene[192:193],
                         pack('<BI', 255, points) if points>256 else bytes([points]))
        triangles = np.array([tri for strips in mesh[4].values() for strip in strips for tri in display_mesh.triangles(strip)])
        a, b, c = triangles.transpose(1, 0, 2)
        volume = np.einsum('ij,ij->', a, np.cross(b, c))/6
        expected = sum(steps[r]*sin(pi/steps[r])*r*r*f.height for f in features for r in f.size)
        self.assertAlmostEqual(volume, expected, delta=expected*3e-6)
        return raw, info

    def test_shaft_and_offset_boss(self):
        self.check_part(chain(0, [(40, 10, 0, 0), (25, 15, 0, 0), (10, 5, 0, 0)]))
        self.check_part(chain(12.3, [(32.55, 16.325, 23.6, -7.3), (6.2, 14.5, 43.7, -3.55)]))
        self.check_part(chain(-8.125, [(65.25, 9.75, -10, 21), (32.5, 23.125, 9, 12),
                                      (13.625, 8.75, 5, 18), (3.125, 5.5, 4, 15)]))

    def test_thin_shoulders(self):
        for radius, angle in ((19.99, 0), (4, pi/100)):
            distance = 20-radius-.01
            features = chain(0, [(20, 8, 0, 0), (radius, 12, distance*cos(angle), distance*sin(angle))])
            _, info = self.check_part(features)
            self.assertAlmostEqual(info['display_sag_mm'], .01)

    def test_zero_support_and_wide_ranks(self):
        self.check_part(chain(-60, [(500, 60, 0, 0), (370, 44, 20, 0), (220, 30, 0, 15),
                                    (104, 15, 0, 15), (50, 90, 6, -4), (17, 120, 2, 5)]))

    def test_deep_chain_rejects_stale_support_and_result(self):
        features = deep(11)
        raw, info = self.check_part(features)
        e = Experiment(raw)
        row = e.rows[max(e.group('ShortBrpLocation'))]
        pos = e.base+e.s.index(b'2(E,2)', row.offset, row.end)
        with self.assertRaisesRegex(ValueError, 'Unresolved top face'):
            verify(raw[:pos]+b'2(E,1)'+raw[pos+6:], features, info['stock_origin_mm'])
        graph = read_regions(raw)[23]
        scopes, _, _ = read_graph(graph.payload)
        tool, result = list(scopes.values())[-2:]
        pos = graph.offset+result.offset+10+20+4*len(result.nodes)+6
        self.assertEqual(unpack_from('<I', raw, pos)[0], result.body)
        with self.assertRaises(ValueError):
            verify(raw[:pos]+pack('<I', tool.body)+raw[pos+4:], features, info['stock_origin_mm'])


if __name__ == '__main__':
    unittest.main()
