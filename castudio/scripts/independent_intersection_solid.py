"""Direct, non-parametric CGM for intersecting cylinders with planar or spherical ends.

Use the STEP topology, including the trim on *both* carriers of every edge.
The bore radius and angular sweep determine the length of each intersection arc.
A curve's sweep, location and axial coordinate come from its own STEP pcurve.
"""
from collections import defaultdict
from math import atan2, ceil, cos, dist, isfinite, pi, sin, tau
from struct import pack, unpack_from

from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.GeomAbs import GeomAbs_BSplineCurve, GeomAbs_Cylinder, GeomAbs_Line, GeomAbs_Plane, GeomAbs_Sphere
from OCP.ShapeUpgrade import ShapeUpgrade_ShapeDivideClosed
from OCP.gp import gp_Pnt2d, gp_Vec2d

import b33_datums_reader as reader
import independent_spline_stream as sp
from independent_brep import _body, verify_target
from independent_closed_solid import _Shell, _d, solid_store
from independent_face_solid import _check_clearances
from independent_step_topology import _GEOMETRY_ERRORS, TrimDeviation, _extract, extract_solid, prepare_solid

check = reader.check
# A half turn occupies at most 30 arcs on each end of a cylinder chart.
# The loop also needs two meridians and a reference to its support.
HALF_TURN_STEPS = (30, 24, 18, 12)
# In the V5 STEP round trip a nearly straight trim may be reduced to its
# chord. Keep enough curvature in each piece. This is a minimum sagitta,
# independent of the much tighter tolerance on the lifted trim itself.
MIN_SAGITTA_MM = .006
MAX_EDGES = 640
TOL = 1e-6


def _divide(shape, count):
    from OCP.ShapeFix import ShapeFix_Shape

    try:
        original = extract_solid(shape)
    except TrimDeviation:
        shape, _ = prepare_solid(shape)
        original = extract_solid(shape)
    check(len(original.shells) == 1 and len(original.faces) == count <= 48 and len(original.edges) <= 192,
          'Intersection shell outside capacity')
    _check_clearances(original)
    # Keep trimmed half cylinders so that no edge maps twice to one face.
    split = ShapeUpgrade_ShapeDivideClosed(shape)
    split.SetNbSplitPoints(1)
    if not split.Perform():
        return original
    result = split.Result()
    try:
        valid = _body(result)
    except ValueError:
        fixer = ShapeFix_Shape(result)
        fixer.SetPrecision(1e-7)
        fixer.SetMaxTolerance(1e-4)
        fixer.Perform()
        valid = _body(fixer.Shape())
    try:
        charts = extract_solid(valid)
    except TrimDeviation:
        # The splitter may approximate a new meridian outside the edge tolerance.
        # Defer only until the exact seam can be installed on a private copy.
        charts = _extract(valid, defer_deviation=True)
        return _restore_meridians(charts, original, require_repair=True)
    return _restore_meridians(charts, original)


def _restore_meridians(split, original, *, require_repair=False):
    """Replace only new spherical split seams with their exact analytic meridian."""
    from OCP.BRep import BRep_Builder
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
    from OCP.Geom import Geom_TrimmedCurve
    from OCP.TopLoc import TopLoc_Location
    from OCP.TopoDS import TopoDS

    copy = None
    for edge in split.edges:
        if edge.curve is None or BRepAdaptor_Curve(edge.shape).GetType() != GeomAbs_BSplineCurve:
            continue
        sides = [split.halfedges[i] for i in edge.uses]
        if len(sides) != 2 or not all(BRepAdaptor_Surface(split.faces[h.face].shape).GetType() == GeomAbs_Sphere
                                     for h in sides):
            continue
        if any(edge.shape.IsSame(e.shape) for e in original.edges):
            continue
        spheres = [BRepAdaptor_Surface(split.faces[h.face].shape).Sphere() for h in sides]
        check(abs(spheres[0].Radius()-spheres[1].Radius()) < 1e-8
              and spheres[0].Location().Distance(spheres[1].Location()) < 1e-8, 'Different sphere supports')
        circles = []
        a, b = edge.interval
        for h in sides:
            pc = h.pcurve
            check(pc.DynamicType().Name() == 'Geom2d_Line' and h.interval == edge.interval, 'Nonlinear sphere seam')
            u, v = pc.Value(a).Coord()
            check(abs(v-a) < 1e-10 and dist((u, b), pc.Value(b).Coord()) < 1e-10, 'Non-meridian seam')
            circle = split.faces[h.face].surface.UIso(u)
            if isinstance(circle, Geom_TrimmedCurve):
                circle = circle.BasisCurve()
            check(circle.DynamicType().Name() == 'Geom_Circle', 'Expected circular meridian')
            circles.append(circle)
        # Coincident supports must describe the same meridian and endpoints.
        for t in (a, (a+b)/2, b):
            check(circles[0].Value(t).Distance(circles[1].Value(t)) <= 1e-8, 'Disjoint meridians')
        check(all(circles[0].Value(t).Distance(edge.curve.Value(t)) <= TOL for t in (a, b)),
              'Meridian endpoint discrepancy')
        if copy is None:
            copy = BRepBuilderAPI_Copy(split.solid, True, False)
        copied = TopoDS.Edge_s(copy.ModifiedShape(edge.shape))
        BRep_Builder().UpdateEdge(copied, circles[0], TopLoc_Location(), TOL)
    if copy is not None:
        return extract_solid(_body(copy.Shape()))
    check(not require_repair, 'Split introduced non-meridian trim deviations')
    return split


def _support(shell, index, face):
    surface = BRepAdaptor_Surface(face.shape)
    kind = surface.GetType()
    check(kind in (GeomAbs_Plane, GeomAbs_Cylinder, GeomAbs_Sphere), 'Unsupported intersection support')
    planar = kind == GeomAbs_Plane
    carrier = {GeomAbs_Plane: surface.Plane, GeomAbs_Cylinder: surface.Cylinder, GeomAbs_Sphere: surface.Sphere}[kind]()
    frame = carrier.Position()
    origin = frame.Location().Coord()
    x, y = frame.XDirection().Coord(), frame.YDirection().Coord()
    if planar:
        shell.add(index, 0x27, data=sp._plane(origin, x, y))
        return None
    check(frame.Direct(), 'Indirect intersection frame')
    radius = carrier.Radius()
    check(.01 <= radius <= 100000, 'Invalid carrier radius')
    if kind == GeomAbs_Sphere:
        basis = tuple(radius*a for a in x+y+frame.Direction().Coord())
        mid = (surface.FirstUParameter()+surface.LastUParameter())/2
        check(surface.LastUParameter()-surface.FirstUParameter() <= pi+1e-8, 'Unsplit spherical support')
        shell.add(index, 0x2A, data=_d(*origin, *basis, radius, mid, mid+pi/2, -pi/2, pi/2,
                                        radius, (mid-3*pi/4)*radius))
        return radius
    radial = x + y
    zeros = sum(1 << j for j, value in enumerate(radial) if value == 0)
    data = _d(*origin) + bytes([zeros]) + _d(*(v for v in radial if v))
    shell.add(index, 0x28, data=data + pack('<5dB', radius, 0, tau*radius, -1e7, 1e7, 7))
    return radius


def _simple(side, radius, vertical):
    """Detect straight UV isolines or an actual directly oriented circle."""
    a, b = side.interval
    pc = side.pcurve
    if radius is not None:
        coords = [pc.Value(a+(b-a)*i/8).Coord() for i in range(9)]
        uv = [(u*radius, v*vertical) for u, v in coords]
        for j in range(2):
            if max(abs(p[j]-uv[0][j]) for p in uv) <= 1e-7:
                return j+1, uv[0][j], uv[0][1-j], uv[-1][1-j]
    elif pc.DynamicType().Name() == 'Geom2d_Circle':
        circle = pc.Circ2d()
        r = circle.Radius()
        x, y = circle.Location().Coord()
        u, v = pc.Value(a).Coord()
        angle = atan2(v-y, u-x)
        if angle < -1e-7:
            angle += tau
        if circle.IsDirect():
            return 3, (x, y, r), angle*r, (angle+b-a)*r
    return None


def _parameter(domain, q):
    """Locate the original 3D edge parameter for a specified bore azimuth."""
    a, b = domain.interval
    curve = domain.pcurve
    increasing = curve.Value(b).X() > curve.Value(a).X()
    for _ in range(46):
        t = (a+b)*.5
        if (curve.Value(t).X() < q) == increasing:
            a = t
        else:
            b = t
    check(abs(curve.Value(t).X()-q) < 1e-9, 'Ambiguous cylinder branch')
    return t


def _trim(side, radius, domain, bore, start, stop, subdivisions):
    """Quintic Hermite data, parametrized by arc length on the smaller cylinder."""
    p, v, w = gp_Pnt2d(), gp_Vec2d(), gp_Vec2d()
    x, y, z = gp_Pnt2d(), gp_Vec2d(), gp_Vec2d()
    length = abs(stop-start)
    rows = []
    for j in range(subdivisions+1):
        t = _parameter(domain, (start+(stop-start)*j/subdivisions)/bore)
        domain.pcurve.D2(t, x, y, z)
        side.pcurve.D2(t, p, v, w)
        check(abs(y.X()*bore) > 1e-10, 'Stationary angular trim')
        dt = (1 if stop > start else -1)/(y.X()*bore)
        d2 = -dt*dt*z.X()/y.X()
        rows.append((length*j/subdivisions, p.X()*radius, p.Y(), v.X()*dt*radius, v.Y()*dt,
                     (v.X()*d2+w.X()*dt**2)*radius, w.Y()*dt**2+v.Y()*d2))
    return _quintic(rows, length)


def _straight(side, radius, length):
    """A common 3D line lifts to a line on a plane or a cylinder generator."""
    a, b = side.interval
    u0, v0 = side.pcurve.Value(a).Coord()
    u1, v1 = side.pcurve.Value(b).Coord()
    u0, u1 = u0*radius, u1*radius
    check(abs(dist((u0, v0), (u1, v1))-length) <= TOL, 'Inconsistent line parameter')
    du, dv = (u1-u0)/length, (v1-v0)/length
    rows = [(s, u0+s*du, v0+s*dv, du, dv, 0., 0.) for s in (0., length/2, length)]
    return _quintic(rows, length)


def _quintic(rows, length):
    check(all(isfinite(x) for row in rows for x in row), 'Nonfinite boundary trim')
    knots, u, v, du, dv, ddu, ddv = zip(*rows)
    mark = 4*len(rows)+1
    return (bytes([21, mark, 12]) + _d(*knots) + bytes([mark, 1]) + _d(*u, *v, *du, *dv)
            + bytes([5]) + _d(*ddu, *ddv, 0, length) + bytes([7, 0]))


def _fit(topo, edge, side, radius, domain, bore, a, b):
    surface = topo.faces[side.face].surface
    for n in (2, 4, 8, 16):
        raw = _trim(side, radius, domain, bore, a, b, n)
        evaluate = _decode_trim(raw)
        for j in range(8*n+1):
            t = _parameter(domain, (a+(b-a)*j/(8*n))/bore)
            u, v = evaluate(abs(b-a)*j/(8*n))
            if not edge.curve.Value(t).Distance(surface.Value(u/radius, v)) <= TOL:
                break
        else:
            return raw
    raise ValueError('Cannot match the spatial intersection')


def _arc_count(sweep, radius):
    """Choose the finest tested angular spacing that preserves a curved trim."""
    for steps in HALF_TURN_STEPS:
        count = max(1, ceil((abs(sweep)-1e-9)/(pi/steps)))
        if radius * (1-cos(sweep/(2*count))) >= MIN_SAGITTA_MM:
            return count
    raise ValueError('Intersection too flat to preserve in a CATIA round trip')


def _intersection(topology, edge, sides, radii):
    check(all(BRepAdaptor_Surface(topology.faces[h.face].shape).GetType() == GeomAbs_Cylinder for h in sides)
          and BRepAdaptor_Curve(edge.shape).GetType() == GeomAbs_BSplineCurve,
          'Unsupported combination of trims')
    sides.sort(key=lambda h: radii[h.face])
    domain, jacket = sides
    bore = radii[domain.face]
    check(bore < radii[jacket.face]-.01, 'Unresolved tangency')
    a, b = domain.interval
    u = [domain.pcurve.Value(a+(b-a)*j/64).X() for j in range(65)]
    sweep = u[-1]-u[0]
    check(all((y-x)*sweep > 0 for x, y in zip(u, u[1:])) and abs(sweep) <= pi+1e-8,
          'Non-monotone cylinder boundary')
    # Reject near tangencies where the same small positional error can
    # change which branch of the intersection bounds the solid.
    for j in range(65):
        t = a+(b-a)*j/64
        normals = []
        for side in sides:
            cylinder = BRepAdaptor_Surface(topology.faces[side.face].shape).Cylinder()
            pos = cylinder.Position()
            angle = side.pcurve.Value(t).X()
            normals.append(tuple(x*cos(angle)+y*sin(angle)
                                 for x,y in zip(pos.XDirection().Coord(), pos.YDirection().Coord())))
        check(abs(sum(x*y for x, y in zip(*normals))) < .995, 'Near-tangent cylinder intersection')
    count = _arc_count(sweep, bore)
    check(abs(sweep)*bore/count >= .01, 'Short intersection segment')
    first, last = bore*u[0], bore*u[-1]
    return [first+(last-first)*j/count for j in range(count+1)]


def _encode(topo, bounds):
    check(len(topo.shells) == 1 and 3 <= len(topo.faces) <= 63, 'Unsupported chart count')
    shell = _Shell()
    radii = [_support(shell, i, face) for i, face in enumerate(topo.faces)]
    vertical = [r if BRepAdaptor_Surface(f.shape).GetType() == GeomAbs_Sphere else 1.
                for r, f in zip(radii, topo.faces)]
    chains = defaultdict(list)
    spans = {}
    for i, edge in enumerate(topo.edges):
        check(len(edge.uses) == 2 and edge.curve is not None, 'Unpaired boundary')
        sides = [topo.halfedges[j] for j in edge.uses]
        h = sides[0]
        check(h.face != sides[1].face and h.start != h.end, 'Unsplit cylindrical seam')
        v0, v1 = (h.start, h.end) if h.sign == 1 else (h.end, h.start)
        simple = [_simple(side, radii[side.face], vertical[side.face]) for side in sides]
        scale = 1.
        straight = not all(simple) and BRepAdaptor_Curve(edge.shape).GetType() == GeomAbs_Line
        if straight:
            carriers = [BRepAdaptor_Surface(topo.faces[side.face].shape).GetType() for side in sides]
            check(GeomAbs_Plane in carriers and all(c in (GeomAbs_Plane, GeomAbs_Cylinder) for c in carriers)
                  and all(p is None or p[0] == 1 for p in simple), 'Unsupported straight trim')
            length = edge.interval[1]-edge.interval[0]
            check(length >= .01, 'Short contact edge')
            cuts = [0., length]
        elif all(simple):
            lo, hi = simple[0][2:]
            if dist((lo,hi), simple[1][2:]) >= 1e-7:
                # Latitude uses the sphere's equatorial radius, while the
                # opening on the adjacent cylinder uses its local radius.
                check(simple[0][0] == simple[1][0] == 2 and all(radii[h.face] for h in sides),
                      'Incompatible common rim')
                scale = radii[sides[0].face] / radii[sides[1].face]
            check(hi-lo >= .01 and dist((lo/scale,hi/scale), simple[1][2:]) < 1e-7, 'Misaligned chart intervals')
            cuts = [lo, hi]
        else:
            check(not any(simple), 'Mixed isoline and spline')
            cuts = _intersection(topo, edge, sides, radii)
        check(len(spans)+len(cuts)-1 <= MAX_EDGES, 'Intersection edge budget')
        for j, (a,b) in enumerate(zip(cuts, cuts[1:])):
            key = ('edge', i, j)
            vertices = [('v', v0) if not j else ('split', i, j),
                        ('v', v1) if j+2 == len(cuts) else ('split', i, j+1)]
            curves = []
            limits = (a,b) if all(simple) else (0., abs(b-a))
            for side, profile in zip(sides, simple):
                face = side.face
                curve = ('uv', i, j, face)
                if straight:
                    shell.add(curve, 0x20, [face], _straight(side, radii[face] or 1., b-a))
                elif profile is None:
                    trim = _fit(topo, edge, side, radii[face], sides[0], radii[sides[0].face], a, b)
                    shell.add(curve, 0x20, [face], trim)
                elif profile[0] == 3:
                    x, y, r = profile[1]
                    shell.add(curve, 0x19, [face], pack('<5dBd', x, y, r, a, b, 1, a-pi*r/2))
                else:
                    factor = scale if curves else 1.
                    shell.iso(curve, face, profile[0], profile[1], a/factor, b/factor)
                curves.append(curve)
                forward = side.sign*topo.faces[face].sign > 0
                chains[i, face].append((curve, key, forward, forward))
            shell.edge(key, curves, limits, vertices, scale=scale)
            spans[key] = (sides[0], a, b, not straight and not all(simple), scale)
    check(any(s[3] for s in spans.values()), 'No intersecting cylinders')
    for i, face in enumerate(topo.faces):
        for loop in sorted(face.loops, key=lambda x: not x.outer):
            sides = []
            for index in loop.halfedges:
                half = topo.halfedges[index]
                rows = chains[half.edge, i]
                sides.extend(rows if half.sign > 0 else reversed(rows))
            check(2 <= len(sides) <= 63, 'Intersection loop capacity')
            if face.sign < 0:
                sides.reverse()
            if loop.outer:
                shell.face(i, sides, reverse=face.sign < 0)
            else:
                shell.hole(i, i, sides)

    center = tuple((x+y)/2 for x,y in zip(bounds, bounds[3:]))
    half = tuple((y-x)/2 for x,y in zip(bounds, bounds[3:]))
    ident, store, bodies = solid_store()
    bodies.append(shell.finish(store, center, half))
    geometry, visible, bodies = sp._stream(ident, store, bodies)
    return ident, geometry, visible, bodies, shell.rows, spans


def _read_curve(g, tag, carrier):
    """Decode the archived coefficients without using the input UV curves."""
    row = g.records[tag]
    (owner,), offset = g.links(row, 1, counted=False)
    check(owner == carrier, 'Trim on wrong carrier')
    payload = row.data[offset:]
    if row.kind == 0x18:
        mode, fixed, a, b = unpack_from('<B3d', payload)
        check(mode in (1, 2) and a < b, 'Invalid isoline')
        return lambda t: (fixed, t) if mode == 1 else (t, fixed)
    if row.kind == 0x19:
        x, y, r, a, b, sense, phase = unpack_from('<5dBd', payload)
        check(r >= .01 and sense == 1 and abs(phase-(a-pi*r/2)) < 1e-8, 'Invalid arc')
        return lambda t: (x+r*cos(t/r), y+r*sin(t/r))
    check(row.kind == 0x20, 'Unexpected curve kind')
    return _decode_trim(payload)


def _decode_trim(payload, *, native=False):
    check(len(payload) >= 192, 'Incomplete intersection spline')
    n = payload[1] >> 2
    check((3 <= n <= 32 if native else n in (3,5,9,17)) and len(payload) == 24+56*n and payload[:3] == bytes([21,4*n+1,12])
          and payload[3+8*n:5+8*n] == bytes([4*n+1,1]) and payload[5+40*n] == 5 and payload[-2:] == bytes([7,0]),
          'Invalid intersection spline')
    knots = unpack_from(f'<{n}d', payload, 3)
    data = unpack_from(f'<{4*n}d', payload, 5+8*n) + unpack_from(f'<{2*n}d', payload, 6+40*n)
    check(all(map(isfinite, knots+data)) and knots[0] == 0 and all(a < b for a,b in zip(knots, knots[1:]))
          and unpack_from('<2d', payload, 6+56*n) == (0., knots[-1]),
          'Invalid spline domain')

    def evaluate(t):
        # Convert endpoint values, slopes and curvatures to Bézier controls.
        i = sum(t > knot for knot in knots[1:-1])
        width = knots[i+1]-knots[i]
        s = (t-knots[i])/width
        check(-1e-10 <= s <= 1+1e-10, 'Trim outside definition')

        def ordinate(k):
            a, b = data[k:k+2]
            da, db = data[k+2*n:k+2*n+2]
            aa, ab = data[k+4*n:k+4*n+2]
            poles = [a, a+width*da/5, a+2*width*da/5+width**2*aa/20,
                     b-2*width*db/5+width**2*ab/20, b-width*db/5, b]
            while len(poles) > 1:
                poles = [x*(1-s)+y*s for x,y in zip(poles, poles[1:])]
            return poles[0]
        return ordinate(i), ordinate(i+n)
    return evaluate


def _verify(topo, geometry, body, rows, spans):
    """Check serialized links, then compare each lifted pair with the shared 3D edge."""
    g = reader.Geometry(geometry)
    check(g.modern and body in g.shown and g.body(body)[1], 'No visible body')
    tags = {row[0]: i for i, row in enumerate(rows, max(g.records)-len(rows)+1)}
    check(tags['body'] == body, 'Unexpected solid index')
    for key, kind, refs, payload, counted, _ in rows:
        row = g.get(tags[key], kind)
        ids, offset = g.links(row, len(refs), counted=counted)
        check(ids == [tags[k] for k in refs] and row.data[offset:offset+len(payload)] == payload,
              'Changed shell graph')
    surfaces, vertical = {}, defaultdict(lambda: 1.)
    for i, face in enumerate(topo.faces):
        rec = g.records[tags[i]]
        if rec.kind == 0x27:
            o, x, y = g.frame(rec.data)
            frame = BRepAdaptor_Surface(face.shape).Plane().Position()
            check((o, x, y) == (frame.Location().Coord(), frame.XDirection().Coord(), frame.YDirection().Coord()),
                  'Plane frame mismatch')
            surfaces[i] = None
        elif rec.kind == 0x2A:
            sphere = BRepAdaptor_Surface(face.shape).Sphere()
            frame = sphere.Position()
            radius = sphere.Radius()
            axes = frame.XDirection().Coord()+frame.YDirection().Coord()+frame.Direction().Coord()
            check(unpack_from('<13d', rec.data) == (*frame.Location().Coord(), *(radius*x for x in axes), radius),
                  'Sphere mismatch')
            surfaces[i] = vertical[i] = radius
        else:
            data = rec.data
            zero = data[24]
            check(zero < 64, 'Invalid cylinder basis')
            n = 6-zero.bit_count()
            values = iter(unpack_from(f'<{n}d', data, 25))
            basis = tuple(0. if zero & (1 << k) else next(values) for k in range(6))
            radius, = unpack_from('<d', data, 25+8*n)
            cylinder = BRepAdaptor_Surface(face.shape).Cylinder()
            frame = cylinder.Position()
            check(radius == cylinder.Radius() and unpack_from('<3d', data) == frame.Location().Coord()
                  and basis == frame.XDirection().Coord()+frame.YDirection().Coord(), 'Cylinder mismatch')
            surfaces[i] = radius

    for key, (domain, a, b, intersect, scale) in spans.items():
        edge = topo.edges[domain.edge]
        pair = []
        for use in edge.uses:
            i = topo.halfedges[use].face
            read = _read_curve(g, tags[('uv', key[1], key[2], i)], tags[i])
            pair.append((read, topo.faces[i].surface, surfaces[i] or 1., vertical[i], 1. if i == domain.face else scale))
        for j in range(17):
            u = a+(b-a)*j/16
            if intersect:
                t = _parameter(domain, u/surfaces[domain.face])
                q = abs(b-a)*j/16
            else:
                t = edge.interval[0]+(edge.interval[1]-edge.interval[0])*j/16
                q = u
            point = edge.curve.Value(t)
            for read, carrier, radius, vs, factor in pair:
                x, y = read(q/factor)
                check(point.Distance(carrier.Value(x/radius, y/vs)) <= TOL, 'Trim changed the source edge')
    return dict(geometry_release=g.release, faces=len(topo.faces), edges=len(spans),
                intersection_segments=sum(s[3] for s in spans.values()))


def prepare(data, shape, count, bounds):
    try:
        topo = _divide(shape, count)
        ident, geometry, visible, bodies, rows, spans = _encode(topo, bounds)
        report = _verify(topo, geometry, bodies[-1][0], rows, spans)
        report.update(verify_target(data, topo.solid, 1., integrate_spans=True))
    except _GEOMETRY_ERRORS as exc:
        raise ValueError('Invalid STEP intersection geometry') from exc
    return ident, geometry, visible, bodies, report
