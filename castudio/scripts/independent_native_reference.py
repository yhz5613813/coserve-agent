"""Read CATIA's imported planar, cylindrical and conical solid from the visible CGM shell.

A common edge may use two different local intervals. Resolve each face loop
on its own carrier, check the two lifts in world coordinates and retain the
analytic circular rim when the planar representation is a fitted pcurve.
"""

from collections import defaultdict
from math import atan2, cos, dist, hypot, pi, sin, tau
from struct import pack, unpack_from

from OCP.BRepBuilderAPI import (
    BRepBuilderAPI_MakeEdge,
    BRepBuilderAPI_MakeFace,
    BRepBuilderAPI_MakeSolid,
    BRepBuilderAPI_MakeWire,
    BRepBuilderAPI_Sewing,
)
from OCP.ElSLib import ElSLib
from OCP.GC import GC_MakeArcOfCircle
from OCP.TopAbs import TopAbs_SHELL
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Ax3, gp_Cone, gp_Cylinder, gp_Dir, gp_Pln, gp_Pnt

from b33_datums_reader import check
from independent_closed_solid import _cross
from independent_intersection_solid import _decode_trim

EPS = 1e-6


def cone_frame(buf):
    """Decode a right circular cone, with scaled longitude and true slant length."""
    check(len(buf) == 184, 'Unknown cone layout')
    values = unpack_from('<23d', buf)
    o, x, y, z = (values[k:k+3] for k in range(0, 12, 3))
    angle, r, a, b, low, high, unit, factor, offset, start, end = values[12:]
    slope = pi/2-angle
    check(1e-8 < abs(slope) < pi/2-1e-8 and .01 <= r <= 1e5 and .01 <= unit <= 1e5
          and dist(_cross(x, y), z) < 1e-9 and all(abs(hypot(*t)-1) < 1e-10 for t in (x, y, z))
          and all(abs(t) <= 1e6 for t in o) and low <= 0 <= high
          and dist((a, b, factor, offset, start, end), (0, tau, 1, 0, 0, tau)) < EPS,
          'Invalid cone')
    return o, x, y, unit, slope, r


def _frame(g, tag):
    record = g.records[tag]
    if record.kind == 0x27:
        if not g.modern and len(record.data) == 73 and record.data[24] in (0x5D, 0x5E):
            o = unpack_from('<3d', record.data)
            a, b = unpack_from('<2d', record.data, 25)
            x = (a,0.,0.) if record.data[24] == 0x5E else (0.,a,0.)
            y = (0.,0.,b)
        else:
            o, x, y = g.frame(record.data)
        cylinder = None
    elif record.kind == 0x29:
        o, x, y, unit, slope, r = cone_frame(record.data)
        cylinder = unit, 0., unit*tau, slope, r
    else:
        check(record.kind == 0x28, 'Unsupported imported surface')
        buf = record.data
        o = unpack_from('<3d', buf)
        zero = buf[24]
        check(zero < 64, 'Invalid radial frame')
        n = 6 - zero.bit_count()
        values = iter(unpack_from(f'<{n}d', buf, 25))
        xy = tuple(0.0 if zero & (1 << k) else next(values) for k in range(6))
        x, y = xy[:3], xy[3:]
        r, a, b = unpack_from('<3d', buf, 25 + 8 * n)
        check(
            0.01 <= r <= 1e5 and 0 < b - a <= tau * r + EPS and max(abs(a), abs(b)) <= 1e6,
            'Invalid cylinder domain',
        )
        cylinder = r, a, b
    z = _cross(x, y)
    check(
        all(abs(t) <= 1e6 for t in o)
        and all(abs(hypot(*v) - 1) < 1e-10 for v in (x, y, z))
        and abs(sum(a * b for a, b in zip(x, y))) < 1e-10,
        'Invalid frame',
    )
    return gp_Ax3(gp_Pnt(*o), gp_Dir(*z), gp_Dir(*x)), cylinder


def _line(p, cylinder):
    mode = p[0]
    check(len(p) % 8 == 1, 'Unknown line layout')
    args = unpack_from(f'<{len(p) // 8}d', p, 1)
    if mode in (1, 2):
        fixed, a, b = args
        return [(fixed, v) if mode == 1 else (v, fixed) for v in (a, b)]
    if mode in (8, 72, 136, 64, 128):
        a, x, y, *extra = args
        b = -a
        if mode == 8:
            dx, dy = extra
        elif mode in (64, 128):
            a, b, x, y = args
            dx, dy = (0.0, -1.0) if mode == 64 else (-1.0, 0.0)
        else:
            check(not extra, 'Invalid centered line')
            dx, dy = (0.0, -1.0) if mode == 72 else (-1.0, 0.0)
        check(a < b and abs(hypot(dx, dy) - 1) < EPS, 'Invalid line range')
        return [(x + t * dx, y + t * dy) for t in (a, b)]
    if cylinder and mode == 21:
        (end,) = args
        return [(0.,0.),(0.,end)]
    if cylinder and mode in (5, 9, 18, 22):
        if mode == 22:
            return [(0., 0.), (args[0], 0.)]
        a, b = args
        if mode == 18:
            return [(a, 0.), (b, 0.)]
        return [(a, 0.), (a, b)] if mode == 5 else [(a, b), (a, 0.)]
    check(cylinder and mode in (6, 10, 14, 17), 'Unknown compact trim')
    _, u0, u1 = cylinder[:3]
    if mode == 17:
        a, b = args
        return [(u0, a), (u0, b)]
    y, *limits = args
    if mode == 6:
        (u1,) = limits
    elif mode == 10:
        (u0,) = limits
    else:
        check(not limits, 'Invalid compact arc')
    return [(u0, y), (u1, y)]


def _samples(kind, p, cylinder):
    if kind == 0x18:
        points = _line(p, cylinder)
        a, b = points
        if cylinder and abs(a[0] - b[0]) > EPS:
            check(abs(a[1] - b[1]) < EPS, 'Oblique trim')
            points.insert(1, ((a[0] + b[0]) / 2, a[1]))
    elif kind == 0x19:
        x, y, r, a, b, mode, _ = unpack_from('<5dBd', p)
        check(not cylinder and mode == 1 and 0.01 <= r <= 1e5 and 0 < b - a < tau * r + EPS, 'Invalid arc')
        points = [(x + r * cos(t / r), y + r * sin(t / r)) for t in (a, (a + b) / 2, b)]
    else:
        check(kind == 0x20 and not cylinder, 'Unsupported trim')
        evaluate = _decode_trim(p, native=True)
        knots = unpack_from(f'<{p[1] >> 2}d', p, 3)
        points = [evaluate(a + (b - a) * j / 8) for a, b in zip(knots, knots[1:]) for j in range(8)]
        points.append(evaluate(knots[-1]))
    check(
        all(abs(v) <= 1e6 for pt in points for v in pt) and dist(points[0], points[-1]) >= EPS,
        'Invalid trim domain',
    )
    return points


def _wall(axis, cylinder, segments):
    """Check the entire rectangle including extra vertices on the same rim."""
    r = cylinder[0]
    pts = [p[0] for p in segments]
    x, y = zip(*pts)
    a, b, c, d = min(x), max(x), min(y), max(y)
    check(EPS < b - a <= pi * r + EPS and d - c > EPS, 'Invalid wall span')
    perimeter = 0.0
    for row in segments:
        (u, v), (w, t) = row[0], row[-1]
        check(
            (abs(u - w) < EPS and min(abs(u - a), abs(u - b)) < EPS)
            or (abs(v - t) < EPS and min(abs(v - c), abs(v - d)) < EPS),
            'Invalid wall boundary',
        )
        perimeter += dist(row[0], row[-1])
    check(
        all(dist(seg[-1], next_seg[0]) < EPS for seg, next_seg in zip(segments, segments[1:] + segments[:1])),
        'Disconnected cylinder rectangle',
    )
    check(abs(perimeter - 2 * (b - a + d - c)) < EPS, 'Incomplete wall')
    if len(cylinder) == 5:
        slope, radius = cylinder[3:]
        check(min(radius + v*sin(slope) for v in (c, d)) >= .01-EPS, 'Cone crosses apex')
        return BRepBuilderAPI_MakeFace(gp_Cone(axis, slope, radius), a / r, b / r, c, d)
    return BRepBuilderAPI_MakeFace(gp_Cylinder(axis, r), a / r, b / r, c, d)


def _circle(points, samples):
    """Validate the plane's trim against the true arc from the adjacent cylinder."""
    arc = GC_MakeArcOfCircle(*(gp_Pnt(*v) for v in points)).Value()
    circle = arc.BasisCurve().Circ()
    origin = circle.Location()
    radius = circle.Radius()
    axis = circle.Position()
    last = -1.0
    for sample in samples:
        v = tuple(x - y for x, y in zip(sample, origin.Coord()))

        def along(direction):
            return sum(a * b for a, b in zip(v, direction.Coord()))

        angle = atan2(along(axis.YDirection()), along(axis.XDirection()))
        if angle < -EPS:
            angle += tau
        check(
            abs(along(axis.Direction())) < EPS
            and abs(hypot(*v) - radius) < 0.001
            and last < angle <= arc.LastParameter() + EPS,
            'Inconsistent circular pcurve',
        )
        last = angle
    return BRepBuilderAPI_MakeEdge(arc).Edge()


def _legacy_samples(g, curve, offset, left, right, cylinder):
    """Earlier streams attach the trim interval to the edge incidences."""
    def parameter(tag):
        point = g.get(tag, 6)
        (mapping, ref), at = g.links(point, 2)
        values = point.data[at:]
        check(len(values) == 24 and values[:12] == values[12:] and values[8:12] == bytes([1,0,0,0]),
              'Unknown edge parameter')
        chart = g.get(mapping, 0x24)
        check(chart.data[0] in (129, 130), 'Unexpected chart size')
        curves, _ = g.links(chart, chart.data[0] - 128)
        check(ref in curves and curve.tag in curves, 'Missing edge parameter')
        return unpack_from('<d', values)[0]

    a, b = parameter(left), parameter(right)
    check(-1e6 <= a < b <= 1e6, 'Invalid edge range')
    p = curve.data[offset:]
    if curve.kind == 0x19:
        x, y, r, start, end, mode, shift = unpack_from('<5dBd', p)
        check(not cylinder and mode == 1 and .01 <= r <= 1e5 and shift == 0
              and start-EPS <= a < b <= end+EPS and b-a <= pi*r+EPS, 'Invalid circular edge')
        check(abs(x) <= 1e6 and abs(y) <= 1e6, 'Invalid circular edge location')
        return [(x+r*cos(t/r), y+r*sin(t/r)) for t in (a, (a+b)/2, b)]
    check(curve.kind == 0x18 and p[1] == 0, 'Unknown earlier curve')
    if p[0] == 0:
        u, v, du, dv, low, high = unpack_from('<6d', p, 2)
        check(not cylinder and abs(hypot(du,dv)-1) < EPS, 'Invalid straight trim')
        points = [(u+t*du,v+t*dv) for t in (a,b)]
    else:
        check(p[0] in (1,2), 'Invalid isoline')
        fixed, low, high = unpack_from('<3d', p, 2)
        # Both half charts can reuse a single rim isoline. The incidence
        # carries the offset on the complete circular support.
        if cylinder and p[0] == 2 and abs((b-a)-(high-low)) < EPS:
            low, high = cylinder[1:3]
        elif not cylinder and abs((b-a)-(high-low)) < EPS:
            a, b = low, high
        points = _samples(0x18, pack('<B3d',p[0],fixed,a,b), cylinder)
    check(low-EPS <= a < b <= high+EPS and all(abs(t) < 1e6 for pt in points for t in pt), 'Invalid line range')
    return points


def imported_solid(g, body):
    domain, _ = g.body(body)
    (volume,) = g.links(g.get(domain, 0x65), 1)[0]
    (shell,) = g.links(g.get(volume, 0x60), 1)[0]
    row = g.get(shell, 0x61)
    faces, at = g.links(row, row.data[0] - 128)
    if g.modern:
        mask = int.from_bytes(row.data[at + 1 : -1], 'little')
    else:
        check(row.data[-2:] == b'\xff\xff', 'Unknown shell layout')
        mask = int.from_bytes(row.data[at:-2], 'little')
    check(
        3 <= len(faces) <= 127 and len(set(faces)) == len(faces) and mask & 15 == 1 and not mask >> (4 + len(faces)),
        'Invalid shell',
    )
    wires, edges, vertices = [], defaultdict(list), {}
    seen, supports = set(), set()
    for i, tag in enumerate(faces):
        face = g.get(tag, 0x5F)
        (support, *loops), at = g.links(face, face.data[0] - 128)
        reverse = bool(mask & (16 << i))
        trailer = bytes([3 if reverse else 5]) if g.modern else bytes([1,0])
        check(loops and face.data[at:] == trailer, 'Invalid face')
        axis, cylinder = _frame(g, support)
        shared_plane = support in supports and not cylinder
        supports.add(support)
        surface = gp_Cylinder(axis, cylinder[0]) if cylinder else gp_Pln(axis)
        if cylinder and len(cylinder) == 5:
            surface = gp_Cone(axis, *cylinder[3:])
        if cylinder:
            check(len(loops) == 1, 'Unexpected wall hole')
        for inner, loop in enumerate(loops):
            check(loop not in seen and len(seen) < 256, 'Too many loops')
            seen.add(loop)
            row = g.get(loop, 0x62)
            size = (row.data[0] - 129) // 2
            links, at = g.links(row, 2 * size + 1)
            flags = row.data[at:]
            check(
                2 <= size <= 63
                and links[-1] == support
                and flags[0] == 128 + size
                and (flags[1] == (80 if inner else 65) or (not inner and shared_plane and flags[1] == 193))
                and (flags[-1] == 1 if g.modern else flags[-2:] == bytes(2)),
                'Invalid loop',
            )
            senses = int.from_bytes(flags[2:-1], 'little')
            path = []
            for iso, edge in zip(links[::2], links[1::2]):
                sense = senses & 7
                senses >>= 3
                along = bool(sense & 4) == bool(sense & 2)
                rec = g.get(edge, 0x5E)
                if g.modern:
                    (mapping, a, b, p, q), at = g.links(rec, 5, counted=False)
                    check(g.records[mapping].kind in (0x24, 0x25), 'Invalid edge mapping')
                else:
                    (a, b, p, q), at = g.links(rec, 4, counted=False)
                    check(sense in (2,4,7), 'Unsupported edge traversal')
                check(rec.data[at:] == bytes([33]) and a != b, 'Invalid edge')
                g.get(a, 0x5D)
                g.get(b, 0x5D)
                g.get(p, 6)
                g.get(q, 6)
                if not along:
                    a, b = b, a
                curve = g.records[iso]
                (owner,), offset = g.links(curve, 1, counted=False)
                check(owner == support, 'Mismatched trim')
                uv = (_samples(curve.kind, curve.data[offset:], cylinder) if g.modern
                      else _legacy_samples(g, curve, offset, p, q, cylinder))
                if not sense & 4:
                    uv.reverse()
                xyz = [ElSLib.Value_s(u / cylinder[0] if cylinder else u, v, surface).Coord() for u, v in uv]
                for v, point in ((a, xyz[0]), (b, xyz[-1])):
                    check(dist(vertices.setdefault(v, point), point) < EPS, 'Inconsistent trim endpoint')
                # The high loop bit reverses traversal on a shared planar support.
                edges[edge].append((along ^ reverse ^ bool(flags[1] & 128), cylinder, xyz))
                path.append((a, b, edge, uv, xyz))
            check(not senses and all(a[1] == b[0] for a, b in zip(path, path[1:] + path[:1])), 'Open trim path')
            wires.append((axis, cylinder, reverse, inner, path))
    sewing = BRepBuilderAPI_Sewing(EPS)
    for pair in edges.values():
        check(
            len(pair) == 2 and pair[0][0] != pair[1][0] and (len(pair[0][2]) == 2) == (len(pair[1][2]) == 2),
            'Unpaired edge',
        )
    for i, (axis, cylinder, reverse, inner, path) in enumerate(wires):
        if cylinder:
            maker = _wall(axis, cylinder, [item[3] for item in path])
        else:
            wire = BRepBuilderAPI_MakeWire()
            for a, b, edge, uv, xyz in path:
                if len(xyz) == 2:
                    segment = BRepBuilderAPI_MakeEdge(*(gp_Pnt(*p) for p in xyz)).Edge()
                else:
                    (wall,) = [samples for _, carrier, samples in edges[edge] if carrier]
                    if dist(wall[0], xyz[0]) > EPS:
                        wall = wall[::-1]
                    segment = _circle(wall, xyz)
                wire.Add(segment)
                check(wire.IsDone(), 'Broken planar path')
            if inner:
                maker.Add(wire.Wire())
            else:
                maker = BRepBuilderAPI_MakeFace(gp_Pln(axis), wire.Wire(), True)
        if i + 1 < len(wires) and wires[i + 1][3]:
            continue
        check(maker.IsDone(), 'Invalid trim')
        face = maker.Face()
        if reverse:
            face.Reverse()
        sewing.Add(face)
    sewing.Perform()
    result = sewing.SewedShape()
    check(
        result.ShapeType() == TopAbs_SHELL
        and sewing.NbFreeEdges() == sewing.NbMultipleEdges() == sewing.NbDeletedFaces() == 0,
        'Open imported shell',
    )
    return BRepBuilderAPI_MakeSolid(TopoDS.Shell_s(result)).Solid()
