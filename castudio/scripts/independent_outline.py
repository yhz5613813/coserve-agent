"""Offline R21 XY Pad from one simple counterclockwise orthogonal outline, in mm.

The shared-point sketch has no dimensional constraints. Source provenance and
independent STEP matching belong to the caller. No CATIA update is assumed.
"""

from collections import Counter
from math import isfinite
import secrets
import time

from catre import cgm_pad as cg, display, display_mesh
from b33_datums_reader import Features, History
from independent_pockets import pack_display
from struct import pack, unpack_from
from types import SimpleNamespace
from catre import construct as c, foundation as f, links, spec_stream as spec, results, document, q2
from catre import body_modes, lineage, graph, assembly, block_check, cgm_check as read
from catre.product import Identity
from catre.scope import read_graph, need, allocations, named_stream
from catre.check_document import read_regions
from catre.construct import frame, integer, scalar, byte, u32
from catre.links import vector, indexed
from catre.foundation import compact
from catre.properties import blob

X = bytes.fromhex

# The lower loop stores 2*n+1 relative references and ceil(3*n/8) sense
# bytes. In this allocation order its payload is 249 bytes at 40 edges
# and 262 at the next even size, beyond Journal's one-byte length.
MAX_EDGES = 40


def _validate(ring, h):
    """Pure-Python preflight. Return volume in mm³ without loading the renderer."""
    n = len(ring)
    need(4 <= n <= MAX_EDGES and n % 2 == 0, 'Outline exceeds compact CGM capacity or has an invalid edge count')
    need(
        type(h) in (float, int)
        and isfinite(h)
        and 0 < h <= cg.LIMIT
        and all(isinstance(p, tuple) and len(p) == 2 and all(type(v) in (int, float) and isfinite(v)
                and abs(v) <= cg.LIMIT for v in p) for p in ring),
        'Invalid outline coordinates or height',
    )
    need(len(set(ring)) == n, 'Repeated outline vertex')
    # The display uses one float32 coordinate pool. Distinct parallel levels
    # must stay distinct or a slot could disappear in the cached picture.
    projected = [display_mesh.f32((*p, h)) for p in ring]
    need(projected[0][2] > 0 and all(len({p[i] for p in projected}) == len({p[i] for p in ring}) for i in (0, 1)),
         'Outline levels collapse in the display')
    edges = list(zip(ring, ring[1:] + ring[:1]))
    for i, ((x, y), (u, v)) in enumerate(edges):
        need(
            (x == u) != (y == v) and (x == u) != (x == ring[i - 1][0]), 'Expected nonzero alternating orthogonal edges'
        )
        for k, ((a, b), (c, d)) in enumerate(edges[:i]):
            if i - k in (1, n - 1):
                continue
            need(
                max(min(x, u), min(a, c)) > min(max(x, u), max(a, c))
                or max(min(y, v), min(b, d)) > min(max(y, v), max(b, d)),
                'Intersecting outline edges',
            )
    # Translate before taking the cross products, so large offsets do not
    # cancel the area of an otherwise small section.
    x0, y0 = ring[0]
    area = sum((x - x0) * (v - y0) - (u - x0) * (y - y0) for (x, y), (u, v) in edges) / 2
    need(area * h > 0 and isfinite(area * h), 'Expected positive CCW area and volume')
    return area * h


def _line(a, b):
    """Use the same signed world coordinate on the sketch, caps and wall.

    The parameter interval stores both endpoints directly. Reconstructing
    them from a rounded midpoint and half-length can move decimal coordinates.
    """
    x, y = a
    u, v = b
    if x != u:
        sign = 1 if u > x else -1
        return 0, y, sign, 0, sign*x, sign*u
    sign = 1 if v > y else -1
    return x, 0, 0, sign, sign*y, sign*v


def _journal(ring, h):
    n = len(ring)
    lines = [_line(a, b) for a, b in zip(ring, ring[1:] + ring[:1])]
    j = cg.base_journal()
    add = j.add

    def bounds(z, t):
        xs, ys = zip(*ring)
        return pack('<6f', min(xs) - t, max(xs) + t, min(ys) - t, max(ys) + t, -t, z + t)

    cg.axes(j)
    for i, line in enumerate(lines):
        add(f'lineb{i}', 24, ['supportplane'], pack('<H6d', 0, *line))
    cg.body(j, 'sketch', 'wire', bbox=bounds(0, 0.001), terminal=b'\xff\xff')
    add(
        'wire',
        92,
        [f'ske{i}' for i in range(n)],
        bytes([128 + n]) + pack(f'<{2 * n + 2}H', *([1] * (2 * n + 1) + [3])),
        counted=True,
    )
    for i, line in enumerate(lines):
        lo, hi = line[-2:]
        add(f'skv{i}', 93, [f'skpoint{i}'], b'\0')
        pair = [f'skend{(i - 1) % n}', f'skstart{i}']
        add(f'skpoint{i}', 5, pair if i else pair[::-1], counted=True)
        add(f'ske{i}', 94, [f'skv{i}', f'skv{(i + 1) % n}', f'skstart{i}', f'skend{i}'], b'\1')
        add(f'skmap{i}', 36, [f'lineb{i}'], b'\x0f' + cg.doubles(lo, hi), counted=True)
        for label, t in [('start', lo), ('end', hi)]:
            cg.incidence(j, f'sk{label}{i}', f'skmap{i}', f'lineb{i}', t)
    cg.body(j, 'pad', 'domain', step=10)
    faces = [f'wall{i}' for i in range(n)] + ['bottom', 'lid']
    add('shell', 97, faces, (1 | (16 << n)).to_bytes((len(faces) + 11) // 8, 'little') + b'\xff\xff', counted=True)
    add('region', 96, ['shell'], counted=True)
    add('domain', 101, ['region'], pack('<IH', 1, 3), counted=True)
    add('top', 39, data=pack('<3dB2d', 0, 0, h, 0xEE, 1, 1))
    L = cg.LIMIT
    for i, (x, y, dx, dy, lo, hi) in enumerate(lines):
        prev, nxt = (i - 1) % n, (i + 1) % n
        plane = f'p{i}'
        add(plane, 39, data=pack('<3dB6d', x, y, 0, 0x5E if dx else 0x5D, dx + dy, 1, lo, hi, 0, h))
        for name, t in [('left', lo), ('right', hi)]:
            add(name + str(i), 24, [plane], pack('<H3d', 1, t, 0, h))
        sides = [f'right{prev}', f'left{i}']
        if i == 0:
            sides.reverse()
        add(f'zmap{i}', 36, sides, pack('<BH5d', 11, 1, -L, L, 0, 0, h), counted=True)
        add(f'z{i}', 94, [f'bv{i}', f'tv{i}', f'bz{i}', f'tz{i}'], b'!')
        for s, z, cap in [('b', 0, 'supportplane'), ('t', h, 'top')]:
            k = f'{s}{i}'
            if s == 't':
                add('line' + k, 24, [cap], pack('<H6d', 0, *lines[i]))
            add('iso' + k, 24, [plane], pack('<H3d', 2, z, lo, hi))
            add(
                'map' + k,
                36,
                ['line' + k, 'iso' + k],
                pack('<BH5d', 11, 1, -L, L, 0, lo, hi),
                counted=True,
            )
            for label, t in [('start', lo), ('end', hi)]:
                cg.incidence(j, label + k, 'map' + k, 'line' + k, t)
            cg.incidence(j, f'{s}z{i}', f'zmap{i}', sides[0], z)
            uses = [f'end{s}{prev}', 'start' + k]
            if i == 0:
                uses.reverse()
            add('point' + k, 5, uses + [f'{s}z{i}'], counted=True)
            add(f'{s}v{i}', 93, ['point' + k], b'\0')
            add('edge' + k, 94, [f'{s}v{i}', f'{s}v{nxt}', 'start' + k, 'end' + k], b'!')
        cg.loop(
            j,
            f'loop{i}',
            plane,
            [(f'left{i}', f'z{i}'), (f'isob{i}', f'edgeb{i}'), (f'right{i}', f'z{nxt}'), (f'isot{i}', f'edget{i}')],
            side=True,
        )
        add(f'wall{i}', 95, [plane, f'loop{i}'], b'\1\0', counted=True)
    for s, cap, name in [('b', 'supportplane', 'bottom'), ('t', 'top', 'lid')]:
        refs = [f'{label}{s}{i}' for i in range(n) for label in ('line', 'edge')]
        # Three bits per traversal followed by the two-byte loop trailer (catre.k1).
        senses = ((1 << (3 * n)) - 1).to_bytes((3 * n + 7) // 8, 'little')
        add(s, 98, refs + [cap], bytes((128 + n, 65)) + senses + bytes(2), counted=True)
        add(name, 95, [cap, s], b'\1\0', counted=True)
    cg.body(j, 'solid', 'domain', bbox=bounds(h, 0.1))
    return j


def _make_spec(profile, *, identity):
    ring, h = profile
    n = len(ring)
    pad = 21 + n
    point = pad + 12
    tail = point + n
    names = tuple(dict.fromkeys(f.PREFIX + c.vocabulary(False) + ('Sketch_Outline', 'Pad_Extrusion')))
    ctx, root = identity({s: i + 52 for i, s in enumerate(names)})
    W = ctx.ref
    edges = list(zip(ring, ring[1:] + ring[:1]))
    xs, ys = zip(*ring)
    # Take only standard non-geometric Pad/axis/limit records. Never include
    # generated stock lines, corner constraints or points in this part.
    dimensions = SimpleNamespace(width=max(xs) - min(xs), depth=max(ys) - min(ys), height=h, edges=lambda: edges)
    line_start = ctx.stamp - 4 * n
    common = c.specification(dimensions, ctx, *names[-2:], line_start - 13, ctx.group)
    objects = list(f.prefix(ctx, root).values())
    refs = links.references(ctx, root, [(15, ctx.ident + 39), (pad, ctx.ident + 48)])[:14]

    def link(kind, parents, attrs=()):
        header = bytes(((4, 20, 84)[len(parents)], 1)) + compact(kind) + b''.join(map(compact, parents))
        data = b''.join(W(k) + (compact(v) if type(v) == int else v) for k, v in attrs)
        refs.append(frame(9, header + frame(10, data + b'\xfe')))

    def standard(name, edits=()):
        data = common[name]
        for before, after in edits:
            need(len(before) == len(after) and data.count(before) == 1, 'ambiguous common field')
            data = data.replace(before, after)
        objects.append(data[:18] + u32(len(objects) + 1) + data[22:])

    standard(
        'sketch',
        [
            (W('LastReportName') + X('d36fe8c01c3785'), W('LastReportName') + X('d36fe8c01c37') + compact(n)),
        ],
    )

    # Shared endpoints, no separate coincidence or dimensional constraints.
    def replace_attr(data, before, after):
        off = 7 + graph.uint(data, 9)
        end = off + graph.uint(data, off + 2)
        attrs = data[off + 6 : end]
        need(attrs.count(before) == 1, 'missing sketch attribute')
        return frame(5, data[6:off] + frame(7, attrs.replace(before, after)) + data[end:])

    objects[-1] = replace_attr(objects[-1], W('_FtrList') + X('93e8e01a37fe'),
                               W('_FtrList') + compact(2 + 2*n) + X('e8e01a37fe'))
    objects[-1] = replace_attr(objects[-1], W('bloc_children') + X('89e8e01737fefe'), b'')
    link(
        10,
        [3, 2],
        [
            ('_FtrList', vector(16, 17, *range(21, pad), *range(point, tail))),
            ('SolveManager', 16),
            ('AbsoluteAxis', 17),
            ('Geometries', b'\xfd' + compact(16) + W('OutputGeoms')),
        ],
    )
    standard('solver')
    objects[-1] = replace_attr(
        objects[-1],
        W('Constraints') + integer(ctx.ident + 33) + X('e8f41737fe'),
        W('Constraints') + X('81e9f4170437fe'),
    )
    link(
        11, [15, 15], [('OutputGeoms', indexed([(18 + i, ctx.ident + 36 + i) for i in range(3)])), ('AbsoluteAxis', 17)]
    )
    standard('support')
    link(12, [15, 15], [('_FtrList', vector(18, 19, 20)), ('GenerElts', 9)])
    for i, key in enumerate(('Origin', 'HDirection', 'VDirection')):
        standard(key)
        link(13 + i, [17, 17], [('PlanarSupport', 17)])

    def shape(kind, i, oid, attrs):
        tick = line_start + 2 * i if kind == 'Line' else line_start + 2 * (n + i)
        ids = compact(i + 1) + integer(oid) + integer(ctx.group) * 2
        objects.append(
            f.obj(
                ctx,
                '2D' + kind,
                kind,
                len(objects) + 1,
                tick,
                ids,
                0x91 if kind == 'Line' else 0x9B,
                12,
                attrs,
                tick - 1,
            )
        )

    for i, (a, b) in enumerate(edges):
        values = _line(a, b)
        line = X('d53de8e407378881') + b''.join(map(scalar, values)) + b'\xe7'
        shape(
            'Line',
            i,
            ctx.ident + 53 + i,
            [
                ('_FtrList', '81e8e01a37fe'),
                ('StartPoint', 'd543e8c01737fe'),
                ('DataBloc', line),
                ('EndPoint', 'd545e8c01737fe'),
                ('Sense', 'd368e8c01c3782'),
                ('ReportName', X('d593e8e01c378281') + compact(i + 1)),
            ],
        )
        link(16, [15, 15], [('StartPoint', point + i), ('EndPoint', point + (i + 1) % n)])
    for key in (
        'pad',
        'solid',
        'FirstLimit',
        'prism_0',
        'length',
        'SecondLimit',
        'prism_1',
        'zero',
        'profile',
        'axis',
        'relation',
        'active',
    ):
        standard(key)
    link(
        17,
        [3, 2],
        [
            ('Direction', pad + 9),
            ('_FtrList', vector(pad + 1, pad + 9, pad + 2, pad + 5, pad + 10, pad + 8, *range(tail, tail + 4))),
            ('EndLimit', pad + 2),
            ('ResultOUT', pad + 1),
            ('Profile', pad + 8),
            ('StartLimit', pad + 5),
            ('SymRel', pad + 10),
            ('ThickThin1', tail),
            ('ThickThin2', tail + 1),
        ],
    )
    link(18, [pad])
    for k in (pad + 2, pad + 5):
        link(19, [pad, 2], [('_FtrList', vector(k + 1, k + 2)), ('Length', k + 2), ('Type', k + 1)])
        link(20, [k])
        link(21, [k])
    link(22, [pad, 2], [('ProfileList', indexed([(15, ctx.ident + 39)]))])
    link(23, [pad, 2], [('Direction', pad + 8)])

    def param(k):
        return X('828105') + compact(k) + b'\x81'

    link(
        24,
        [pad],
        [
            ('paramin', param(pad + 4)),
            ('active', pad + 11),
            ('Components', vector(pad + 11)),
            ('paramout', param(pad + 7)),
        ],
    )
    link(25, [pad + 10])
    for i, (x, y) in enumerate(ring):
        shape('Point', i, ctx.ident + 53 + n + i, [('DataBloc', X('d53de8e407378381') + scalar(x) + scalar(y))])
        link(26, [15, 15])
    for key in ('thin_1', 'thin_2'):
        standard(key)
        link(21, [pad])
    for i in range(2):
        standard(f'mf_{i}', [(X('039d7c07'), X('039c7c07'))])
        link(27, [pad, 2], [('MAvalue', pad + 4 + 3 * i)])
    need(len(objects) == len(refs) == tail + 3, 'record count')
    directory = frame(2, bytes((209, len(names))) + b''.join(byte(len(s) + 1) + s.encode('ascii') for s in names))
    return spec.assemble(frame(4, b''.join(objects) + b'\xde') + frame(8, b''.join(refs)) + directory, visual=True)


def _make_graph(cgm, data, identity):
    s = spec.parse(data)
    n = sum(r.kind == '2DLine' for r in s.rows)
    groups = []
    for a in allocations(cgm):
        if a.kind == 91:
            groups.append((a.tag, {93: [], 94: [], 95: []}))
        elif groups and a.kind in (93, 94, 95):
            groups[-1][1][a.kind].append(a.tag)
    need(len(groups) == 10, 'body sequence')
    scopes, cells = [], []

    def row(kind, key, b):
        return pack('<HII', kind, key, len(b)) + b

    def numbers(seq):
        return b''.join(map(u32, seq))

    key = 2
    for i, ((body, index), feature) in enumerate(
        zip(groups, [9, 11, 13, 17, 18, 19, 20, 15, 21 + n, 22 + n], strict=True)
    ):
        if i == 3:
            key += 6
        v, e, a = index.values()
        if i < 4:
            tags, labels = a + e, [None, 2, 3, 4, 5]
        elif i == 4:
            tags, labels = v, [None]
        elif i < 7:
            tags, labels = e + v, [None, 2, 3]
        elif i == 7:
            tags, labels = e, list(range(1, n + 1))
        elif i == 8:
            tags, labels = a[::-1], [2, 1] + [0] * n
        if i < 9:
            nodes = list(range(key + 1, key + 1 + len(tags)))
            for k, (serial, tag, label) in enumerate(zip(nodes, tags, labels, strict=True)):
                parents = [sketch[n + 1 - k]] if i == 8 and k >= 2 else []
                text = b'' if label is None else str(label).encode('ascii')
                detail = u32(len(text)) + text if text else b''
                b = pack('<IH', key, len(parents)) + numbers(parents) + pack('<BH', 0, len(detail)) + detail
                b += pack('<HBHHHIB', 0, int(i < 3 or bool(parents)), 0, 1, 4, tag, 0)
                cells.append(row(3, serial, b))
            if i == 7:
                sketch = nodes
        ancestors = [previous] if i >= 8 else []
        b = pack(
            '<BIIHIBI', 0, identity.epoch + int(i >= 3), 10000 + 1000 * i, 4, feature, int(i < 3 or i == 9), len(nodes)
        ) + numbers(nodes)
        b += pack('<HHHIH', 0, 1, 4, body, len(ancestors)) + numbers(ancestors) + bytes(4)
        scopes.append(row(2, key, b))
        previous = key
        key += 1 + len(nodes)
    group = pack('<HHIIH', 1, 4, 14, 1, 1) + b'0'
    suffix = pack('<IIHI', 0, 1, 5, 1) + blob(group) + pack('<HII', 1, 1, 0)
    return pack('<HBII', 13, 1, len(cells) + 17, 10) + b''.join(scopes) + u32(len(cells)) + b''.join(cells) + suffix


def _model(raw, ring, h):
    r = read_regions(raw)
    for seq in (11, 15, 19, 22, 25, 29, 32):
        uid = b''.join(int(v, 16).to_bytes(4, 'big') for v in r[seq].name.split('_'))
        need(
            len(uid) == 16
            and r[7].payload.count(uid) == 1
            and named_stream(raw, uid)[0] == r[seq + 1].payload
            and uid in r[seq + 2].payload,
            'stream registration',
        )
    data, cgm, g, visible, modes = [r[i].payload for i in (16, 20, 23, 26, 30)]
    _check_spec(data, ring, h)
    need(modes == results.modes(data), 'mode mismatch')
    steps = lineage.confirmed(data, g)
    need(len(steps) == 1 and steps[0].sketch == 15 and steps[0].operation == 21 + len(ring), 'Pad lineage')
    scopes, cells, end = read_graph(g)
    history = History(g)
    need(
        history.last == max(scopes) and history.steps.keys() == scopes.keys() and history.cells.keys() == cells.keys(),
        'History serials',
    )
    need(g[end:] == pack('<IIHIIHHIIHcHII', 0, 1, 5, 1, 15, 1, 4, 14, 1, 1, b'0', 1, 1, 0), 'History trailer')
    need(visible == results.roster([s.body for s in scopes.values() if s.flag]), 'visible bodies')
    _check_graph(cgm, scopes, cells, ring, h)
    reader, product = Features(data), Features(r[12].payload)
    need(reader.release == product.release == spec.BUILD.decode('ascii'), 'Inconsistent R21 release')
    ids = [row.ident for row in (*reader.rows.values(), *product.rows.values()) if row.ident and row.ident < 2**31]
    need(len(ids) == len(set(ids)), 'Part and product identifiers overlap')
    versions = reader.versions()
    pad = reader.target(steps[0].operation)
    sketch = reader.fields(reader.target(steps[0].sketch))
    need(versions and c.CONFIG in pad.raw[0], 'Wrong Pad algorithm version')
    need(sketch['_FtrList'][0] == 2 + 2*len(ring) and sketch['LastReportName'][2] == compact(len(ring))
         and 'bloc_children' not in sketch and reader.fields(reader.target(16))['Constraints'][0] == 0,
         'Inconsistent shared-point sketch')
    names = [reader.alias(reader.target(k)) for k in (steps[0].sketch, steps[0].operation)]
    need(all(names) and len(set(names)) == 2, 'Missing or ambiguous sketch and Pad aliases')
    return _mesh(cgm, list(scopes.values())[-1], ring, h), names, versions


def _check_spec(data, ring, h):
    s = spec.parse(data)
    need(
        s.start == 0
        and s.end == len(data)
        and list(map(spec.descriptor, s.kinds)) == s.types
        and [spec.attributes(r.kind, s.words) for r in s.rows] == s.attrs,
        'types and visual descriptors',
    )
    n = len(ring)
    p = 21 + n
    pt = p + 12
    rows = {r.serial: r for r in s.rows}
    need(list(rows) == list(range(1, pt + n + 4)) and len(rows) == len(s.rows), 'serial order')
    nodes = {i: graph.decode(data, r.offset, r.end, s.words) for i, r in rows.items()}
    ids = [x.ident for x in nodes.values() if x]
    need(len(ids) == len(set(ids)), 'duplicate ID')
    anonymous = {
        (p, 'ThickThin2'): pt + n + 1,
        (p + 2, 'Type'): p + 3,
        (p + 5, 'Type'): p + 6,
        (p + 5, 'Length'): p + 7,
    }
    for (i, key), dest in anonymous.items():
        start = rows[dest].offset + 7
        need(
            lineage.serial_fields(rows[i], s.words)[key] == dest
            and graph.header_id(data[start + 6 : start + graph.uint(data, start + 2)], s.words) == 0
            and key in nodes[i].short
            and nodes[i].refs[key] == 1,
            'anonymous reference',
        )
    need(
        all(v in ids or (i, key) in anonymous for i, obj in nodes.items() if obj for key, v in obj.refs.items()),
        'dangling explicit link',
    )

    def fields(i):
        return lineage.serial_fields(rows[i], s.words)

    def target(i, key, dest):
        need(nodes[i].refs[key] == nodes[dest].ident, f'object link {i} {key}')

    body, rest = assembly.indexed(rows[3].data, s.words, '_FtrList')
    need(body == [(15, nodes[15].ident), (p, nodes[p].ident)] and fields(3)['ResultOUT'] == (p, 'ResultOUT'), 'body')
    need(
        rows[p].kind == 'Pad'
        and rows[p + 1].kind == 'Solid'
        and rows[p + 8].kind == 'Profile'
        and rows[15].kind == 'PRTSketch',
        'profile types',
    )
    for i, key, dest in [
        (3, 'ResultOUT', p + 1),
        (5, 'ResultIN', p + 1),
        (p, 'ResultOUT', p + 1),
        (p, 'EndLimit', p + 2),
        (p, 'StartLimit', p + 5),
        (p, 'ThickThin1', pt + n),
        (p + 2, 'Length', p + 4),
        (p, 'Profile', p + 8),
        (p + 8, 'ProfileList', 15),
        (15, 'SolveManager', 16),
        (16, 'AbsoluteAxis', 17),
        (17, 'GenerElts', 9),
    ]:
        target(i, key, dest)
    need(
        assembly.indexed(rows[p + 8].data, s.words, 'ProfileList') == ([(15, nodes[15].ident)], b''),
        'profile selection',
    )
    need(
        fields(p)['Profile'] == p + 8 and fields(p)['_FtrList'].count(p + 8) == 1 and fields(p)['ResultOUT'] == p + 1,
        'profile membership',
    )
    need(
        fields(p)['_FtrList'] == [p + 1, p + 9, p + 2, p + 5, p + 10, p + 8, *range(pt + n, pt + n + 4)]
        and fields(p)['Direction'] == p + 9
        and fields(p + 9) == {'Direction': p + 8}
        and fields(p)['StartLimit'] == p + 5,
        'Pad dependencies',
    )
    for k in (9, 11, 13):
        need(
            rows[k].kind == 'GSMPlane' and fields(k) == {'TypeObject': k + 1} and rows[k + 1].kind == 'GSMInternal',
            'plane',
        )
    need(
        fields(15)
        == {
            '_FtrList': [16, 17, *range(21, p), *range(pt, pt + n)],
            'SolveManager': 16,
            'AbsoluteAxis': 17,
            'Geometries': (16, 'OutputGeoms'),
        },
        'sketch roster',
    )
    need(fields(17) == {'_FtrList': [18, 19, 20], 'GenerElts': 9} and rows[9].role == 'xy-plane', 'support')
    axes, rest = assembly.indexed(rows[16].data, s.words, 'OutputGeoms')
    need(
        axes == [(k, nodes[k].ident) for k in (18, 19, 20)] and rest == spec.ref(s.words, 'AbsoluteAxis') + compact(17),
        'axes',
    )
    for k in (18, 19, 20):
        target(k, 'PlanarSupport', 17)
        need(fields(k) == {'PlanarSupport': 17}, 'axis link')
    need(
        fields(p)['EndLimit'] == p + 2
        and fields(p + 2)['Length'] == p + 4
        and nodes[p + 4].kind == 'LENGTH'
        and nodes[p + 4].role == 'Length'
        and nodes[p + 4].value == h
        and data[rows[p + 4].offset : rows[p + 4].end].endswith(scalar(h) + X('8149')),
        'Pad height',
    )
    for i, xy in enumerate(ring):
        r = rows[21 + i]
        need(
            spec.ref(s.words, 'ReportName') + X('d593e8e01c378281') + compact(i + 1) + X('fefe')
            in data[r.offset : r.end],
            'report number',
        )
        need(
            r.kind == '2DLine' and fields(21 + i) == {'StartPoint': pt + i, 'EndPoint': pt + (i + 1) % n},
            'endpoint links',
        )
        need(block_check.line_points(data[r.offset : r.end]) == [xy, ring[(i + 1) % n]], 'line coordinates')
        q = rows[pt + i]
        need(nodes[pt + i].xy == xy, 'decoded point')
        need(
            q.kind == '2DPoint'
            and X('d53de8e407378381') + scalar(xy[0]) + scalar(xy[1]) + X('fefe') in data[q.offset : q.end],
            'point coordinates',
        )


def _check_graph(cgm, scopes, cells, ring, h):
    n = len(ring)
    book = read.objects(cgm)
    groups = list(scopes.values())
    need(len(groups) == 10 and len({k for s in groups[:-1] for k in s.nodes}) == len(cells), 'scope cardinality')
    need(
        [s.feature for s in groups] == [9, 11, 13, 17, 18, 19, 20, 15, 21 + n, 22 + n]
        and [s.body for s in groups] == [k for k, (kind, _) in book.items() if kind == 91],
        'scope/body sequence',
    )
    need(
        [s.flag for s in groups] == [1, 1, 1, 0, 0, 0, 0, 0, 0, 1] and len(cells) == 29 + 2 * n, 'scope count or flags'
    )
    sk, pad, solid = groups[-3:]
    need(
        not any(s.inputs for s in groups[:8])
        and pad.inputs == (sk.serial,)
        and solid.inputs == (pad.serial,)
        and pad.nodes == solid.nodes
        and len(sk.nodes) == n
        and len(pad.nodes) == n + 2,
        'scope lineage',
    )

    def one(tag, kind):
        (dest,), _ = read.counted(tag, read.payload(book, tag, kind))
        return dest

    def cell(key, owner, label, parents=()):
        c = cells[key]
        text = b'' if label is None else str(label).encode('ascii')
        detail = u32(len(text)) + text if text else b''
        need(
            c.owner == owner.serial
            and c.parents == parents
            and c.details[:3] == pack('<BH', 0, len(detail))
            and c.details[3 : 3 + len(detail)] == detail,
            'cell label or parent',
        )
        a, used, b, d, e, tag, z = unpack_from('<HBHHHIB', c.details, 3 + len(detail))
        need((a, used, b, d, e, z) == (0, int(owner.flag or bool(parents)), 0, 1, 4, 0) and tag in book, 'cell flags')
        return tag

    for i, s in enumerate(groups[:7]):
        labels = [None, 2, 3, 4, 5] if i < 4 else [None] if i == 4 else [None, 2, 3]
        tags = [cell(k, s, l) for k, l in zip(s.nodes, labels, strict=True)]
        root = one(s.body, 91)
        if i < 4:
            (face,), _ = read.counted(root, read.payload(book, root, 97))
            [(surf, cycle)] = read.face_cycles(book, face)
            need(tags == [face] + [x[0] for x in cycle], 'support incidence')
            if i == 3:
                support = surf
        elif i == 4:
            need(read.decode_targets(root, read.payload(book, root, 100), 2)[0][0] == tags[0], 'origin')
        else:
            (axis,), _ = read.counted(root, read.payload(book, root, 92))
            need(tags == [axis] + read.decode_targets(axis, read.payload(book, axis, 94), 4)[0][:2], 'axis cells')
    wire = one(sk.body, 91)
    xs, ys = zip(*ring)
    for body, z, t in [(sk.body, 0, 0.001), (solid.body, h, 0.1)]:
        _, meta = read.counted(body, read.payload(book, body, 91))
        need(meta[5:29] == pack('<6f', min(xs) - t, max(xs) + t, min(ys) - t, max(ys) + t, -t, z + t), 'body bounds')
    edges, trailer = read.counted(wire, read.payload(book, wire, 92))
    need(
        edges == [cell(k, sk, i + 1) for i, k in enumerate(sk.nodes)]
        and len(set(edges)) == n
        and trailer == byte(128 + n) + pack(f'<{2 * n + 2}H', *([1] * (2 * n + 1) + [3])),
        'wire roster',
    )
    domain = one(solid.body, 91)
    need(domain == one(pad.body, 91), 'Pad and Solid domain')
    shell = one(one(domain, 101), 96)
    faces, control = read.counted(shell, read.payload(book, shell, 97))
    need(
        len(set(faces)) == len(faces) == n + 2
        and int.from_bytes(control[:-2], 'little') == 1 | (16 << n)
        and control[-2:] == b'\xff\xff',
        'oriented shell',
    )
    need([cell(pad.nodes[i], pad, 2 - i) for i in range(2)] == faces[-2:][::-1], 'cap cells')
    [(bottom, cycle)] = read.face_cycles(book, faces[-2])
    [(top, upper)] = read.face_cycles(book, faces[-1])
    need(len(upper) == n and top != bottom, 'top cap')
    need(bottom == support and len(cycle) == n, 'sketch plane and bottom')

    def check_edge(tag, curves, limits):
        (a, b, u, v), end = read.decode_targets(tag, read.payload(book, tag, 94), 4)
        need(end == b'!' and a != b, 'solid edge')
        maps = []
        for vertex, use, t in ((a, u, limits[0]), (b, v, limits[1])):
            (point,), _ = read.decode_targets(vertex, read.payload(book, vertex, 93), 1)
            uses, _ = read.counted(point, read.payload(book, point, 5))
            (mapping, curve), params = read.counted(use, read.payload(book, use, 6))
            lines, coeff = read.counted(mapping, read.payload(book, mapping, 36))
            need(
                len(set(uses)) == len(uses) == 3
                and use in uses
                and set(lines) == set(curves)
                and len(lines) == 2
                and curve == lines[0]
                and params == pack('<dI', t, 1) * 2,
                'solid intersection incidence',
            )
            need(lines == curves and coeff == pack('<BH5d', 11, 1, -cg.LIMIT, cg.LIMIT, 0, *limits), 'edge map')
            maps.append(mapping)
        need(maps[0] == maps[1], 'split curve map')

    corners = []
    for i, edge in enumerate(edges):
        xy, uv = ring[i], ring[(i + 1) % n]
        wall = cell(pad.nodes[-1 - i], pad, 0, (sk.nodes[i],))
        need(wall == faces[i], 'wall ancestry')
        [(surface, wall_loop)] = read.face_cycles(book, wall)
        need(
            len(wall_loop) == 4
            and wall_loop[1][0] == cycle[i][0]
            and read.lift(book, surface, wall_loop[1][3]) == ((*xy, 0), (*uv, 0))
            and read.lift(book, surface, wall_loop[3][3]) == ((*xy, h), (*uv, h)),
            'extrusion',
        )
        (a, b, u, v), end = read.decode_targets(edge, read.payload(book, edge, 94), 4)
        need(end == b'\1', 'wire edge')
        corners.append((a, b))
        line = cycle[i][3]
        need(read.lift(book, support, line) == ((*xy, 0), (*uv, 0)), 'wire and cap line')
        axis = 0 if xy[0] != uv[0] else 1
        lo, hi = xy[axis], uv[axis]
        if hi < lo:
            lo, hi = -lo, -hi
        [(_, prev)] = read.face_cycles(book, faces[(i - 1) % n])
        need(wall_loop[0][0] == prev[2][0] and wall_loop[3][0] == upper[i][0], 'adjacent walls and caps')
        sides = [prev[2][3], wall_loop[0][3]]
        check_edge(wall_loop[0][0], sides if i else sides[::-1], (0, h))
        check_edge(cycle[i][0], [line, wall_loop[1][3]], (lo, hi))
        check_edge(upper[i][0], [upper[i][3], wall_loop[3][3]], (lo, hi))
        for vertex, use, t in ((a, u, lo), (b, v, hi)):
            (point,), _ = read.decode_targets(vertex, read.payload(book, vertex, 93), 1)
            uses, _ = read.counted(point, read.payload(book, point, 5))
            (mapping, curve), params = read.counted(use, read.payload(book, use, 6))
            need(
                len(uses) == 2 and use in uses and curve == line and params == pack('<dI', t, 1) * 2,
                'sketch vertex incidence',
            )
            need(
                read.counted(mapping, read.payload(book, mapping, 36)) == ([line], b'\x0f' + pack('<2d', lo, hi)),
                'sketch curve map',
            )
    need(
        len(set(a for a, b in corners)) == n
        and all(b == c for (_, b), (c, _) in zip(corners, corners[1:] + corners[:1])),
        'open wire',
    )


def _cap(contour, top):
    """Ear clipping with closed triangle tests, including collinear diagonals."""

    def turn(a, b, c):
        return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])

    points = contour[:] if top else contour[::-1]
    triangles = []
    while len(points) > 2:
        for i, b in enumerate(points):
            a, c = points[i - 1], points[(i + 1) % len(points)]
            if turn(a, b, c) <= 0:
                continue
            if any(
                turn(a, b, p) >= 0 and turn(b, c, p) >= 0 and turn(c, a, p) >= 0 for p in points if p not in (a, b, c)
            ):
                continue
            triangles.append([a, b, c] if top else [c, b, a])
            points.pop(i)
            break
        else:
            raise ValueError('No nondegenerate interior ear in the outline')
    return triangles


def _mesh(cgm, solid, ring, h):
    """Lift the saved face cycles. Check both coordinate charts before float32 conversion."""
    book = read.objects(cgm)
    root = solid.body
    for kind in (91, 101, 96):
        (root,), _ = read.counted(root, read.payload(book, root, kind))
    faces, control = read.counted(root, read.payload(book, root, 97))
    mask = int.from_bytes(control[:-2], 'little')
    points, lines, uses, patches = {}, {}, {}, {}
    oriented = Counter()
    n = len(ring)
    for i, face in enumerate(faces):
        [(surface, cycle)] = read.face_cycles(book, face)
        reverse = mask & (16 << i)
        contour = []
        for edge, a, b, curve, sense in cycle:
            p, q = read.lift(book, surface, curve)
            if sense != 7:
                p, q = q, p
            need(points.setdefault(a, p) == p and points.setdefault(b, q) == q, 'Mismatched face charts')
            line = [p, q] if sense == 7 else [q, p]
            need(lines.setdefault(edge, line) == line, 'Conflicting edge charts')
            uses.setdefault(edge, []).append(face)
            oriented[(edge, b, a) if reverse else (edge, a, b)] += 1
            contour.append(display_mesh.f32(p))
        if reverse:
            contour.reverse()
        need(len(set(contour)) == len(contour), 'Collapsed float32 face')
        if i < n:
            patches[face] = display_mesh.flat([contour])
        else:
            patches[face] = _cap(contour, i == n + 1)
        boundary = Counter()
        for strip in patches[face]:
            for a, b, c in display_mesh.triangles(strip):
                display_mesh.normal(a, b, c)
                boundary.update(((a, b), (b, c), (c, a)))
        rim = boundary - Counter({(b, a): k for (a, b), k in boundary.items()})
        need(rim == Counter(zip(contour, contour[1:] + contour[:1])), 'Tessellation changed the face boundary')
    need(
        len(points) == 2 * n
        and set(points.values()) == {(*p, z) for p in ring for z in (0, h)}
        and len(lines) == 3 * n
        and len(patches) == n + 2
        and len(oriented) == 6 * n
        and all(oriented[e, b, a] == v == 1 for (e, a, b), v in oriented.items()),
        'Open or inconsistent outline shell',
    )
    vertices = {k: display_mesh.f32(p) for k, p in points.items()}
    need(len(set(vertices.values())) == len(vertices), 'Float32 display collapsed vertices')
    edges = {k: list(map(display_mesh.f32, line)) for k, line in lines.items()}
    return solid, vertices, edges, uses, patches, {}, {}


def _verify(raw, ring, height):
    """Verify stored streams, including a byte-exact CGR and thumbnail reconstruction."""
    from independent_preview import attach
    regions = read_regions(raw)
    need(
        len(regions) == 41
        and regions[41].name == 'CATPreview'
        and regions[41].parent == 3
        and regions[36].parent == 35
        and regions[36].name == 'Cont_' + regions[35].name,
        'Outline display directory',
    )
    host, nonce, epoch, slot = unpack_from('<4I', bytes.fromhex(regions[2].name[1:]))
    low, high = unpack_from('>II', regions[2].times)
    ticks = low + (high << 32)
    need((host, slot) == (0x56C00008, 0x3B), 'Unknown outline identity')
    identity = Identity(epoch, nonce, elapsed=ticks // 10_000_000 - 11644473600 - epoch)
    mesh, names, versions = _model(raw, ring, height)
    need(regions[36].payload == display.nested(mesh, identity, ticks), 'Stale outline display')
    # Remove the preview entry and restore the preceding CATIA1 archive.
    from catre import archive

    entries = [
        archive.Entry(r.name, r.parent, r.payload if r.kind == 2 else None, r.marker)
        for k, r in regions.items()
        if k != 41
    ]
    cached = archive.pack(entries, regions[2].name, ticks)
    need(attach(cached, [], mesh=mesh) == raw, 'Stale outline thumbnail')
    return names, versions


def emit(ring, height):
    """Write a single analytic XY sketch, its Pad, CGR and upper-view CATPreview."""
    from independent_preview import attach
    volume = _validate(ring, height)
    identity = Identity(int(time.time()), secrets.randbelow(0xF000) + 0x1000, line_id=secrets.randbelow(1 << 28) + 4096)
    entries = document.project(
        identity, 'Outline.CATPart', (ring, height), make=_make_spec, check=lambda data: _check_spec(data, ring, height),
        product_id=identity.line_id + 53 + 2*len(ring),
    )
    plain = q2.pack_result(
        identity, entries, _journal(ring, height), graph_builder=_make_graph, mode_builder=body_modes.modes
    )
    mesh, _, _ = _model(plain, ring, height)
    cached = pack_display(plain, read_regions(plain), identity, display.representations(mesh))
    raw = attach(cached, [], mesh=mesh)
    names, versions = _verify(raw, ring, height)
    return raw, dict(
        backend='OutlinePad',
        operations=['Pad'],
        expected_history=names,
        offline_only=True,
        parameter_linkage='none',
        reference_skeleton=False,
        catia_verified=False,
        step_geometry_verified=False,
        volume_mm3=volume,
        display_sag_mm=display.SAG,
        algorithm_versions=versions,
    )
