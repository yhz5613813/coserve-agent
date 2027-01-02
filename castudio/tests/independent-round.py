"""Offline circular Pad and Pocket checks. Set CATRE_CHECKOUT to the isolated writer."""
import math
import os
from io import BytesIO
from pathlib import Path
from struct import pack, unpack, unpack_from
import sys
import unittest

import numpy as np

sys.path[:0] = [str(Path(__file__).resolve().parents[1] / 'scripts'), os.environ['CATRE_CHECKOUT']]

from catre import display, display_mesh
from catre.check_document import read_regions
from catre.product import Identity
from catre.scope import read_graph
from tools import bore56, key80
from tools.mixed55 import Experiment

from independent_design import compile_design
from independent_model import Feature
from independent_pockets import build_round, round_display
from independent_preview import attach as attach_preview
from independent_round import display_steps, prepare, rim_steps, verify
from independent_relations import read
from independent_relations_writer import attach, attach_design
from independent_writer import generate
from test_independent_design import node, record


def pad(r, h, x=0, y=0, z=0):
    return Feature('Pad', 'cylinder', (r,), h, x, y, z)


def cut(r, h, x=0, y=0, z=0):
    return Feature('Pocket', 'cylinder', (r,), h, x, y, z)


class RoundPockets(unittest.TestCase):
    identity = Identity(1800000000, 0x4421)

    def check_part(self, stock, tools, **options):
        data, info = build_round(stock, tools, self.identity, **options)
        regions = read_regions(data)
        key80.inspect(data)
        chain = Experiment(data).chain
        self.assertEqual([step.kind for step in chain], ['Pad']+['Pocket']*len(tools))
        observed = [(*w['xy'], w['radius'], *w['trim_z']) for w in bore56.trims(data)]
        features = [stock, *tools]
        np.testing.assert_allclose(observed, [(f.x, f.y, *f.size, f.start, f.start+f.height) for f in features],
                                   atol=1e-11, rtol=0)
        sag = info['display_sag_mm']
        radii = [f.size[0] for f in features]
        steps = display_steps(radii, sag)
        cached, mesh = round_display(display.uncached(regions), self.identity, radii[0], len(tools), sag, with_mesh=True)
        self.assertEqual(cached, data)
        points = 4*sum(steps[r] for r in radii)
        self.assertEqual(len(mesh[5]), points)
        if points < 255 and sag == display.SAG and (len(tools) > 1 or steps[radii[0]] == 24):
            self.assertTrue(display.validate_cache(data, regions))
        if points > 256:
            self.check_wide_display(regions, mesh, radii[0])
        # Signed triangle volume checks both wall normals and the material removed
        # from each cap. Compare with regular prisms at the encoded resolution.
        triangles = np.array([tri for groups in mesh[4].values() for strip in groups
                              for tri in display_mesh.triangles(strip)])
        a, b, c = (triangles-[stock.x, stock.y, stock.start]).transpose(1, 0, 2)
        volume = np.einsum('ij,ij->', a, np.cross(b, c))/6
        expected = 0
        for f in features:
            n = steps[f.size[0]]
            expected += (1 if f.kind == 'Pad' else -1)*n*math.sin(math.pi/n)*f.size[0]**2*f.height
        self.assertAlmostEqual(volume, expected, delta=expected*3e-6)
        return data, info

    def check_wide_display(self, regions, mesh, outer):
        """Read the stored point counts and signed cylinder representations."""
        nested = read_regions(regions[36].payload)
        scene = nested[12].payload
        points = len(mesh[5])
        self.assertEqual(scene[187:202], bytes.fromhex('ffff020001') + pack('<BIBI', 255, points, 255, points))
        stream = BytesIO(scene)
        stream.seek(202 + 4 + (points+3)//4)

        def count():
            value, = stream.read(1)
            return unpack('<I', stream.read(4))[0] if value == 255 else value

        stream.seek(4*count(), 1)
        self.assertEqual(count(), 2*points)
        stream.seek(4*points+(points+1)//2+8, 1)
        self.assertEqual(count(), len(mesh[4]))
        ranks = {point: i for i, point in enumerate(sorted(mesh[5]))}
        reps = nested[13].payload
        pos = 14
        for face, strips in mesh[4].items():
            lead, mode = stream.read(2)
            self.assertEqual(lead, 1)
            groups = count()
            self.assertEqual(stream.read(1), b'\xff')
            total, = unpack('<I', stream.read(4))
            if mode & 8:
                stream.seek(12, 1)
            self.assertEqual(sum(count() for _ in range(groups)), total)
            indices = unpack(f'>{total}H', stream.read(2*total))
            self.assertEqual(set(indices), {ranks[p] for strip in strips for p in strip})
            self.assertEqual(unpack_from('<I', reps, pos)[0], face)
            pos += 8
            if face in mesh[6]:
                x, y, r = mesh[6][face]
                sign = 1 if r == outer else -1
                self.assertEqual(reps[pos-4:pos], bytes.fromhex('1a003333'))
                self.assertEqual(reps[pos+20:pos+24], pack('>f', sign*r))
                pos += 24
                self.assertEqual(unpack_from('b', reps, pos+40)[0], sign)
                for p in strips[0]:
                    dx, dy = mesh[5][p]
                    self.assertGreater(sign*((p[0]-x)*dx+(p[1]-y)*dy), 0)
            pos += 41
        stream.seek(8*len(mesh[4]), 1)
        for group in (1, 2):
            self.assertEqual(stream.read(2), bytes((1, group)))
            tags = [tag for tag in sorted(mesh[2]) if (len(mesh[2][tag]) == 2) == (group == 2)]
            self.assertEqual(count(), len(tags))
            for tag in tags:
                self.assertEqual(stream.read(1), b'\2')
                size = count()
                self.assertEqual(unpack(f'>{size}H', stream.read(2*size)), tuple(ranks[p] for p in mesh[2][tag]))
            stream.seek(8, 1)

    def test_large_sleeves_and_blind_bores(self):
        for r, n in ((300, 62), (500, 80), (1000, 112)):
            with self.subTest(radius=r):
                self.assertEqual(rim_steps(r, display.SAG), n)
                self.check_part(pad(r, 120, z=-20), [cut(r-10, 120, z=-20)])
        self.check_part(pad(500, 850), [cut(230, 170), cut(180, 250, z=600)])

    def test_wide_flange_with_mixed_depths(self):
        stock = pad(120, 20, 7, -12, -8)
        tools = [cut(52, 20, 7, -12, -8)]
        for i in range(12):
            angle = i*math.pi/6
            z, h = [(-8, 20), (-8, 6), (3, 9)][i%3]
            tools.append(cut(4+i%3, h, 7+88*math.cos(angle), -12+88*math.sin(angle), z))
        _, info = self.check_part(stock, tools, explicit_start=True)
        self.assertEqual(info['topology'][-1], dict(vertices=56, edges=84, loops=56, faces=38, euler=-8))
        raw, report = generate([stock, *tools])
        self.assertEqual(report['topology'], info['topology'])
        self.assertEqual(report['round_display'], dict(shell_faces=38, points=4*(40+26+4*(8+8+10)), index_bytes=2))
        self.assertTrue(report['offline_only'])
        self.assertFalse(report['catia_verified'])
        self.assertTrue(raw)

    def test_dictionary_and_shell_mask_boundary(self):
        stock = pad(80, 12)
        tools = [cut(2, 4, 60*math.cos(i*math.pi/9), 60*math.sin(i*math.pi/9), 8*(i%2)) for i in range(18)]
        data, info = self.check_part(stock, tools)
        self.assertEqual(info['topology'][-1]['faces'], 58)
        with self.assertRaisesRegex(ValueError, 'feature dictionary'):
            prepare(stock, tools+[cut(3, 12)], None)
        # A valid predecessor body is still the wrong body for the final cutter.
        graph = read_regions(data)[23]
        scopes, _, _ = read_graph(graph.payload)
        previous, tool = [s for s in scopes.values() if len(s.inputs) == 2][-3:-1]
        offset = graph.offset + tool.offset + 10 + 20 + 4*len(tool.nodes) + 6
        self.assertEqual(unpack_from('<I', data, offset)[0], tool.body)
        damaged = data[:offset] + pack('<I', previous.body) + data[offset+4:]
        _, origin, datum, cuts = prepare(stock, tools, None)
        with self.assertRaisesRegex(ValueError, 'Pocket body'):
            verify(damaged, stock, origin, datum, cuts, False)

    def test_resolution_boundaries(self):
        self.assertEqual(display_steps([20, 3], display.SAG), {20: 24, 3: 24})
        self.assertEqual(display_steps([20, 2, 2, 2, 2, 2, 2], display.SAG), {20: 18, 2: 8})
        self.check_part(pad(20, 10), [cut(2, 10, i*5) for i in (-3, -2, -1, 1, 2, 3)])
        self.check_part(pad(12, 10), [cut(1, 10, i*3) for i in range(-3, 4)])
        for n in (8, 24, 60, 62, 112):
            boundary = (display.SAG-1e-5)/(1-math.cos(math.pi/(2*n)))
            self.assertEqual(rim_steps(boundary-.001, display.SAG), n)
            self.assertEqual(rim_steps(boundary+.001, display.SAG), n+2)
        with self.assertRaisesRegex(ValueError, 'rank limit'):
            display_steps([100000, 99999], .001)

    def test_both_cap_orders_and_nonzero_datum(self):
        stock = pad(29.5, 16.25, 12.25, -18, -7.5)
        tools = [cut(3, 6, 12.25, -18, -7.5), cut(2.5, 3, 12.25, -18, 5.75),
                 cut(2, 16.25, -1.125, -11, -7.5), cut(4, 8.75, 20, -25)]
        for order in (tools, tools[::-1], [tools[i] for i in (2, 1, 3, 0)]):
            with self.subTest(order=order):
                _, info = self.check_part(stock, order, pocket_origin=(52, -55))
                self.assertEqual(info['pocket_origin_mm'], [52, -55])
                self.assertEqual(info['topology'][-1], dict(vertices=20, edges=30, loops=20, faces=15, euler=0))

    def test_single_concentric_and_adaptive_offset(self):
        self.check_part(pad(20, 10), [cut(7, 10)])
        self.check_part(pad(83, 15, -30, 9, 12), [cut(11, 6, -57.25, 14, 21)])

    def test_adaptive_through_cut_near_perimeter(self):
        distance, theta = 83-11-.15, math.pi/48
        self.check_part(pad(83, 15), [cut(11, 15, distance*math.cos(theta), distance*math.sin(theta))])

    def test_driven_zero_start_limits(self):
        for shape, x, y, z in [('cylinder', 0, 0, -4), ('box', -26, -18, -4), ('box', -30, -20, 0)]:
            with self.subTest(shape=shape, origin=(x, y, z)):
                size = dict(radius=30) if shape == 'cylinder' else dict(width=60, depth=40)
                stock = node('stock', 'translate', dict(x=x, y=y, z=z), 'base')
                tool = node('tool', 'translate', dict(x=10, y=7, z=0 if z else -2), 'drill')
                driven = tool if z else stock
                driven.update(parameter_refs={'z': ['Level']}, direct_parameters={'z': 'Level'})
                design = record(node('base', shape, dict(size, height=14)), stock,
                                node('drill', 'cylinder', dict(radius=4, height=20)), tool,
                                node('result', 'cut', {}, 'stock', 'tool'))
                design['parameters'] = [dict(name='Level', value=0, unit='mm', unit_scale=1.)]
                features, meta = compile_design(design)
                raw, _ = generate(features, provenance=meta)
                linked, report = attach_design(raw, features, meta)
                self.assertEqual(report['unavailable'], {})
                graph = read(linked)
                targets = [graph['lengths'][i] for i in graph['formulas']]
                starts = [(t['feature_kind'], t['value_mm']) for t in targets if t.get('limit') == 'StartLimit']
                self.assertCountEqual(starts, [('Pocket', 0)] if z else [('Pad', 0), ('Pocket', 0)])

    def test_thin_rim_at_different_angles(self):
        stock = pad(20, 10)
        for degrees in (0., 3.75, 37., 137.5):
            angle = math.radians(degrees)
            hole = cut(4, 10, 15.98*math.cos(angle), 15.98*math.sin(angle))
            data, info = self.check_part(stock, [hole])
            self.assertAlmostEqual(info['display_sag_mm'], .02)
            self.assertGreater(len(attach_preview(data, [stock, hole])), len(data))
        raw, info = generate([stock, hole, cut(1, 10, 0, 0)])
        self.assertGreater(info['display_half_steps'], 24)

    def test_dimension_owners_and_shared_radius_formula(self):
        stock = pad(13, 8.5)
        tools = [cut(1.25, 8.5, 10*math.cos(i*math.pi/3), 10*math.sin(i*math.pi/3)) for i in range(6)]
        data, _ = self.check_part(stock, tools, explicit_start=True)
        lengths = read(data)['lengths']
        self.assertEqual(len(lengths), 5*(len(tools)+1))
        radii = {row['label']: n for n, row in lengths.items() if row['role'] == 'Radius'}
        self.assertEqual(lengths[radii['Sketch_Circle']]['value_mm'], 13)
        targets = {radii[f'Circle_{i}']: dict(name='BoreRadius') for i in range(1, 7)}
        linked, _ = attach(data, {'BoreRadius': 1.25}, targets)
        self.assertEqual(read(linked)['formulas'].keys(), targets.keys())

    def test_radial_web_and_shared_origin(self):
        stock = pad(10, 10, -4, 6)
        for angle in (0, 37, 123, 270):
            angle = math.radians(angle)
            for gap in (1e-6, .0099, .01):
                hole = cut(2, 10, stock.x+(8-gap)*math.cos(angle), stock.y+(8-gap)*math.sin(angle))
                if gap < .01:
                    with self.assertRaisesRegex(ValueError, 'wall'):
                        prepare(stock, [hole], None)
                else:
                    prepare(stock, [hole], None)
        with self.assertRaisesRegex(ValueError, 'wall'):
            prepare(stock, [cut(2, 10, -4, 6), cut(3, 10, 1.00001, 6)], None)
        with self.assertRaisesRegex(ValueError, 'sketch origin'):
            prepare(stock, [cut(2, 10, .01, 6)], (0, 0))
        _, info = self.check_part(stock, [cut(2, 10, -4, 6)], pocket_origin=(-120, -90))
        self.assertEqual(info['stock_origin_mm'], info['pocket_origin_mm'])

    def test_reject_edited_specification_and_opening(self):
        stock, tools = pad(20, 10, 3, 4, -6), [cut(4, 6, -5, 3, -6), cut(3, 4, 10, 5, 0)]
        data, _ = build_round(stock, tools, self.identity)
        _, origin, datum, cuts = prepare(stock, tools, None)
        verify(data, stock, origin, datum, cuts, False)
        e = Experiment(data)
        limit = e.link(e.chain[1].operation, 'EndLimit', 'Limit')
        kind = e.rows[e.fields(limit)['Type']]
        bad = bytearray(data)
        bad[e.base+kind.end-3] = 0x84
        with self.assertRaisesRegex(ValueError, 'dimension extrusion limit'):
            verify(bytes(bad), stock, origin, datum, cuts, False)
        cgm = read_regions(data)[20]
        old = pack('<3d', -5., 3., 4.)
        pos = cgm.offset + cgm.payload.index(old)
        bad = data[:pos] + pack('<3d', -4., 3., 4.) + data[pos+len(old):]
        with self.assertRaises(ValueError):
            verify(bad, stock, origin, datum, cuts, False)

    def test_invalid_cuts_and_display_limits(self):
        stock = pad(12, 10)
        for tools in ([cut(4, 10, 8)], [cut(3, 3), cut(3, 4, 6)], [cut(5, 7), cut(3, 3, z=7)],
                      [cut(3, 6, z=1)], [cut(3, 11)]):
            with self.subTest(tools=tools), self.assertRaises(ValueError):
                build_round(stock, tools, self.identity)
        with self.assertRaisesRegex(ValueError, 'sketch origin'):
            build_round(stock, [cut(3, 10)], self.identity, pocket_origin=(0, 0))
        r = (display.SAG-1.0001e-5)/(1-math.cos(math.pi/48))
        with self.assertRaisesRegex(ValueError, 'chord-error'):
            build_round(pad(r, 10, 1250, 1050), [cut(3, 10, 1250, 1050)], self.identity)


if __name__ == '__main__':
    unittest.main()
