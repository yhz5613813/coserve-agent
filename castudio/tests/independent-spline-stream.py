"""Local structure checks only. Set CATRE_CHECKOUT to the isolated pinned checkout."""
import os
from pathlib import Path
import runpy
import struct
import sys
import unittest

sys.path[:0] = [os.environ['CATRE_CHECKOUT'], str(Path(__file__).resolve().parents[1] / 'scripts')]

from catre.check_document import read_regions
from catre.product import Identity
import b33_datums as d
import b33_datums_reader as reader
import independent_sheet_part as part
import independent_spline_stream as writer
from independent_relations import read


class CompactSheets(unittest.TestCase):
    def test_static_title_requires_a_captured_explicit_label(self):
        cli = runpy.run_path(str(Path(writer.__file__).with_name('experimental-catpart.py')))
        title = cli['_static_spline_name']
        leaf = dict(id='skin', op='bezier_surface', id_source='name', label='Outlet skin', inputs=[])
        move = dict(id='rotation', id_source='auto', inputs=['skin'])
        design = dict(root='rotation', nodes=[leaf, move])
        record = dict(engine='cadflow', design_status='captured', design_record=design)
        self.assertEqual(title(record), 'Surface - Outlet skin')
        self.assertIsNone(title(dict(record, design_status='failed')))
        self.assertIsNone(title(dict(record, engine='unknown')))
        leaf['id_source'] = 'section'
        self.assertIsNone(title(record))
        leaf['id_source'] = 'auto'
        del leaf['label']
        self.assertIsNone(title(record))

    def test_variable_alias_does_not_hide_an_authored_surface_or_placement(self):
        title = runpy.run_path(str(Path(writer.__file__).with_name('experimental-catpart.py')))['_static_spline_name']
        leaf = dict(id='name:skin:bezier_surface', op='bezier_surface', id_source='name', label='skin', inputs=[])
        move = dict(id='name:placed:rotate', op='rotate', id_source='name', label='placed', inputs=[leaf['id']])
        design = dict(root=move['id'], nodes=[leaf, move])
        record = dict(engine='cadflow', design_status='captured', design_record=design)
        self.assertIsNone(title(record))
        leaf['label'] = 'Outlet skin'
        self.assertEqual(title(record), 'Surface - Outlet skin')
        move['label'] = 'Port side'
        self.assertEqual(title(record), 'Surface - Port side / Outlet skin')
        leaf['label'] = 'skin'
        self.assertEqual(title(record), 'Surface - Port side')

    def test_named_geometry_only_preserves_the_entire_rational_support(self):
        points = [[(7.*i, 4.*j, i*j-2.*j) for j in range(2)] for i in range(4)]
        weights = [[1.+.1*i, 1.25+.05*i] for i in range(4)]
        plain, _ = writer.build('plain.CATPart', points, weights=weights)
        names = ['Surface - Outlet skin']
        data, info = writer.build('named.CATPart', points, weights=weights, surface_names=names)
        doc = reader.read(data)
        sheet, = part.inspect_sheets(doc)
        original = reader.read(plain)
        self.assertEqual(doc.unsupported[0]['name'], names[0])
        self.assertEqual(info['surfaces'][0]['name'], names[0])
        self.assertEqual(doc.geometry.get(sheet['carrier'], 0x34).data,
                         original.geometry.get(part.inspect_sheet(original)['carrier'], 0x34).data)
        self.assertEqual(info['reference_features'], 0)
        self.assertFalse(info['sheet_parametric'])
        graph = read(data)
        self.assertFalse(graph['parameters'])
        self.assertFalse(graph['formulas'])

    def test_count_directory_width(self):
        for n, width in ((3, 2), (4, 3), (9, 4)):
            store = d.Geometry(0, struct.pack('<BH', 8, writer._LEVEL))
            support = writer._plane(*d.PART_PLANES['xy'])
            bodies = [writer._block(store, 0x27, support) for _ in range(n)]
            data, _, _ = writer._stream(Identity(1730000000, 4131), store, bodies)
            geom = reader.Geometry(data)
            at = data.index(b'\x08\xb5\x75\xc1\x0f') + 5 + 18
            self.assertEqual(reader.u32(data, at), width)
            count, end = geom.counter(data, at+4)
            self.assertEqual(count, len(geom.records))
            self.assertEqual(end+1, at+4+width)
            self.assertEqual(data[end], 0)

    def test_plane_control(self):
        analytic = dict(kind='plane', origin=[4., -6., 2.], x_axis=[.6, .8, 0.],
                        y_axis=[0., 0., -1.], width=15.25, height=7.)
        data, meta = writer.build_plane('control.CATPart', analytic)
        doc = reader.read(data)
        ids = part.inspect_sheet(doc)
        self.assertEqual(ids['kind'], 'plane')
        self.assertEqual(doc.geometry.frame(doc.geometry.get(ids['carrier'], 0x27).data),
                         tuple(tuple(analytic[k]) for k in ('origin', 'x_axis', 'y_axis')))
        self.assertFalse(meta['catia_verified'])
        self.assertTrue(doc.geometry.modern)
        self.assertFalse(doc.spec.modern)
        self.assertEqual([doc.geometry.plane(body)[0] for body in doc.geometry.shown[:-1]],
                         list(d.PART_PLANES.values()))
        self.assertEqual(len(doc.history.steps), 4)
        self.assertEqual(doc.history.last, 0)
        self.assertEqual(doc.spec.links(doc.spec.rows[2])['CurrentFeature'], doc.spec.rows[ids['object']].parents[0])
        self.assertEqual(len([e for e in read_regions(data).values() if e.name.startswith('Cont_')]), 7)
        with self.assertRaises(ValueError):
            writer.build_plane('bad.CATPart', analytic | dict(x_axis=[0., 0., 1.]))

    def test_spline(self):
        for nu, nv, rational in ((3, 4, False), (5, 3, True)):
            points = [[(11*i-7., 4*j-3., i*j*.5+i**2-j) for j in range(nv)] for i in range(nu)]
            weights = [[1.+.03*(i+j) for j in range(nv)] for i in range(nu)] if rational else None
            data, meta = writer.build('sheet.CATPart', points, weights=weights)
            doc = reader.read(data)
            ids = part.inspect_sheet(doc)
            self.assertFalse(meta['catia_verified'])
            self.assertEqual(ids['kind'], 'spline')
            self.assertEqual(doc.history.by_feature[ids['object']].body, ids['body'])
            g = doc.geometry
            face = g.get(ids['face'], 0x5f)
            (support, loop), _ = g.links(face, 2)
            self.assertEqual(support, ids['carrier'])
            patch = g.get(support, 0x34)
            self.assertGreater(len(patch.data), 255)
            boundary = g.get(loop, 0x62)
            links, at = g.links(boundary, 9)
            self.assertEqual(links[1:8:2], ids['edges'])
            self.assertEqual(struct.unpack_from('<4d', boundary.data, at+5),
                             (0., 0., meta['u_length'], meta['v_length']))
            self.assertEqual(struct.unpack('<6f', boundary.data[-24:]), g.body(ids['body'])[1])
            self.assertEqual([g.get(t, 0x18).data[1] for t in links[:8:2]], [0x15, 0x16, 5, 6])
            with self.assertRaisesRegex(ValueError, 'loop bounds'):
                writer._check(data, 0x34, patch.data, boundary.data[-24:], (meta['u_length']+1, meta['v_length']))
            with self.assertRaisesRegex(ValueError, 'carrier mismatch'):
                writer._check(data, 0x34, b'', boundary.data[-24:], (meta['u_length'], meta['v_length']))

    def test_multispan_reference_net_has_explicit_segment_limits(self):
        poles = [[(i*6., j*7., float((i+j)%3)) for j in range(3)] for i in range(5)]
        basis = dict(u_degree=2, v_degree=2, u_knots=[-1, 0, 4, 6], v_knots=[0, 1],
                     u_mults=[3, 1, 1, 3], v_mults=[3, 3])
        data, info = writer.build('grid.CATPart', poles, basis=basis, reference_skeleton=True)
        self.assertFalse(info['sheet_follows_datums'])
        self.assertEqual(info['reference_features'], 15+22)
        doc = part._check(data, part.pole_net(poles), None, True)
        self.assertEqual([g['name'] for g in doc.sets], ['Poles', 'Control net', 'Sheet'])
        endpoints = [r for r in doc.geometry.records.values() if r.kind == 6 and len(r.data) >= 10
                     and r.data[-10] == 0x80 and r.data[-1] == 5]
        self.assertEqual(len(endpoints), 44)

    def test_bad_net_does_not_become_a_plane(self):
        with self.assertRaises(ValueError):
            writer.build('invalid.CATPart', [[(0., 0., 0.)]*3]*3)


if __name__ == '__main__':
    unittest.main()
