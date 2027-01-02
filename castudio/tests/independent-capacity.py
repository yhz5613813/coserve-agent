"""Run with CATRE_CHECKOUT pointing at the pinned bundled resources."""
import json
import math
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from dataclasses import replace
from io import BytesIO
from struct import unpack

from test_independent_design import node, record


def plate(radius, depths):
    nodes = [node('plate', 'box', dict(width=max(300, 50+35*(len(depths)-1)), depth=200, height=12))]
    for i, depth in enumerate(depths):
        tool = node(f'tool{i}', 'cylinder', dict(radius=radius, height=depth))
        tool['frame']['origin'] = [100 if len(depths) == 1 else 25+35*i, 85, 0]
        nodes.extend([tool, node(f'cut{i}', 'cut', {}, nodes[-1]['id'], tool['id'])])
    return record(*nodes)


class Capacity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        work = TemporaryDirectory()
        cls.addClassCleanup(work.cleanup)
        cls.root = Path(work.name).resolve()
        scripts = cls.root / 'scripts'
        scripts.mkdir()
        cli = scripts / 'experimental-catpart.py'
        shutil.copyfile(Path(__file__).resolve().parents[1] / 'scripts' / cli.name, cli)
        cls.writer = runpy.run_path(str(cli))
        cls.checkout = cls.root / 'resources' / 'catpart' / cls.writer['REVISION']
        shutil.copytree(os.environ['CATRE_CHECKOUT'], cls.checkout, symlinks=True)
        sys.path.insert(0, str(cls.checkout))

    def compare(self, design, expected, *, ranks=None):
        self.assertEqual(self.writer['check_profile'](design, self.checkout, True), expected)
        manifest = self.root / 'design.json'
        manifest.write_text(json.dumps(design))
        output = self.root / f'{self._testMethodName}-{ranks}.CATPart'
        def write():
            return self.writer['export'](self.checkout, None, manifest, output, solid_design=True,
                                         workbench=True, bundled=True)
        if expected != 'supported':
            with self.assertRaises(ValueError) as error:
                write()
            self.assertEqual(self.writer['_refusal_code'](error.exception), expected)
            self.assertFalse(output.exists())
            return
        receipt = json.loads(write())
        self.assertGreater(output.stat().st_size, 0)
        self.assertEqual(receipt['format_release'], 'R21')
        self.assertFalse(receipt['catia_verified'])
        self.assertFalse(receipt['cross_version_verified'])
        self.assertEqual(receipt['verification_stages'], dict(generated=True, opened=False,
                         parameterUpdated=False, reopened=False, geometryCompared=False))
        if ranks is not None:
            tools = design['nodes'][1::2]
            through = sum(t['params']['height'] == design['nodes'][0]['params']['height'] for t in tools)
            n = len(tools)
            topology = dict(vertices=8+4*n, edges=12+6*n, loops=6+4*n, faces=6+3*n-through, euler=2-2*through)
            self.assertEqual(len(receipt['topology']), n)
            self.assertEqual(receipt['topology'][-1], topology)
            display = receipt['plate_display']
            self.assertEqual(display['shell_faces'], topology['faces'])
            self.assertEqual(display['index_bytes'], 2 if ranks == 'wide' else 1)
            self.assertEqual(receipt.get('offline_only', False), ranks == 'wide' or topology['faces'] > 18)
            self.check_ranks(output.read_bytes(), topology, ranks)

    def check_ranks(self, raw, topology, ranks):
        """Read both index streams independently of the writer's mesh and packer."""
        from catre.check_document import read_regions
        scene = read_regions(read_regions(raw)[36].payload)[12].payload
        stream = BytesIO(scene)
        stream.seek(187)
        self.assertEqual(stream.read(5), bytes.fromhex('ffff020001'))

        def count():
            value, = stream.read(1)
            return unpack('<I', stream.read(4))[0] if value == 255 else value

        points, normals = count(), count()
        if ranks == 'wide':
            self.assertGreater(points, 256)
            width, fmt = 2, '>H'
        else:
            self.assertEqual(points, ranks)
            width, fmt = 1, 'B'
        self.assertEqual(normals, points-8)
        stream.seek(4+(points+3)//4, 1)
        stream.seek(4*count(), 1)
        self.assertEqual(count(), 2*normals)
        stream.seek(4*normals+(normals+1)//2, 1)
        self.assertAlmostEqual(unpack('<f', stream.read(4))[0], .1)
        self.assertEqual(stream.read(4), b'\0\4\2\n')

        def indices(n):
            return {unpack(fmt, stream.read(width))[0] for _ in range(n)}

        face_ranks, edge_ranks = set(), set()
        self.assertEqual(count(), topology['faces'])
        for _ in range(topology['faces']):
            lead, mode = stream.read(2)
            self.assertEqual(lead, 1)
            tris, strips, fans = [count() if mode & bit else 0 for bit in (1, 2, 4)]
            self.assertEqual(stream.read(1), b'\xff')
            total, = unpack('<I', stream.read(4))
            if mode & 8:
                stream.read(12)
            self.assertEqual(total, 3*tris+sum(count() for _ in range(strips+fans)))
            face_ranks.update(indices(total))
        self.assertEqual(stream.read(8*topology['faces']), bytes.fromhex('300404ffffb2d6e6')*topology['faces'])
        edge_count = 0
        for kind in (1, 2):
            self.assertEqual(stream.read(2), bytes((1, kind)))
            size = count()
            edge_count += size
            for _ in range(size):
                self.assertEqual(stream.read(1), b'\2')
                edge_ranks.update(indices(count()))
            self.assertEqual(stream.read(8), bytes.fromhex('102404ffff000000'))
        self.assertEqual(edge_count, topology['edges'])
        self.assertEqual(stream.read(2), b'\1\6')
        self.assertEqual(count(), topology['vertices'])
        self.assertEqual(face_ranks, set(range(points)))
        self.assertEqual(edge_ranks, set(range(points)))

    def test_blind_floors_above_26_faces(self):
        self.compare(plate(1.75, [6]*7), 'supported')

    def test_six_floors_and_one_through(self):
        self.compare(plate(1.75, [6]*6+[12]), 'supported')

    def test_eleven_small_through_pockets_use_wide_ranks(self):
        design = plate(1.75, [12]*11)
        design['nodes'][0]['params']['width'] = 400
        self.compare(design, 'supported', ranks='wide')

    def test_independent_pocket_feature_limit(self):
        self.compare(plate(1.75, [12]*19), 'feature-limit')

    def test_wide_plate_at_dictionary_limit(self):
        self.compare(plate(4.5, [12]*18), 'supported', ranks='wide')

    def test_remaining_floor(self):
        self.compare(plate(3, [11.991]), 'pocket-depth')
        self.compare(plate(3, [11.99]), 'supported')

    def test_diameter_changes_display_rank(self):
        self.compare(plate(8.2, [12]*6), 'supported', ranks='wide')
        self.compare(plate(8.1, [12]*6), 'supported', ranks=248)

    def test_ten_through_pockets(self):
        limit = (.1-1e-5)/(1-math.cos(math.pi/12))
        for delta, ranks in ((.001, 'wide'), (-.001, 248)):
            design = plate(limit+delta, [12]*10)
            design['nodes'][0]['params']['width'] = 400
            self.compare(design, 'supported', ranks=ranks)

    def test_extra_floor_keeps_same_rank_budget(self):
        design = plate(2, [6]+[12]*9)
        design['nodes'][0]['params']['width'] = 400
        self.compare(design, 'supported')

    def test_ten_blind_pockets_at_compact_threshold(self):
        limit = (.1-1e-5)/(1-math.cos(math.pi/12))
        for delta, ranks in ((.001, 'wide'), (-.001, 248)):
            design = plate(limit+delta, [3, 4, 5, 6, 7]*2)
            design['nodes'][0]['params']['width'] = 400
            for tool in design['nodes'][3::4]:
                tool['frame']['origin'][2] = 12-tool['params']['height']
            self.compare(design, 'supported', ranks=ranks)

    def test_mixed_rim_budget(self):
        # Six small and three larger holes need 248 ranks. A fourth
        # larger hole reaches 256, so the writer must sample beyond that boundary.
        for radius, ranks in ((3, 'wide'), (2.9, 248)):
            design = plate(2, [6, 4]+[12]*7)
            design['nodes'][0]['params']['width'] = 350
            design['nodes'][3]['frame']['origin'][2] = 8
            for tool, r in zip(design['nodes'][1::2], (2, radius, 4, 2.5, 2.8, 3, 2.75, 2.1, 4.5)):
                tool['params']['radius'] = r
            self.compare(design, 'supported', ranks=ranks)

    def test_compact_mesh_orientation_and_precision(self):
        import numpy as np
        from catre import curved_display, display, display_mesh
        from catre.check_document import read_regions
        from independent_model import Feature
        from independent_pockets import _plate_mesh
        from independent_writer import generate

        stock = Feature('Pad', 'box', (150, 120), 12)
        radii = (2, 2.9, 4, 2.5, 2.8, 3, 2.75, 2.1, 4.5)
        cuts = [Feature('Pocket', 'cylinder', (r,), (5, 4, 12)[min(i, 2)], (i%3-1)*40,
                        (i//3-1)*30, 8 if i == 1 else 0) for i, r in enumerate(radii)]
        mixed = cuts[:2] + [replace(c, height=3+i) for i, c in enumerate(cuts[2:5])] + cuts[5:]
        raised = replace(stock, x=-92.5, y=26.25, start=4)
        blind = [Feature('Pocket', 'cylinder', (2.9,), d, raised.x+(i%5-2)*25, raised.y+(i//5*2-1)*20,
                         raised.start+(raised.height-d if i%2 else 0))
                 for i, d in enumerate((2.25, 3.5, 4.75, 5, 6.25, 7, 8.25, 9, 10.25, 11))]
        for base, order, count in ((stock, cuts, 26), (stock, cuts[::-1], 26), (stock, mixed, 29), (raised, blind, 36)):
            raw, info = generate([base, *order])
            self.assertEqual(info['topology'][-1]['faces'], count)
            regions = read_regions(raw)
            cgm = regions[20].payload
            compact = _plate_mesh(cgm, regions[23].payload, {c.size[0]: 6 if c.size[0] < 3 else 8 for c in order})
            _, scene, reps = curved_display.components(compact)
            cache = read_regions(regions[36].payload)
            self.assertEqual(cache[12].payload, scene)
            self.assertEqual(cache[13].payload, reps)
            _, _, edges, uses, faces, normals, walls = compact
            self.assertEqual(len(faces), count)
            self.assertEqual(len({p for line in edges.values() for p in line}), 248)
            for edge, line in edges.items():
                if len(line) == 2:
                    continue
                (x, y, r), = (walls[f] for f in uses[edge] if f in walls)
                self.assertEqual(len(line), 7 if r < 3 else 9)
                for a, b in zip(line, line[1:]):
                    dx, dy = b[0]-a[0], b[1]-a[1]
                    distance = abs((a[0]-x)*dy-(a[1]-y)*dx)/math.hypot(dx, dy)
                    self.assertLessEqual(r-distance, display.SAG)
                    self.assertLessEqual(abs(math.hypot(a[0]-x, a[1]-y)-r), 1e-5)
            upward = {base.start+base.height, *(c.start for c in order if c.start > base.start)}
            signed = 0
            for face, strips in faces.items():
                for strip in strips:
                    for a, b, c in display_mesh.triangles(strip):
                        normal = np.cross(np.subtract(b, a), np.subtract(c, a))
                        signed += np.dot(a, np.cross(b, c))/6
                        if face in walls:
                            x, y, _ = walls[face]
                            self.assertLess(np.dot(normal[:2], (a[0]-x, a[1]-y)), 0)
                            self.assertGreater(np.dot(normal[:2], normals[a]), 0)
                        elif normal[2]:
                            self.assertEqual(normal[2] > 0, a[2] in upward)
                        else:
                            self.assertGreater(np.dot(normal[:2], (a[0]-base.x, a[1]-base.y)), 0)
            expected = base.area*base.height
            for cut in order:
                n = 6 if cut.size[0] < 3 else 8
                expected -= n*math.sin(math.pi/n)*cut.size[0]**2*cut.height
            self.assertAlmostEqual(signed, expected, delta=expected*3e-6)

    def test_preview_faces_blind_openings(self):
        from independent_model import Feature
        from independent_preview import _from_below
        stock = Feature('Pad', 'box', (62, 33), 10, start=-4)
        bottom = Feature('Pocket', 'cylinder', (2,), 5, -10, 1, -4)
        top = Feature('Pocket', 'cylinder', (3,), 4, 10, 1, 2)
        through = Feature('Pocket', 'cylinder', (2,), 10, 0, 1, -4)
        self.assertFalse(_from_below([stock, top]))
        self.assertFalse(_from_below([stock, top, through]))
        self.assertTrue(_from_below([stock, through, bottom]))
        self.assertTrue(_from_below([stock, through]))

    def test_ordinary_plate_cache_unchanged(self):
        from catre import display
        from catre.check_document import read_regions
        from independent_design import compile_design
        from independent_writer import generate
        for count in (1, 2, 7):
            raw, _ = generate(compile_design(plate(2, [12]*count))[0])
            self.assertEqual(display.with_display(display.uncached(read_regions(raw)), variant='curved'), raw)

    def test_fixed_rim_chord(self):
        limit = .1/(1-math.cos(math.pi/48))
        self.compare(plate(limit-.001, [12]), 'supported')

    def test_adaptive_plate_rim(self):
        limit = .1/(1-math.cos(math.pi/48))
        self.compare(plate(limit+.001, [12]), 'supported')

    def test_large_pocket_pair_rank(self):
        # Two 30-step half rims fit in 248 points. One more step pair needs 256.
        limit = (.1-1e-5)/(1-math.cos(math.pi/60))
        for delta, ranks in ((.001, 'wide'), (-.001, 248)):
            design = plate(limit-.001, [12, 6])
            design['nodes'][1]['frame']['origin'][0] = 75
            second = design['nodes'][3]
            second['frame']['origin'][0] = 225
            second['params']['radius'] = limit+delta
            self.compare(design, 'supported', ranks=ranks)

    def test_large_and_small_pockets_use_pinned_adaptive_mesh(self):
        design = plate(3, [12, 6])
        design['nodes'][0]['params'].update(width=400, depth=300)
        design['nodes'][1]['params']['radius'] = 110
        design['nodes'][1]['frame']['origin'] = [150, 150, 0]
        design['nodes'][3]['frame']['origin'] = [320, 150, 0]
        self.compare(design, 'supported')

    def test_single_plate_display_resolution_bound(self):
        limit = (.1-1e-5)/(1-math.cos(math.pi/120))
        for delta, expected in ((.001, 'display-chord'), (-.001, 'supported')):
            design = plate(limit+delta, [12])
            design['nodes'][0]['params'].update(width=700, depth=700)
            design['nodes'][1]['frame']['origin'] = [350, 350, 0]
            self.compare(design, expected)

    def test_round_blank(self):
        self.compare(record(node('blank', 'cylinder', dict(radius=300, height=12))), 'supported')

    def test_wide_round_blank(self):
        self.compare(record(node('blank', 'cylinder', dict(radius=500, height=12))), 'supported')

    def test_regular_round_blank(self):
        self.compare(record(node('blank', 'cylinder', dict(radius=100, height=12))), 'supported')

    def test_static_spline_distinguishes_geometry_protocol_and_historical_samples(self):
        from independent_spline_stream import build
        output = self.root / 'spline.CATPart'
        points = [[(7.*i, 4.*j, i*j-2.*j) for j in range(2)] for i in range(4)]
        data, info = build(output.name, points, reference_skeleton=True)
        receipt = json.loads(self.writer['_published_report'](output, data, info))
        self.assertEqual(receipt['format_release'], 'R21')
        self.assertEqual(receipt['geometry_release'], '2022Fall@3DExperience')
        self.assertEqual(receipt['historical_evidence']['scope'], 'offline-spline-samples')
        self.assertFalse(receipt['verification_stages']['opened'])
        self.assertFalse(receipt['verification_stages']['geometryCompared'])
        self.assertFalse(receipt['sheet_follows_datums'])
        self.assertFalse(receipt['live_geometry'])

    def test_isolated_capacity_and_safe_workbench_error(self):
        scripts = Path(__file__).resolve().parents[1] / 'scripts'
        cli = self.root / 'scripts' / 'experimental-catpart.py'
        manifest = self.root / 'private-design.json'
        manifest.write_text(json.dumps(plate(1.75, [12]*19)))
        command = [sys.executable, '-I', '-B', '-c', """
import json, pathlib, runpy, sys
sys.path.insert(0, sys.argv.pop(1))
sys.argv.pop(0)
entry = runpy.run_path(sys.argv[0])
if sys.argv[1] == 'check':
    print(entry['check_profile'](json.loads(pathlib.Path(sys.argv[3]).read_text()), pathlib.Path(sys.argv[2]), True))
else:
    entry['main'](workbench=True, bundled=True)
""", scripts, cli]
        result = subprocess.run([*command[:3], '-S', *command[3:], 'check', self.checkout, manifest],
                                check=True, capture_output=True, text=True)
        self.assertEqual(result.stdout.strip(), 'feature-limit')
        result = subprocess.run([*command, '--catre', self.checkout, '--solid-design', manifest, self.root / 'bad.CATPart'],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertTrue(result.stderr.strip().endswith('CATPart export refused: feature-limit'), result.stderr)
        self.assertFalse((self.root / 'bad.CATPart').exists())
        self.assertNotIn('private-design', result.stderr)


if __name__ == '__main__':
    unittest.main()
