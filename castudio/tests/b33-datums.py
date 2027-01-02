"""Checks of the B33 datum encoder, its independent reader and the join with generated solids.

    python -B tests/b33-datums.py

The native comparison uses the local files under docs/design and is skipped without them. The join
needs CATRE_CHECKOUT, the path of the pinned generator checkout. No test starts CATIA.
"""
from collections import Counter
import copy
import hashlib
import math
import os
from pathlib import Path
import random
import struct
import sys
import unittest
import zipfile

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(SCRIPTS))
import b33_datums as datums
import b33_datums_layout as layout
import b33_datums_reader as reader
from b33_datums_design import skeleton as design_skeleton
from independent_design import compile_design
from independent_model import Feature

DESIGN = Path(__file__).resolve().parents[3] / 'docs' / 'design'
CHECKOUT = os.environ.get('CATRE_CHECKOUT')
if CHECKOUT:
    sys.path.insert(0, CHECKOUT)
    import b33_datums_part as part
    from catre.check_document import read_regions
    from independent_writer import generate
# Start of a specification in the older layout, with an empty flag list.
HEAD = b'OSMX\xa4\x82\0' + bytes(4) + b'\x0bV5R21SP0HF\xe7\x04'
# Types of a document that uses the three catalogs, at places of its own.
BASE_TYPES = [datums.descriptor(kind, place) for kind, place in (
    ('GSMTool', b'\x91'), ('LENGTH', b'\x92'), ('GSMPlane', b'\xd1\x99'))]
# Algorithm versions of the local native datums. Generated parts have others.
NATIVE_VERSIONS = {layout.ALGORITHMS[k][0]: version for k, version in (('b', 4), ('c', 20), ('d', 10904))}
PLANES = {'xy': (9, 101), 'yz': (11, 102), 'zx': (13, 103)}


def point(key, *at, name=None):
    return dict(id=key, name=name or key, type='point', at=list(at))


def skeleton(*sets):
    return dict(version=1, units='mm', sets=[dict(name=name, items=list(items)) for name, items in sets])


def sample():
    return skeleton(('Plate skeleton', [
        point('a', 0, 0, 0, name='Base'), point('b', 0, 0, 14, name='Top'), point('c', 10, -1, 1, name='Side'),
        dict(id='axis', name='Axis', type='line', **{'from': 'a', 'to': 'b'}),
        dict(id='f1', name='Top plane', type='plane', normal='axis', at='b'),
        dict(id='f2', name='Section', type='plane', through=['a', 'b', 'c']),
        dict(id='f3', name='Offset', type='plane', **{'from': 'xy', 'offset': 5})]))


def random_skeleton(seed, sets=2, count=12):
    """Any mix of the supported definitions, with references across sets and repeated positions."""
    rng, groups, points, planes, lines, number = random.Random(seed), [], [], ['xy', 'yz', 'zx'], [], 0
    for s in range(sets):
        items = []
        for _ in range(count):
            number += 1
            key, kind = f'i{number}', rng.choice(['point', 'point', 'line', 'through', 'offset', 'normal'])
            entry = dict(id=key, name=f'元素 {number}')
            if kind == 'line' and len(points) > 1:
                a, b = rng.sample(points, 2)
                if math.dist(a[1], b[1]) > .01:
                    items.append(dict(entry, type='line', **{'from': a[0], 'to': b[0]}))
                    lines.append(key)
                    continue
            if kind == 'through' and len(points) > 2:
                refs = rng.sample(points, 3)
                try:
                    datums.resolve(skeleton(('t', [point(k, *at) for k, at in refs] + [
                        dict(id='p', name='p', type='plane', through=[k for k, _ in refs])])))
                except ValueError:
                    continue
                items.append(dict(entry, type='plane', through=[k for k, _ in refs]))
                planes.append(key)
                continue
            if kind == 'offset':
                items.append(dict(entry, type='plane', **{'from': rng.choice(planes), 'offset': rng.choice([0, 1, -7.25])}))
                planes.append(key)
                continue
            if kind == 'normal' and lines:
                items.append(dict(entry, type='plane', normal=rng.choice(lines), at=rng.choice(points)[0]))
                planes.append(key)
                continue
            at = [rng.choice([0, 1, -1, 20, rng.uniform(-900, 900)]) for _ in range(3)]
            if points and rng.random() < .3:
                at = [*points[-1][1][:2], points[-1][1][2] + 5]
            points.append((key, at))
            items.append(dict(entry, type='point', at=at))
        if items:
            groups.append((f'骨架 {s + 1}', items))
    return skeleton(*groups)


def features(spec):
    """Read the encoder's objects without a part around them."""
    shell = object.__new__(reader.Features)
    shell.words, shell.types, shell.rows = spec.words, spec.descriptors, {}
    for raw in zip(spec.objects, spec.links):
        row = shell.row(raw)
        shell.rows[row.serial] = row
    for name, (serial, ident) in PLANES.items():
        shell.rows[serial] = reader.Row(serial, 'GSMPlane', name + '-plane', ident, (), b'', b'', b'', b'', ())
    shell.rows[2] = reader.Row(2, 'MechanicalPart', '', 1, (), b'', b'', b'', b'', ())
    return shell


def encode(content, words=(), types=BASE_TYPES):
    spec = datums.Spec(HEAD, words=['a', 'b', 'c', '', *words], kinds=[None]*len(types), descriptors=list(types),
                       versions=NATIVE_VERSIONS, serial=30, ident=40000, tick=10**8, group=1766000000)
    placed, roots = datums.append_sets(spec, datums.resolve(content), planes=PLANES)
    return spec, placed, roots


def describe(spec, row, shown=True):
    """Everything an object stores, without numbers and orders that differ between documents."""
    fields = {}
    for name, (operand, code, value) in spec.fields(row).items():
        if name == 'VisuGraph' and not shown:
            continue
        link = code[:4] in ('e8d4', 'e8f4') and code[4:6] in ('17', '1a') and operand > 5
        fields[name] = 'identifier' if link else operand, code, b'' if name == 'MMAlias' else value

    def target(serial):
        other = spec.rows[serial]
        return other.kind, other.role if other.kind == 'LENGTH' else ''

    links = {name: [(target(s), i is not None) for s, i in value] if isinstance(value, list) else target(value)
             for name, value in spec.links(row).items()}
    if row.kind == 'GSMPointCoord':
        # A formula-driven zero has an identity. A static zero in a snapshot does not.
        # Check each representation before comparing XYZ references and their live values.
        coords = spec.links(row)['Values']
        ids = {i for _, i in coords if i is not None}
        operand, code, data = spec.fields(row)['Values']
        if operand not in (ids or {len(coords)}):
            raise AssertionError(f'invalid coordinate identifier {operand}')
        fields['Values'] = len(coords), code, data
        links['Values'] = []
        for serial, ident in coords:
            value, driven = spec.number(spec.target(serial, ident))
            if (ident is not None) != (driven or value != 0):
                raise AssertionError(f'inconsistent coordinate identity for {serial}')
            links['Values'].append((target(serial), value))
    number, _ = reader.compact(row.head, len(row.head) - 1)
    end = row.end[:1], len(row.end)
    if row.kind == 'LENGTH':
        # The last byte is the same for all lengths of a document and changes when CATIA edits it.
        name, at = spec.word(row.end, 3)
        end = row.end[:3], name, row.end[at:-1]
    # Native offset planes belong to a body. Encoded ones belong to a set.
    parents = [target(p)[0].replace('HybridBody', 'GSMTool') for p in row.parents]
    return dict(head=row.head[:2], kind=row.kind, role=row.role, type=spec.types[number - 1], fields=fields, links=links,
                parents=parents, end=end)


def records(kind, shape):
    store = datums.Geometry(0, b'\xea\x0f')
    store.block(datums.BLOCKS[kind](*((shape,) if kind == 'point' else shape)))
    return store.records


class Resolving(unittest.TestCase):
    def refuse(self, content, message):
        with self.assertRaisesRegex(ValueError, message):
            datums.resolve(content)

    def test_sample_geometry(self):
        (_, items), = datums.resolve(sample())
        shape = {d.key: d.shape for d in items}
        self.assertEqual(shape['axis'], ((0, 0, 0), (0, 0, 1), 14))
        self.assertEqual(shape['f1'], ((0, 0, 14), (1, 0, 0), (0, 1, 0)))
        self.assertEqual(shape['f3'], ((0, 0, 5), (1, 0, 0), (0, 1, 0)))
        origin, u, v = shape['f2']
        self.assertEqual((origin, u), ((0, 0, 0), (0, 0, 1)))
        self.assertAlmostEqual(v[0], 10 / math.sqrt(101), 15)

    def test_refuses_what_it_cannot_express(self):
        a, b = point('a', 0, 0, 0), point('b', 5, 0, 0)
        line = dict(id='l', name='l', type='line', **{'from': 'a', 'to': 'b'})
        cases = [
            ([point('a', 0, 0, math.nan)], 'finite'), ([point('a', 0, 0, 2e6)], 'finite'), ([point('a', 0, 0, True)], 'finite'),
            ([point('a', 0, 0)], 'x, y, z'), ([a, a], 'duplicate'), ([a, point('b', 0, 0, 0, name='a')], 'duplicate name'),
            ([point('xy', 0, 0, 0)], 'reserved'), ([a, line, b], 'later item'), ([a, dict(b, at=[0, 0, 0]), line], 'coincide'),
            ([a, b, line, dict(id='p', name='p', type='plane', normal='a', at='a')], 'not a line'),
            ([a, b, point('c', 9, 0, 0), dict(id='p', name='p', type='plane', through=['a', 'b', 'c'])], 'collinear'),
            ([dict(a, color='red')], 'unsupported definition'), ([dict(id='s', name='s', type='spline', through=['a'])], 'unsupported'),
            ([dict(a, name='two\nlines')], 'printable'), ([dict(a, name='a\\X')], 'backslash'),
            ([dict(a, name='a`')], 'backquote'), ([dict(a, name='\U0001f527')], 'above'),
            ([dict(a, name='孔'*170 + 'abc')], '512 bytes'), ([dict(a, label=1)], 'label'),
            ([], 'at least one item')]
        for items, message in cases:
            with self.subTest(message=message, items=items):
                self.refuse(skeleton(('Set', items)), message)
        self.assertTrue(datums.resolve(skeleton(('Set', [dict(a, name='孔'*170 + 'ab')]))))
        self.refuse(dict(sample(), version=2), 'version 1')
        self.refuse(dict(sample(), extra=1), 'only version')
        self.refuse(skeleton(('Set', [a]), ('Set', [b])), 'duplicate set name')


    def test_normal_planes_take_any_direction(self):
        ways = [(0, 0, 1), (0, 0, -1), (1, 0, 0), (-1, 0, 0), (0, -1, 0), (3, -4, 0), (1, 2, -2), (1e-9, 0, 1), (-7, .01, .02)]
        for way in ways:
            content = skeleton(('Set', [
                point('a', 5, 6, 7), point('b', *(x + 10*w for x, w in zip((5, 6, 7), way))),
                dict(id='l', name='l', type='line', **{'from': 'a', 'to': 'b'}),
                dict(id='p', name='p', type='plane', normal='l', at='b'),
                dict(id='o', name='o', type='plane', **{'from': 'p', 'offset': -3})]))
            (_, (_, _, line, plane, moved)), = datums.resolve(content)
            origin, u, v = plane.shape
            for value, expected in ((u, 1), (v, 1)):
                self.assertAlmostEqual(math.hypot(*value), expected, 14)
            for x, y in zip(datums.cross(u, v), line.shape[1]):
                self.assertAlmostEqual(x, y, 14)
            for x, y, w in zip(moved.shape[0], origin, line.shape[1]):
                self.assertAlmostEqual(x, y - 3*w, 12)
        self.assertEqual(datums.in_plane((0., 0., 1.)), datums.PART_PLANES['xy'][1:])  # As in native files.


class Naming(unittest.TestCase):
    def test_design_ids_and_labels_reach_the_skeleton(self):
        def node(key, op, inputs=(), label=None, **args):
            frame = dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1])
            return dict(id=key, id_source='name' if label else 'auto', op=op, inputs=list(inputs), params=args, frame=frame,
                        parameter_refs={}, **(dict(label=label) if label else {}))

        # One cutter used twice, below a section label that covers both cuts.
        record = dict(version=2, engine='Model', parameters=[], root='n7', nodes=[
            node('n1', 'box', width=90, depth=50, height=8), node('n2', 'translate', ['n1'], '底板', x=-45, y=-25, z=0),
            node('drill', 'cylinder', label='钻头', radius=3, height=12),
            node('n3', 'translate', ['drill'], '安装孔', x=-30, y=0, z=-1),
            node('n4', 'cut', ['n2', 'n3']), node('n5', 'translate', ['drill'], '安装孔', x=30, y=10, z=-1),
            node('n7', 'cut', ['n4', 'n5'])])
        content = design_skeleton(*compile_design(record))
        (title, items), = datums.resolve(content)
        self.assertEqual(title, 'Design references')
        self.assertEqual([i.name for i in items if i.kind == 'line'], ['底板 axis', '安装孔 axis', '安装孔 (2) axis'])
        self.assertEqual([i.key for i in items if i.kind == 'line'], ['n2/n1.axis', 'n4/n3/drill.axis', 'n7/n5/drill.axis'])
        self.assertEqual(items[-1].shape[0], (30, 10, 8))
        self.assertEqual((items[-1].name, items[-1].label), ('安装孔 (2) plane', '安装孔'))


    def test_generated_names_keep_labels_and_stay_distinct(self):
        long = 'Bearing seat for the rear output shaft, Ø12 H7: "machined" after welding & 去毛刺'
        labels = [long, long, 'Rib', 'rib', 'Rib (2)', 'A\\B', 'A_B', '\U0001f527 tool', '孔'*200, '孔'*200 + 'a']

        def names(chosen):
            features = [Feature('Pad', 'box', (9, 9), 4)] * len(chosen)
            edits = [dict(source_id=f'n{i}', operation_id=f'n{i}', transform_ids=[]) for i in chosen]
            content = design_skeleton(features, dict(features=edits, sources={f'n{i}': dict(label=labels[i]) for i in chosen}))
            (_, items), = datums.resolve(content)  # Checks length, characters and that names differ.
            self.assertEqual([d.label for d in items[::4]], [labels[i] for i in chosen])
            return {i: d.name.removesuffix(' low') for i, d in zip(chosen, items[::4])}

        found = names(range(len(labels)))
        self.assertEqual([found[i] for i in (0, 1, 2, 3, 4, 6)], [long, long + ' (2)', 'Rib', 'rib (2)', 'Rib (2) (2)', 'A_B'])
        self.assertEqual(len({name.casefold() for name in found.values()}), len(labels))
        for i in (5, 7, 8, 9):
            self.assertRegex(found[i], '#[0-9a-f]{6}$')
            self.assertEqual(names([i])[i], found[i])  # Other features and their order do not matter.
        self.assertTrue(found[8].startswith('孔'*160))


class Encoding(unittest.TestCase):
    def test_features_survive_a_complete_stream(self):
        for seed in range(20):
            content = random_skeleton(seed)
            # More than 202 names need the long form of dictionary references.
            spec, placed, roots = encode(content, [f'filler {i}' for i in range(seed * 15)])
            found = reader.Features(spec.dump())
            self.assertEqual(found.words, spec.words)
            for (serial, ident), group in zip(roots, content['sets']):
                self.assertEqual(found.alias(found.rows[serial]), group['name'])
                members = found.links(found.rows[serial])['_FtrList']
                self.assertEqual([found.alias(found.target(*m)) for m in members], [i['name'] for i in group['items']])
            idents = [r.ident for r in found.rows.values() if r.ident]
            self.assertEqual(len(idents), len(set(idents)))

    def test_creation_counters_are_unique(self):
        found = features(encode(random_skeleton(3))[0])
        ticks = [row.head[row.head.index(b'\xea') + 5:][:6] for row in found.rows.values() if row.head]
        self.assertGreater(len(ticks), 50)
        self.assertEqual(len(ticks), len(set(ticks)))

    def test_geometry_numbers(self):
        # The third form holds the software level 4074 of generated bodies that B33 saved again.
        for data, value in ((b'\x0d', 3), (b'\x04\x40', 64), (b'\xf4\xea', 4074), (b'\x08\x98\x2a', 10904)):
            self.assertEqual(reader.Geometry.scalar(data, 0), (value, len(data)))

    @unittest.skipUnless(CHECKOUT, 'CATRE_CHECKOUT is not set')
    def test_geometry_counters_skip_zero_bytes(self):
        self.assertEqual(part.number_bytes(512), b'\x10\2')  # As in native files.
        for n in (0, 127, 128, 255, 256, 257, 511, 512, 65280, 65535):
            data = part.number_bytes(n)
            self.assertEqual(reader.Geometry.counter(data, 0), (n, len(data)))
            self.assertEqual(part.number_at(data, 0), (n, len(data)))
        with self.assertRaisesRegex(ValueError, 'too many'):
            part.number_bytes(65536)

    def test_dictionary_texts_of_any_length(self):
        self.assertEqual(datums.dictionary_text(b''), b'\1')
        self.assertEqual(datums.dictionary_text(b'x'*44)[:1], b'\x2d')  # Longest native text of this form.
        for size in (52, 64):  # Native texts of the long form.
            self.assertEqual(datums.dictionary_text(b'x'*size)[:5], b'\0' + datums.u32(size))
        # Lengths count bytes, not characters, around every change of the length bytes.
        words = [('孔'*171)[:n // 3] + 'x'*(n % 3) for n in (1, 43, 44, 45, 46, 51, 52, 127, 128, 254, 255, 256, 257, 512)]
        words += ['x'*n for n in (44, 45, 252, 256, 65536)]
        self.assertEqual(reader.Features(encode(sample(), words)[0].dump()).words[4:4 + len(words)], words)
        with self.assertRaisesRegex(ValueError, 'short form'):
            reader.Features.dictionary(b'\x82\x41' + b'x'*64)

    def test_missing_empty_type_name_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'empty name'):
            datums.append_sets(datums.Spec(HEAD, words=['a'], descriptors=list(BASE_TYPES)), datums.resolve(sample()), planes=PLANES)

    def test_geometry_reads_back(self):
        for seed in range(20):
            items = [d for _, group in datums.resolve(random_skeleton(seed)) for d in group]
            data, count, last, bodies = datums.geometry(items, 300, b'\xea\x0f')
            store = object.__new__(reader.Geometry)
            store.modern, store.records, tag, at = False, {}, 300, 0
            while at < len(data):
                size, tag = data[at + 3], tag + (data[at + 4] >> 2)
                store.records[tag] = reader.Record(tag, data[at + 2], data[at + 5:at + 5 + size], data[at:at + 5 + size])
                at += 5 + size
            self.assertEqual((len(store.records), max(store.records)), (count, last))
            for datum, (body, cells) in zip(items, bodies):
                shape, tags = getattr(store, datum.kind)(body)
                self.assertEqual((shape, sorted(tags)), (datum.shape, sorted(t for t, _ in cells)))


def natives():
    """Distinct native samples, including validation packages without a release prefix."""
    found = {path.name: path.read_bytes() for path in DESIGN.glob('M-00[14]/*.CATPart')}
    for path in sorted((DESIGN / 'M-004').glob('*.zip')):
        with zipfile.ZipFile(path) as archive:
            found.update({f'{path.stem}/{name}': archive.read(name) for name in archive.namelist()
                          if name.endswith('.CATPart') and 'offline' not in name})
    return list({hashlib.sha256(data).digest(): (name, data) for name, data in found.items()}.values())


@unittest.skipUnless((DESIGN / 'M-004').is_dir(), 'no local CATIA evidence directory')
class Native(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.files = [(name, reader.read(data)) for name, data in natives()]
        if not cls.files:
            raise unittest.SkipTest('no native CATPart samples')

    def test_reader_accepts_every_file(self):
        found = Counter(item['type'] for _, doc in self.files for group in doc.sets for item in group['items'])
        self.assertGreater(min(found['point'], found['line'], found['plane']), 100)

    def test_last_byte_of_lengths_is_a_document_property(self):
        for name, doc in self.files:
            lengths = [r for r in doc.spec.rows.values() if r.kind == 'LENGTH' and r.end[:2] == b'\x84\x96']
            self.assertLessEqual(len({r.end[-1] for r in lengths}), 1, name)

    def test_type_descriptors(self):
        stored = {t for _, doc in self.files for t in doc.spec.types}
        places = {t[t.index(b'\xe5') + 7:][:16]: t[:t.index(b'\xe5')] for t in stored}
        for kind, (family, _) in layout.TYPES.items():
            self.assertIn(datums.descriptor(kind, places[bytes.fromhex(layout.FAMILIES[family][0])]), stored, kind)

    def test_encoded_snapshot_matches_native_geometry_and_static_definitions(self):
        compared = Counter()
        for name, doc in self.files:
            native = doc.spec
            entries = [item for group in doc.sets for item in group['items']]
            # Offset planes occur only as sketch supports outside the sets.
            finder = reader.Skeleton(doc)
            finder.shapes.update({int(i['id']): self.shape(doc, i) for i in entries})
            finder.names.update({int(i['id']): i['id'] for i in entries})
            for row in list(native.rows.values()):
                if row.kind == 'GSMPlaneOffset' and native.links(row)['RefPlane'] in finder.shapes:
                    entries.append(finder.item(native.rows[row.parents[0]]))
            if not entries:
                continue
            entries = [dict(item, name=str(n)) for n, item in enumerate(entries)]  # Native names can be longer.
            spec, placed, _ = encode(skeleton(('Native', entries)), types=native.types)
            ours = features(spec)
            for new in placed:
                old = native.rows[int(new.datum.key)]
                shown = doc.history.by_feature[old.serial].shown
                stored, made = [old], [ours.rows[new.serial]]
                for rows, source in ((stored, native), (made, ours)):
                    rows.append(source.rows[source.links(rows[0])['TypeObject']])
                    rows += [source.rows[s] for s, _ in source.links(rows[1]).get('Component', [])]
                self.assertEqual(len(stored), len(made))
                for a, b in zip(stored, made):
                    if a.serial in doc.driven:
                        continue
                    with self.subTest(file=name, object=a.serial, kind=a.kind):
                        self.assertEqual(describe(ours, b, shown), describe(native, a, shown))
                    compared[a.kind] += 1
                flat = reader_values(new.datum.shape)
                other = reader_values(self.shape(doc, dict(id=new.datum.key, type=new.datum.kind)))
                self.assertLessEqual(max(abs(x - y) for x, y in zip(flat, other)), 1e-12*max(1, *map(abs, flat)))
        self.assertGreater(compared['GSMPlaneOffset'], 10)
        self.assertGreater(compared['GSMPlaneNormal'], 5)
        self.assertGreater(compared['LENGTH'], 1000)

    @staticmethod
    def shape(doc, item):
        return getattr(doc.geometry, item['type'])(doc.history.by_feature[int(item['id'])].body)[0]

    def test_display_attributes(self):
        found = Counter()
        for _, doc in self.files:
            for kind, values in layout.VISIBLE.items():
                if all(name in doc.spec.words for name, _ in values):
                    spec = datums.Spec(HEAD, words=list(doc.spec.words))
                    data = datums.compact(len(values)) + b''.join(spec.ref(k) + bytes.fromhex(v) for k, v in values)
                    found[kind] += doc.spec.display.count(data)
        self.assertGreater(min(found[k] for k in layout.VISIBLE), 0)

    def test_record_order_flags_and_boxes(self):
        compared = 0
        for name, doc in self.files:
            for group in doc.sets:
                for item in group['items']:
                    body = doc.history.by_feature[int(item['id'])].body
                    made = records(item['type'], self.shape(doc, item))
                    stored = [doc.geometry.records.get(body - 1 + i) for i in range(len(made))]
                    if None in stored or stored[0].kind != made[0][2]:
                        continue  # An edited datum may refer to a curve that is stored elsewhere.
                    order = [(r[2], r[1]) for r in made]
                    self.assertEqual([(r.kind, r.raw[1]) for r in stored], order, name)
                    if item['type'] != 'plane':
                        self.assertEqual(doc.geometry.body(body)[1], struct.unpack('<6f', made[1][12:36]), name)
                    compared += 1
        self.assertGreater(compared, 1000)


def reader_values(shape):
    return [x for part in shape for x in (part if isinstance(part, tuple) else (part,))]


@unittest.skipUnless(CHECKOUT, 'CATRE_CHECKOUT is not set')
class Joining(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pad, cylinder = Feature('Pad', 'box', (100., 60.), 14.), Feature('Pad', 'cylinder', (30.,), 20.)
        window, boss = Feature('Pocket', 'box', (20., 10.), 6.), Feature('Pad', 'box', (20., 10.), 6.)
        shifted = Feature('Pad', 'box', (120., 70.), 20., 40., -15., -5.75)

        def cut(x, y, r=5., height=14., start=0, kind='Pocket'):
            return Feature(kind, 'cylinder', (r,), height, x, y, start)

        # Every layout of the writer: other object lists, identifier gaps, several solids, moved origins.
        cls.solids = {name: generate(features, **options)[0] for name, features, options in (
            ('pad', [pad], {}), ('cylinder', [cylinder], {}), ('window', [pad, window], {}), ('boss', [pad, boss], {}),
            ('pockets', [pad, cut(-20, 0), cut(20, 5, 4., 6.), cut(0, 9, 2., 5., 9.)], {}),
            ('moved', [shifted, cut(50., -5., 4., 20., -5.75), cut(20., -20., 6., 7., 7.25)], {}),
            ('mounting', [pad, window, cut(-35, -20), cut(35, 20)], {}),
            ('hole', [pad, cut(20, 5)], dict(native_holes=True)), ('counterbore', [pad, cut(10, 4, 3., 10.), cut(10, 4, 6., 5.)], {}),
            ('pocket and hole', [pad, cut(0, 0, 8., 6.), cut(20, 10)], dict(legacy_layout=True)))}

    def test_every_solid_layout_keeps_its_records(self):
        for name, base in self.solids.items():
            for content in (sample(), random_skeleton(len(name), 3, 25)):
                with self.subTest(solid=name, sets=len(content['sets'])):
                    before = copy.deepcopy(content)
                    data, info = part.attach(base, content)
                    self.assertEqual(content, before)
                    self.assertEqual(part.attach(base, content)[0], data)
                    wanted = [(group['name'], item['name'], item['id']) for group in content['sets'] for item in group['items']]
                    self.assertEqual([(d['set'], d['name'], d['id']) for d in info['datums']], wanted)
                    rows = reader.read(data).spec
                    self.assertEqual([rows.alias(rows.rows[d['object']]) for d in info['datums']], [w[1] for w in wanted])
                    for d in info['datums']:
                        child = rows.rows[rows.links(rows.rows[d['object']])['TypeObject']]
                        stored = {rows.rows[s].role: rows.number(rows.rows[s])[0] for s, _ in rows.links(child).get('Component', [])}
                        self.assertEqual({k: v for k, v in stored.items() if d['type'] != 'line'}, d['parameters_mm'])

    def change(self, base, name, old, new, count=-1):
        """The same document with other bytes in one stream."""
        stream = reader.streams(base)
        self.assertIn(old, stream[name])
        return part.rebuild(base, {part.locate(read_regions(base), stream)[name]: stream[name].replace(old, new, count)})

    def test_versions_come_from_the_solid(self):
        u32, component = datums.u32, bytes.fromhex(layout.ALGORITHMS['d'][0])
        base = self.solids['pockets']
        level = reader.Features(reader.streams(base)['spec']).versions()[component.hex()]
        # A made-up level in both streams reaches every new object. Nothing else changes.
        old, new = struct.pack('<H', level), struct.pack('<H', 1234)
        other = self.change(base, 'spec', component + u32(level), component + u32(1234))
        other = self.change(other, 'geometry', old, new)
        made = reader.read(part.attach(other, sample())[0])
        self.assertEqual(made.spec.versions()[component.hex()], 1234)
        bodies = [made.history.by_feature[int(i['id'])].body for i in made.sets[0]['items']]
        self.assertEqual({made.geometry.records[b].data[-2:] for b in bodies}, {new})

    def test_unknown_layouts_are_refused(self):
        base, u32 = self.solids['pockets'], datums.u32
        component = bytes.fromhex(layout.ALGORITHMS['d'][0])
        level = reader.Features(reader.streams(base)['spec']).versions()[component.hex()]
        cases = {
            'several versions': ('spec', component + u32(level), component + u32(level + 1), 1),
            'names no version': ('spec', component, bytes(16)),
            'unknown algorithm list': ('spec', b'\x81\x4e' + bytes.fromhex(layout.ALGORITHMS['b'][0]),
                                       b'\x81\x4f' + bytes.fromhex(layout.ALGORITHMS['b'][0])),
            'no single shape catalog': ('spec', bytes.fromhex(layout.FAMILIES['shape'][0]), bytes(16)),
            'LENGTH belongs to another catalog': ('spec', bytes.fromhex(layout.FAMILIES['literal'][0]), bytes(16)),
            'unknown feature list': ('spec', b'OSMX\xa4', b'OSMX\xa5'),
            'geometry is not in the generated layout': ('geometry', b'\xb5\x77', b'\xb5\x78', 1),
            'different software levels': ('geometry', struct.pack('<H', level), struct.pack('<H', level + 1), 1),
            'history is not in the generated layout': ('history', b'\x0d\0\1', b'\x0e\0\1'),
            'unexpected list of visible bodies': ('visible', bytes(16), bytes(15) + b'\1')}
        for message, (name, *change) in cases.items():
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                part.attach(self.change(base, name, *change), sample())

    def test_release_texts_are_kept_but_not_compared(self):
        base = self.solids['moved']
        regions, stream = read_regions(base), reader.streams(base)
        index = part.locate(regions, stream)
        texts = {'spec': (b'V5R21SP0HF0 built on 04-14-2011', b'V5R99SP7HF3 built on 01-02-2034'),
                 'geometry': (b'2011Spring@3ds.com', b'2034Autumn@3ds.com')}

        def renamed(data, streams):
            changes = {}
            for name, (old, new) in texts.items():
                self.assertIn(old, streams[name])
                changes[index[name]] = streams[name].replace(old, new)
            return part.rebuild(data, changes)

        made, _ = part.attach(base, sample())
        other, info = part.attach(renamed(base, stream), sample())
        self.assertEqual(other, renamed(made, reader.streams(made)))
        self.assertTrue(info['base_release'].startswith('V5R99SP7HF3'))

    def test_other_documents_are_refused(self):
        data, _ = part.attach(self.solids['pad'], sample())
        with self.assertRaisesRegex(ValueError, 'mode tables'):
            part.attach(data, sample())  # Has sets already.
        with self.assertRaisesRegex(ValueError, 'empty'):
            part.attach(self.solids['pad'], skeleton())

    @unittest.skipUnless((DESIGN / 'M-004' / 'B33-lab.zip').exists(), 'no local B33 files')
    def test_native_skeleton_of_the_same_solid(self):
        """B33 saved this generated plate again after a session added a skeleton."""
        with zipfile.ZipFile(DESIGN / 'M-004' / 'B33-lab.zip') as archive:
            native, base = (archive.read(f'{folder}/bore.CATPart') for folder in ('assembly', 'offline'))
        content = dict(skeleton(), sets=reader.read(native).sets)
        part.attach(base, content)
        for _, data in natives():  # Another layout of the streams.
            with self.assertRaises(ValueError):
                part.attach(data, sample())

    def test_reader_detects_single_changes(self):
        twins = skeleton(('Set', [
            point('a', 3, 4, 5), point('twin', 3, 4, 5), point('b', 3, 4, 9),
            dict(id='l', name='l', type='line', **{'from': 'a', 'to': 'b'}),
            dict(id='p', name='p', type='plane', through=['a', 'b', 'q']),
            dict(id='o', name='o', type='plane', **{'from': 'p', 'offset': 2.5})]))
        twins['sets'][0]['items'].insert(3, point('q', 8, 4, 5))
        base = self.solids['pockets']
        data, _ = part.attach(base, twins)
        found, regions = part.check(data, base, twins), read_regions(data)
        index = part.locate(regions, reader.streams(data))
        ids = {item['name']: int(item['id']) for item in found.sets[0]['items']}
        rows, steps = found.spec.rows, found.history.by_feature
        double, u32 = lambda v: struct.pack('<d', v), datums.u32
        line = found.spec.links(rows[ids['l']])['TypeObject']
        first, twin = rows[ids['a']], rows[ids['twin']]
        history = found.history.raw[steps[ids['l']].key]
        cases = {
            # The two points coincide, so only the references can reveal the exchange.
            'reference field': ('spec', rows[line].raw[0], datums.integer(first.ident), datums.integer(twin.ident)),
            'reference link': ('spec', rows[line].raw[1], datums.compact(first.serial), datums.compact(twin.serial)),
            'history input': ('history', history, u32(steps[first.serial].key), u32(steps[twin.serial].key)),
            'length': ('spec', None, b'\xe6' + double(9), b'\xe6' + double(8)),
            'point record': ('geometry', None, double(8) + double(4) + double(5), double(8) + double(4) + double(6)),
            'plane offset': ('spec', None, b'\xe6' + double(2.5), b'\xe6' + double(-2.5)),
            'visible body': ('visible', None, u32(steps[ids['q']].body), u32(1)),
            'mode owner': ('modes', None, u32(rows[ids['o']].ident), u32(7)),
            'part identifier': ('product', None, datums.integer(rows[2].ident + 1), datums.integer(rows[2].ident + 2))}
        for name, (slot, scope, old, new) in cases.items():
            with self.subTest(change=name):
                content = regions[index[slot]].payload
                start = content.index(scope) if scope else 0
                end = start + len(scope) if scope else len(content)
                self.assertIn(old, content[start:end])
                changed = content[:start] + content[start:end].replace(old, new, 1) + content[end:]
                broken = part.rebuild(data, {index[slot]: changed})
                with self.assertRaises(ValueError):
                    part.check(broken, base, twins)


if __name__ == '__main__':
    unittest.main()
