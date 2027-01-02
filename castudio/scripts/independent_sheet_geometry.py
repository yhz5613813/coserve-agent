"""R21 CGM records for a rectangular plane or cylindrical patch in mm.

The separate Bézier experiment failed native open. Its local checks only
test the proposed record layout and incidence, not CATIA compatibility.
"""
import math
import struct

import b33_datums as d
from b33_datums import doubles, need


# Experimental fixed-width R21 fields. The compact V5-6R2023 forms cannot be
# used to establish the widths of degree, knot count, or domain indices.
_AXIS = struct.Struct('<IIB2d')
_RATIONAL = struct.Struct('<I')
_DOMAIN = struct.Struct('<4I8d3I8dHHBB')


def _net(points, weights):
    need(weights is None, 'rational Bézier sheets have no verified R21 weight encoding')
    need(isinstance(points, (tuple, list)) and 3 <= len(points) <= 5, 'expected U degree 2 through 4')
    need(all(isinstance(row, (tuple, list)) and len(row) == len(points[0]) for row in points)
         and 3 <= len(points[0]) <= 5, 'expected rectangular poles and V degree 2 through 4')
    need(all(isinstance(p, (tuple, list)) and len(p) == 3 and
             all(type(x) in (int, float) and abs(x) < d.MAX_COORDINATE for x in p)
             for row in points for p in row), 'expected finite XYZ poles inside the model range')
    rows = tuple(tuple(tuple(p) for p in row) for row in points)
    columns = tuple(zip(*rows))
    du, dv = [[d.sub(b, a) for line in lines for a, b in zip(line, line[1:])] for lines in (columns, rows)]
    # A common positive projected orientation of all derivative control pairs
    # excludes folds and coincident parameter lines by convexity.
    normal = d.cross(d.sub(rows[-1][0], rows[0][0]), d.sub(rows[0][-1], rows[0][0]))
    need(all(d.dot(normal, d.cross(a, b)) > math.hypot(*normal)*d.RESOLUTION*max(math.hypot(*a), math.hypot(*b))
             for a in du for b in dv), 'cannot establish a regular injective sheet above model resolution')
    u = sum(math.hypot(*a) for a in du)/len(columns)
    v = sum(math.hypot(*b) for b in dv)/len(rows)
    return rows, u, v


def _surface(rows, u, v):
    # Single span per direction with clamped ends and no internal knots.
    data = bytearray()
    for n, end in ((len(rows), u), (len(rows[0]), v)):
        data.extend(_AXIS.pack(n-1, 2, 12, 0., end))
    data.extend(_RATIONAL.pack(0))
    for row in rows:
        for point in row:
            data.extend(doubles(*point))
    # First and last spans, local UV limits, identity scales and offsets.
    data.extend(_DOMAIN.pack(1, 1, 1, 1, 0., u, 0., v, 1., 0., 1., 0., 0, 0, 0, *([0.]*8), 1, 1, 7, 7))
    return bytes(data)


def sheet(points, last, level, *, weights=None):
    """Research only. CATIA rejected the proposed spline encoding on open.

    points[u][v] are world coordinates. Unsupported nets raise ValueError before output.
    Edges follow U minimum, V minimum, U maximum, V maximum around the loop.
    """
    rows, u, v = _net(points, weights)
    box = struct.pack('<6f', *(x for axis in zip(*(p for row in rows for p in row))
                              for x in (min(axis)-.1, max(axis)+.1)))
    return _rectangle(0x34, _surface(rows, u, v), box, u, v, last, level)


def _analytic(analytic):
    need(isinstance(analytic, dict) and analytic.get('kind') in ('plane', 'cylinder'),
         'expected an analytic plane or cylinder')
    vectors = []
    for key in ('origin', 'x_axis', 'y_axis'):
        values = analytic.get(key)
        need(isinstance(values, (tuple, list)) and len(values) == 3, f'{key}: expected XYZ')
        vectors.append(tuple(d.number(x, key) for x in values))
    origin, x, y = vectors
    need(max(abs(d.dot(x, x)-1), abs(d.dot(y, y)-1), abs(d.dot(x, y))) <= 1e-12,
         'expected orthonormal x_axis and y_axis')
    u, v = (d.number(analytic.get(key), key) for key in ('width', 'height'))
    need(min(u, v) >= d.RESOLUTION, 'sheet dimensions below model resolution')
    radius = None
    if analytic['kind'] == 'cylinder':
        radius = d.number(analytic.get('radius'), 'radius')
        need(radius >= d.RESOLUTION and u < math.tau*radius
             and 2*radius*math.sin(u/(2*radius)) >= d.RESOLUTION,
             'cylinder radius or separation of trim edges below model resolution')
    return origin, x, y, u, v, radius


def _bounds(origin, x, y, u, v, radius):
    bounds = []
    normal = d.cross(x, y)
    for o, a, b, n in zip(origin, x, y, normal):
        if radius is None:
            base, rise = (o, o+u*a), v*b
        else:
            # The extrema of each world coordinate can lie between the two generators.
            angle = u/radius
            phase = math.atan2(b, a) % math.pi
            angles = [0., angle] + [t for t in (phase, phase+math.pi) if t < angle]
            base = [o+radius*(a*math.cos(t)+b*math.sin(t)) for t in angles]
            rise = v*n
        low, high = min(base)+min(0., rise), max(base)+max(0., rise)
        need(-d.MAX_COORDINATE <= low <= high <= d.MAX_COORDINATE, 'sheet exceeds model range')
        bounds.extend((low-.1, high+.1))
    return struct.pack('<6f', *bounds)


def analytic_sheet(analytic, last, level):
    """Return records and last/body/face/edges IDs for an orthonormal world frame.

    Plane U,V follow x_axis,y_axis from the origin. Cylinder U is arc length
    from the start radial x_axis toward y_axis. V follows their cross product
    from the bottom center. Invalid frames or extents raise ValueError.
    """
    origin, x, y, u, v, radius = _analytic(analytic)
    box = _bounds(origin, x, y, u, v, radius)
    if radius is None:
        return _rectangle(0x27, d.plane_record(origin, x, y), box, u, v, last, level)
    # The cylinder chart covers a full period. Only the face trims restrict the arc.
    axes = x + y
    zeros = sum(1 << i for i, value in enumerate(axes) if value == 0)
    frame = doubles(*origin) + bytes([zeros]) + doubles(*(value for value in axes if value))
    chart = frame + struct.pack('<5dB', radius, 0., math.tau*radius, 0., v, 7)
    return _rectangle(0x28, chart, box, u, v, last, level)


def _rectangle(kind, surface, box, u, v, last, level):
    need(type(last) is int and 0 <= last <= 65535-33, 'sheet exceeds the CGM allocation range')
    need(isinstance(level, bytes) and len(level) == 2, 'expected a two-byte R21 body level')
    sides = [(1, 0., v), (2, 0., u), (1, u, v), (2, v, u)]
    items = [d.body('shell', box)]
    for i, (axis, fixed, end) in enumerate(sides):
        items.append((f'iso{i}', 0x18, ['surface'], struct.pack('<H3d', axis, fixed, 0., end), False, 3))
    pairs = [f'{role}{i}' for i in range(4) for role in ('iso', 'edge')]
    items += [('shell', 0x61, ['face'], struct.pack('<Bh', 0x13, -1), True, 3),
              ('face', 0x5f, ['surface', 'loop'], struct.pack('<H', 1), True, 3),
              ('loop', 0x62, pairs + ['surface'], struct.pack('<BBI', 0x84, 0x41, 0x05fa), True, 3)]
    uses = [('low3', 'high0'), ('low0', 'low1'), ('high1', 'low2'), ('high2', 'high3')]
    for i, (a, b) in enumerate(((1, 0), (1, 2), (2, 3), (0, 3))):
        end = sides[i][2]
        items += [(f'vertex{i}', 0x5d, [f'place{i}'], b'\0', False, 3),
                  (f'place{i}', 5, uses[i], b'', True, 3),
                  (f'edge{i}', 0x5e, [f'vertex{a}', f'vertex{b}', f'low{i}', f'high{i}'], b'!', False, 3),
                  (f'map{i}', 0x24, [f'iso{i}'], b'\x0f' + doubles(0., end), True, 3),
                  d.at_parameter(f'low{i}', f'map{i}', f'iso{i}', 0.),
                  d.at_parameter(f'high{i}', f'map{i}', f'iso{i}', end)]
    store = d.Geometry(last, level)
    long = len(surface) > 255
    tags = store.block([('surface', kind, [], b'' if long else surface, False, 3), *items])
    if long:
        store.records[0] = struct.pack('<BBBIB', 0xa5, 3, kind, len(surface), 5) + surface
    ids = dict(last=store.tag, body=tags['body'], face=tags['face'], edges=[tags[f'edge{i}'] for i in range(4)])
    return b''.join(store.records), ids


def check_sheet(geometry, body, points, *, weights=None):
    """Check one experimental sheet in a parsed b33_datums_reader.Geometry against its source net.

    Return the face and edges in history order. The source is necessary because a different
    interior control point can leave the whole perimeter unchanged.
    """
    rows, u, v = _net(points, weights)
    face, carrier, loop, box = _face(geometry, body)
    data = geometry.get(carrier, 0x34).data
    nu, nv = len(rows), len(rows[0])
    start = 2*_AXIS.size + _RATIONAL.size
    need(len(data) == start + 24*nu*nv + _DOMAIN.size, 'unexpected spline data length')
    for i, (degree, end) in enumerate(((nu-1, u), (nv-1, v))):
        need(_AXIS.unpack_from(data, i*_AXIS.size) == (degree, 2, 12, 0., end), 'unexpected spline degree or knots')
    need(_RATIONAL.unpack_from(data, 2*_AXIS.size) == (0,), 'weighted spline')
    params = _DOMAIN.unpack_from(data, len(data)-_DOMAIN.size)
    need(params[:12] == (1, 1, 1, 1, 0., u, 0., v, 1., 0., 1., 0.) and
         params[12:23] == (0,)*11 and params[23:] == (1, 1, 7, 7), 'unexpected spline parameter transform')
    poles = list(struct.iter_unpack('<3d', data[start:-_DOMAIN.size]))
    need(poles == [p for row in rows for p in row], 'spline control net differs from source')
    need(box is not None and all(lo <= min(values) and hi >= max(values)
                                 for lo, hi, values in zip(box[::2], box[1::2], zip(*poles))),
         'sheet box does not enclose its control net')
    return _check_loop(geometry, face, carrier, loop, u, v)


def check_analytic_sheet(geometry, body, analytic):
    """Read a parsed R21 sheet in world coordinates and return its face and ordered edge IDs."""
    origin, x, y, u, v, radius = _analytic(analytic)
    face, carrier, loop, box = _face(geometry, body)
    data = geometry.get(carrier, 0x27 if radius is None else 0x28).data
    need(len(data) >= 25, 'truncated surface frame')
    mask = data[24]
    end = 25 + 8*(6 - (mask & 63).bit_count())
    need(len(data) == end + (0 if radius is None else 41), 'invalid surface frame length')
    if radius is None:
        actual = geometry.frame(data)
    else:
        need(mask < 64, 'unexpected cylinder orientation flags')
        values = iter(struct.iter_unpack('<d', data[25:end]))
        axes = tuple(0. if mask & (1 << i) else next(values)[0] for i in range(6))
        actual = struct.unpack_from('<3d', data), axes[:3], axes[3:]
        chart = struct.unpack_from('<5dB', data, end)
        need(chart == (radius, 0., math.tau*radius, 0., v, 7), 'cylinder radius or domain mismatch')
    need(actual == (origin, x, y), 'surface frame mismatch')
    need(box == struct.unpack('<6f', _bounds(origin, x, y, u, v, radius)), 'sheet bounds mismatch')
    return _check_loop(geometry, face, carrier, loop, u, v)


def _face(geometry, body):
    need(not geometry.modern, 'expected R21 CGM geometry')
    shell, box = geometry.body(body)
    shell_record = geometry.get(shell, 0x61)
    (face,), at = geometry.links(shell_record, 1)
    need(shell_record.data[at:] == struct.pack('<Bh', 0x13, -1), 'unexpected sheet shell')
    face_record = geometry.get(face, 0x5f)
    (carrier, loop), at = geometry.links(face_record, 2)
    need(face_record.data[at:] == struct.pack('<H', 1), 'unexpected sheet face orientation')
    return face, carrier, loop, box


def _check_loop(geometry, face, carrier, loop, u, v):
    boundary = geometry.get(loop, 0x62)
    links, at = geometry.links(boundary, 9)
    need(links[-1] == carrier and len(boundary.data) == at+6, 'unexpected loop support')
    size, flags, senses = struct.unpack_from('<BBI', boundary.data, at)
    need((size, flags) == (0x84, 0x41) and senses < 4096, 'unexpected loop flags')
    sides, edges = links[:8:2], links[1:8:2]
    need(len(set(sides)) == len(set(edges)) == 4, 'repeated sheet boundary')
    corners = []
    for i, (side, edge) in enumerate(zip(sides, edges)):
        curve = geometry.get(side, 0x18)
        (surface,), at = geometry.links(curve, 1, counted=False)
        need(surface == carrier and len(curve.data) == at+26, 'unexpected isoparametric line')
        axis, fixed, low, high = struct.unpack_from('<H3d', curve.data, at)
        need((axis, fixed, low, high) == (1+i%2, (0., 0., u, v)[i], 0., (v, u)[i%2]), 'sheet trim mismatch')
        ends, source, limits = geometry.edge(edge)
        sense = (senses >> (3*i)) & 7
        need(source == side and limits == (low, high) and sense == (2, 7, 7, 2)[i], 'sheet edge mismatch')
        corners.append(ends if sense == 7 else ends[::-1])
    need(len({a for a, _ in corners}) == 4 and all(b == corners[(i+1)%4][0] for i, (_, b) in enumerate(corners)),
         'open or collapsed sheet boundary')
    return face, edges
