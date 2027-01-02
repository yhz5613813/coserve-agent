"""Encode points, lines and planes as V5 datum objects. Internal experiment.

Pure standard library, no CATIA session and no template. `resolve` checks a skeleton and
computes its geometry. `append_sets` adds one geometrical set per entry to the `Spec` of a
generated part. `geometry` writes the matching construction geometry. `b33_datums_part.py` joins
both to the part. `b33_datums_reader.py` reads the result back without importing this file.

`b33_datums_layout.py` holds the observed type and field codes. Nothing here depends on a release
name. The results have only been opened in V5-6R2023 SP4. A skeleton is a JSON object in millimetres:

    {"version": 1, "units": "mm", "sets": [{"name": "Skeleton", "items": [
      {"id": "a", "name": "Base", "type": "point", "at": [0, 0, 0]},
      {"id": "b", "name": "Top", "type": "point", "at": [0, 0, 14]},
      {"id": "axis", "name": "Axis", "type": "line", "from": "a", "to": "b"},
      {"id": "f1", "name": "Top plane", "type": "plane", "normal": "axis", "at": "b"},
      {"id": "f2", "name": "Section", "type": "plane", "through": ["a", "b", "c"]},
      {"id": "f3", "name": "Offset", "type": "plane", "from": "xy", "offset": 5}]}]}

Items may only refer to earlier items, or to the part planes xy, yz and zx. The number of sets
and items is free. `id` is the caller's own key and never enters the CATPart. CATIA shows `name`, so
names are unique in a set. An item may keep a longer text as `label`, for the caller only.
"""
from dataclasses import dataclass, field
import math
import struct

from b33_datums_layout import ALGORITHMS, FAMILIES, FEATURE, FEATURE_EXTRA, METHODS, SHORT_TEXT, TYPES, VISIBLE

LIMIT = 1e7  # Half extent of a construction plane, as in the part planes.
RESOLUTION = 1e-3  # Shortest accepted length, the V5 model resolution in mm.
MAX_COORDINATE = 1e6
NAME_BYTES = 512  # Safety limit for names in UTF-8, not a limit of the format.
PART_PLANES = {
    'xy': ((0., 0., 0.), (1., 0., 0.), (0., 1., 0.)),
    'yz': ((0., 0., 0.), (0., 1., 0.), (0., 0., 1.)),
    'zx': ((0., 0., 0.), (0., 0., 1.), (1., 0., 0.))}


def need(ok, message):
    if not ok:
        raise ValueError(message)


# --- Skeleton -------------------------------------------------------------------------

@dataclass(frozen=True)
class Datum:
    key: str
    name: str
    kind: str       # point, line, plane
    method: str     # coordinates, ends, normal, through, offset
    refs: tuple     # keys of the inputs, in feature order
    values: tuple   # driving lengths
    shape: tuple    # (xyz), (origin, direction, length) or (origin, u, v)
    label: str = ''


def sub(a, b):
    return tuple(x - y for x, y in zip(a, b))


def dot(a, b):
    return math.fsum(x * y for x, y in zip(a, b))


def cross(a, b):
    return (a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0])


def in_plane(normal):
    """Right-handed in-plane directions. Native files only show the choice for +Z, which this rule repeats.

    CATIA may turn them within the plane when it updates the feature.
    """
    side = (1., 0., 0.) if abs(normal[0]) < .9 else (0., 1., 0.)
    u = unit(sub(side, tuple(dot(side, normal) * n for n in normal)))
    return u, unit(cross(normal, u))


def unit(v):
    size = math.hypot(*v)
    # Rounding noise must not turn an axis-parallel direction into a general one.
    return tuple(0. if abs(x) < 1e-15 else math.copysign(1., x) if abs(abs(x) - 1) < 1e-15 else x
                 for x in (c / size for c in v))


def number(value, what):
    need(type(value) in (int, float) and math.isfinite(value) and abs(value) <= MAX_COORDINATE,
         f'{what}: expected a finite value within {MAX_COORDINATE:g} mm')
    return float(value) + 0.  # Drops the sign of negative zero.


def plain(char):
    """CATIA puts a backslash between the parts of a parameter name and backquotes around names in formulas."""
    return char.isprintable() and char <= '\uffff' and char not in '\\`'


def text(value, what):
    need(isinstance(value, str) and value and value == value.strip() and all(map(plain, value)),
         f'{what}: expected printable text without backslash, backquote or characters above U+FFFF')
    need(len(value.encode('utf-8')) <= NAME_BYTES, f'{what}: name exceeds {NAME_BYTES} bytes in UTF-8')
    return value


def resolve(skeleton):
    """Validate everything and return [(set name, [Datum])]. Raises on the first problem."""
    need(isinstance(skeleton, dict) and skeleton.get('version') == 1 and skeleton.get('units') == 'mm',
         'expected skeleton version 1 in mm')
    need(set(skeleton) == {'version', 'units', 'sets'} and isinstance(skeleton['sets'], list),
         'expected only version, units and sets')
    done, result, titles = {}, [], set()

    def use(key, kind, owner):
        need(isinstance(key, str), f'{owner}: reference must be an id')
        if kind == 'plane' and key in PART_PLANES:
            return PART_PLANES[key]
        need(key in done, f'{owner}: unknown or later item {key!r}')
        need(done[key].kind == kind, f'{owner}: {key!r} is not a {kind}')
        return done[key].shape

    for group in skeleton['sets']:
        need(isinstance(group, dict) and set(group) == {'name', 'items'} and isinstance(group['items'], list)
             and group['items'], 'each set needs a name and at least one item')
        title = text(group['name'], 'set name')
        need(title not in titles, f'duplicate set name {title!r}')
        titles.add(title)
        members, names = [], set()
        for item in group['items']:
            need(isinstance(item, dict), 'items must be objects')
            key = item.get('id')
            need(isinstance(key, str) and key, 'each item needs an id')
            need(key not in done and key not in PART_PLANES, f'duplicate or reserved id {key!r}')
            name = text(item.get('name'), key)
            need(name not in names, f'duplicate name {name!r} in {title!r}')
            names.add(name)
            label = item.get('label', name)
            need(isinstance(label, str), f'{key}: label must be text')
            fields = {k: v for k, v in item.items() if k not in ('id', 'name', 'type', 'label')}
            datum = Datum(key, name, item.get('type'), *define(item.get('type'), fields, key, use), label)
            done[key] = datum
            members.append(datum)
        result.append((title, members))
    return result


def define(kind, fields, key, use):
    """Return method, refs, values and shape of one item."""
    form = (kind, frozenset(fields))
    if form == ('point', {'at'}):
        need(isinstance(fields['at'], (list, tuple)) and len(fields['at']) == 3, f'{key}: expected x, y, z')
        at = tuple(number(v, key) for v in fields['at'])
        return 'coordinates', (), at, at
    if form == ('line', {'from', 'to'}):
        refs = fields['from'], fields['to']
        a, b = (use(r, 'point', key) for r in refs)
        length = math.dist(a, b)
        need(length >= RESOLUTION, f'{key}: end points coincide')
        return 'ends', refs, (), (a, unit(sub(b, a)), length)
    if form == ('plane', {'through'}):
        refs = fields['through']
        need(isinstance(refs, (list, tuple)) and len(refs) == 3, f'{key}: expected three points')
        a, b, c = (use(r, 'point', key) for r in refs)
        need(math.dist(a, b) >= RESOLUTION, f'{key}: first two points coincide')
        u = unit(sub(b, a))
        across = sub(c, a)
        across = sub(across, tuple(dot(across, u) * x for x in u))
        need(math.hypot(*across) >= RESOLUTION, f'{key}: points are collinear')
        # A second projection removes the residual of nearly collinear input.
        v = unit(across)
        return 'through', tuple(refs), (), (a, u, unit(sub(v, tuple(dot(v, u) * x for x in u))))
    if form == ('plane', {'normal', 'at'}):
        refs = fields['normal'], fields['at']
        line, at = use(refs[0], 'line', key), use(refs[1], 'point', key)
        return 'normal', refs, (), (at, *in_plane(line[1]))
    if form == ('plane', {'from', 'offset'}):
        base = use(fields['from'], 'plane', key)
        value = number(fields['offset'], key)
        at = tuple(p + value * n + 0. for p, n in zip(base[0], unit(cross(*base[1:]))))
        return 'offset', (fields['from'],), (value,), (at, *base[1:])
    raise ValueError(f'{key}: unsupported definition of {kind!r} by {sorted(fields)}')


# --- Tokens of the specification stream -------------------------------------------------

def u32(n):
    return struct.pack('<I', n)


def compact(n):
    if n < 80:
        return bytes([0x81 + n])
    if n < 5120:
        return bytes([0xd1 + n // 256, n % 256])
    return b'\x80' + u32(n)


def integer(n):
    return b'\x80' + u32(n)


def stamp(tick):
    return b'\x80' + tick.to_bytes(5, 'little')


def scalar(value):
    return {0: b'\xe8', 1: b'\xe7', -1: b'\xe9'}.get(value) or b'\xe6' + struct.pack('<d', value)


def frame(code, data):
    return b'|' + bytes([code]) + u32(len(data) + 6) + data


LITERAL_DATE = integer(int.from_bytes(bytes.fromhex(FAMILIES['literal'][1]), 'little'))


def descriptor(kind, place):
    """Type entry. `place` is the encoded place of its catalog in the document table."""
    family, type_id = TYPES[kind]
    catalog, date = FAMILIES[family]
    locator = b'\x12\x00\x02\x10' + bytes.fromhex(type_id)
    body = b'\x11\x03' + bytes.fromhex(catalog) + u32(len(locator)) + locator + b'\0\x0c' + bytes(10) + b'\x04'
    body += bytes.fromhex(date) + b'\xe6\x81'
    return place + b'\xe5' + u32(len(body) - 2) + body


def catalog(entry):
    """Catalog identifier in a type entry."""
    at = entry.index(b'\xe5') + 5
    need(entry[at:at + 2] == b'\x11\x03', 'unknown type entry')
    return entry[at + 2:at + 18].hex()


def dictionary_text(raw):
    """A length byte, or a zero and four length bytes. Counts are bytes of UTF-8."""
    return (bytes([len(raw) + 1]) if len(raw) <= SHORT_TEXT else b'\0' + u32(len(raw))) + raw


EMPTY = b'\xfe'


def field_bytes(code, value=EMPTY):
    return bytes.fromhex(code) + value


def reference(ident):
    return integer(ident) + field_bytes('e8d41737')


# --- Specification stream ---------------------------------------------------------------

@dataclass
class Spec:
    """An object list with its links, display attributes, type list and dictionary."""
    head: bytes  # start of the stream up to the dictionary offset
    words: list = field(default_factory=list)
    kinds: list = field(default_factory=list)
    descriptors: list = field(default_factory=list)
    objects: list = field(default_factory=list)
    links: list = field(default_factory=list)
    visuals: list = field(default_factory=list)
    serial: int = 1  # next free object number
    ident: int = 1   # next free object identifier
    tick: int = 1    # next free creation counter
    group: int = 1   # save group of new objects, in epoch seconds
    mark: int = 0x49  # last byte of every length, 0x49 in new documents
    versions: dict = field(default_factory=dict)  # algorithm versions of the document by component

    def ref(self, name):
        if name not in self.words:
            self.words.append(name)
        i = self.words.index(name)
        return bytes([0x34 + i]) if i < 202 else b'2' + u32(i + 1)

    def type(self, kind):
        family = TYPES[kind][0]
        if kind not in self.kinds:
            self.kinds.append(kind)
            self.descriptors.append(descriptor(kind, self.place(family)))
        i = self.kinds.index(kind)
        # The document may name this type itself, in a form of its own.
        need(catalog(self.descriptors[i]) == FAMILIES[family][0], f'{kind} belongs to another catalog')
        return compact(i + 1)

    def place(self, family):
        """Place of a catalog as the types of the document already use it."""
        found = {t[:t.index(b'\xe5')] for t in self.descriptors if catalog(t) == FAMILIES[family][0]}
        need(len(found) == 1, f'the document has no single {family} catalog')
        return found.pop()

    def algorithms(self, keys):
        entries = b''
        for component, version in (ALGORITHMS[k] for k in keys):
            version = self.versions.get(component, version)
            need(version is not None, f'the document names no version of algorithm {component}')
            entries += bytes.fromhex(component) + u32(version)
        return '_AlgorithmConfiguration', bytes.fromhex('83e8e00a37') + compact(len(entries) + 1) + b'\x81\x4e' + entries

    def fields(self, items):
        return b'\xfe'.join(self.ref(k) + v for k, v in items) + b'\xfe\xfe'

    def take(self, name, count=1):
        value = getattr(self, name)
        setattr(self, name, value + count)
        return value

    def row(self, kind, role, parents, serial, tick, owner, values, end, links=b'', visuals=()):
        """`owner` holds the bytes between the creation counter and the type of the object."""
        head = b'\0' + (b'\0' if kind == 'LENGTH' else b'\x08') + self.ref(kind) + self.ref(role)
        head += b'\xea' + u32(serial) + stamp(tick) + owner + b'\x03' + self.type(kind)
        lead = b'\x02' if kind == 'LENGTH' else b'\0'
        link = bytes([{1: 0x14, 2: 0x54}[len(parents)], 1]) + self.type(kind) + b''.join(map(compact, parents))
        shown = compact(len(visuals)) + b''.join(self.ref(k) + bytes.fromhex(v) for k, v in visuals)
        return (frame(5, lead + frame(6, head) + frame(7, values) + end),
                frame(9, link + frame(10, links + b'\xfe')), shown)

    def add(self, rows):
        for item, link, shown in rows:
            self.objects.append(item)
            self.links.append(link)
            self.visuals.append(shown)

    def owner(self, ident, ordinal=None):
        lead = b'' if ordinal is None else compact(ordinal)
        return lead + integer(ident) + integer(self.group) * 2

    def length(self, role, value, parent):
        """A driving length. Zero shares the catalog default and has no identifier of its own."""
        serial, ident = self.take('serial'), self.take('ident') if value else 0
        owner = integer(ident) + integer(self.group) if value else compact(0) + LITERAL_DATE
        end = bytes([0x84, 0x96, 0x82 if value else 0x81]) + self.ref('LENGTH') + scalar(value) + bytes([0x81, self.mark])
        return serial, ident, self.row('LENGTH', role, (parent,), serial, self.take('tick'), owner + LITERAL_DATE,
                                       b'\xfe', end)

    def dump(self):
        """Serialize as a complete stream."""
        # The object count is the highest object number.
        body = frame(12, compact(len(self.kinds)) + b''.join(self.descriptors)) + compact(self.serial - 1)
        body += frame(4, b''.join(self.objects) + b'\xde') + frame(8, b''.join(self.links))
        body += frame(11, b''.join(self.visuals)) + b'\xfe'
        words = compact(len(self.words))
        for name in self.words:
            words += dictionary_text(name.encode('utf-8'))
        return self.head + u32(len(self.head) + 4 + len(body)) + body + frame(2, words)


@dataclass(frozen=True)
class Placed:
    """Object numbers of a written datum, needed by the geometry and history streams."""
    datum: Datum
    serial: int
    ident: int
    owner: int


def append_sets(spec, sets, *, planes=None):
    """Append geometrical sets. `planes` maps xy, yz and zx to (serial, ident) of the part planes.

    Returns the written datums and [(serial, ident)] of the sets.
    """
    # The field codes below end with 0x37, a reference to the empty type name in this place.
    need(not sets or spec.words[3:4] == [''], 'expected the empty name as fourth dictionary entry')
    known = dict(planes or {})
    placed, roots, ordinals = [], [], {}

    def ordinal(kind):
        ordinals[kind] = ordinals.get(kind, 0) + 1
        return ordinals[kind]

    for title, members in sets:
        top, top_tick = spec.take('serial'), spec.take('tick', 3)
        rows, roster = [], []
        for datum in members:
            parent, child, mode, components, lengths, inputs = METHODS[datum.method]
            params = []
            feature = spec.serial + len(lengths)
            for role, value in zip(lengths, datum.values or (0.,) * len(lengths)):
                serial, ident, row = spec.length(role, value, feature + 1)
                params.append((serial, ident))
                rows.append(row)
            spec.take('serial', 2)
            tick = spec.take('tick', 11) + (1 if lengths else 0)
            inner, outer = spec.take('ident', 2), spec.ident - 1
            ids = [known[r] for r in datum.refs]
            values = [('VisuGraph', field_bytes('83e8c01c37', bytes.fromhex('8001000010'))),
                      ('Type', field_bytes('82e8d41c37', compact(mode))),
                      ('TypeObject', integer(inner) + field_bytes('e8d41a37')),
                      ('MMAlias', field_bytes('d4c9e8c01237', spec.ref(datum.name))),
                      *((name, field_bytes(code, *map(bytes.fromhex, value)))
                        for name, code, *value in FEATURE + FEATURE_EXTRA[datum.kind])]
            if datum.kind != 'point':
                values.insert(0, spec.algorithms('abcdef'))
            rows.append(spec.row(parent, parent, (top, 2), feature, tick, spec.owner(outer, ordinal(parent)),
                                 spec.fields(values), stamp(tick + 7), spec.ref('TypeObject') + compact(feature + 1),
                                 VISIBLE[datum.kind]))
            values = definition(datum.method, ids, params, spec) + [spec.algorithms(components)]
            rows.append(spec.row(child, child, (feature,), feature + 1, tick + 2, spec.owner(inner, 1),
                                 spec.fields(values), stamp(tick + 3), definition_links(spec, inputs, ids, params)))
            known[datum.key] = feature, outer
            roster.append((feature, outer))
            placed.append(Placed(datum, feature, outer, top))
        ident = spec.take('ident')
        values = [('_FtrList', integer(roster[-1][1]) + field_bytes('e8f41a37')),
                  ('MMAlias', field_bytes('d4c9e8c01237', spec.ref(title)))]
        links = spec.ref('_FtrList') + listing(roster)
        spec.add([spec.row('GSMTool', 'Open_body', (2, 2), top, top_tick, spec.owner(ident, ordinal('GSMTool')),
                           spec.fields(values), stamp(spec.take('tick', 2)), links)] + rows)
        roots.append((top, ident))
    return placed, roots


def listing(items):
    """Object numbers, each followed by its identifier. Zero means the catalog default."""
    return compact(len(items)) + b'\x81' + b''.join(
        compact(serial) + (integer(ident) if ident else b'\x81') for serial, ident in items)


def definition(method, ids, params, spec):
    refs = [reference(ident) for _, ident in ids]
    unset = field_bytes('81e9d4170437')
    if method == 'coordinates':
        own = [ident for _, ident in params if ident]
        # Promoting an implicit zero can assign X or Y an ID after Z.
        # The Values vector retains XYZ order independently of its header.
        operand = integer(max(own)) if own else compact(3)
        return [('Component', field_bytes('84e8e01a37')), ('Values', operand + field_bytes('e8f41737')),
                ('RefPoint', field_bytes('d686e9d4170437')), ('RefAxis', field_bytes('8074140000e9d4170437'))]
    if method == 'ends':
        return [('FirstPoint', refs[0]), ('Component', field_bytes('83e8e01a37')), ('SecondPoint', refs[1]),
                ('Support', unset), ('Length1', field_bytes('d713e8d41737')), ('Length2', field_bytes('d715e8d41737')),
                ('Formula', field_bytes('d716e9d4170437')), ('Infinite', field_bytes('da1be9d41c0437'))]
    if method == 'through':
        return [(f'Element{i}', r) for i, r in enumerate(refs, 1)]
    if method == 'normal':
        return [('Curve', refs[0]), ('OptionalAttrMap', field_bytes('8065140000e8e01c37', b'\x82\x81\x82')),
                ('RefPoint', refs[1]), ('Ratio', unset), ('RatioMode', field_bytes('81e9d4080437')),
                ('Orientation', field_bytes('81e9d41c0437'))]
    ident = params[0][1]
    distance = reference(ident) if ident else field_bytes('82e8d41737')
    return [('Component', field_bytes('82e8e01a37')), ('RefPlane', refs[0]), ('Distance', distance),
            ('Orientation', field_bytes('82e8d41c37', b'\x81'))]


def definition_links(spec, inputs, ids, params):
    names = [p[0] for p in params]
    plain = [(serial, 0) for serial in names]
    link = {name: spec.ref(name) + compact(serial) for name, (serial, _) in zip(inputs, ids)}
    if inputs == ():
        return spec.ref('Component') + listing(plain) + spec.ref('Values') + listing(params)
    if 'SecondPoint' in link:
        return (link['FirstPoint'] + spec.ref('Component') + listing(plain) + link['SecondPoint']
                + spec.ref('Length1') + compact(names[0]) + spec.ref('Length2') + compact(names[1]))
    if 'RefPlane' in link:
        return spec.ref('Component') + listing(plain) + link['RefPlane'] + spec.ref('Distance') + compact(names[0])
    return b''.join(link.values())


# --- Construction geometry ----------------------------------------------------------------

def doubles(*values):
    return struct.pack(f'<{len(values)}d', *values)


BODY = 0x5b


@dataclass
class Geometry:
    """Consecutive records. Links are stored as distances between record numbers."""
    tag: int  # last used number
    level: bytes  # software level that closes every body of the document
    records: list = field(default_factory=list)

    def block(self, items):
        """items: (name, kind, linked names, data, counted, flags). Returns {name: number}."""
        tags = {item[0]: self.tag + i for i, item in enumerate(items, 1)}
        for name, kind, refs, data, counted, flags in items:
            links = bytes([0x80 + len(refs)]) if counted else b''
            for other in refs:
                distance = tags[other] - tags[name]
                links += bytes([4*(distance - 1) + 3 if distance > 0 else 4*-distance + 1])
            payload = links + data + (self.level if kind == BODY else b'')
            self.records.append(bytes([0xb2, flags, kind, len(payload), 5]) + payload)
        self.tag += len(items)
        return tags


def bounds(*points):
    """Float box of a point or line. A line gets a margin that grows with its extent."""
    box = []
    for values in zip(*points):
        low, high = min(values), max(values)
        margin = (high - low + 1) * 1e-11 if len(points) > 1 else 0.
        box += [low - margin, high + margin]
    return struct.pack('<6f', *box)


def body(target, box=b''):
    return 'body', BODY, [target], u32(1) + bytes([bool(box)]) + box, True, 0x13


def at_parameter(name, curve_map, curve, value):
    return name, 6, [curve_map, curve], struct.pack('<dI', value, 1) * 2, True, 3


def point_block(at):
    return [('point', 2, [], doubles(*at), False, 3), body('use', bounds(at)),
            ('use', 0x64, ['vertex'], b'\3\0', False, 3), ('place', 5, ['point'], b'', True, 3),
            ('vertex', 0x5d, ['place'], b'\0', False, 3)]


def line_block(origin, direction, length):
    end = tuple(o + length*d for o, d in zip(origin, direction))
    return [('curve', 0x0e, [], doubles(*origin, *direction, 1., 0., length), False, 3),
            body('wire', bounds(origin, end)),
            ('wire', 0x5c, ['edge'], b'\x81' + struct.pack('<4H', 1, 1, 1, 3), True, 3),
            ('map', 0x24, ['curve'], b'\x0f' + doubles(0., length), True, 3),
            at_parameter('low', 'map', 'curve', 0.), at_parameter('high', 'map', 'curve', length),
            ('place0', 5, ['low'], b'', True, 3), ('place1', 5, ['high'], b'', True, 3),
            ('vertex0', 0x5d, ['place0'], b'\0', False, 3), ('vertex1', 0x5d, ['place1'], b'\0', False, 3),
            ('edge', 0x5e, ['vertex0', 'vertex1', 'low', 'high'], b'!', False, 3)]


def plane_record(origin, u, v):
    """Origin, zero flags of both in-plane directions, then their nonzero components."""
    flags = 0xc0 | sum(1 << i for i, x in enumerate((*u, *v)) if x == 0)
    return doubles(*origin) + bytes([flags]) + doubles(*(x for x in (*u, *v) if x))


def plane_block(origin, u, v):
    size = LIMIT
    sides = [(2, -size, -size, size), (1, size, -size, size),
             (0, 0., size, -1., 0., -size, size), (0, -size, 0., 0., -1., -size, size)]
    items = [('plane', 0x27, [], plane_record(origin, u, v), False, 3), body('shell')]
    items += [(f'side{i}', 0x18, ['plane'], struct.pack('<H', mode) + doubles(*args), False, 3)
              for i, (mode, *args) in enumerate(sides)]
    items += [('shell', 0x61, ['face'], b'\x13\xff\xff', True, 3),
              ('face', 0x5f, ['plane', 'loop'], b'\1\0', True, 0x83),
              ('loop', 0x62, [f'{part}{i}' for i in range(4) for part in ('side', 'edge')] + ['plane'],
               struct.pack('<BBI', 0x84, 0x41, 0x0fff), True, 3)]
    for i in range(4):
        before = f'high{(i - 1) % 4}'
        pair = [f'low{i}', before] if i == 0 else [before, f'low{i}']
        items += [(f'vertex{i}', 0x5d, [f'place{i}'], b'\0', False, 3), (f'place{i}', 5, pair, b'', True, 3),
                  (f'edge{i}', 0x5e, [f'vertex{i}', f'vertex{(i + 1) % 4}', f'low{i}', f'high{i}'], b'!', False, 3),
                  (f'map{i}', 0x24, [f'side{i}'], b'\x0f' + doubles(-size, size), True, 3),
                  at_parameter(f'low{i}', f'map{i}', f'side{i}', -size),
                  at_parameter(f'high{i}', f'map{i}', f'side{i}', size)]
    return items


BLOCKS = {'point': point_block, 'line': line_block, 'plane': plane_block}
# Topological cells of each body in stored order, with the label of its role.
CELLS = {'point': [('vertex', None)], 'line': [('edge', None), ('vertex1', 2), ('vertex0', 1)],
         'plane': [('edge3', 4), ('edge2', 3), ('edge1', 2), ('edge0', 1), ('face', None)]}


def geometry(datums, last, level):
    """Records after number `last`. Returns bytes, count, last number and (body, cells) per datum."""
    store, bodies = Geometry(last, level), []
    for datum in datums:
        shape = (datum.shape,) if datum.kind == 'point' else datum.shape
        tags = store.block(BLOCKS[datum.kind](*shape))
        bodies.append((tags['body'], [(tags[name], label) for name, label in CELLS[datum.kind]]))
    return b''.join(store.records), len(store.records), store.tag, bodies
