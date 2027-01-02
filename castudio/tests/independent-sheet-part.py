"""Run with CATRE_CHECKOUT set to the isolated 08ee0785dff2818c22aef735969b19c8c355eb3d checkout."""
from collections import Counter
import math
import os
from pathlib import Path
import struct
import sys
import unittest

sys.path[:0] = [os.environ['CATRE_CHECKOUT'], str(Path(__file__).resolve().parents[1] / 'scripts')]

from catre.check_document import read_regions
from catre.product import Identity
import b33_datums_reader as reader
import b33_datums_part as part
import independent_sheet_part as writer


class StandalonePart(unittest.TestCase):
    def test_analytic_sheet_with_and_without_datums(self):
        identity = Identity(1730000000, 17004)
        for i, angle in enumerate((None, .47, 3.91, 5.95)):
            yaw, tilt = .4*i-.7, .83+i*.15
            x = [math.cos(yaw), math.sin(yaw), 0.]
            y = [-x[1]*math.cos(tilt), x[0]*math.cos(tilt), math.sin(tilt)]
            origin = [17.125-i, -31.5+2*i, .375-4*i]
            request = dict(kind='plane', origin=origin, x_axis=x, y_axis=y, width=31.5, height=6.125+i)
            if angle is not None:
                request.update(kind='cylinder', radius=13.25+i, width=(13.25+i)*angle)
            for net in (None, writer.pole_net([[origin, [0, 0, 0]]])):
                with self.subTest(angle=angle, datums=bool(net)):
                    data, meta = writer.build('patch.CATPart', net, analytic=request, identity=identity)
                    self.assertEqual((meta['solids'], meta['sheets'], meta['sheet_kind']), (0, 1, request['kind']))
                    self.assertFalse(meta['catia_verified'])
                    doc = reader.read(data)
                    ids = writer.inspect_sheet(doc)
                    self.assertEqual(ids['kind'], request['kind'])
                    self.assertEqual(doc.history.last, 0)
                    self.assertEqual(len(doc.geometry.shown), 4 + len(meta['datums']))
                    self.assertEqual(doc.geometry.shown[-1], ids['body'])
                    self.assertEqual(doc.spec.links(doc.spec.rows[2])['CurrentFeature'], doc.spec.rows[ids['object']].parents[0])
                    self.assertEqual(len(ids['edges']), 4)
                    for change in [dict(width=request['width']*.9), dict(height=2.25), dict(origin=[1, 2, 3]),
                                   dict(y_axis=[-v for v in y])]:
                        with self.assertRaises(ValueError):
                            writer.check(data, net, analytic=request | change)
                    if angle is not None:
                        with self.assertRaises(ValueError):
                            writer.check(data, net, analytic=request | dict(radius=request['radius']+1))

    def test_reject_invalid_analytic(self):
        plane = dict(kind='plane', origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], width=10., height=5.)
        for change in [dict(kind='spline'), dict(radius=1.), dict(width=0.), dict(height=-1), dict(y_axis=[1, 0, 0]),
                       dict(x_axis=[2, 0, 0]), dict(origin=[0, math.inf, 1]), dict(kind='cylinder'),
                       dict(kind='cylinder', radius=0.), dict(kind='cylinder', radius=1., width=math.tau)]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                writer.build('bad.CATPart', analytic=plane | change)
        with self.assertRaises(TypeError):
            writer.build('bad.CATPart', points=[])

    def test_experimental_spline_with_and_without_poles(self):
        points = [[(-23.5+9*i, 3*i+11*j, i*i-j+i*j/3) for j in range(3)] for i in range(5)]
        for skeleton in [None, writer.pole_net(points)]:
            data, meta = writer.build_experimental_spline('patch.CATPart', skeleton, points=points)
            with self.assertRaises(ValueError):
                writer.check(data, skeleton)
            self.assertEqual(meta['sheet_kind'], 'experimental_spline')
            self.assertEqual((meta['solids'], meta['sheets']), (0, 1))
            doc = reader.read(data)
            sheet = writer.inspect_sheet(doc)
            self.assertEqual(doc.spec.rows[sheet['object']].kind, 'GSMBiDim')
            self.assertEqual(len(doc.history.steps), 4+len(meta['datums']))
            self.assertEqual(doc.geometry.records[sheet['carrier']].kind, 0x34)
            self.assertEqual(doc.geometry.shown[-1], sheet['body'])
            self.assertEqual(doc.spec.links(doc.spec.rows[2])['CurrentFeature'], doc.spec.rows[sheet['object']].parents[0])
            step = doc.history.by_feature[sheet['object']]
            doc.history.cells[step.cells[1]] = doc.history.cells[step.cells[2]]
            with self.assertRaisesRegex(ValueError, 'boundary order'):
                writer.inspect_sheet(doc)
        with self.assertRaises(ValueError):
            writer.build_experimental_spline('bad.CATPart', points=[])

    def test_empty(self):
        data, info = writer.build('empty.CATPart')
        doc = reader.read(data, strict=True)
        self.assertEqual((info['solids'], info['sheets'], info['catia_verified']), (0, 0, False))
        self.assertEqual(doc.sets, [])
        self.assertEqual(set(doc.history.by_feature), {9, 11, 13})
        self.assertEqual(doc.history.last, 0)
        self.assertEqual(doc.spec.links(doc.spec.rows[2])['CurrentFeature'], 3)
        self.assertEqual(doc.spec.links(doc.spec.rows[3]), {})
        self.assertEqual(len(doc.geometry.records), 99)
        regions = read_regions(data)
        self.assertEqual(sum(r.name.startswith('Cont_') for r in regions.values()), 7)
        self.assertFalse(any(r.name.endswith('Script') for r in regions.values()))

    def test_grid(self):
        for nu, nv in ((1, 1), (3, 2), (2, 6), (7, 11)):
            with self.subTest(grid=(nu, nv)):
                points = [[(1.125*i-j, -32+j*.125+i, i*j/7+3.25) for j in range(nv)] for i in range(nu)]
                skeleton = writer.pole_net(points)
                data, info = writer.build('net.CATPart', skeleton)
                doc = reader.read(data, strict=True)
                self.assertEqual([tuple(p['at']) for p in doc.sets[0]['items']], [p for row in points for p in row])
                counts = Counter(r.kind for r in doc.spec.rows.values())
                self.assertEqual(counts['GSMPoint'], nu*nv)
                self.assertEqual(counts['GSMLine'], 2*nu*nv-nu-nv)
                self.assertEqual(counts['LENGTH'], 3*counts['GSMPoint'] + 2*counts['GSMLine'])
                self.assertEqual(counts['Solid']+counts['Pad']+counts['PRTSketch'], 0)
                self.assertEqual(len(info['datums']), counts['GSMLine']+counts['GSMPoint'])
                self.assertEqual(len(doc.geometry.shown), 3 + len(info['datums']))
                self.assertEqual(doc.product, doc.spec.rows[2].ident+1)
                regions = read_regions(data)
                props, = [r.payload for r in regions.values() if r.name == 'CATDocumentProperty']
                # The catalog counts for LENGTH, tool and datum types must be separately addressable.
                from b33_datums_layout import FAMILIES
                for family, total in [('literal', 3+counts['LENGTH']), ('mechanical', 4+counts['GSMTool']),
                                      ('shape', 6+2*len(info['datums']))]:
                    uid = bytes.fromhex(FAMILIES[family][0])
                    pos = props.index(b''.join(b';\1'+bytes([c]) for c in uid))
                    end = pos + (reader.u32(props, pos-10)-2)*3
                    self.assertEqual(reader.u32(props, end+12), total*2)

    def test_cross_set_planes(self):
        skeleton = writer.pole_net([[[0, 0, 0], [4, -1, 2]], [[1, 20, -4], [35, 10, 1]]])
        skeleton['sets'].append(dict(name='Planes', items=[
            dict(id='a', name='Through', type='plane', through=['P1_1', 'P2_1', 'P1_2']),
            dict(id='b', name='Normal', type='plane', normal='U1_1', at='P1_2'),
            {'id': 'c', 'name': 'Offset', 'type': 'plane', 'from': 'yz', 'offset': -5.75}]))
        data, _ = writer.build('mixed.CATPart', skeleton)
        doc = reader.read(data, strict=True)
        self.assertEqual(len(doc.sets), 3)
        self.assertEqual(doc.sets[-1]['items'][-1]['from'], 'yz')
        self.assertEqual(doc.sets[-1]['items'][-1]['offset'], -5.75)

    def test_refuse_bad_input_and_stale_geometry(self):
        with self.assertRaisesRegex(ValueError, 'ragged'):
            writer.pole_net([[[0, 0, 0]], [[1, 2, 3], [4, 5, 6]]])
        for p in ([float('nan'), 2, 3], [0, 1], [0, 2, 1e8], [0, 0, 0]):
            with self.subTest(bad=p), self.assertRaises(ValueError):
                writer.build('bad.CATPart', writer.pole_net([[[0, 0, 0], p]]))
        identity = Identity(1700000000, 12345)
        skeleton = writer.pole_net([[[2, 3, 4]]])
        data, _ = writer.build('one.CATPart', skeleton, identity=identity)
        other, _ = writer.build('two.CATPart', writer.pole_net([[[2, 3, 5]]]), identity=identity)
        streams = reader.streams(data)
        location = part.locate(read_regions(data), streams)
        with self.assertRaises(ValueError):
            writer.check(part.rebuild(data, {location['geometry']: reader.streams(other)['geometry']}), skeleton)
        modes = bytearray(streams['modes'])
        struct.pack_into('<i', modes, 16, 3)
        with self.assertRaisesRegex(ValueError, 'current feature'):
            writer.check(part.rebuild(data, {location['modes']: bytes(modes)}), skeleton)


if __name__ == '__main__':
    unittest.main()
