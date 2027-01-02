"""Offline explicit-sheet checks. Set CATRE_CHECKOUT to the isolated pinned checkout."""
import os
from pathlib import Path
import struct
import sys
import unittest

sys.path[:0] = [os.environ['CATRE_CHECKOUT'], str(Path(__file__).resolve().parents[1] / 'scripts')]

from catre import scope
from b33_datums import RESOLUTION
import b33_datums_reader as reader
import independent_sheet_part as part
import independent_spline_stream as writer


def mixed_patches():
    """Disjoint world-mm surfaces with normals pointing towards +Z, -Z and +X."""
    polynomial = [[(8*i, 6*j, i*j-i+j) for j in range(4)] for i in range(3)]
    rational = [[(32+4*i, 5*j-2, 8+i*j/4) for j in range(3)] for i in range(6)]
    weights = [[1+.06*i+.03*j for j in range(3)] for i in range(6)]
    # Reverse U including knots [-2, 0, 1, 5] and multiplicities [3, 1, 2, 3].
    basis = dict(u_degree=2, u_knots=[-5, -1, 0, 2], u_mults=[3, 2, 1, 3],
                 v_degree=2, v_knots=[2, 6], v_mults=[3, 3])
    upright = [[(-15+i*j, 12*i-5, 11*j) for j in range(2)] for i in range(2)]
    return [(polynomial, None, None), (rational[::-1], weights[::-1], basis), (upright, None, None)]


class MultipleSheets(unittest.TestCase):
    def test_mixed_surfaces_keep_oriented_poles_bases_and_weights(self):
        patches = mixed_patches()
        # Implicit cubic multiplicities and alternating compressed / full rows.
        grid = [[(5*i, 7*j, 2+i*j/8) for j in range(4)] for i in range(6)]
        weights = [[1+i/16+(i%2)*j/32 for j in range(4)] for i in range(6)]
        basis = dict(u_degree=3, u_knots=[0, 1, 4, 7], u_mults=[4, 1, 1, 4],
                     v_degree=3, v_knots=[0, 1], v_mults=[4, 4])
        patches.append((grid, weights, basis))
        data, report = writer.build_many('mixed.CATPart', patches)
        doc = reader.read(data)
        self.assertEqual((report['solids'], report['sheets'], report['reference_features']), (0, 4, 0))
        self.assertFalse(report['sheet_parametric'] or report['sheet_follows_datums'] or report['catia_verified'])
        self.assertEqual(doc.sets, [dict(name='Sheet', items=[])])
        self.assertEqual([f['name'] for f in doc.unsupported], ['Surface.1', 'Surface.2', 'Surface.3', 'Surface.4'])
        self.assertEqual(len({doc.spec.rows[f['object']].type for f in doc.unsupported}), 1)
        self.assertEqual(len(doc.geometry.shown), 7)
        with self.assertRaisesRegex(ValueError, 'one explicit surface'):
            part.inspect_sheet(doc)

        # Read the stored support through the feature, shape history and shell.
        # Derive the expected normalized knots and weights from the source grid.
        for feature, entry, (points, weights, basis) in zip(doc.unsupported, report['surfaces'], patches, strict=True):
            step = doc.history.by_feature[feature['object']]
            self.assertEqual((feature['name'], step.key, step.body), (entry['name'], entry['history'], entry['body']))
            shell, _ = doc.geometry.body(step.body)
            (face,), _ = doc.geometry.links(doc.geometry.get(shell, 0x61), 1)
            (support, loop), _ = doc.geometry.links(doc.geometry.get(face, 0x5f), 2)
            self.assertEqual((face, support), (entry['face'], entry['carrier']))
            boundary = doc.geometry.get(loop, 0x62)
            links, at = doc.geometry.links(boundary, 9)
            self.assertEqual(links[1:8:2], entry['edges'])
            self.assertEqual(struct.unpack_from('<4d', boundary.data, at+5),
                             (0., 0., entry['u_length'], entry['v_length']))
            payload = doc.geometry.get(support, 0x34).data
            at = 0
            for axis, size in (('u', len(points)), ('v', len(points[0]))):
                degree, at = doc.geometry.scalar(payload, at)
                count, at = doc.geometry.scalar(payload, at)
                flag = payload[at]
                knots = struct.unpack_from(f'<{count}d', payload, at+1)
                at += 1+8*count
                if flag == 4:
                    mults = [x >> 2 for x in payload[at:at+count]]
                    at += count
                else:
                    self.assertEqual(flag, 12)
                    self.assertTrue(count == 2 or degree == 3)
                    mults = [degree+1] + [1]*(count-2) + [degree+1]
                if count > 2 and degree == 3:
                    self.assertEqual(flag, 12)
                self.assertEqual(degree, basis[axis+'_degree'] if basis else size-1)
                self.assertEqual(mults, basis[axis+'_mults'] if basis else [size, size])
                source = basis[axis+'_knots'] if basis else [0., 1.]
                for stored, original in zip(knots, source, strict=True):
                    self.assertAlmostEqual(stored/entry[axis+'_length'], (original-source[0])/(source[-1]-source[0]))
            rational, at = doc.geometry.scalar(payload, at)
            self.assertEqual(rational, weights is not None)
            for row in points:
                for point in row:
                    self.assertEqual(struct.unpack_from('<3d', payload, at), point)
                    at += 24
            if weights:
                for row in weights:
                    expected = tuple(w/max(map(max, weights)) for w in row)
                    if len(row) > 2 and len(set(row)) == 1:
                        self.assertEqual(struct.unpack_from('<BH', payload, at), (1, 1))
                        at += 3
                        expected = expected[1:]
                    else:
                        self.assertEqual(payload[at], 0)
                        at += 1
                    self.assertEqual(struct.unpack_from(f'<{len(expected)}d', payload, at), expected)
                    at += 8*len(expected)

    def test_coincident_patches_have_independent_records_and_histories(self):
        # Cross the one-byte object-number and geometry directory ranges.
        patches = [mixed_patches()[2]]*80
        data, report = writer.build_many('coincident.CATPart', patches)
        doc = reader.read(data)
        sheets = part.inspect_sheets(doc)
        self.assertEqual(len(sheets), len(patches))
        self.assertEqual(report['surfaces'][-1]['name'], 'Surface.80')
        self.assertEqual(len({doc.spec.rows[s['object']].ident for s in sheets}), len(patches))
        steps, cells, _ = scope.read_graph(reader.streams(data)['history'])
        self.assertEqual(len(steps), 3+len(patches))
        self.assertEqual(len({s.stamp for s in steps.values()}), len(steps))
        self.assertEqual(len(doc.geometry.records), 33*(3+len(patches)))
        self.assertEqual({tag for tag, record in doc.geometry.records.items() if record.kind == 0x34},
                         {s['carrier'] for s in sheets})
        seen = set()
        for sheet, entry in zip(sheets, report['surfaces'], strict=True):
            step = steps[entry['history']]
            self.assertEqual((step.feature, step.body, step.inputs), (sheet['object'], sheet['body'], ()))
            self.assertEqual(len(step.nodes), 5)
            self.assertTrue(all(cells[k].owner == step.serial for k in step.nodes))
            tags = {sheet['body'], sheet['carrier'], sheet['face'], *sheet['edges']}
            self.assertEqual(len(tags), 7)
            self.assertTrue(seen.isdisjoint(tags))
            seen.update(tags)

    def test_reject_reused_carrier_even_when_geometry_matches(self):
        patch = mixed_patches()[2]
        data, _ = writer.build_many('alias.CATPart', [patch, patch])
        doc = reader.read(data)
        first, second = part.inspect_sheets(doc)
        geom = doc.geometry
        # Redirect the second face, its loop and all four isos to the first
        # support. Each backward relative link still fits in a single byte.
        (_, loop), _ = geom.links(geom.get(second['face'], 0x5f), 2)
        links, at = geom.links(geom.get(loop, 0x62), 9)
        offsets = {second['face']: 1, loop: at-1, **{iso: 0 for iso in links[:8:2]}}
        stored = bytearray(geom.stored)
        pos = 0
        for tag, record in geom.records.items():
            pos += len(record.raw)
            if tag in offsets:
                stored[pos-len(record.data)+offsets[tag]] = 4*(tag-first['carrier'])+1
        aliased = data.replace(geom.stored, stored)
        with self.assertRaisesRegex(ValueError, 'shared geometry'):
            writer._check_many(aliased, [writer._spline(*patch)]*2)

    def test_named_reference_nets_follow_each_oriented_grid_only(self):
        patches = mixed_patches()
        data, report = writer.build_many('net.CATPart', patches, reference_skeleton=True)
        doc = reader.read(data)
        self.assertEqual(report['reference_features'], 82)
        self.assertEqual(report['skipped_reference_lines'], 0)
        self.assertEqual(report['sheet_topology'], 'independent-explicit-sheets')
        self.assertFalse(report['shared_topology'] or report['sewn'] or report['sheet_follows_datums'])
        self.assertEqual(doc.sets[-1], dict(name='Sheet', items=[]))
        for i, ((grid, _, _), entry) in enumerate(zip(patches, report['surfaces'], strict=True), 1):
            poles, lines = doc.sets[2*i-2:2*i]
            self.assertEqual(entry['reference_sets'], [f'Poles.{i}', f'Control net.{i}'])
            self.assertEqual([poles['name'], lines['name']], entry['reference_sets'])
            self.assertEqual([tuple(p['at']) for p in poles['items']], [p for row in grid for p in row])
            ids = {p['id']: p['name'] for p in poles['items']}
            self.assertEqual(list(ids.values()), [f'S{i}_P{u+1}_{v+1}' for u, row in enumerate(grid) for v in range(len(row))])
            for line in lines['items']:
                self.assertTrue(line['name'].startswith(f'S{i}_'))
                self.assertIn(line['from'], ids)
                self.assertIn(line['to'], ids)
        self.assertTrue(all(not doc.history.by_feature[s['object']].inputs for s in part.inspect_sheets(doc)))

    def test_clustered_poles_skip_only_subresolution_segments(self):
        clustered = [[(x, y, 0) for y in (0, 10, 20)] for x in (0, 10, 10.0005, 20)]
        threshold = [[(x, y, 1) for y in (-10, 0, RESOLUTION, 10)] for x in (0, 10, 20)]
        grids = [clustered, threshold, list(zip(*clustered))]
        patches = [(grid, None, None) for grid in grids]
        data, report = writer.build_many('cluster.CATPart', patches, reference_skeleton=True)
        doc = reader.read(data)
        self.assertEqual([entry['skipped_reference_lines'] for entry in report['surfaces']], [3, 0, 3])
        self.assertEqual(report['skipped_reference_lines'], 6)
        self.assertEqual(report['reference_features'], 3*(12+17)-6)
        for i, grid in enumerate(grids, 1):
            poles, lines = doc.sets[2*i-2:2*i]
            self.assertEqual([tuple(p['at']) for p in poles['items']], [p for row in grid for p in row])
            expected = {f"S{i}_{line['name']}" for line in part.pole_net(grid)['sets'][1]['items']}
            if i == 1:
                expected -= {f'S1_U2_{j}' for j in range(1, 4)}
            if i == 3:
                expected -= {f'S3_V{j}_2' for j in range(1, 4)}
            self.assertEqual({line['name'] for line in lines['items']}, expected)
        with self.assertRaisesRegex(ValueError, 'end points coincide'):
            writer.build('single.CATPart', clustered, reference_skeleton=True)

    def test_reject_missing_stale_renamed_or_reoriented_sheet(self):
        patches = mixed_patches()
        data, _ = writer.build_many('three.CATPart', patches)
        encoded = [writer._spline(*patch) for patch in patches]
        with self.assertRaisesRegex(ValueError, 'surface count'):
            writer._check_many(data, encoded[:-1])
        with self.assertRaisesRegex(ValueError, 'surface name'):
            writer._check_many(data.replace(b'Surface.2', b'Surface.1'), encoded)
        with self.assertRaisesRegex(ValueError, 'carrier mismatch'):
            writer._check_many(data, [*encoded[:2], writer._spline(patches[2][0][::-1], None, None)])
        payload = encoded[1][1]
        stale = data.replace(payload, payload[:-1]+b'\x00')
        with self.assertRaisesRegex(ValueError, 'carrier mismatch'):
            writer._check_many(stale, encoded)

    def test_no_partial_document_on_invalid_patch(self):
        valid = mixed_patches()[0]
        for patches in ([], [valid, ()], [valid, (valid[0], [[0]], None)], [valid, (valid[0], None, {})],
                        [valid, ([[(0, 0, 0)]*2]*2, None, None), valid]):
            with self.subTest(patches=len(patches)), self.assertRaises(ValueError):
                writer.build_many('invalid.CATPart', patches)

    def test_one_patch_requires_the_single_surface_api(self):
        points, weights, basis = mixed_patches()[1]
        one, single = writer.build('one.CATPart', points, weights=weights, basis=basis)
        self.assertEqual(single['sheets'], 1)
        self.assertEqual(reader.read(one).unsupported[0]['name'], 'Surface')
        with self.assertRaisesRegex(ValueError, 'at least two'):
            writer.build_many('one.CATPart', [(points, weights, basis)])


if __name__ == '__main__':
    unittest.main()
