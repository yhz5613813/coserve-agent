"""Read points, lines and planes back from a CATPart, in the two stream layouts seen so far.

Generated parts use the older layout and V5-6R2023 saves the newer one. The marks at the start of
each stream tell them apart, never a release name. Any other layout is refused.

Internal experiment. Shares no code with the encoder and needs no other module. Every datum is
followed from its definition in the feature list to its history step and its stored geometry, and
each step has to agree. Prints a skeleton in the form that `b33_datums.py` accepts, with items
named by object number. Anything in a geometrical set that is not understood is listed, and
refused with `--strict`.
"""
import argparse
from collections import Counter
from dataclasses import dataclass, field
import json
import math
from pathlib import Path
import struct

LISTS = {'Component', 'Values', '_FtrList', '_ReferencePlanes', 'PartAlgoConfigs'}
STREAMS = {'product': 'CATProdCont', 'spec': 'CATPrtCont', 'geometry': 'CGMGeom', 'history': 'CATMFBRP',
           'visible': 'CATSeeBodyCont', 'modes': 'CATBRepModeContainer'}


class Unreadable(ValueError):
    """The document is damaged or its streams contradict each other."""


class Unknown(Exception):
    """A valid feature that this reader does not describe."""


def check(ok, message):
    if not ok:
        raise Unreadable(message)


def u16(data, at):
    return struct.unpack_from('<H', data, at)[0]


def u32(data, at):
    return struct.unpack_from('<I', data, at)[0]


# --- Container ----------------------------------------------------------------------------

def container(data):
    """[(name, content)] of all data streams, following the directories from the root."""
    big = lambda at, n: int.from_bytes(data[at:at + n], 'big')
    check(data[:8] == b'V5_CFV2\0' and data[-8:] == b'CB__END\0', 'not a V5 document')
    tail = big(8, 4)
    check(tail + big(12, 4) == len(data) and data[tail:tail + 15] == b'CATIA_V5 CB0001', 'damaged catalog')
    total, places = big(tail + 25, 2), {}
    # Every catalog row starts with this mark, its number and its kind, and ends with its extent.
    at = tail + 64
    for number in range(2, total + 1):
        mark = b'\0\0\x6a' + number.to_bytes(4, 'big')
        at = data.find(mark, at)
        check(at >= 0, f'catalog row {number} is missing')
        kind, size = big(at + 7, 2), big(at + 13, 4)
        check(data[at + 84] == 1 and big(at + 89, 4) == size and big(at + 85, 4) + size <= tail, 'damaged catalog row')
        places[number] = kind, big(at + 85, 4), size
        at += 97
    # Stream contents must fit in the document even if directory entries
    # overlap. Bound copies before materializing untrusted attachments.
    check(sum(size for kind, _, size in places.values() if kind != 1) <= len(data), 'oversized stream table')
    found, pending = [], [2]
    while pending:
        kind, start, size = places.pop(pending.pop())
        check(kind == 1 and big(start, 4) == size, 'damaged directory')
        at = start + 12
        count = big(start + 8, 4)
        check(count <= len(places) and count * 16 + 12 <= size, 'invalid directory count')
        for _ in range(count):
            length, child = big(at, 4), big(at + 4, 4)
            check(16 <= length <= start + size - at, 'invalid directory name length')
            name = data[at + 14:at + length - 2].decode('utf-16be').lstrip('\3\5')
            check(child in places, 'directory entry without data')
            if big(at + 8, 2) == 1:
                pending.append(child)
            else:
                _, begin, count = places.pop(child)
                found.append((name, data[begin:begin + count]))
            at += length
        check(at == start + size, 'damaged directory')
    check(not places, 'data outside the directories')
    return found


def streams(data):
    """The streams that describe a part, found through the container table of the document."""
    named = container(data)
    tables, content = [c for n, c in named if n == 'Data'], dict(named)
    check(len(tables) == 1, 'expected one container table')
    table, at, places = tables[0], 0, {}
    while at < len(table):
        name = table[at + 40:table.index(b'\0', at + 40)].decode('ascii')
        start = at + 40 + 8*u32(table, at + 36)
        places.setdefault(name, []).append('Cont_' + '_'.join(f'{n:x}' for n in struct.unpack_from('>4I', table, start)))
        check(u32(table, at + 4) > 0, 'damaged container table')
        at += 8*u32(table, at + 4)
    found = {}
    for key, name in STREAMS.items():
        check(len(places.get(name, ())) == 1 and places[name][0] in content, f'expected one {name}')
        found[key] = content[places[name][0]]
    return found


# --- Feature list ---------------------------------------------------------------------------

def compact(data, at):
    lead = data[at]
    if lead == 0x80:
        return u32(data, at + 1), at + 5
    if 0x81 <= lead <= 0xd0:
        return lead - 0x81, at + 1
    check(0xd1 <= lead <= 0xe4, f'unknown number {lead:#x}')
    return (lead - 0xd1) * 256 + data[at + 1], at + 2


def framed(data, at, code):
    check(data[at:at + 2] == bytes([0x7c, code]), f'expected section {code}')
    end = at + u32(data, at + 2)
    check(at + 6 <= end <= len(data), f'damaged section {code}')
    return at + 6, end


@dataclass
class Row:
    serial: int
    kind: str
    role: str
    ident: int | None
    parents: tuple
    head: bytes
    values: bytes
    end: bytes
    links: bytes
    raw: tuple  # object and link records as stored
    type: int = 0  # number of its type, counted from 1
    tick: int | None = None  # creation counter
    group: int = 0  # time of the save that created it


class Features:
    """Objects of one specification stream."""

    def __init__(self, data):
        check(data[:4] == b'OSMX' and data[4:7] in (b'\xa4\x82\0', b'\xa7\x82\0'), 'unknown feature list')
        self.modern = data[4] == 0xa7
        at = 11 + u32(data, 7)
        self.release = data[at + 1:at + data[at]].decode('ascii')
        at += data[at]
        lead = b'\xe7\x04LS=0' if self.modern else b'\xe7\x04'
        check(data[at:at + len(lead)] == lead, 'unknown feature list header')
        at += len(lead)
        self.head = data[:at]
        words_at, end = framed(data, u32(data, at), 2)
        check(end == len(data), 'data behind the dictionary')
        self.words = self.dictionary(data[words_at:end])
        start, end = framed(data, at + 4, 12)
        self.types, at = self.type_table(data[start:end]), end
        count, at = compact(data, at)
        start, end = framed(data, at, 4)
        objects = self.frames(data, start, end - 1, 5)
        check(data[end - 1] == 0xde, 'damaged object list')
        start, end = framed(data, end, 8)
        links = self.frames(data, start, end, 9)
        start, end = framed(data, end, 11)
        self.display = data[start:end]
        check(len(objects) == len(links) and data[end:end + 1] == b'\xfe' and end + 1 == words_at - 6,
              'object lists disagree')
        self.rows = {}
        for raw in zip(objects, links):
            row = self.row(raw)
            check(row.serial not in self.rows, 'duplicate object number')
            self.rows[row.serial] = row
        # Deleted objects leave gaps, so the stored count is the highest number in use.
        check(max(self.rows) == count, 'object count differs')

    @staticmethod
    def dictionary(data):
        count, at = compact(data, 0)
        words = []
        for _ in range(count):
            # Texts of 52 bytes or more were only seen in the long form. CATIA refused them in the short one.
            check(data[at] <= 52, 'long text in the short form')
            size, at = (data[at] - 1, at + 1) if data[at] else (u32(data, at + 1), at + 5)
            words.append(data[at:at + size].decode('utf-8'))
            at += size
        check(at == len(data), 'damaged dictionary')
        return words

    @staticmethod
    def type_table(data):
        count, at = compact(data, 0)
        types = []
        for _ in range(count):
            start = at
            _, at = compact(data, at)
            check(data[at] == 0xe5, 'damaged type')
            at += 7 + u32(data, at + 1)
            types.append(data[start:at])
        check(at == len(data), 'damaged type list')
        return types

    @staticmethod
    def frames(data, at, end, code):
        out = []
        while at < end:
            _, stop = framed(data, at, code)
            out.append(data[at:stop])
            at = stop
        check(at == end, 'damaged list')
        return out

    def word(self, data, at):
        index, at = (u32(data, at + 1) - 1, at + 5) if data[at] == 0x32 else (data[at] - 0x34, at + 1)
        check(0 <= index < len(self.words), 'unknown dictionary entry')
        return self.words[index], at

    def row(self, raw):
        item, link = raw
        if item[6] == 3:  # Short attribute record.
            kind, at = self.word(item, 7)
            role, at = self.word(item, at)
            check(item[at] == 0xea, 'damaged attribute')
            return Row(u32(item, at + 1), kind, role, None, (), item[7:], b'', b'', b'', raw)
        start, stop = framed(item, 7, 6)
        head = item[start:stop]
        start, end = framed(item, stop, 7)
        kind, at = self.word(head, 2)
        role, at = self.word(head, at)
        check(head[at] == 0xea, 'damaged object header')
        serial, at = u32(head, at + 1), at + 5
        check(head[at] == 0x80 or head[at:at + 2] == b'\xfe\xf6', 'unknown creation mark')
        tick = int.from_bytes(head[at + 1:at + 6], 'little') if head[at] == 0x80 else None
        at += 6 if head[at] == 0x80 else 18  # A counter, or a full identifier in edited files.
        if head[1] in (8, 12):
            _, at = compact(head, at)
        ident, at = compact(head, at)
        group, at = compact(head, at)
        _, at = compact(head, at)
        # The type is the final entry of the header and has to repeat in the link record.
        number, stop = compact(head, at + 1)
        check(stop == len(head), 'damaged object header')
        at = 8
        if link[6] & 4:
            check(0 < number <= len(self.types) and link[7] == 1, 'unknown link record')
            again, at = compact(link, 8)
            check(again == number, 'object type and link type differ')
        parents = []
        while link[at] != 0x7c:
            parent, at = compact(link, at)
            parents.append(parent)
        begin, stop = framed(link, at, 10)
        check(stop == len(link) and link[-1] == 0xfe, 'damaged link record')
        return Row(serial, kind, role, ident, tuple(parents), head, item[start:end], item[end:],
                   link[begin:-1], raw, number, tick, group)

    def fields(self, row):
        """{name: (type code, value)} of an object. Text and references stay encoded."""
        data, at, out = row.values, 0, {}
        while data[at] != 0xfe:
            name, at = self.word(data, at)
            check(name not in out, f'{row.kind} {row.serial}: repeated field {name}')
            operand, code = compact(data, at)
            stop = code + (4 if data[code] == 0xe9 else 3)
            type_name, start = self.word(data, stop)  # Empty for all but nested parameters.
            at = start
            if data[at] != 0xfe and data[code + 2] == 0x0a:  # Bytes, preceded by their number.
                size, at = compact(data, at)
                at += size + 1
            elif data[at] != 0xfe and data[code + 2] == 0x12:  # Text in the dictionary.
                _, at = self.word(data, at)
            while data[at] != 0xfe:
                at += {0xe6: 9, 0x80: 5}.get(data[at], 1)
            out[name] = operand, data[code:stop].hex() + ':' + type_name, data[start:at]
            at += 1 if at > start else 2  # An empty value is a mark of its own.
        check(at == len(data) - 1, f'{row.kind} {row.serial}: damaged fields')
        return out

    def versions(self):
        """{component: version} of the algorithms that all objects name. Each component needs a single version."""
        found = {}
        for row in self.rows.values():
            if row.kind == 'CATCatalogManager' or not row.values:
                continue  # The catalog manager holds a table of its own.
            field = self.fields(row).get('_AlgorithmConfiguration')
            if field is None or not field[2]:
                continue
            size, at = compact(field[2], 0)
            entries = field[2][at + 2:]
            check(field[2][at:at + 2] == b'\x81\x4e' and size == len(entries) + 1 and len(entries) % 20 == 0,
                  f'{row.kind} {row.serial}: unknown algorithm list')
            for i in range(0, len(entries), 20):
                component, version = entries[i:i + 16].hex(), u32(entries, i + 16)
                check(found.setdefault(component, version) == version, f'algorithm {component} has several versions')
        return found

    def alias(self, row):
        value = self.fields(row).get('MMAlias')
        return self.word(value[2], 0)[0] if value and value[2] else ''

    def links(self, row):
        """{name: object number, or [(object number, identifier or None)]}."""
        data, at, out = row.links, 0, {}
        while at < len(data):
            name, at = self.word(data, at)
            check(name not in out, f'{row.kind} {row.serial}: repeated link {name}')
            if name not in LISTS:
                shared = data[at] == 0xfd  # Followed by the name of a field in the linked object.
                out[name], at = compact(data, at + shared)
                at = self.word(data, at)[1] if shared else at
                continue
            count, at = compact(data, at)
            check(data[at] == 0x81, f'{row.kind} {row.serial}: unknown list')
            at, entries = at + 1, []
            for _ in range(count):
                serial, at = compact(data, at)
                ident, at = compact(data, at)
                entries.append((serial, ident or None))
            out[name] = entries
        return out

    def target(self, serial, ident=None):
        check(serial in self.rows, f'link to missing object {serial}')
        check(ident is None or self.rows[serial].ident == ident, f'object {serial}: identifier differs from its link')
        return self.rows[serial]

    def number(self, row):
        """Value of a driving parameter and whether a relation drives it."""
        end = row.end
        check(row.kind == 'LENGTH' and end[:2] == b'\x84\x96', f'parameter {row.serial}: unknown value')
        kind, at = self.word(end, 3)
        fixed = {0xe7: 1., 0xe8: 0., 0xe9: -1.}
        value = struct.unpack_from('<d', end, at + 1)[0] if end[at] == 0xe6 else fixed.get(end[at])
        check(kind == 'LENGTH' and value is not None, f'parameter {row.serial}: unknown value')
        return value, 'Valby' in self.links(row)


# --- Geometry -----------------------------------------------------------------------------------

@dataclass
class Record:
    tag: int
    kind: int
    data: bytes
    raw: bytes


class Geometry:
    """Numbered records of the exact geometry. Only those reached from a datum are decoded."""

    def __init__(self, data):
        check(data[:1] == b'\1' and u32(data, 1) == len(data) - 5, 'unknown geometry stream')
        at = 5
        for _ in range(2):
            size = u32(data, at)
            self.release = data[at + 4:at + 4 + size].decode('ascii')
            at += 4 + size
        self.modern = data[at] == 8
        lead = b'\x08\xb5\x75\xc1\x0f' if self.modern else b'\xb5\x77'
        check(data[at:at + len(lead)] == lead, 'unknown geometry header')
        # B33 stores an identifier of 18 bytes, a number and, after the record count, a zero.
        count, at = self.counter(data, at + len(lead) + 22*self.modern)
        check(not self.modern or data[at] == 0, 'unknown geometry header')
        number, at = self.counter(data, at + self.modern)
        self.shown = []
        for _ in range(number):
            body, at = self.counter(data, at)
            self.shown.append(body)
        check(data[at:at + 2] == b'\x17\0' or self.modern, 'unknown geometry header')
        at = data.index(b'\xa8\x06\x7a', at) + 3
        end = at + 8 + u32(data, at + 4)
        check(end + 12 + u32(data, at) <= len(data) and data[end] == 0x80, 'unknown geometry index')
        last, _ = self.counter(data, end + 1)
        at += 8
        self.stored, self.records, tag = data[at:end], {}, 0
        while at < end:
            start, lead = at, data[at]
            if 0xb2 <= lead <= 0xb5:
                width, size, at = lead - 0xb1, data[at + 3], at + 4
            else:
                check(0xa5 <= lead <= 0xa8, f'unknown geometry record {lead:#x}')
                width, size, at = lead - 0xa4, u32(data, at + 3), at + 7
            step = data[at] >> 2 if width == 1 else int.from_bytes(data[at + 1:at + width], 'little')
            check(step > 0, 'geometry number does not increase')
            tag, at = tag + step, at + width
            self.records[tag] = Record(tag, data[start + 2], data[at:at + size], data[start:at + size])
            at += size
        check(at == end and len(self.records) == count and tag <= last, 'geometry records and index disagree')

    @staticmethod
    def counter(data, at):
        """A number below 128, or its nonzero bytes behind a mark: 8 for the low, 16 for the high one."""
        lead = data[at]
        if lead >= 0x80:
            return lead - 0x80, at + 1
        check(lead in (0x08, 0x10, 0x18), f'unknown geometry counter {lead:#x}')
        value = data[at + 1:at + 1 + (lead == 0x18) + 1]
        return int.from_bytes(b'\0' + value if lead == 0x10 else value, 'little'), at + 1 + len(value)

    def get(self, tag, kind):
        check(tag in self.records and self.records[tag].kind == kind, f'geometry {tag}: expected record {kind:#x}')
        return self.records[tag]

    def links(self, record, count, at=0, counted=True):
        data, out = record.data, []
        if counted:
            check(data[at] == 0x80 + count, f'geometry {record.tag}: unexpected number of links')
            at += 1
        for _ in range(count):
            if data[at] & 3 == 3:
                out.append(record.tag + (data[at] >> 2) + 1)
                at += 1
            elif data[at] in (6, 10):
                # Long forward links retain the one-record bias. Dense
                # planar hole patterns can reach more than 255 rows ahead.
                width = 1 if data[at] == 6 else 2
                distance = data[at+1] if width == 1 else u16(data, at+1)
                out.append(record.tag + 1 + distance)
                at += 1 + width
            else:
                distance, at = self.scalar(data, at)
                out.append(record.tag - distance)
        return out, at

    @staticmethod
    def scalar(data, at):
        lead = data[at]
        if lead & 1:
            return lead >> 2, at + 1
        if lead & 15 == 4:
            return data[at + 1] + (lead >> 4) * 256, at + 2
        check(lead == 8, f'unknown geometry number {lead:#x}')
        return u16(data, at + 1), at + 3

    def body(self, tag):
        """Wire, vertex use or shell of a body, with its stored box."""
        record = self.get(tag, 0x5b)
        (target,), at = self.links(record, 1)
        if self.modern:
            count, at = self.scalar(record.data, at)
        else:
            count, at = u32(record.data, at), at + 4
        flag, at = record.data[at], at + 1
        box = struct.unpack_from('<6f', record.data, at) if flag else None
        at += 24 if flag else 0
        at = self.scalar(record.data, at)[1] if self.modern else at + 2  # Software level.
        check(count == 1 and flag in (0, 1) and at == len(record.data), f'geometry {tag}: unknown body')
        return target, box

    def vertex(self, tag):
        record = self.get(tag, 0x5d)
        (place,), at = self.links(record, 1, counted=False)
        check(record.data[at:] == b'\0', f'geometry {tag}: unknown vertex')
        return self.get(place, 5)

    def point(self, body):
        target, box = self.body(body)
        (vertex,), _ = self.links(self.get(target, 0x64), 1, counted=False)
        place = self.vertex(vertex)
        (point,), at = self.links(place, 1)
        data = self.get(point, 2).data
        check(at == len(place.data) and len(data) == 24, 'unknown point')
        at = struct.unpack('<3d', data)
        check(box is not None and box == struct.unpack('<6f', struct.pack('<6f', *(x for x in at for _ in 'lh'))),
              'box does not fit the point')
        return at, [vertex]

    def interval(self, map_tag, curve):
        """Range of the parameter map of an edge."""
        record = self.get(map_tag, 0x24)
        (base,), at = self.links(record, 1)
        check(base == curve, 'edge lies on another curve')
        check(record.data[at] == 0x0f, 'unknown parameter map')
        data = record.data[at + 1:]
        if not self.modern:
            return struct.unpack('<2d', data)
        if data == b'\x87':
            return -1e7, 1e7
        check(len(data) == {0x84: 17, 0x85: 9}.get(data[0]), 'unknown parameter map')
        return struct.unpack('<2d', data[1:]) if data[0] == 0x84 else (0., *struct.unpack('<d', data[1:]))

    def edge(self, tag):
        """Vertices, curve, range and parameter records of an edge."""
        record = self.get(tag, 0x5e)
        count = 5 if self.modern else 4
        links, at = self.links(record, count, counted=False)
        check(record.data[at:] == b'!', f'geometry {tag}: unknown edge')
        ends, sources, span = links[-4:-2], [], []
        for i, parameter in enumerate(links[-2:]):
            item = self.get(parameter, 6)
            (map_tag, curve), at = self.links(item, 2)
            limits, rest = self.interval(map_tag, curve), item.data[at:]
            if not self.modern:
                value, one, other, two = struct.unpack('<dIdI', rest)
                check(value == other == limits[i] and one == two == 1, 'edge end is not the end of its curve')
            elif rest in (b'\x88', b'\x84'):
                value = limits[rest == b'\x84']
            else:
                # An edited edge keeps its curve, so its own end may lie outside the stored limits.
                check(len(rest) == 10 and rest[0] == 0x80 and rest[9] == 5, 'unknown curve parameter')
                value, = struct.unpack('<d', rest[1:9])
            place = self.vertex(ends[i])
            check(parameter in self.links(place, place.data[0] - 0x80)[0], 'vertex is not the end of its edge')
            sources.append((map_tag, curve))
            span.append(value)
        check(sources[0] == sources[1] and (count == 4 or links[0] == sources[0][0]), 'edge ends lie on different curves')
        return ends, sources[0][1], tuple(span)

    def line(self, body):
        target, box = self.body(body)
        wire = self.get(target, 0x5c)
        (edge,), _ = self.links(wire, 1)
        (low, high), curve, span = self.edge(edge)
        data = self.get(curve, 0x0e).data
        check(len(data) == 72, 'unknown line')
        values = struct.unpack('<9d', data)
        origin, way, (low_end, length) = values[:3], values[3:6], span
        check(values[6] == 1 and values[7] == 0 == low_end and length > 0, 'unknown line range')
        check(self.modern or values[8] == length, 'line range differs from its edge')
        end = tuple(o + length*w for o, w in zip(origin, way))
        check(box is not None, 'line without box')
        for low_side, high_side, a, b in zip(box[::2], box[1::2], origin, end):
            slack = 1e-6*max(1, abs(a), abs(b))  # The box has single precision.
            check(abs(low_side - min(a, b)) <= slack and abs(high_side - max(a, b)) <= slack, 'box does not fit the line')
        return (origin, way, length), [edge, high, low]

    def plane(self, body):
        target, _ = self.body(body)
        (face,), _ = self.links(self.get(target, 0x61), 1)
        (surface, loop), _ = self.links(self.get(face, 0x5f), 2)
        parts, _ = self.links(self.get(loop, 0x62), 9)
        check(parts[-1] == surface, 'face boundary lies on another plane')
        edges, corners = parts[1:8:2], []
        for side, edge in zip(parts[0:8:2], edges):
            ends, curve, span = self.edge(edge)
            check(curve == side and span == (-1e7, 1e7)
                  and self.links(self.get(side, 0x18), 1, counted=False)[0] == [surface], 'unknown plane boundary')
            corners.append(ends)
        check(all(corners[i][1] == corners[(i + 1) % 4][0] for i in range(4)), 'plane boundary is open')
        return self.frame(self.get(surface, 0x27).data), [*edges[::-1], face]

    def frame(self, data):
        """Origin and in-plane directions. Zero components are only flagged."""
        if self.modern:
            flags, at = self.scalar(data, 0)
            check(flags & 0x1800 == 0x1800, 'unknown plane')
            layout = [(flags & 7, 0), (flags >> 4 & 7, flags & 8), (flags >> 8 & 7, flags & 0x80)]
        else:
            flags, at = data[24], 25
            check(flags & 0xc0 == 0xc0, 'unknown plane')
            layout = [(flags & 7, 0), (flags >> 3 & 7, 0)]
        values = list(struct.unpack(f'<{(len(data) - at) // 8}d', data[at:]))
        out = [] if self.modern else [struct.unpack_from('<3d', data)]
        for zero, implied in layout:
            out.append(tuple(0. if zero >> i & 1 else 1. if implied else values.pop(0) for i in range(3)))
            check(not implied or bin(zero).count('1') == 2, 'unknown plane direction')
        check(not values, 'unknown plane')
        return tuple(out)


# --- History, visibility and modes ------------------------------------------------------------------

@dataclass
class Step:
    key: int
    feature: int
    shown: int
    cells: tuple
    body: int
    inputs: tuple


class History:
    def __init__(self, data):
        version = u16(data, 0)
        check(version in (13, 16) and data[2] == 1, 'unknown history stream')
        self.last, at = u32(data, 3), 7 if version == 13 else 11
        self.steps, self.cells, self.raw = {}, {}, {}
        for kind in (2, 3):
            count, at = u32(data, at), at + 4
            for _ in range(count):
                mark, key, size = struct.unpack_from('<HII', data, at)
                check(mark == kind and key not in self.raw, 'damaged history record')
                item = data[at + 10:at + 10 + size]
                self.raw[key] = item
                if kind == 2:
                    self.steps[key] = self.step(key, item)
                else:
                    self.cells[key] = self.cell(item, version)
                at += 10 + size
        by_feature = Counter(s.feature for s in self.steps.values())
        self.by_feature = {s.feature: s for s in self.steps.values() if by_feature[s.feature] == 1}

    @staticmethod
    def step(key, item):
        _, _, _, four, feature, shown, count = struct.unpack_from('<BIIHIBI', item)
        at = 20 + 4*count
        cells = struct.unpack_from(f'<{count}I', item, 20)
        at += 2 + 4*u16(item, at)
        one, mark, body, inputs = struct.unpack_from('<HHIH', item, at)
        check((four, one, mark) == (4, 1, 4), 'unknown history step')
        return Step(key, feature, shown, cells, body, struct.unpack_from(f'<{inputs}I', item, at + 10))

    @staticmethod
    def cell(item, version):
        """Owner, role label and geometry number, or None for cells with other contents."""
        owner, parents, zero, size = struct.unpack_from('<IHBH', item)
        if parents or zero:
            return owner, None, None
        label = None
        if size:
            # A numbered face uses a length-prefixed ASCII decimal, not a
            # single digit. Leave other forms of role data uninterpreted.
            digits = item[13:9+size]
            if (not 5 <= size <= 14 or len(digits) != size-4 or not digits.isdigit()
                    or u32(item, 9) != len(digits) or len(item) < 22+size+(version == 16)):
                return owner, None, None
            label = int(digits)
        one, four, tag = struct.unpack_from('<HHI', item, 14 + size + (version == 16))
        return owner, label, tag if (one, four) == (1, 4) else None


def mode_vectors(data):
    out, at = [], 0
    while at < len(data):
        if len(out) == 8:
            check(u32(data, at) == 7, 'unknown mode tables')
            at += 4
        count = u32(data, at)
        check(at + 4 + 4*count <= len(data), 'damaged mode tables')
        out.append(struct.unpack_from(f'<{count}i', data, at + 4))
        at += 4 + 4*count
    check(len(out) == 15, 'unknown mode tables')
    return out


# --- Datums -----------------------------------------------------------------------------------------

def close(a, b, scale=1.):
    return all(abs(x - y) <= 1e-9*max(1., scale) for x, y in zip(a, b, strict=True))


def minus(a, b):
    return tuple(x - y for x, y in zip(a, b))


def along(at, way, length):
    return tuple(a + length*w for a, w in zip(at, way))


def inner(a, b):
    return sum(x*y for x, y in zip(a, b))


def normal_of(u, v):
    return u[1]*v[2] - u[2]*v[1], u[2]*v[0] - u[0]*v[2], u[0]*v[1] - u[1]*v[0]


@dataclass
class Document:
    spec: Features
    geometry: Geometry
    history: History
    sets: list = field(default_factory=list)
    unsupported: list = field(default_factory=list)
    driven: list = field(default_factory=list)
    hidden: list = field(default_factory=list)
    product: int = 0  # identifier of the product


class Skeleton:
    """Resolves the members of all geometrical sets."""

    def __init__(self, document):
        self.doc, self.spec = document, document.spec
        self.shapes, self.names = {}, {}
        planes = {'xy': ((1., 0., 0.), (0., 1., 0.)), 'yz': ((0., 1., 0.), (0., 0., 1.)),
                  'zx': ((0., 0., 1.), (1., 0., 0.))}
        for row in self.spec.rows.values():
            if row.kind == 'GSMPlane' and row.role.removesuffix('-plane') in planes:
                name = row.role.removesuffix('-plane')
                self.names[row.serial], self.shapes[row.serial] = name, ((0., 0., 0.), *planes[name])
                check(self.stored(row, 'plane')[0] == self.shapes[row.serial], f'{name} plane has moved')

    def stored(self, row, kind):
        """Geometry of a feature through its history step, with all numbers on the way."""
        step = self.doc.history.by_feature.get(row.serial)
        check(step is not None, f'object {row.serial} has no single history step')
        shape, cells = getattr(self.doc.geometry, kind)(step.body)
        found = [self.doc.history.cells.get(key) for key in step.cells]
        check([c and c[0] for c in found] == [step.key]*len(cells), f'object {row.serial}: cells of another step')
        labels = {'point': [None], 'line': [None, 2, 1], 'plane': [4, 3, 2, 1, None]}[kind]
        if row.role.endswith('-plane'):  # The part planes count their edges from 2.
            labels = [5, 4, 3, 2, None]
        # The order follows the record numbers and changes with edits.
        check({c[2]: c[1] for c in found} == dict(zip(cells, labels)), f'object {row.serial}: cells name other geometry')
        return shape, step

    def source(self, links, fields, name, kind):
        serial = links[name]
        row = self.spec.target(serial, fields[name][0])
        check(row.kind == kind, f'object {serial} is not a {kind}')
        if serial not in self.shapes:
            raise Unknown(f'depends on object {serial}')
        return serial

    def lengths(self, owner, serials, roles):
        rows = [self.spec.target(s) for s in serials]
        check([r.role for r in rows] == roles, f'object {owner.serial}: unexpected parameters')
        check(all(r.parents[:1] == (owner.serial,) for r in rows), f'object {owner.serial}: parameter of another object')
        values = [self.spec.number(r) for r in rows]
        self.doc.driven += [r.serial for r, (_, driven) in zip(rows, values) if driven]
        return [v for v, _ in values]

    def item(self, row):
        """Skeleton entry of a feature. Raises Unknown for definitions outside the supported ones."""
        spec, kinds = self.spec, {'GSMPoint': 'point', 'GSMLine': 'line', 'GSMPlane': 'plane'}
        if row.kind not in kinds:
            raise Unknown('feature type')
        kind, own = kinds[row.kind], spec.fields(row)
        child = spec.target(spec.links(row)['TypeObject'], own['TypeObject'][0])
        check(row.serial in child.parents, f'object {row.serial}: definition belongs to another object')
        mode = compact(own['Type'][2], 0)[0] if own['Type'][2] else 0
        read = {('GSMPointCoord', 0): self.coordinates, ('GSMLinePtPt', 0): self.ends,
                ('GSMPlane3Points', 1): self.through, ('GSMPlaneNormal', 6): self.normal,
                ('GSMPlaneOffset', 7): self.offset}.get((child.kind, mode))
        if read is None:
            raise Unknown(f'defined by {child.kind}, mode {mode}')
        fields, links = spec.fields(child), spec.links(child)
        entry, shape, inputs = read(child, fields, links, set(links))
        found, step = self.stored(row, kind)
        flat = [x for part in shape for x in (part if isinstance(part, tuple) else (part,))]
        other = [x for part in found for x in (part if isinstance(part, tuple) else (part,))]
        check(close(flat, other, max(map(abs, flat))), f'object {row.serial}: definition and geometry differ')
        steps = [self.doc.history.by_feature[s].key for s in inputs]
        check(list(step.inputs) == steps, f'object {row.serial}: history uses other inputs')
        self.shapes[row.serial], self.names[row.serial] = found, str(row.serial)
        if not step.shown:  # Also true for a visible feature in a hidden set.
            self.doc.hidden.append(row.serial)
        check(not step.shown or own['VisuGraph'][2] == b'\x80\1\0\0\x10', f'object {row.serial}: visibility differs')
        return dict(id=str(row.serial), name=spec.alias(row), type=kind, **entry)

    def coordinates(self, child, fields, links, names):
        if names != {'Component', 'Values'}:
            raise Unknown('reference point or axis')
        serials = [s for s, _ in links['Component']]
        check([s for s, _ in links['Values']] == serials, f'object {child.serial}: parameter lists differ')
        for serial, ident in links['Values']:
            value, _ = self.spec.number(self.spec.target(serial, ident))
            check(value == 0 or ident is not None, f'parameter {serial} has no identifier')
        at = tuple(self.lengths(child, serials, ['X', 'Y', 'Z']))
        return dict(at=list(at)), at, []

    def ends(self, child, fields, links, names):
        if names != {'FirstPoint', 'SecondPoint', 'Component', 'Length1', 'Length2'}:
            raise Unknown('line with support or formula')
        serials = [links['Length1'], links['Length2']]
        check([s for s, _ in links['Component']] == serials, f'object {child.serial}: parameter lists differ')
        if self.lengths(child, serials, ['Start', 'End']) != [0., 0.]:
            raise Unknown('extended line')
        refs = [self.source(links, fields, n, 'GSMPoint') for n in ('FirstPoint', 'SecondPoint')]
        a, b = (self.shapes[r] for r in refs)
        length = math.dist(a, b)
        check(length > 0, f'object {child.serial}: line without length')
        way = tuple(x / length for x in minus(b, a))
        return {'from': self.names[refs[0]], 'to': self.names[refs[1]]}, (a, way, length), refs

    def through(self, child, fields, links, names):
        inputs = ['Element1', 'Element2', 'Element3']
        if names != set(inputs):
            raise Unknown('plane definition')
        refs = [self.source(links, fields, n, 'GSMPoint') for n in inputs]
        a, b, c = (self.shapes[r] for r in refs)
        first, other = minus(b, a), minus(c, a)
        u = tuple(x / math.hypot(*first) for x in first)
        across = minus(other, tuple(inner(other, u)*x for x in u))
        across = minus(across, tuple(inner(across, u)*x for x in u))
        check(math.hypot(*across) > 0, f'object {child.serial}: points on one line')
        return dict(through=[self.names[r] for r in refs]), (a, u, tuple(x / math.hypot(*across) for x in across)), refs

    def normal(self, child, fields, links, names):
        if names != {'Curve', 'RefPoint'}:
            raise Unknown('plane definition')
        refs = [self.source(links, fields, 'Curve', 'GSMLine'), self.source(links, fields, 'RefPoint', 'GSMPoint')]
        way, at = self.shapes[refs[0]][1], self.shapes[refs[1]]
        found = self.stored(self.spec.target(child.parents[0]), 'plane')[0]
        # The choice of in-plane directions is free, so only their normal is checked.
        check(close(normal_of(*found[1:]), way) and close(found[0], at, max(map(abs, at))),
              f'object {child.serial}: plane is not normal to its line')
        return dict(normal=self.names[refs[0]], at=self.names[refs[1]]), found, refs

    def offset(self, child, fields, links, names):
        if names != {'Component', 'RefPlane', 'Distance'} or fields['Orientation'][2] != b'\x81':
            raise Unknown('plane definition')
        check([s for s, _ in links['Component']] == [links['Distance']], f'object {child.serial}: parameter lists differ')
        value, = self.lengths(child, [links['Distance']], ['Offset'])
        self.spec.target(links['Distance'], fields['Distance'][0] if value else None)
        ref = self.source(links, fields, 'RefPlane', 'GSMPlane')
        at, u, v = self.shapes[ref]
        return {'from': self.names[ref], 'offset': value}, (along(at, normal_of(u, v), value), u, v), [ref]

    def read(self):
        spec, part = self.spec, self.spec.rows[2]
        members = spec.links(part)['_FtrList']
        for serial, ident in members:
            spec.target(serial, ident)
        listed = [serial for serial, _ in members]
        check(len(set(listed)) == len(listed), 'object listed twice in the part')
        self.newest(part, members)
        done = set()
        for top in (spec.rows[s] for s in listed if spec.rows[s].kind == 'GSMTool'):
            roster = spec.links(top).get('_FtrList', [])
            self.newest(top, roster)
            group = dict(name=spec.alias(top), items=[])
            for serial, ident in roster:
                row = spec.target(serial, ident)
                check(top.serial in row.parents and serial not in done, f'object {serial}: set membership differs')
                done.add(serial)
                try:
                    group['items'].append(self.item(row))
                except Unknown as reason:
                    self.doc.unsupported.append(dict(object=serial, kind=row.kind, name=spec.alias(row),
                                                     reason=str(reason)))
            self.doc.sets.append(group)
        return done

    def newest(self, row, members):
        field = self.spec.fields(row).get('_FtrList')
        check(not members or field is not None and field[0] in {ident for _, ident in members},
              f'object {row.serial}: member field and member list differ')


def read(data, strict=False):
    """Decode a document and check that all of its streams describe the same datums."""
    stream = streams(data)
    doc = Document(Features(stream['spec']), Geometry(stream['geometry']), History(stream['history']))
    rows = doc.spec.rows
    check(rows.get(2) is not None and rows[2].kind == 'MechanicalPart', 'not a mechanical part')
    idents = Counter(r.ident for r in rows.values() if r.ident)
    part = rows[2].ident
    check(idents[part] == 1, 'identifier of the part used twice')
    # B33 numbers the part last and the product behind it. Generated documents may leave gaps.
    doc.product = Features(stream['product']).rows[2].ident
    check(doc.product > max(idents), 'the product does not hold the highest identifier')
    done = Skeleton(doc).read()
    check(all(idents[rows[s].ident] == 1 for s in done), 'identifier used twice')

    shown = Counter(struct.unpack_from(f'<{u32(stream["visible"], 0)}I', stream['visible'], 4))
    check(Counter(doc.geometry.shown) == shown, 'visible bodies differ between geometry and display')
    for serial in done:
        step = doc.history.by_feature.get(serial)
        if step is not None:
            check(shown[step.body] == step.shown, f'object {serial}: body visibility differs')

    modes = mode_vectors(stream['modes'])
    sets = [s for s, _ in doc.spec.links(rows[2])['_FtrList'] if rows[s].kind == 'GSMTool']
    owners = dict(zip(modes[6], modes[7], strict=True))
    check(set(sets) <= set(modes[1]) and modes[5][0] == part, 'mode tables miss a set')
    check(list(modes[5][:len(modes[1]) - 1]) == [rows[s].ident for s in modes[1][:-1]], 'mode identifiers of sets differ')
    for serial in done:
        check(owners.get(serial) in rows[serial].parents and rows[serial].ident in modes[5],
              f'object {serial}: missing in the mode tables')
    if strict:
        check(not doc.unsupported, f'unsupported objects: {doc.unsupported}')
        check(not doc.driven, f'driven parameters: {doc.driven}')
    return doc


def compare(found, wanted):
    """Check that `found` sets describe the `wanted` sets. Ids and labels are not stored in the file."""
    check([(g['name'], len(g['items'])) for g in found] == [(g['name'], len(g['items'])) for g in wanted],
          'sets differ from the request')
    ids = {name: name for name in ('xy', 'yz', 'zx')}
    for have, want in zip(found, wanted):
        for a, b in zip(have['items'], want['items']):
            ids[a['id']] = b['id']
            for key in (set(a) | set(b)) - {'label'}:
                x, y = a.get(key), b.get(key)
                if key in ('from', 'to', 'normal') or (key == 'at' and a['type'] == 'plane'):
                    x = ids.get(x)
                elif key == 'through':
                    x, y = [ids.get(i) for i in x or ()], list(y or ())
                elif key == 'id':
                    x = ids[x]
                elif key == 'at':
                    x, y = list(x or ()), [float(v) for v in y or ()]
                check(x == y, f'{b["id"]}: {key} is {x!r}, expected {y!r}')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('part', type=Path)
    parser.add_argument('--strict', action='store_true', help='refuse unknown members and driven parameters')
    args = parser.parse_args()
    doc = read(args.part.read_bytes(), args.strict)
    print(json.dumps(dict(version=1, units='mm', sets=doc.sets, unsupported=doc.unsupported, driven=doc.driven,
                          hidden=doc.hidden, feature_release=doc.spec.release, geometry_release=doc.geometry.release),
                     indent=1))


if __name__ == '__main__':
    main()
