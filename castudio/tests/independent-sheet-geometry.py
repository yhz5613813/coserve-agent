"""Focused R21 candidate checks, with CATRE_CHECKOUT pointing at the pinned research checkout."""
import math
import os
from pathlib import Path
import struct
import sys
import unittest

sys.path[:0] = [os.environ['CATRE_CHECKOUT'], str(Path(__file__).resolve().parents[1] / 'scripts')]

from catre.cgm_check import objects, face_cycles
from catre.circle_check import cylinder
from catre.product import Identity
import b33_datums_reader as reader
from independent_sheet_geometry import analytic_sheet, check_analytic_sheet, check_sheet, sheet
from independent_sheet_part import build, build_experimental_spline, inspect_sheet


IDENTITY = Identity(1798240000, 27900)


def net(nu, nv):
    return [[(90.25+i*.31-j*4.8, -112.4+i*3.6+j*.5, .35*i*j-.4*j*j+.16*i*i)
             for j in range(nv)] for i in range(nu)]


class AnalyticGeometry(unittest.TestCase):
    def setUp(self):
        self.plane = dict(kind='plane', origin=(-21.5, 17., 3.625), x_axis=(.6, .8, 0.),
                          y_axis=(-.64, .48, .6), width=38.25, height=24.125)
        self.cyl = dict(kind='cylinder', origin=(6., -19., 8.), x_axis=(1., 0., 0.), y_axis=(0., 1., 0.),
                        width=1.5*math.pi*12., height=41., radius=12.)

    def test_world_frame_and_partial_period(self):
        tilted = dict(self.plane, kind='cylinder', radius=14.)
        for source in (self.plane, self.cyl, tilted):
            with self.subTest(source=source):
                data, info = build('patch.CATPart', analytic=source, identity=IDENTITY)
                self.assertEqual((info['solids'], info['sheets'], info['sheet_kind']), (0, 1, source['kind']))
                doc = reader.read(data)
                ids = inspect_sheet(doc)
                g = doc.geometry
                self.assertEqual(check_analytic_sheet(g, ids['body'], source), (ids['face'], ids['edges']))
                book = objects(reader.streams(data)['geometry'])
                [(carrier, cycle)] = face_cycles(book, ids['face'])
                self.assertEqual(carrier, ids['carrier'])
                self.assertEqual([item[0] for item in cycle], ids['edges'])
                self.assertEqual([g.edge(edge)[2] for edge in ids['edges']],
                                 [(0., source['height']), (0., source['width'])]*2)
                if source is self.cyl:
                    self.assertEqual(cylinder(book, carrier), (*source['origin'], 12., 0., 41.))
                    _, box = g.body(ids['body'])
                    for actual, expected in zip(box, (-6.1, 18.1, -31.1, -6.9, 7.9, 49.1)):
                        self.assertAlmostEqual(actual, expected, places=5)
                elif source is self.plane:
                    self.assertEqual(g.frame(book[carrier][1]), (source['origin'], source['x_axis'], source['y_axis']))
                else:
                    _, box = g.body(ids['body'])
                    x, y = source['x_axis'], source['y_axis']
                    normal = (.48, -.36, .8)
                    for i in range(101):
                        t = source['width']*i/(100*source['radius'])
                        for j, o in enumerate(source['origin']):
                            p = o+source['radius']*(x[j]*math.cos(t)+y[j]*math.sin(t))
                            for value in (p, p+source['height']*normal[j]):
                                self.assertTrue(box[2*j] <= value <= box[2*j+1])

    def test_readback_rejects_wrong_geometry(self):
        data, _ = build('patch.CATPart', analytic=self.cyl, identity=IDENTITY)
        doc = reader.read(data)
        ids = inspect_sheet(doc)
        for fields in (dict(radius=14.), dict(width=21.), dict(height=16.), dict(origin=(6., -18., 8.)),
                       dict(x_axis=(-1., 0., 0.)), dict(kind='plane')):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                check_analytic_sheet(doc.geometry, ids['body'], dict(self.cyl, **fields))
        for rec, offset in ((doc.geometry.get(ids['carrier'], 0x28), -1),
                            (doc.geometry.get(ids['edges'][2], 0x5e), 0)):
            bad = bytearray(data)
            i = data.index(rec.raw) + len(rec.raw) - len(rec.data) + offset%len(rec.data)
            bad[i] ^= 4
            with self.assertRaises(ValueError):
                check_analytic_sheet(reader.read(bytes(bad)).geometry, ids['body'], self.cyl)

    def test_rejects_invalid_frames_and_spans(self):
        for fields in (dict(width=0), dict(height=-1), dict(radius=0), dict(radius=float('nan')),
                       dict(width=math.tau*12.), dict(width=math.tau*12.-1e-4), dict(width=1e-4),
                       dict(height=1e-4), dict(radius=8e-4, width=.002),
                       dict(width=90.), dict(x_axis=(1., 1., 0.)),
                       dict(y_axis=(1., 0., 0.)), dict(origin=(0., 0.)), dict(kind='cone')):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                analytic_sheet(dict(self.cyl, **fields), 12, bytes(2))


class RejectedSplineExperiment(unittest.TestCase):
    def test_local_record_consistency(self):
        for nu in range(3, 6):
            for nv in range(3, 6):
                with self.subTest(nu=nu, nv=nv):
                    points = net(nu, nv)
                    data, info = build_experimental_spline('sheet.CATPart', points=points, identity=IDENTITY)
                    self.assertFalse(info['catia_verified'])
                    self.assertEqual(info['sheet_kind'], 'experimental_spline')
                    doc = reader.read(data)
                    ids = inspect_sheet(doc)
                    face, edges = check_sheet(doc.geometry, ids['body'], points)
                    self.assertEqual((face, edges), (ids['face'], ids['edges']))
                    [(carrier, cycle)] = face_cycles(objects(reader.streams(data)['geometry']), face)
                    self.assertEqual(carrier, ids['carrier'])
                    self.assertEqual([item[0] for item in cycle], edges)

    def test_allocation(self):
        records, ids = sheet(net(4, 5), 428, struct.pack('<H', 4074))
        self.assertEqual(ids, dict(last=461, body=430, face=436, edges=[440, 446, 452, 458]))
        self.assertEqual(records[0], 0xa5)
        self.assertGreater(struct.unpack_from('<I', records, 3)[0], 255)

    def test_mismatch(self):
        points = net(3, 4)
        data, _ = build_experimental_spline('change.CATPart', points=points, identity=IDENTITY)
        doc = reader.read(data)
        ids = inspect_sheet(doc)
        geom = doc.geometry
        carrier = geom.get(ids['carrier'], 0x34)
        changed = bytearray(data)
        i = data.index(carrier.raw) + carrier.raw.index(struct.pack('<3d', *points[1][2]))
        changed[i] ^= 1
        with self.assertRaisesRegex(ValueError, 'control net'):
            check_sheet(reader.read(bytes(changed)).geometry, ids['body'], points)
        first_edge = geom.get(ids['edges'][0], 0x5e)
        _, _, (low, high) = geom.edge(first_edge.tag)
        for rec, offset in [(geom.get(ids['carrier'], 0x34), 0), (first_edge, 0),
                            (next(r for r in geom.records.values() if r.kind == 0x62 and r.tag > ids['face']), -4)]:
            with self.subTest(kind=rec.kind):
                index = data.index(rec.raw) + len(rec.raw) - len(rec.data) + offset%len(rec.data)
                bad = bytearray(data)
                bad[index] ^= 4
                with self.assertRaises(ValueError):
                    check_sheet(reader.read(bytes(bad)).geometry, ids['body'], points)
        self.assertEqual(low, 0.)
        self.assertGreater(high, low)

    def test_unsupported(self):
        pts = net(3, 3)
        folded = net(4, 4)
        folded[1], folded[2] = folded[2], folded[1]
        invalid = net(3, 3)
        invalid[1][1] = (0, float('nan'), 2)
        for points in ([], net(2, 3), net(3, 6), pts[:-1]+[pts[-1][:-1]], invalid, folded):
            with self.assertRaises(ValueError):
                sheet(points, 0, bytes(2))
        with self.assertRaisesRegex(ValueError, 'rational'):
            sheet(pts, 0, bytes(2), weights=[[1.]*3]*3)


if __name__ == '__main__':
    unittest.main()
