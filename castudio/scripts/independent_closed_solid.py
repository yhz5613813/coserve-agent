"""Experimental analytic closed CGM bodies in a modern b33_datums.Geometry.

Write an explicit, non-parametric result. All lengths are in millimetres.
Only support geometry is shared. Each face has its own oriented boundary.
"""

from collections import defaultdict
from math import pi
from struct import pack, unpack_from
import math
import secrets
import time

from catre import product, results
import b33_datums_reader as reader
import independent_sheet_part as part
import independent_spline_stream as sp


def _d(*args):
    return pack('<%dd' % len(args), *args)


class _Shell:
    def __init__(self):
        self.rows = []
        self.faces = []
        self.ends = defaultdict(list)
        self.uses = defaultdict(list)
        self.reversed_curves = set()
        self.mask = 1

    def add(self, key, kind, links=(), data=b'', counted=False, flags=3):
        self.rows.append((key, kind, links, data, counted, flags))

    def iso(self, key, surface, mode, *values):
        self.add(key, 0x18, [surface], bytes([mode]) + _d(*values))

    def edge(self, key, curves, limits, vertices, reverse_chart=False, reverse_edge=False, scale=1.0):
        # Map the second chart's abscissa to the first. A sphere's
        # longitude unit differs from its rim radius except at the equator.
        lo, hi = limits
        mapping = ('map', key)
        if reverse_chart:
            self.reversed_curves.add(curves[1])
        sign = -1 if reverse_chart else 1
        params = _d(lo, hi, 0, lo / scale, hi / scale, sign * scale, 0)
        self.add(mapping, 0x25, curves, bytes([11, 0x87, 13]) + params, True)
        # Each endpoint selects min or max separately on both charts.
        marks = (0x89, 0x86) if reverse_chart else (0x8A, 0x85)
        points = []
        for end, vertex in enumerate(vertices):
            point = ('incidence', key, end)
            points.append(point)
            self.ends[vertex].append(point)
            self.add(point, 6, [mapping, *curves], bytes([marks[end ^ reverse_edge]]), True)
        self.add(key, 0x5E, [mapping, *vertices, *points], bytes([0x22 if reverse_edge else 0x21]))

    def face(self, chart, sides, support=None, reverse=False):
        face, loop = ('face', chart), ('loop', chart)
        if support is None:
            support = chart
        if reverse:
            self.mask |= 1 << (4 + len(self.faces))
        self.faces.append(face)
        self.add(face, 0x5F, [support, loop], bytes([3 if reverse else 5]), True)
        self._loop(loop, support, sides, reverse, False)

    def hole(self, chart, support, sides):
        face = ('face', chart)
        row = next(r for r in self.rows if r[0] == face)
        if row[2][0] != support:
            raise ValueError("Opening is on another face")
        loop = ('hole-loop', chart, len(row[2]))
        row[2].append(loop)
        self._loop(loop, support, sides, row[3] == bytes([3]), True)

    def _loop(self, loop, support, sides, reverse, hole):
        links, senses = [], 0
        for i, (iso, edge, forward, increasing) in enumerate(sides):
            links.extend((iso, edge))
            self.uses[edge].append(forward ^ reverse)
            aligned = iso not in self.reversed_curves
            senses |= (forward | (aligned << 1) | (increasing << 2)) << (3 * i)
        n = len(sides)
        data = bytes([128 + n, 80 if hole else 65]) + senses.to_bytes((3 * n + 7) // 8, 'little') + bytes([1])
        self.add(loop, 0x62, links + [support], data, True)

    def finish(self, store, center, half):
        for vertex, ends in self.ends.items():
            place = ('place', vertex)
            self.add(place, 5, ends, counted=True)
            self.add(vertex, 0x5D, [place], bytes(1))
        if any(sorted(pair) != [False, True] for pair in self.uses.values()):
            raise ValueError('Unpaired boundary')
        box = pack('<6f', *(t for x, r in zip(center, half) for t in (x - r - 0.1, x + r + 0.1)))
        self.add('body', 0x5B, ['domain'], bytes([5, 1]) + box, True, 0x13)
        self.add('domain', 0x65, ['volume'], bytes([5, 13]), True)
        self.add('volume', 0x60, ['shell'], counted=True)
        # Four control bits followed by one reversal bit per face.
        flags = self.mask.to_bytes((len(self.faces) + 11) // 8, 'little')
        self.add('shell', 0x61, self.faces, bytes(1) + flags + bytes([3]), True)
        if len(self.rows) + store.tag > 65535:
            raise ValueError('CGM tag capacity')
        if len(self.rows) > 96 or any(row[1] in (0x27, 0x20) for row in self.rows):
            # The longer form can address earlier records using two-byte
            # distances. Order dependencies before their owners.
            order = [0x27, 0x19, 0x28, 0x29, 0x2A, 0x2B, 0x18, 0x20, 0x25, 6, 5, 0x5D, 0x5E, 0x62, 0x5F, 0x61, 0x60, 0x65, 0x5B]
            self.rows.sort(key=lambda row: order.index(row[1]))
            tags = _records(store, self.rows)
        else:
            # Forward links in this dialect carry a six-bit relative offset.
            order = {
                0x28: 0,
                0x2A: 0,
                0x2B: 0,
                0x18: 1,
                0x5F: 2,
                0x62: 2,
                0x5B: 4,
                0x65: 4,
                0x60: 4,
                0x61: 4,
                0x5D: 5,
                5: 5,
            }
            self.rows.sort(key=lambda row: order.get(row[1], 3))
            ids = {row[0]: i for i, row in enumerate(self.rows)}
            if len(ids) != len(self.rows) or any(
                not -63 <= ids[t] - i <= 64 for i, row in enumerate(self.rows) for t in row[2]
            ):
                raise ValueError('CGM record ordering exceeds local link range')
            tags = store.block(self.rows)
        return tags['body'], [(tags[face], i) for i, face in enumerate(self.faces, 1)]


def _sphere(shell, center, r):
    # Two polar charts. Longitude abscissae are arc lengths and the
    # meridians have opposite parameter directions across each join.
    h = pi * r / 2
    for i in range(2):
        a = i * pi
        shell.add(
            i,
            0x2A,
            data=_d(
                *center, r, 0, 0, 0, r, 0, 0, 0, r, r, a, a + pi / 2, -pi / 2, pi / 2, r, (a - 3 * pi / 4) * r
            ),
        )
    shell.iso('east', 1, 1, 3 * h, -h, h)
    shell.iso('west', 1, 0x48, -h, 2 * h, 0)
    shell.iso('return_east', 0, 0x48, -h, -h, 0)
    shell.iso('return_west', 0, 1, 2 * h, -h, h)
    for name, flip in [('east', False), ('west', True)]:
        shell.edge(('arc', name), [name, 'return_' + name], (-h, h), ('south', 'north'), True, flip)
    shell.face(1, [('west', ('arc', 'west'), False, True), ('east', ('arc', 'east'), True, True)])
    shell.face(0, [('return_east', ('arc', 'east'), False, True), ('return_west', ('arc', 'west'), True, True)])


def _torus(shell, center, major, minor, frame):
    # Four half-period rectangles. Use shared topological edges even at
    # the chart cuts, with one increasing UV line on each adjacent face.
    def chart(i):
        a = i * pi
        return a, a + pi, a - pi / 2, a + 3 * pi / 2

    def vertex(i, j):
        return ('vertex', i % 2, j % 2)

    u, v = pi * major, pi * minor
    for j in range(2):
        for i in range(2):
            shell.add(
                (i, j),
                0x2B,
                data=_d(
                    *center, *frame[0], *frame[1], *frame[2], major, minor, *chart(i), *chart(j), major, minor, 0
                ),
            )
    for j in range(2):
        for i in range(2):
            for axis, fixed, step in [(1, i * u, v), (2, j * v, u)]:
                k = j if axis == 1 else i
                limits = (k * step, (k + 1) * step)
                a, b = (i, j), (1 - i, j) if axis == 1 else (i, 1 - j)
                edge = (axis, i, j)
                curves = [(edge, a), (edge, b)]
                other = (2 * u if axis == 1 else 2 * v) if fixed == 0 else fixed
                for name, support, level in zip(curves, (a, b), (fixed, other)):
                    shell.iso(name, support, axis, level, *limits)
                shell.edge(edge, curves, limits, (vertex(i, j), vertex(i + (axis == 2), j + (axis == 1))))
    for j in range(2):
        for i in range(2):
            sides = [((2, i, j), True), ((1, 1 - i, j), True), ((2, i, 1 - j), False), ((1, i, j), False)]
            shell.face((i, j), [((e, (i, j)), e, f, f) for e, f in sides])


def _unit(v):
    return tuple(x / math.hypot(*v) for x in v)


def _cross(a, b):
    x, y, z = a
    u, v, w = b
    return y * w - z * v, z * u - x * w, x * v - y * u


def _basis(delta):
    axis = _unit(delta)
    # Choose the coordinate direction furthest from parallel to the axis.
    k = min(range(3), key=lambda i: abs(axis[i]))
    ref = tuple(float(i == k) for i in range(3))
    y = _unit(_cross(axis, ref))
    x = _unit(_cross(y, axis))
    return x, y, axis


def _modes(features):
    # Two roots, one explicit shape under the part body and the datum planes.
    roots = [2, 3]
    children = [-1, -1, 15, -1, 9, 11, 13]
    owners = [-1, -1, 3, 3, -1, -1, -1]
    ids = [features.rows[n].ident if n > 0 else n for n in roots + children]
    tables = [[2, 2, 0, 3], roots, [-1, 15], [-1, -1], [-1, -1], ids, children, owners]
    return b''.join(pack(f'<I{len(row)}i', len(row), *row) for row in tables) + pack('<I', 7) + bytes(28)


def _readback(raw, kind, origin, radii, direction):
    """Walk the saved body through its history, including both uses of every edge."""
    streams = reader.streams(raw)
    features = reader.Features(streams['spec'])
    solid = features.rows[15]
    check = reader.check
    check(
        solid.kind == 'Solid'
        and solid.parents == (3,)
        and features.links(features.rows[3])['_FtrList'] == [(15, solid.ident)],
        'Unexpected Solid owner',
    )
    history = reader.History(streams['history'])
    step = history.by_feature[15]
    g = reader.Geometry(streams['geometry'])
    domain, box = g.body(step.body)
    check(g.modern and box and step.shown == 1, 'No visible solid')
    (volume,) = g.links(g.get(domain, 0x65), 1)[0]
    (shell,) = g.links(g.get(volume, 0x60), 1)[0]
    if kind == 'annular':
        count = sum(1 if c == 'plane' else 2 for c, *_ in radii)
    else:
        count = {'sphere': 2, 'torus': 4}[kind]
    shell_record = g.get(shell, 0x61)
    faces, offset = g.links(shell_record, count)
    mask = int.from_bytes(shell_record.data[offset + 1 : -1], 'little')
    expected_mask = 1
    check(
        [history.cells[c] for c in step.cells] == [(step.key, i, t) for i, t in enumerate(faces, 1)],
        'Solid history does not identify the shell faces',
    )
    uses, incidence = defaultdict(list), defaultdict(set)
    supports = []
    shoulders = {}
    poles = set()
    extents = {}
    if kind == 'annular':
        expected = []
        frame = _basis(direction)
        for c, radius, a, b in radii:
            if c == 'plane':
                center = tuple(x + a * v for x, v in zip(origin, frame[2]))
                if radius[0] < radius[1]:
                    expected_mask |= 1 << (4 + len(expected))
                # A planar disk has one outer loop. A shoulder or aperture
                # has a second, oppositely oriented inner loop.
                shoulders[len(expected)] = sorted((r for r in radius if r > 0), reverse=True)
                expected.append((0x27, sp._plane(center, *frame[:2]), None))
                continue
            if c is not None:
                for z in (a, b):
                    if z in (c - radius, c + radius):
                        for side in range(2):
                            poles.add(len(expected) + side)
            def ordinate(z):
                if c is None:
                    return z
                if z in (c - radius, c + radius):
                    return math.copysign(pi * radius / 2, z - c)
                return radius * math.asin((z - c) / radius)
            for side in range(2):
                extents[len(expected) + side] = (ordinate(min(a,b)), ordinate(max(a,b)))
            if a > b:
                expected_mask |= 3 << (4 + len(expected))
            center = origin if c is None else tuple(x + v * c for x, v in zip(origin, _unit(direction)))
            expected.extend([(0x28 if c is None else 0x2A, center, radius)] * 2)
    else:
        expected = [(0x2A if kind == 'sphere' else 0x2B, origin, radii[0])] * count
    check(mask == expected_mask, 'Wrong shell orientation')
    for index, face in enumerate(faces):
        face_record = g.get(face, 0x5F)
        loop_count = len(shoulders[index]) if index in shoulders else 1
        (support, *loops), at = g.links(face_record, 1 + loop_count)
        inward = bool(mask & (16 << index))
        check(face_record.data[at:] == bytes([3 if inward else 5]), 'Wrong face orientation')
        record = g.records[support]
        if index in shoulders:
            supports.append((record.kind, record.data, None))
        else:
            center = unpack_from('<3d', record.data)
            offset = 25 + 8 * (6 - record.data[24].bit_count()) if record.kind == 0x28 else 96
            if record.kind == 0x28 and kind == 'annular':
                # A rotated shaft can have the right centre and radius while
                # its cylindrical axis no longer meets either disk. Decode the
                # stored radial frame independently of the cylinder writer.
                zeros = record.data[24]
                check(zeros < 64, 'Invalid radial frame flags')
                values = iter(unpack_from(f'<{6 - zeros.bit_count()}d', record.data, 25))
                radial = tuple(0. if zeros & (1 << k) else next(values) for k in range(6))
                check(radial == frame[0] + frame[1], 'Wrong cylinder frame')
            radius = unpack_from('<d', record.data, offset)[0]
            if record.kind == 0x2A and kind == 'annular':
                check(unpack_from('<9d', record.data, 24) == tuple(radius * x for axis in frame for x in axis),
                      'Wrong spherical frame')
            if record.kind == 0x2B:
                check(unpack_from('<2d', record.data, offset) == radii, 'Wrong toroidal support')
            supports.append((record.kind, center, radius))
        for inner, loop in enumerate(loops):
            boundary = g.get(loop, 0x62)
            size = (boundary.data[0] - 129) // 2
            refs, offset = g.links(boundary, 2 * size + 1)
            flags = boundary.data[offset:]
            check(
                2 <= size <= 4 and refs[-1] == support and flags[:2] == bytes([128 + size, 80 if inner else 65]) and flags[-1] == 1,
                'Invalid solid loop',
            )
            if index in poles:
                check(size == 3, 'Expected two meridians and a spherical rim')
            bits = int.from_bytes(flags[2:-1], 'little')
            path = []
            meridians = 0
            for i, (iso, edge) in enumerate(zip(refs[::2], refs[1::2])):
                curve = g.get(iso, 0x19 if index in shoulders else 0x18)
                owners, pos = g.links(curve, 1, counted=False)
                check(owners == [support], 'Wrong chart')
                if index in shoulders:
                    radius = shoulders[index][inner]
                    j = 1 - i if inner else i
                    arc = unpack_from('<5dBd', curve.data, pos)
                    check(size == 2 and len(curve.data) == pos + 49 and arc[:3] == (0., 0., radius)
                          and arc[3:6] == (j * pi * radius, (j + 1) * pi * radius, 1)
                          and math.isclose(arc[6], (j - 0.5) * pi * radius, abs_tol=1e-12),
                          'Wrong shoulder boundary')
                elif index in extents:
                    mode, fixed, low_v, high_v = unpack_from('<B3d', curve.data, pos)
                    if mode == 1:
                        check((low_v, high_v) == extents[index], 'Wrong axial trim')
                        meridians += 1
                    else:
                        check(mode == 2 and any(math.isclose(fixed, end, abs_tol=1e-8)
                              for end in extents[index]), 'Wrong rim latitude')
                row = g.get(edge, 0x5E)
                (mapping, a, b, p, q), at = g.links(row, 5, counted=False)
                incidence[a].add(p)
                incidence[b].add(q)
                chart = g.get(mapping, 0x25)
                curves, start = g.links(chart, 2)
                lo, hi, error, low, high, scale, shift = unpack_from('<7d', chart.data, start + 3)
                check(
                    hi > lo
                    and high > low
                    and error == shift == 0
                    and math.isclose((high - low) * abs(scale), hi - lo, rel_tol=1e-12),
                    'Inconsistent chart scale',
                )
                check(iso in curves and math.isfinite(scale) and scale != 0, 'Invalid edge mapping')
                forward = bool(bits & 1)
                aligned = iso == curves[0] or scale > 0
                check(
                    bool(bits & 2) == aligned and bool(bits & 4) == (forward ^ (not aligned) ^ (row.data[at] == 0x22)),
                    'Inconsistent chart orientation',
                )
                bits >>= 3
                path.append((a, b) if forward else (b, a))
                uses[edge].append((forward ^ inward, curves.index(iso)))
            check(index not in extents or meridians == 2, 'Missing meridian')
            check(not bits and all(a[1] == b[0] for a, b in zip(path, path[1:] + path[:1])), 'Open face')
    check(supports == expected, 'Wrong support positions')
    disks = sum(len(loops) == 1 for loops in shoulders.values())
    # Each pole belongs to two charts of a single spherical face.
    axial_ends = disks + len(poles) // 2
    check(axial_ends in (0, 2), 'Unpaired axial ends')
    openings = len(shoulders) - disks
    genus_one = kind == 'torus' or (kind == 'annular' and not axial_ends)
    check(
        len(incidence) - len(uses) + count - openings == (0 if genus_one else 2),
        'Invalid Euler characteristic',
    )
    for pair in uses.values():
        check(len(pair) == 2 and all(a != b for a, b in zip(*pair)), 'Unpaired solid edge')
    for vertex, points in incidence.items():
        check(set(g.links(g.vertex(vertex), len(points))[0]) == points, 'Inconsistent vertex incidence')
    return dict(faces=count, edges=len(uses), vertices=len(incidence), geometry_release=g.release)


def read_closed(data, g, body):
    """Recover a complete sphere or ring only if all angular charts cover it."""
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeSphere, BRepPrimAPI_MakeTorus
    from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt
    from independent_native_reference import _line

    check = reader.check
    domain, _ = g.body(body)
    (volume,), _ = g.links(g.get(domain, 0x65), 1)
    (shell,), _ = g.links(g.get(volume, 0x60), 1)
    row = g.get(shell, 0x61)
    count = row.data[0] - 128
    if count not in (2, 4):
        return None
    faces, _ = g.links(row, count)
    patches = []
    for tag in faces:
        face = g.get(tag, 0x5F)
        if face.data[0] != 130:
            return None
        (support, loop), _ = g.links(face, 2)
        surface = g.records[support]
        if surface.kind != (0x2A if count == 2 else 0x2B):
            return None
        patches.append((surface.data, g.get(loop, 0x62)))

    sphere = count == 2
    covered = set()
    for buf, loop in patches:
        check(len(buf) == (152 if sphere else 200), 'Unknown closed carrier')
        values = unpack_from('<19d' if sphere else '<25d', buf)
        center = values[:3]
        radius = values[12]
        check(.01 <= radius <= 1e5 and all(abs(x) <= 1e5 for x in center), 'Invalid closed surface')
        scale = radius if sphere else 1.
        frame = tuple(tuple(a/scale for a in values[k:k+3]) for k in (3,6,9))
        x, y, axis = frame
        check(all(abs(math.hypot(*v)-1) <= 1e-10 for v in frame)
              and math.dist(_cross(x,y),axis) < 1e-10, 'Invalid closed frame')
        if covered:
            check(frame == common, 'Inconsistent surface axes')
        common = frame
        refs, _ = g.links(loop, 2*count+1)
        spans = []
        for tag in refs[:-1:2]:
            line = g.get(tag, 0x18)
            _, pos = g.links(line, 1, counted=False)
            spans.append(_line(line.data[pos:], (radius, 0., math.tau*radius)))
        if sphere:
            start, stop, low, high, unit, shift = values[13:]
            check(start in (0., pi) and math.dist((stop,low,high,unit,shift),
                  (start+pi/2,-pi/2,pi/2,radius,(start-3*pi/4)*radius)) <= 1e-8, 'Partial sphere')
            pole = pi*radius/2
            ends = sorted((a[0],b[0],min(a[1],b[1]),max(a[1],b[1])) for a,b in spans)
            for edge, u in zip(ends, (2*pole,3*pole) if start else (-pole,2*pole)):
                check(math.dist(edge,(u,u,-pole,pole)) < 1e-8, 'Missing polar meridian')
            covered.add(start)
        else:
            minor, u, u1, a, b, v, v1, c, d, du, dv, shift = values[13:]
            check(.01 <= minor <= radius-.01 and u in (0.,pi) and v in (0.,pi)
                  and math.dist((u1,a,b,v1,c,d,du,dv,shift),
                    (u+pi,u-pi/2,u+3*pi/2,v+pi,v-pi/2,v+3*pi/2,radius,minor,0.)) <= 1e-8,
                  'Partial torus')
            corners = [(s*radius,t*minor) for s,t in ((u,v),(u1,v),(u1,v1),(u,v1))]
            for ab, expected in zip(spans, zip(corners,corners[1:]+corners[:1])):
                check(all(math.dist(p,q)<1e-8 for p,q in zip(sorted(ab),sorted(expected))), 'Incomplete torus trim')
            covered.add((u,v))
    check(len(covered) == count, 'Missing angular chart')
    # Validate shell incidence, senses and feature ownership before creating a solid.
    check(reader.History(reader.streams(data)['history']).by_feature[15].body == body, 'Wrong analytic body')
    if sphere:
        _readback(data, 'sphere', center, (radius,), None)
        return BRepPrimAPI_MakeSphere(gp_Pnt(*center), radius).Shape()
    _readback(data, 'torus', center, (radius,minor), axis)
    return BRepPrimAPI_MakeTorus(gp_Ax2(gp_Pnt(*center),gp_Dir(*axis)), radius, minor).Shape()


def generate_closed(kind, origin, radii, direction=None):
    """Encode the verified sphere, ring or revolved profile.

    For closed profiles, radii holds the ordered zones and direction the axis.
    """
    identity, store, bodies = solid_store()
    if kind == 'annular':
        body = _bands(store, origin, direction, radii)
    else:
        shell = _Shell()
        if kind == 'sphere':
            _sphere(shell, origin, radii[0])
            half = radii * 3
        elif kind == 'torus':
            frame = _basis(direction)
            _torus(shell, origin, *radii, frame)
            half = tuple(radii[0] * math.sqrt(max(0, 1 - a * a)) + radii[1] for a in frame[2])
        else:
            raise ValueError('Unknown solid type')
        body = shell.finish(store, origin, half)
    geometry, visible, bodies = sp._stream(identity, store, bodies + [body])
    raw = archive_solid(identity, geometry, visible, bodies)
    return raw, _readback(raw, kind, origin, radii, direction)


def solid_store():
    identity = product.Identity(int(time.time()) - 1, 4096 + secrets.randbelow(61440))
    store = sp.d.Geometry(0, pack('<BH', 8, sp._LEVEL))
    bodies = [sp._block(store, 0x27, sp._plane(*frame)) for frame in sp.d.PART_PLANES.values()]
    return identity, store, bodies


def archive_solid(identity, geometry, visible, bodies):
    spec, ident, placed, objects = part._specification(identity, [], 0, explicit_solid=True)
    features = reader.Features(spec)
    streams = dict(
        CATProdCont=product.product(identity, product_id=ident + 1),
        CATPrtCont=spec,
        CGMGeom=geometry,
        CATSeeBodyCont=visible,
        CATMFBRP=part._history(identity, placed, bodies, objects),
        CATBRepModeContainer=_modes(features),
        CATStdCont=results.layers(),
    )
    return part._archive(identity, 'Solid.CATPart', features, streams)


def _records(store, rows):
    # All references are to earlier geometry. Longer distances use compact
    # unsigned integers, avoiding the 64-record limit on forward links.
    def distance(n):
        if 0 < n < 64:
            return bytes([4 * n + 1])
        if 64 <= n < 256:
            return bytes([4, n])
        if 256 <= n <= 65535:
            return pack('<BH', 8, n)
        raise ValueError('Out of range link')

    tags = {}
    for name, kind, refs, data, counted, flags in rows:
        if name in tags or len(refs) > (127 if kind in (0x61, 0x62) else 63) or not all(k in tags for k in refs):
            raise ValueError('Invalid record graph')
        store.tag += 1
        tags[name] = store.tag
        raw = bytes([128 + len(refs)]) if counted else b''
        raw += b''.join(distance(store.tag - tags[ref]) for ref in refs) + data
        if kind == 0x5B:
            raw += store.level
        if len(raw) <= 255:
            head = bytes([0xB2, flags, kind, len(raw), 5])
        elif kind in (0x20, 0x61, 0x62) and len(raw) <= 4096:
            head = pack('<BBBIB', 0xA5, flags, kind, len(raw), 5)
        else:
            raise ValueError('CGM record exceeds payload capacity')
        store.records.append(head + raw)
    return tags


def _circle(radius, lo, hi):
    return pack('<5dBd', 0, 0, radius, lo, hi, 1, lo - pi * radius / 2)


def _bands(store, base, axis, bands):
    """A closed profile of cylinders and spherical zones.
    Curved segments carry (sphere centre z or None, radius, from z, to z).
    A flat shoulder carries ('plane', (incoming radius, outgoing radius), z, z).
    A profile may terminate at the axis on flat disks or at spherical poles.
    """
    shell = _Shell()
    frame = _basis(axis)
    coordinates = {}
    n = len(bands)
    axial = set()
    poles = set()
    for i, (c, r, a, b) in enumerate(bands):
        for side, z in enumerate((a, b)):
            if c == 'plane':
                if r[side] == 0:
                    axial.add((i, side))
            elif c is not None and z in (c - r, c + r):
                axial.add((i, side))
                poles.add(i + side)
    if axial and axial != {(0, 0), (n - 1, 1)}:
        raise ValueError('Invalid axial end arrangement')

    def vertex(i, j):
        if i in poles:
            return ('pole', i)
        return ('rim', i % n, j % 2)

    def surface(i, j):
        return (i, None) if bands[i][0] in (None, 'plane') else (i, j)

    def v(i, z):
        c, r, _, _ = bands[i]
        if c is None:
            return z
        if z in (c - r, c + r):
            return math.copysign(pi * r / 2, z - c)
        return r * math.asin((z - c) / r)

    def boundary(i, j, first):
        return ('lat', (i + (not first)) % n, j)

    def meridian(i, j):
        return ('mer', i, j % 2)

    for i, (c, r, low, high) in enumerate(bands):
        if c == 'plane':
            center = tuple(x + low * v for x, v in zip(base, frame[2]))
            shell.add(surface(i, 0), 0x27, data=sp._plane(center, *frame[:2]))
        elif c is None:
            radial = frame[0] + frame[1]
            zeros = sum(1 << k for k, x in enumerate(radial) if not x)
            data = _d(*base) + bytes([zeros]) + _d(*(x for x in radial if x))
            data += pack('<5dB', r, 0, math.tau * r, -1e7, 1e7, 7)
            shell.add(surface(i, 0), 0x28, data=data)
        else:
            center = tuple(o + d * c for o, d in zip(base, frame[2]))
            basis = tuple(r * x for vector in frame for x in vector)
            for j in range(2):
                t = (j + 0.5) * pi
                shell.add(
                    surface(i, j),
                    0x2A,
                    data=_d(*center, *basis, r, t, t + pi / 2, -pi / 2, pi / 2, r, (t - 3 * pi / 4) * r),
                )

    def join(edge, first, second, value, mode, limits, ends, scale=1.0):
        curves = []
        for k, (chart, fixed) in enumerate(zip((first, second), value)):
            curve = edge, chart
            coordinates[chart, edge] = curve
            lo, hi = limits
            factor = 1 if not k else scale
            if bands[chart[0]][0] == 'plane':
                shell.add(curve, 0x19, [surface(*chart)], _circle(fixed, chart[1] * pi * fixed, (chart[1] + 1) * pi * fixed))
            else:
                shell.iso(curve, surface(*chart), mode, fixed, lo / factor, hi / factor)
            curves.append(curve)
        shell.edge(edge, curves, limits, ends, scale=scale)

    for i, (c, r, a, b) in enumerate(bands):
        prev = (i - 1) % n
        for j in range(2):
            if c != 'plane':
                span = pi * r
                ends = (vertex(i, j), vertex(i + 1, j))
                join(
                    meridian(i, j),
                    (i, j),
                    (i, 1 - j),
                    (j * span, (2 - j) * span),
                    1,
                    (v(i, min(a, b)), v(i, max(a, b))),
                    ends if a < b else ends[::-1],
                )
            # Circle abscissas on a plane follow the actual rim. On a
            # sphere they follow the equatorial radius of its own chart.
            r1 = r[0] if c == 'plane' else r
            r2 = bands[prev][1][1] if bands[prev][0] == 'plane' else bands[prev][1]
            if i == 0 and axial:
                # The section closes along the axis. A pole has one vertex
                # shared by the two meridians and no zero-length circle.
                continue
            span = pi * r1
            join(
                boundary(i, j, True),
                (i, j),
                (prev, j),
                (r1 if c == 'plane' else v(i, a), r2 if bands[prev][0] == 'plane' else v(prev, a)),
                2,
                (j * span, (j + 1) * span),
                (vertex(i, j), vertex(i, j + 1)),
                r1 / r2,
            )
    for i, (c, r, a, b) in enumerate(bands):
        if c == 'plane':
            reverse = r[0] < r[1]
            chart = surface(i, 0)
            for outer in ((True,) if min(r) == 0 else (True, False)):
                sides = []
                for j in ((0, 1) if outer else (1, 0)):
                    e = boundary(i, j, outer != reverse)
                    sides.append((coordinates[(i, j), e], e, outer, outer))
                if outer:
                    shell.face(chart, sides, reverse=reverse)
                else:
                    shell.hole(chart, chart, sides)
            continue
        for j in range(2):
            sides = []
            if i + int(a > b) not in poles:
                sides.append((boundary(i, j, a < b), True))
            sides.append((meridian(i, j + 1), True))
            if i + int(a < b) not in poles:
                sides.append((boundary(i, j, a > b), False))
            sides.append((meridian(i, j), False))
            shell.face((i, j), [(coordinates[(i, j), e], e, f, f) for e, f in sides], surface(i, j), a > b)
    lo = min(min(b[2:]) for b in bands)
    hi = max(max(b[2:]) for b in bands)

    def max_radius(c, r, a, b):
        if c == 'plane':
            return max(r)
        if c is None or min(a, b) <= c <= max(a, b):
            return r
        return math.sqrt(r * r - min(abs(a - c), abs(b - c)) ** 2)

    R = max(max_radius(*band) for band in bands)
    mid = tuple(x + t * (hi + lo) / 2 for x, t in zip(base, frame[2]))
    half = tuple(abs(t) * (hi - lo) / 2 + R * math.sqrt(max(0, 1 - t * t)) for t in frame[2])
    return shell.finish(store, mid, half)
