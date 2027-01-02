"""Write an explicit solid from trimmed planes, cylinders, cones and toroidal blends, without a feature tree.

A shared orthonormal frame lets two planes use exactly the same distance on
their common edge. Cylindrical strips split at half periods of the shared frame.
All links come from the input half-edges, including loops on internal faces.
"""
from collections import defaultdict
from math import atan2, cos, dist, hypot, isclose, pi, sin, tan, tau
from struct import pack, unpack_from

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.GeomAbs import GeomAbs_BSplineCurve, GeomAbs_Circle, GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Line, GeomAbs_Plane, GeomAbs_Torus

import b33_datums_reader as reader
import independent_spline_stream as sp
from independent_brep import verify_target
from independent_closed_solid import _basis, _cross, _d, _Shell, _unit, archive_solid, solid_store
from independent_step_topology import check_straight_poles, extract_solid

check = reader.check
TOL = 1e-7
MAX_SHELL_FACES = 127  # counted CGM links use the low seven bits


def _dot(a, b):
    return sum(x*y for x, y in zip(a, b))


def _move(origin, direction, t):
    return tuple(x + y*t for x, y in zip(origin, direction))


def _along(point, origin, direction):
    return _dot(tuple(x-y for x, y in zip(point, origin)), direction)


def _parallel(a, b):
    return hypot(*_cross(a, b)) <= 1e-10


def _axes(normals):
    # Plane origins and U/V axes in STEP need not be consistent across faces.
    x = _unit(normals[0])
    for n in normals[1:]:
        if not _parallel(x, n):
            check(abs(_dot(x, n)) < 1e-10, 'Oblique planar intersection')
            z = _unit(_cross(x, n))
            return x, _unit(_cross(z, x)), z
    return _basis(x)


def _frame(axes, normal):
    for k, axis in enumerate(axes):
        if _parallel(axis, normal):
            return axes[k-2], axes[k-1], axis
    raise ValueError('Skew support direction')


def _blend(shell, index, wall, frame, rims, v_span):
    """Resolve both tangency circles in the common frame of their neighbours."""
    x, y, axis = frame
    center = wall.Location().Coord()
    major, minor = wall.MajorRadius(), wall.MinorRadius()

    def latitude(rim):
        return atan2(_along(rim[0], center, axis), rim[1]-major) % tau

    # Exactly a half circle is ambiguous from the endpoints. The midpoint
    # on the actual trimmed surface distinguishes a groove from a rib.
    mid = v_span[0] + (v_span[1] - v_span[0])/2
    if _dot(axis, wall.Axis().Direction().Coord()) < 0:
        mid = -mid
    half = (v_span[1]-v_span[0])/2
    lo = (mid-half) % tau
    if abs(lo-tau) < 1e-10:
        lo = 0.
    hi = lo + 2*half
    def error(rim, v):
        a = latitude(rim) - v
        return minor*abs(atan2(sin(a), cos(a)))
    bottom, top = sorted(rims, key=lambda rim: error(rim,lo))
    check(error(bottom,lo) < TOL and error(top,hi) < TOL, 'Wrong toroidal rims')
    for side in range(2):
        u = side*pi
        payload = _d(*center, *x, *y, *axis, major, minor,
                     u, u+pi, u-pi/2, u+3*pi/2, lo, hi, lo+half-pi, lo+half+pi,
                     major, minor, 0.)
        shell.add((index,side), 0x2B, data=payload)
    return bottom, top, major, lo*minor, hi*minor


def _walls(shell, index, wall, frame, rims, sense, joins, blend):
    """Split full walls into two charts. A bevel can share a rim with another wall."""
    x, y, axis = frame
    check(len(rims) == 2, 'Expected two full rims')
    flip = False
    low = 0.
    if blend:
        bottom, top, scale, low, height = _blend(shell, index, wall, frame, rims, blend)
    else:
        bottom, top = sorted(rims, key=lambda rim: _dot(rim[0], axis))
        base, radius, _ = bottom
        height = _along(top[0], base, axis)
        check(height >= .01 and dist(top[0], _move(base, axis, height)) < TOL, 'Misaligned wall')
        if hasattr(wall, 'SemiAngle'):
            dr = top[1] - radius
            check(abs(dr) >= .01, 'Degenerate cone')
            flip = dr < 0
            if flip:
                y, axis = (tuple(-v for v in vec) for vec in (y, axis))
            angle = atan2(abs(dr), height)
            height = hypot(height, dr)
            # CGM measures longitude on a reference circle and latitude along
            # the generator. The angular parameter is complementary to OCCT's.
            scale = 100.
            if radius == 0:
                # Use the real rim for longitude. The tip is one vertex
                # shared by both generators, never a zero-length edge.
                base, radius, _ = top
                low, height = -height, 0.
            apex = -radius / sin(angle)
            # CATIA exports the generator line using the midpoint of the
            # support range. A remote origin loses precision in STEP decimals.
            limits = (apex, height + 1.)
            payload = _d(*base, *x, *y, *axis, pi / 2 - angle, radius, 0, tau, *limits, scale, 1, 0, 0, tau)
            shell.add(index, 0x29, data=payload)
        else:
            scale = radius
            radial = x + y
            zeros = sum(1 << i for i, v in enumerate(radial) if v == 0)
            payload = _d(*base) + bytes([zeros]) + _d(*(v for v in radial if v))
            payload += pack('<5dB', radius, 0, tau*radius, -1e7, 1e7, 7)
            shell.add(index, 0x28, data=payload)

    def support(side):
        return (index, side) if blend else index

    def vertex(level, j):
        edges = (bottom, top)[level][2]
        return ('apex', index) if edges is None else ('rim', edges[0][0], j % 2)

    span = pi*scale
    for j in range(2):
        edge = ('meridian', index, j)
        curves = [(edge, side) for side in range(2)]
        for side, curve in enumerate(curves):
            u = (j if side == j else 2-j)*span
            # A narrowing cone reverses both chart axes. Keep the shared
            # parameter increasing on both faces by reversing the p-curves.
            if flip:
                shell.iso(curve, index, 64, 0., height, 2*span-u, 0.)
            else:
                shell.iso(curve, support(side), 1, u, low, height)
        shell.edge(edge, curves, (low, height), [vertex(0, j), vertex(1, j)])
    for j in range(2):
        sides = []
        for level, (_, r, edges) in enumerate((bottom, top)):
            if edges is None:
                meridian = ('meridian', index, j if level else 1-j)
                sides.append(((meridian, j), meridian, not level, not level))
                continue
            edge, planar = edges[j]
            curve = (edge, 'wall', index)
            limits = (j*span, (j+1)*span)
            if flip:
                shell.iso(curve, index, 128, *limits, 2*span, -height if level else 0.)
            else:
                shell.iso(curve, support(j), 2, height if level else low, *limits)
            if planar is None:
                if edge not in joins:
                    joins[edge] = curve, scale
                    peer = None
                else:
                    peer, r = joins.pop(edge)
            else:
                peer = planar
            if peer is not None:
                shell.edge(edge, [curve, peer], limits, [vertex(level, j), vertex(level, j+1)], scale=scale/r)
            sides.append((curve, edge, not level, not level))
            meridian = ('meridian', index, j if level else 1-j)
            sides.append(((meridian, j), meridian, not level, not level))
        shell.face((index, j), sides, support(j), sense < 0)


def _check_clearances(topo):
    """Do not turn a feature-writer wall-thickness refusal into a geometry success."""
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape

    checked = []
    for face in topo.faces:
        vertices = {topo.halfedges[h].start for loop in face.loops for h in loop.halfedges}
        box = Bnd_Box()
        BRepBndLib.AddOptimal_s(face.shape, box, False, False)
        for previous, bounds, ids in checked:
            if vertices & ids or box.Distance(bounds) >= .01:
                continue
            gap = BRepExtrema_DistShapeShape(previous, face.shape)
            check(gap.IsDone() and gap.Value() >= .01 - TOL, 'Faces closer than 0.01 mm')
        checked.append((face.shape, box, vertices))


def _trim_kind(curve):
    # Recheck the transferred curve itself before encoding it as a line.
    kind = curve.GetType()
    if kind != GeomAbs_BSplineCurve:
        return kind
    spline = curve.BSpline()
    check(not spline.IsRational() and not spline.IsPeriodic() and 2 <= spline.NbPoles() <= 64,
          'Unsupported spline trim')
    check_straight_poles([spline.Pole(k).Coord() for k in range(1, spline.NbPoles()+1)])
    return GeomAbs_Line


def _trimmed(shell, topo, planes, cylinders, partial, curves, points, center):
    """Parameterize each family of parallel rims in a shared radial frame.

    A bounded cylinder or cone uses two circular edges and two generators. Split
    only its angular domain, never approximate an arc with line segments.
    The end faces may contain any number of these arcs in either direction.
    """
    from independent_intersection_solid import _quintic

    axes, frames, origins = [], {}, {}
    for i, surface in sorted({**planes, **cylinders}.items(), key=lambda item: not hasattr(item[1], 'SemiAngle')):
        n = surface.Axis().Direction().Coord()
        if hasattr(surface, 'SemiAngle') and surface.SemiAngle() < 0:
            n = tuple(-v for v in n)
        frame = next((f for f in axes if _parallel(f[2], n)), None)
        if frame is None:
            frame = _basis(n)
            axes.append(frame)
        frames[i] = frame

    # A seam just beside a real vertex would create a spurious sub-tolerance
    # edge. Rotate the common radial frame into the largest unused gap.
    angles = defaultdict(list)
    for i in partial:
        x, y, z = frames[i]
        wall = cylinders[i]
        for h in topo.faces[i].loops[0].halfedges:
            v = points[topo.halfedges[h].start]
            u = atan2(_along(v, wall.Location().Coord(), y), _along(v, wall.Location().Coord(), x)) % pi
            radius = hypot(*(_along(v, wall.Location().Coord(), t) for t in (x, y)))
            angles[frames[i]].append((u, radius))
    for frame, ends in angles.items():
        if any(TOL < min(u, pi - u) * r < 0.01 for u, r in ends):
            ordered = sorted(u for u, _ in ends)
            gaps = zip(ordered, ordered[1:] + [ordered[0] + pi])
            left, right = max(gaps, key=lambda pair: pair[1] - pair[0])
            x, y, z = frame
            phase = (left + right) / 2
            radial = _unit(tuple(a * cos(phase) + b * sin(phase) for a, b in zip(x, y)))
            rotated = radial, _unit(_cross(z, radial)), z
            for i in frames:
                if frames[i] == frame:
                    frames[i] = rotated
    for i, plane in planes.items():
        x, y, z = frames[i]
        origins[i] = _move(center, z, _along(plane.Location().Coord(), center, z))
        shell.add(i, 0x27, data=sp._plane(origins[i], x, y))

    lines, arcs, joins = defaultdict(list), {}, {}
    for i in partial:
        wall = cylinders[i]
        x, y, z = frames[i]
        cone = hasattr(wall, 'SemiAngle')
        (loop,) = topo.faces[i].loops
        uses = [topo.halfedges[h] for h in loop.halfedges]
        rims = [u for u in uses if _trim_kind(curves[u.edge]) == GeomAbs_Circle]
        check(len(uses) == 4 and len(rims) == 2 and all(u.twin is not None for u in uses),
              'Expected bounded strip with two nonzero rims')
        rims.sort(key=lambda u: _dot(curves[u.edge].Circle().Location().Coord(), z))
        base, top = [curves[u.edge].Circle().Location().Coord() for u in rims]
        height = _along(top, base, z)
        check(height >= 0.01 and dist(top, _move(base, z, height)) < TOL, 'Oblique cylinder end')
        radii = [curves[u.edge].Circle().Radius() for u in rims]
        r = min(radii)
        check(r >= .01, 'Small rim')
        flip = False
        if cone:
            dr = radii[1] - radii[0]
            check(abs(dr) >= .01, 'Degenerate bevel')
            angle = atan2(abs(dr), height)
            height = hypot(height, dr)
            scale = 100.
            flip = dr < 0
            v, axis = (tuple(-a for a in y), tuple(-a for a in z)) if flip else (y, z)
            shell.add(i, 0x29, data=_d(*base, *x, *v, *axis, pi/2-angle, radii[0], 0, tau,
                                       -radii[0]/sin(angle), height+1, scale, 1, 0, 0, tau))
        else:
            scale = wall.Radius()
            radial = x + y
            zeros = sum(1 << j for j, v in enumerate(radial) if v == 0)
            shell.add(i, 0x28, data=_d(*base) + bytes([zeros]) + _d(*(v for v in radial if v))
                      + pack('<5dB', scale, 0, tau * scale, -1e7, 1e7, 7))
        ends, profiles = [], []
        for level, use in enumerate(rims):
            plane = topo.halfedges[use.twin].face
            curve = curves[use.edge]
            circle = curve.Circle()
            c = circle.Location().Coord()
            check(
                (plane in planes or plane in partial and plane != i)
                and frames[plane] == frames[i]
                and _parallel(z, circle.Axis().Direction().Coord())
                and hypot(*(_along(c, wall.Location().Coord(), v) for v in (x, y))) < TOL
                and abs((wall.RefRadius() + _along(c, wall.Location().Coord(), wall.Axis().Direction().Coord())
                         * tan(wall.SemiAngle()) if cone else scale) - circle.Radius()) < TOL
                and (plane not in planes or abs(_along(c, origins[plane], z)) < TOL),
                'Unmatched wall rim',
            )
            a, b = use.start, use.end
            if use.sign * _dot(circle.Axis().Direction().Coord(), z) < 0:
                a, b = b, a
            angle = atan2(_along(points[a], c, y), _along(points[a], c, x)) % tau
            if min(angle, tau - angle) * r < TOL:
                angle = 0.0
            width = curve.LastParameter() - curve.FirstParameter()
            if not level:
                start, sweep = angle, width
            check(
                abs(angle - start) * r < TOL and abs(width - sweep) * r < TOL and 0 < width < tau,
                'Mismatched end angles',
            )
            ends.append((a, b))
            profiles.append((plane, _along(c, origins[plane], x), _along(c, origins[plane], y))
                            if plane in planes else (plane, None, None))

        # Break the periodic seam and keep every wall chart at most a half turn.
        cuts = (
            [start]
            + [k * pi for k in range(1, 4) if start + TOL / r < k * pi < start + sweep - TOL / r]
            + [start + sweep]
        )
        n = len(cuts) - 1

        def vertex(level, j):
            if j in (0, n):
                return ('point', ends[level][int(j == n)])
            return ('cut', rims[level].edge, j)

        def meridian(j):
            if j not in (0, n):
                return ('split', i, j)
            ids = [ends[level][int(j == n)] for level in range(2)]
            matches = [
                u.edge for u in uses if {u.start, u.end} == set(ids) and _trim_kind(curves[u.edge]) == GeomAbs_Line
            ]
            check(len(matches) == 1, 'Missing generator')
            return ('line', matches[0])

        chains = [[], []]
        for j in range(n):
            offset = tau if cuts[j] >= tau else 0.0
            lo, hi = (scale * (v - offset) for v in cuts[j : j + 2])
            check((hi - lo)*r/scale >= 0.01, 'Short angular trim')
            sides = []
            for level, (plane, u, v) in enumerate(profiles):
                key = ('arc', rims[level].edge, j)
                uv, iso = ('uv', key), ('wall', i, key)
                if flip:
                    shell.iso(iso, i, 128, lo, hi, tau*scale, -level*height)
                else:
                    shell.iso(iso, i, 2, level * height, lo, hi)
                pair = [vertex(level, j), vertex(level, j + 1)]
                if plane in planes:
                    radius = radii[level]
                    a, b = lo*radius/scale, hi*radius/scale
                    shell.add(uv, 0x19, [plane], pack('<5dBd', u, v, radius, a, b, 1, a - pi * radius / 2))
                    shell.edge(key, [iso, uv], (lo, hi), pair, scale=scale/radius)
                    chains[level].append((uv, key))
                elif key in joins:
                    peer, unit, ends_pair = joins.pop(key)
                    check(ends_pair == pair, 'Mismatched wall split')
                    shell.edge(key, [iso, peer], (lo, hi), pair, scale=scale/unit)
                else:
                    joins[key] = iso, scale, pair
                sides.append((iso, key, not level, not level))
                k = j if level else j + 1
                line = meridian(k)
                iso = ('generator', i, j, level)
                if flip:
                    shell.iso(iso, i, 64, 0., height, tau*scale - (lo if level else hi), 0.)
                else:
                    shell.iso(iso, i, 1, lo if level else hi, 0.0, height)
                lines[line].append((iso, (0.0, height), [vertex(0, k), vertex(1, k)]))
                sides.append((iso, line, not level, not level))
            shell.face((i, j), sides, i, topo.faces[i].sign < 0)
        for level, use in enumerate(rims):
            if chains[level]:
                arcs[use.edge] = ends[level][0], chains[level]
    check(not joins, 'Incomplete shared arc')

    def boundary(loop, index, reverse):
        x, y, _ = frames[index]
        origin = origins[index]
        sides = []
        for h in loop.halfedges:
            use = topo.halfedges[h]
            if use.edge in arcs:
                start, chain = arcs[use.edge]
                forward = (use.start == start) != reverse
                sides.extend(
                    (uv, key, forward, forward) for uv, key in (chain if use.start == start else reversed(chain))
                )
                continue
            check(_trim_kind(curves[use.edge]) == GeomAbs_Line, 'Missing trim')
            key, uv = ('line', use.edge), ('uv', h)
            a, b = (use.start, use.end) if not lines[key] else [v[1] for v in lines[key][0][2]]
            check({a, b} == {use.start, use.end}, 'Mismatched generator vertices')
            length = dist(points[a], points[b])
            check(length >= 0.01, 'Short linear trim')
            u, v = (_along(points[a], origin, f) for f in (x, y))
            du, dv = (_along(points[b], points[a], f) / length for f in (x, y))
            rows = [(t, u + du * t, v + dv * t, du, dv, 0.0, 0.0) for t in (0.0, length / 2, length)]
            shell.add(uv, 0x20, [index], _quintic(rows, length))
            lines[key].append((uv, (0.0, length), [('point', a), ('point', b)]))
            forward = (use.start == a) != reverse
            sides.append((uv, key, forward, forward))
        check(2 <= len(sides) <= 63, 'Mixed loop capacity')
        return sides[::-1] if reverse else sides

    return frames, lines, boundary


def _encode(topo, center, half):
    check(len(topo.shells) == 1, 'Expected one closed shell')
    planes, cylinders, partial, blends = {}, {}, [], {}
    for i, face in enumerate(topo.faces):
        surface = BRepAdaptor_Surface(face.shape)
        if surface.GetType() == GeomAbs_Plane:
            planes[i] = surface.Plane()
        elif surface.GetType() == GeomAbs_Torus:
            torus = surface.Torus()
            lo, hi = surface.FirstVParameter(), surface.LastVParameter()
            check(len(face.loops) == 1 and abs(surface.LastUParameter()-surface.FirstUParameter()-tau) < 1e-8
                  and torus.MajorRadius()-torus.MinorRadius() >= .01 and torus.MinorRadius() >= .01
                  and .01 <= (hi-lo)*torus.MinorRadius() and hi-lo <= pi+1e-10, 'Unsupported toroidal trim')
            cylinders[i] = torus
            blends[i] = lo, hi
        elif surface.GetType() == GeomAbs_Cone:
            check(len(face.loops) == 1, 'Unexpected cone opening')
            if abs(surface.LastUParameter() - surface.FirstUParameter() - tau) >= 1e-8:
                partial.append(i)
            cylinders[i] = surface.Cone()
        else:
            check(surface.GetType() == GeomAbs_Cylinder and len(face.loops) == 1, 'Unsupported trimmed surface')
            cylinders[i] = surface.Cylinder()
            if abs(surface.LastUParameter() - surface.FirstUParameter() - tau) >= 1e-8:
                partial.append(i)
    check(planes and len(planes) + 2 * len(cylinders) - len(partial) <= MAX_SHELL_FACES, 'Explicit shell face capacity')
    _check_clearances(topo)
    # Compact isoparametric lines require an orthogonal family of supports.
    # For oblique edges use exact straight p-curves in each local face frame.
    axes = None
    if not partial and not blends and not any(hasattr(w, 'SemiAngle') for w in cylinders.values()):
        normals = [p.Axis().Direction().Coord() for p in planes.values()]
        try:
            basis = _axes(normals)
            for n in normals:
                _frame(basis, n)
            axes = basis
        except ValueError:
            pass
    shell = _Shell()
    points = [BRep_Tool.Pnt_s(v).Coord() for v in topo.vertices]
    for use in topo.halfedges:
        if use.twin is None:
            cone = cylinders.get(use.face)
            check(hasattr(cone, 'SemiAngle') and topo.edges[use.edge].curve is None
                  and use.start == use.end and dist(points[use.start], cone.Apex().Coord()) < TOL,
                  'Unexpected degenerate edge')
    curves = [BRepAdaptor_Curve(e.shape) for e in topo.edges]
    lines, rims, rings = defaultdict(list), defaultdict(list), set()

    if axes is None:
        frames, lines, boundary = _trimmed(shell, topo, planes, cylinders, partial, curves, points, center)

    def straight(loop, index, frame, origin, reverse):
        sides = []
        for h in loop.halfedges:
            use = topo.halfedges[h]
            twin = topo.halfedges[use.twin]
            check(twin.face in planes and twin.face != index, 'Unpaired planar edge')
            a, b = points[use.start], points[use.end]
            x, y, _ = frame
            u, v = _along(a, origin, x), _along(a, origin, y)
            du, dv = _along(b, origin, x), _along(b, origin, y)
            if abs(du - u) <= TOL:
                mode, fixed, start, end = 1, u, v, dv
            else:
                check(abs(dv - v) <= TOL, 'Non-isoparametric line')
                mode, fixed, start, end = 2, v, u, du
            low, high = sorted((start, end))
            check(high - low >= 0.01, 'Short linear boundary')
            edge, curve = ('line', use.edge), ('uv', h)
            shell.iso(curve, index, mode, fixed, low, high)
            vertices = (use.start, use.end) if start < end else (use.end, use.start)
            lines[edge].append((curve, (low, high), [('point', i) for i in vertices]))
            forward = (start < end) != reverse
            sides.append((curve, edge, forward, forward))
        return sides[::-1] if reverse else sides

    def check_rim(wall, point, r, normal):
        axis, base = wall.Axis().Direction().Coord(), wall.Location().Coord()
        z = _along(point, base, axis)
        if hasattr(wall, 'MajorRadius'):
            check(abs(hypot(z, r-wall.MajorRadius()) - wall.MinorRadius()) < TOL, 'Invalid blend rim')
            radius = r
        else:
            radius = wall.RefRadius() + z*tan(wall.SemiAngle()) if hasattr(wall, 'SemiAngle') else wall.Radius()
        check(_parallel(axis, normal) and dist(point, _move(base, axis, z)) < TOL
              and r >= .01 and abs(r - radius) < TOL, 'Rim does not lie on its wall')

    def circular(loop, index, frame, origin):
        x, y, normal = frame
        owner = None
        span = 0.0
        for h in loop.halfedges:
            use = topo.halfedges[h]
            other = topo.halfedges[use.twin].face
            check(other in cylinders and (owner is None or other == owner), 'Mixed rim ownership')
            owner = other
            c = curves[use.edge].Circle()
            point, r = c.Location().Coord(), c.Radius()
            wall = cylinders[owner]
            check_rim(wall, point, r, normal)
            check(_parallel(c.Axis().Direction().Coord(), normal)
                  and abs(_along(point, origin, normal)) < TOL, 'Rim does not lie on plane')
            check(use.edge not in rings, 'Repeated circular boundary')
            rings.add(use.edge)
            span += curves[use.edge].LastParameter() - curves[use.edge].FirstParameter()
        check(abs(span - tau) < 1e-8, 'Incomplete circle')
        base = wall.Location().Coord()
        p = _move(base, normal, _along(origin, base, normal))
        uv = (_along(p, origin, x), _along(p, origin, y))
        edges = []
        for side in range(2):
            lo, hi = side * pi * r, (side + 1) * pi * r
            edge = ('arc', owner, index, side)
            curve = ('uv', edge)
            shell.add(curve, 0x19, [index], pack('<5dBd', *uv, r, lo, hi, 1, lo - pi * r / 2))
            edges.append((edge, curve))
        rims[owner].append((p, r, edges))
        if not loop.outer:
            edges = edges[::-1]
        return [(curve, edge, loop.outer, loop.outer) for edge, curve in edges]

    for i, plane in planes.items():
        face = topo.faces[i]
        normal = plane.Axis().Direction().Coord()
        frame = frames[i] if axes is None else _frame(axes, normal)
        x, y, z = frame
        origin = _move(center, z, _along(plane.Location().Coord(), center, z))
        if axes is not None:
            shell.add(i, 0x27, data=sp._plane(origin, x, y))
        reverse = face.sign * _dot(normal, z) < 0
        for loop in sorted(face.loops, key=lambda l: not l.outer):
            kinds = {_trim_kind(curves[topo.halfedges[h].edge]) for h in loop.halfedges}
            if axes is None and (
                GeomAbs_Line in kinds
                or any(topo.halfedges[topo.halfedges[h].twin].face in partial for h in loop.halfedges)
            ):
                sides = boundary(loop, i, reverse)
            elif kinds == {GeomAbs_Line}:
                sides = straight(loop, i, frame, origin, reverse)
            else:
                check(kinds == {GeomAbs_Circle}, 'Mixed or unsupported planar trim')
                sides = circular(loop, i, frame, origin)
            if loop.outer:
                shell.face(i, sides, reverse=reverse)
            else:
                shell.hole(i, i, sides)
    for key, pair in lines.items():
        check(
            len(pair) == 2 and pair[0][2] == pair[1][2] and dist(pair[0][1], pair[1][1]) < TOL,
            'Noncoincident line parameters',
        )
        shell.edge(key, [item[0] for item in pair], pair[0][1], pair[0][2])
    joins = {}
    for i, cylinder in cylinders.items():
        if i in partial:
            continue
        seam = []
        for h in topo.faces[i].loops[0].halfedges:
            use = topo.halfedges[h]
            if use.edge in rings:
                continue
            if use.twin is None:
                rims[i].append((points[use.start], 0., None))
                continue
            curve = curves[use.edge]
            other = topo.halfedges[use.twin].face
            if i in blends and other == i:
                check(curve.GetType() == GeomAbs_Circle, 'Invalid blend seam')
                seam.append(use.edge)
            elif curve.GetType() == GeomAbs_Circle:
                check(other in cylinders and other != i and other not in partial
                      and abs(curve.LastParameter()-curve.FirstParameter()-tau) < 1e-8,
                      'Incomplete shared wall rim')
                c = curve.Circle()
                pt, r = c.Location().Coord(), c.Radius()
                for peer in (i, other):
                    check_rim(cylinders[peer], pt, r, c.Axis().Direction().Coord())
                    rims[peer].append((pt, r, [(('join', use.edge, j), None) for j in range(2)]))
                rings.add(use.edge)
            else:
                check(
                    topo.halfedges[use.twin].face == i and _trim_kind(curves[use.edge]) == GeomAbs_Line,
                    'Unaccounted cylinder trim',
                )
                seam.append(use.edge)
        check(len(seam) == 2 and seam[0] == seam[1], 'Missing cylinder seam')
        _walls(
            shell,
            i,
            cylinder,
            frames[i] if axes is None else _frame(axes, cylinder.Axis().Direction().Coord()),
            rims[i],
            topo.faces[i].sign,
            joins,
            blends.get(i),
        )

    check(not joins, 'Unpaired shared rim')
    check(len(shell.faces) <= MAX_SHELL_FACES, 'Explicit shell face capacity')
    identity, store, bodies = solid_store()
    bodies.append(shell.finish(store, center, half))
    return identity, sp._stream(identity, store, bodies)


def _read_straight(payload):
    """Only the analytically linear subset of the Hermite trim encoding."""
    from independent_intersection_solid import _decode_trim

    _decode_trim(payload)
    check(payload[1] == 13, 'Unexpected linear trim knot count')
    a, m, b = unpack_from('<3d', payload, 3)
    data = unpack_from('<12d', payload, 29)
    u, v, du, dv = data[::3]
    check(
        abs(hypot(du, dv) - 1) < TOL
        and b <= 1e6
        and all(dist((u + du * t, v + dv * t, du, dv), data[k::3]) < TOL for k, t in enumerate((a, m, b)))
        and unpack_from('<6d', payload, 126) == (0.0,) * 6,
        'Nonlinear planar trim',
    )
    return u, v, du, dv, b


def _reconstruct(geometry, body):
    """Rebuild from CGM bytes alone. No source coordinates or OCCT handles are used."""
    from OCP.BRepBuilderAPI import (
        BRepBuilderAPI_MakeEdge,
        BRepBuilderAPI_MakeFace,
        BRepBuilderAPI_MakeSolid,
        BRepBuilderAPI_MakeWire,
        BRepBuilderAPI_Sewing,
    )
    from OCP.TopoDS import TopoDS
    from OCP.TopAbs import TopAbs_SHELL
    from OCP.gp import gp_Ax2, gp_Ax3, gp_Circ, gp_Cone, gp_Cylinder, gp_Torus, gp_Dir, gp_Pln, gp_Pnt

    g = reader.Geometry(geometry)
    domain, box = g.body(body)
    check(g.modern and box and body in g.shown, 'Missing result geometry')
    (volume,) = g.links(g.get(domain, 0x65), 1)[0]
    (shell,) = g.links(g.get(volume, 0x60), 1)[0]
    row = g.get(shell, 0x61)
    faces, at = g.links(row, row.data[0] - 128)
    check(3 <= len(faces) <= MAX_SHELL_FACES and len(set(faces)) == len(faces), 'Invalid shell size')
    mask = int.from_bytes(row.data[at + 1 : -1], 'little')
    check(mask & 15 == 1 and mask >> (4 + len(faces)) == 0, 'Invalid shell orientation')
    sewing = BRepBuilderAPI_Sewing(TOL)
    uses, points = defaultdict(list), defaultdict(set)
    positions, seen_loops = {}, set()
    for i, tag in enumerate(faces):
        row = g.get(tag, 0x5F)
        (carrier, *loops), at = g.links(row, row.data[0] - 128)
        reverse = bool(mask & (16 << i))
        check(loops and row.data[at:] == bytes([3 if reverse else 5]), 'Invalid face sense')
        surface = g.records[carrier]
        planar = surface.kind == 0x27
        cone = surface.kind == 0x29
        torus = surface.kind == 0x2B
        if torus:
            check(len(loops)==1 and len(surface.data)==200, 'Invalid torus layout')
            fields = unpack_from('<25d', surface.data)
            origin, x, y, z = (fields[k:k+3] for k in (0,3,6,9))
            radius, minor, ua, ub, umin, umax, va, vb, vmin, vmax, du, dv, offset = fields[12:]
            check(.01 <= minor <= radius-.01 and radius <= 1e5 and dist(_cross(x,y), z) < TOL
                  and 0 < vb-va <= pi+TOL and abs(ub-ua-pi) < TOL and abs(va) <= tau+TOL
                  and dist((du,dv,offset), (radius,minor,0.)) < TOL
                  and umin <= ua < ub <= umax and vmin <= va < vb <= vmax, 'Invalid torus domain')
        elif planar:
            origin, x, y = g.frame(surface.data)
        elif cone:
            from independent_native_reference import cone_frame
            origin, x, y, radius, slope, ref = cone_frame(surface.data)
            check(len(loops) == 1, 'Unexpected cone hole')
        else:
            check(surface.kind == 0x28 and len(loops) == 1, 'Unsupported wall')
            origin = unpack_from('<3d', surface.data)
            zero = surface.data[24]
            check(zero < 64, 'Invalid cylinder basis')
            values = iter(unpack_from(f'<{6 - zero.bit_count()}d', surface.data, 25))
            basis = tuple(0.0 if zero & (1 << k) else next(values) for k in range(6))
            x, y = basis[:3], basis[3:]
            radius = unpack_from('<d', surface.data, 25 + 8 * (6 - zero.bit_count()))[0]
            check(0.01 <= radius <= 1e5, 'Degenerate wall')
        check(
            abs(_dot(x, y)) < 1e-10 and abs(hypot(*x) - 1) < 1e-10 and abs(hypot(*y) - 1) < 1e-10,
            'Invalid plane or cylinder basis',
        )
        check(all(abs(t) <= 1e6 for t in origin), 'Invalid surface location')
        flipped = None
        axis = gp_Ax2(gp_Pnt(*origin), gp_Dir(*_cross(x, y)), gp_Dir(*x))

        def uv(u, v):
            return _move(_move(origin, x, u), y, v)

        for inner, loop in enumerate(loops):
            check(loop not in seen_loops and len(seen_loops) < 256, 'Unexpected face loop')
            seen_loops.add(loop)
            row = g.get(loop, 0x62)
            size = (row.data[0] - 129) // 2
            links, at = g.links(row, 2 * size + 1)
            flags = row.data[at:]
            check(
                size >= 2
                and links[-1] == carrier
                and flags[:2] == bytes([128 + size, 80 if inner else 65])
                and flags[-1] == 1,
                'Invalid face loop',
            )
            senses = int.from_bytes(flags[2:-1], 'little')
            path, trims = [], []
            wire = BRepBuilderAPI_MakeWire()
            for iso, edge in zip(links[::2], links[1::2]):
                sense = senses & 7
                senses >>= 3
                check(sense in (2, 3, 6, 7), 'Unexpected boundary direction')
                forward = sense in (6, 7)
                curve = g.records[iso]
                (owner,), pos = g.links(curve, 1, counted=False)
                check(owner == carrier, 'Curve on wrong support')
                if curve.kind == 0x19:
                    u, v, r, lo, hi, mode, shift = unpack_from('<5dBd', curve.data, pos)
                    check(
                        planar
                        and mode == 1
                        and 0.01 <= r <= 1e5
                        and 0 < hi - lo <= pi * r + TOL
                        and isclose(shift, lo - pi * r / 2, abs_tol=1e-9),
                        'Invalid circular rim',
                    )
                    check(all(abs(t) <= 1e6 for t in (u, v, lo, hi)), 'Invalid arc domain')
                    circle = gp_Circ(gp_Ax2(gp_Pnt(*uv(u, v)), axis.Direction(), axis.XDirection()), r)
                    segment = BRepBuilderAPI_MakeEdge(circle, lo / r, hi / r).Edge()
                elif curve.kind == 0x20 and planar:
                    u, v, du, dv, hi = _read_straight(curve.data[pos:])
                    lo = 0.0
                    check(max(abs(u), abs(v)) <= 1e6, 'Invalid line origin')
                    segment = BRepBuilderAPI_MakeEdge(
                        gp_Pnt(*uv(u, v)), gp_Pnt(*uv(u + hi * du, v + hi * dv))
                    ).Edge()
                else:
                    check(curve.kind == 0x18, 'Unsupported curve')
                    payload = curve.data[pos:]
                    if cone:
                        down = payload[0] in (64, 128)
                        if flipped is None and down:
                            y = tuple(-v for v in y)
                            axis = gp_Ax2(gp_Pnt(*origin), gp_Dir(*_cross(x, y)), gp_Dir(*x))
                            slope = -slope
                        check(flipped is None or flipped == down, 'Inconsistent cone frame')
                        flipped = down
                    if flipped:
                        style, lo, hi, u, v = unpack_from('<B4d', payload)
                        if style == 64:
                            check(abs(v) <= TOL, 'Invalid generator origin')
                            mode, fixed = 1, tau*radius-u
                        else:
                            check(abs(u-tau*radius) <= TOL, 'Invalid rim origin')
                            mode, fixed = 2, -v
                    elif cone and payload[0] in (9, 25):
                        # On a cone whose origin is on the rim, CATIA elides
                        # the zero upper bound of a tip-to-rim generator.
                        check(len(payload) == (17 if payload[0] == 9 else 9), 'Invalid compact generator')
                        mode, fixed, lo, hi = 1, (unpack_from('<d', payload, 1)[0] if payload[0] == 9 else 0.), unpack_from('<d', payload, -8)[0], 0.
                    elif (cone or torus) and payload[0] in (5, 18, 21, 22):
                        style = payload[0]
                        if style in (5, 18):
                            a, hi = unpack_from('<2d', payload, 1)
                        else:
                            a, hi = 0., unpack_from('<d', payload, 1)[0]
                        mode, fixed, lo = (1, a, 0.) if style in (5, 21) else (2, 0., a)
                    elif not planar and len(payload) == 17:
                        # CATIA may elide a zero or the upper periodic bound on Save As.
                        style, s, t = unpack_from('<B2d', payload)
                        check(style in (17, 6, 10), 'Unknown compact line')
                        mode, fixed, lo, hi = {17: (1, 0.0, s, t), 6: (2, s, 0.0, t), 10: (2, s, t, tau * radius)}[
                            style
                        ]
                    else:
                        check(len(payload) == 25, 'Invalid isoline length')
                        mode, fixed, lo, hi = unpack_from('<B3d', payload)
                    check(
                        mode in (1, 2) and hi > lo and all(abs(t) <= 1e6 for t in (lo, hi, fixed)),
                        'Invalid line interval',
                    )
                    if planar:
                        a, b = (uv(fixed, t) if mode == 1 else uv(t, fixed) for t in (lo, hi))
                        segment = BRepBuilderAPI_MakeEdge(gp_Pnt(*a), gp_Pnt(*b)).Edge()
                    else:
                        trims.append((mode, fixed, lo, hi, forward))
                if planar:
                    edge_curve = BRepAdaptor_Curve(segment)
                    endpoints = [
                        edge_curve.Value(t).Coord()
                        for t in (edge_curve.FirstParameter(), edge_curve.LastParameter())
                    ]
                else:
                    endpoints = []
                    for t in (lo, hi):
                        angle, level = (fixed / radius, t) if mode == 1 else (t / radius, fixed)
                        if torus:
                            phi = level/minor
                            r = radius + minor*cos(phi)
                            level = minor*sin(phi)
                        else:
                            r = ref + level*sin(slope) if cone else radius
                        check(r >= .01-TOL or (cone and mode == 1 and abs(r) < TOL), 'Invalid wall radius')
                        endpoints.append(_move(uv(r*cos(angle), r*sin(angle)), _cross(x, y),
                                               level*cos(slope) if cone else level))
                if planar:
                    if not forward:
                        segment.Reverse()
                    wire.Add(segment)
                    check(wire.IsDone(), 'Disconnected planar boundary')
                row = g.get(edge, 0x5E)
                (mapping, a, b, p, q), pos = g.links(row, 5, counted=False)
                check(row.data[pos:] == b'\x21', 'Unexpected edge sense')
                chart = g.get(mapping, 0x25)
                pair, pos = g.links(chart, 2)
                check(iso in pair and chart.data[pos : pos + 3] == bytes([11, 0x87, 13]), 'Wrong edge mapping')
                interval = unpack_from('<7d', chart.data, pos + 3)
                scale = interval[5]
                check(1e-7 <= scale <= 1e7, 'Invalid chart scale')
                a0, b0 = (lo, hi) if iso == pair[0] else (lo*scale, hi*scale)
                check(dist(interval, (a0, b0, 0., a0/scale, b0/scale, scale, 0.)) < TOL,
                      'Inconsistent common edge')
                for (vertex, point, mark), coord in zip(((a, p, 0x8A), (b, q, 0x85)), endpoints):
                    check(dist(positions.setdefault(vertex, coord), coord) <= TOL, 'Inconsistent edge endpoint')
                    item = g.get(point, 6)
                    refs, start = g.links(item, 3)
                    check(refs == [mapping, *pair] and item.data[start:] == bytes([mark]), 'Invalid vertex use')
                    points[vertex].add(point)
                path.append((a, b) if forward else (b, a))
                uses[edge].append((forward != reverse, pair.index(iso)))
            check(not senses and all(a[1] == b[0] for a, b in zip(path, path[1:] + path[:1])), 'Open loop')
            if planar:
                if not inner:
                    maker = BRepBuilderAPI_MakeFace(gp_Pln(gp_Ax3(axis)), wire.Wire(), True)
                else:
                    maker.Add(wire.Wire())
            else:
                if cone and len(trims) == 3:
                    # A triangular cone chart may omit only a collapsed rim.
                    tip = 0 if trims[0][0] == 1 else 1
                    _, u1, lo, hi, _ = trims[tip]
                    u0 = trims[-1][1]
                    level = (lo, hi)[tip]
                    check(abs(ref + level*sin(slope)) < TOL, 'Missing nonzero cone rim')
                    trims.insert(2*tip, (2, level, u0, u1, not tip))
                check(len(trims) == 4, 'Expected two axial lines and two rims')
                _, z0, u0, u1, _ = trims[0]
                z1 = trims[2][1]
                expected = [
                    (2, z0, u0, u1, True),
                    (1, u1, z0, z1, True),
                    (2, z1, u0, u1, False),
                    (1, u0, z0, z1, False),
                ]
                # Reversing a cone longitude twice can change its last bit.
                check(all(a[0] == b[0] and a[-1] == b[-1] and dist(a[1:4], b[1:4]) < 1e-10
                          for a, b in zip(trims, expected)) and 0 < u1-u0 <= pi*radius+TOL and z1 > z0,
                      'Incomplete wall chart')
                if torus:
                    wall = gp_Torus(gp_Ax3(axis), radius, minor)
                    z0, z1 = z0/minor, z1/minor
                    check(dist((ua,ub,va,vb),(u0/radius,u1/radius,z0,z1)) < TOL, 'Wrong blend interval')
                else:
                    wall = gp_Cone(gp_Ax3(axis), slope, ref) if cone else gp_Cylinder(gp_Ax3(axis), radius)
                maker = BRepBuilderAPI_MakeFace(wall, u0 / radius, u1 / radius, z0, z1)
        check(maker.IsDone(), 'Could not restore a trimmed face')
        face = maker.Face()
        if reverse:
            face.Reverse()
        sewing.Add(face)

    for pair in uses.values():
        check(len(pair) == 2 and all(a != b for a, b in zip(*pair)), 'Unpaired trim')
    for vertex, incidence in points.items():
        refs, _ = g.links(g.vertex(vertex), len(incidence))
        check(set(refs) == incidence, 'Broken vertex incidence')
    sewing.Perform()
    result = sewing.SewedShape()
    check(
        result.ShapeType() == TopAbs_SHELL
        and sewing.NbFreeEdges() == 0
        and sewing.NbMultipleEdges() == 0
        and sewing.NbDeletedFaces() == 0,
        'Restored shell is not closed',
    )
    solid = BRepBuilderAPI_MakeSolid(TopoDS.Shell_s(result)).Solid()
    return solid, dict(faces=len(faces), edges=len(uses), vertices=len(points), geometry_release=g.release)


def _uses_import_charts(g, body):
    # Reference planes can be shown or hidden independently of the solid.
    # Dispatch on the curve mappings actually reachable from its shell.
    domain, _ = g.body(body)
    (volume,), _ = g.links(g.get(domain, 0x65), 1)
    (shell,), _ = g.links(g.get(volume, 0x60), 1)
    row = g.get(shell, 0x61)
    faces, _ = g.links(row, row.data[0]-128)
    seen = set()
    for tag in faces:
        face = g.get(tag, 0x5F)
        (_, *loops), _ = g.links(face, face.data[0]-128)
        for key in loops:
            check(key not in seen and len(seen) < 256, 'Unexpected boundary loop')
            seen.add(key)
            loop = g.get(key, 0x62)
            links, _ = g.links(loop, loop.data[0]-128)
            for edge in links[1::2]:
                refs, _ = g.links(g.get(edge, 0x5E), 5, counted=False)
                chart = g.records[refs[0]]
                if chart.kind == 0x24:
                    return True
                check(chart.kind == 0x25, 'Unknown edge chart')
                _, start = g.links(chart, 2)
                if chart.data[start:start+3] in (bytes([10,135,13]), bytes([10,135,21])):
                    return True
    return False


def reference_step(data):
    """Read a single explicit visible body. No external links or feature evaluation."""
    from io import BytesIO
    from OCP.STEPControl import STEPControl_Writer, STEPControl_AsIs
    from OCP.IFSelect import IFSelect_RetDone
    from independent_brep import _body, _measure

    check(0 < len(data) <= 16 * 1024**2, 'Reference size')
    geometry = reader.streams(data)['geometry']
    check(len(geometry) <= 4 * 1024**2, 'Geometry size')
    g = reader.Geometry(geometry)
    check(len(g.records) <= 16384 and 1 <= len(g.shown) <= 64, 'Unsupported geometry')
    bodies = []
    for tag in g.shown:
        target, box = g.body(tag)
        if box is None:
            # The three reference planes have no material or bounding box.
            check(g.records[target].kind == 0x61, 'Unknown visible reference')
        else:
            check(g.records[target].kind == 0x65, 'Unknown visible body')
            bodies.append(tag)
    check(len(bodies) == 1, 'Expected one visible solid')
    if not g.modern or _uses_import_charts(g, bodies[0]):
        from independent_native_reference import imported_solid
        shape = imported_solid(g, bodies[0])
    else:
        from independent_closed_solid import read_closed
        shape = read_closed(data, g, bodies[0])
        if shape is None:
            shape, _ = _reconstruct(geometry, bodies[0])
    volume, area, *bounds = _measure(_body(shape))
    check(0 < volume <= 1e16 and 0 < area <= 1e13 and all(abs(x) <= 1e5 for x in bounds), 'Invalid solid')
    box = g.body(bodies[0])[1]
    check(
        all(box[2 * i] - 0.05 <= bounds[i] < bounds[i + 3] <= box[2 * i + 1] + 0.05 for i in range(3)),
        'Inconsistent body extent',
    )
    writer = STEPControl_Writer()
    buf = BytesIO()
    check(
        writer.Transfer(shape, STEPControl_AsIs) == IFSelect_RetDone
        and writer.WriteStream(buf) == IFSelect_RetDone,
        'Cannot write reference',
    )
    step = buf.getvalue()
    verify_target(step, shape, min(volume, 1000.0))
    return step


def prepare(data, shape, bounds):
    """Check the actual encoded geometry, even when only probing menu availability."""
    topo = extract_solid(shape)
    # A STEP round trip may divide one periodic wall into adjacent
    # half-turns. Only join split toroidal bands or split cone tips.
    # Ordinary bounded chamfers keep their original trim topology.
    for face in topo.faces:
        surface = BRepAdaptor_Surface(face.shape)
        if surface.GetType() == GeomAbs_Cone:
            if not any(topo.halfedges[h].twin is None for loop in face.loops for h in loop.halfedges):
                continue
        elif surface.GetType() != GeomAbs_Torus:
            continue
        if abs(surface.LastUParameter()-surface.FirstUParameter()-pi) > 1e-8:
            continue
        from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
        from OCP.Standard import Standard_Failure
        from independent_brep import _body

        _check_clearances(topo)
        try:
            merged = ShapeUpgrade_UnifySameDomain(shape, True, True, False)
            merged.SetSafeInputMode(True)
            merged.Build()
            candidate = extract_solid(_body(merged.Shape()))
        except (Standard_Failure, RuntimeError) as exc:
            raise ValueError('Could not reconstruct periodic seams') from exc
        check(len(candidate.faces) < len(topo.faces), 'Unmatched periodic seams')
        topo = candidate
        break
    center = tuple((a+b)/2 for a,b in zip(bounds, bounds[3:]))
    half = tuple((b-a)/2 for a,b in zip(bounds, bounds[3:]))
    check(min(half) >= .005, 'Body too thin')
    identity, (geometry, visible, bodies) = _encode(topo, center, half)
    restored, report = _reconstruct(geometry, bodies[-1][0])
    report.update(verify_target(data, restored, 1.))
    return identity, geometry, visible, bodies, report


def generate_faces(identity, geometry, visible, bodies, report):
    raw = archive_solid(identity, geometry, visible, bodies)
    streams = reader.streams(raw)
    check(streams['geometry'] == geometry, 'Archived geometry differs from verified CGM')
    part = reader.Features(streams['spec'])
    solid = part.rows[15]
    check(solid.kind == 'Solid' and solid.parents == (3,) and part.links(part.rows[3])['_FtrList'] == [(15, solid.ident)],
          'Unexpected solid owner')
    history = reader.History(streams['history'])
    step = history.by_feature[15]
    body, cells = bodies[-1]
    check(step.shown == 1 and step.body == body and
          [history.cells[k] for k in step.cells] == [(step.key, i, tag) for tag,i in cells],
          'Broken solid history')
    return raw, report
