"""Experimental clamped CGM spline surfaces. No document or record headers."""
from bisect import bisect_right
from itertools import product
import math
import struct
import sys

from b33_datums import MAX_COORDINATE, RESOLUTION, cross, dot, need, sub


def _axis(basis, axis, count, length):
    """Validate a clamped axis and change its affine parameter interval."""
    if basis is None:
        need(count <= 26, 'expected degree 1 to 25')
        return count-1, [0., length], [count, count]
    degree, knots, mults = (basis[f'{axis}_{key}'] for key in ('degree', 'knots', 'mults'))
    need(type(degree) is int and 1 <= degree <= 25 and degree < count,
         f'expected {axis} degree 1 to 25 below pole count')
    need(isinstance(knots, (list, tuple)) and 2 <= len(knots) <= count-degree+1 and
         all(type(t) in (int, float) and abs(t) <= sys.float_info.max for t in knots) and
         all(a < b for a, b in zip(knots, knots[1:])), f'expected strictly increasing finite {axis} knots')
    need(isinstance(mults, (list, tuple)) and len(mults) == len(knots) and
         all(type(m) is int for m in mults) and mults[0] == mults[-1] == degree+1 and
         all(1 <= m <= degree for m in mults[1:-1]) and sum(mults) == count+degree+1,
         f'expected clamped {axis} multiplicities matching pole count')
    width = knots[-1]-knots[0]
    need(0 < width <= sys.float_info.max, f'unrepresentable {axis} knot interval')
    need(all((b-a)/width > 1e-12 for a, b in zip(knots, knots[1:])), f'unresolved {axis} knot span')
    scaled = [0., *((t-knots[0])/width*length for t in knots[1:-1]), length]
    need(all(a < b for a, b in zip(scaled, scaled[1:])), f'collapsed {axis} knot interval')
    return degree, scaled, mults


def _refine(rows, degree, knots, mults):
    """Insert interior knots to degree multiplicity along the row index."""
    full = [t for t, m in zip(knots, mults) for _ in range(m)]
    for t, m in zip(knots[1:-1], mults[1:-1]):
        for s in range(m, degree):
            k = bisect_right(full, t)-1
            first, last = k-degree+1, k-s
            blended = []
            for i in range(first, last+1):
                alpha = (t-full[i])/(full[i+degree]-full[i])
                blended.append([tuple((1-alpha)*x + alpha*y for x, y in zip(a, b))
                                for a, b in zip(rows[i-1], rows[i])])
            rows = rows[:first] + blended + rows[last:]
            full.insert(k+1, t)
    return rows


def _patches(points, weights, u_axis, v_axis):
    """Extract exact Bézier nets in homogeneous coordinates for validation only."""
    p, q = u_axis[0], v_axis[0]
    if len(points) == p+1 and len(points[0]) == q+1:
        yield points, weights
        return
    rows = points
    if weights is not None:
        rows = [[tuple(x*w for x in point) + (w,) for point, w in zip(row, factors)]
                for row, factors in zip(points, weights)]
    rows = _refine(list(rows), *u_axis)
    columns = _refine(list(zip(*rows)), *v_axis)
    rows = list(zip(*columns))
    for i in range(0, len(rows)-1, p):
        for j in range(0, len(columns)-1, q):
            net = [row[j:j+q+1] for row in rows[i:i+p+1]]
            if weights is None:
                yield net, None
            else:
                factors = [[a[3] for a in row] for row in net]
                need(min(map(min, factors)) > 0, 'refined weight underflow')
                yield [[tuple(x/a[3] for x in a[:3]) for a in row] for row in net], factors


def _directions(rows, weights):
    """Bernstein controls of the first partial's numerator, divided by degree."""
    n, m = len(rows)-1, len(rows[0])-1
    if weights is None:
        return [[sub(b, a) for a, b in zip(left, right)] for left, right in zip(rows, rows[1:])]

    # For S = A/W the numerator A'W - AW' groups pairs of poles with
    # i > k. B_i B_k / (t(1-t)) has degree 2n-2 and index i+k-1.
    # Preserve the other parameter's cross terms for nonseparable weights.
    factors = [[math.comb(n, i)*math.comb(m, j)*w for j, w in enumerate(row)]
               for i, row in enumerate(weights)]
    coeffs = [[[0., 0., 0.] for _ in range(2*m+1)] for _ in range(2*n-1)]
    for i, row in enumerate(rows):
        for k in range(i):
            for j, a in enumerate(row):
                for l, b in enumerate(rows[k]):
                    scale = (i-k)*factors[i][j]*factors[k][l]
                    target = coeffs[i+k-1][j+l]
                    for axis in range(3):
                        target[axis] += scale*(a[axis]-b[axis])
    return [[tuple(x/(n*math.comb(2*n-2, i)*math.comb(2*m, j)) for x in xyz)
             for j, xyz in enumerate(row)] for i, row in enumerate(coeffs)]


def _split(net, axis):
    """Bisect the Bernstein numerator field, retaining the original span's derivative scale."""
    rows = net if axis == 0 else list(zip(*net))
    left, right = [rows[0]], [rows[-1]]
    while len(rows) > 1:
        rows = [[tuple((x+y)*.5 for x, y in zip(a, b)) for a, b in zip(lo, hi)]
                for lo, hi in zip(rows, rows[1:])]
        left.append(rows[0])
        right.append(rows[-1])
    right.reverse()
    return (left, right) if axis == 0 else (list(zip(*left)), list(zip(*right)))


def _controls(net, preferred=0):
    # Corner coefficients are actual tangents up to a positive factor.
    # An interior coefficient can be tightened along either interior index.
    n, m = len(net)-1, len(net[0])-1
    corners, interior = [], []
    for i, row in enumerate(net):
        for j, vector in enumerate(row):
            if 0 < i < n and 0 < j < m:
                axis = preferred
            else:
                axis = 0 if 0 < i < n else 1 if 0 < j < m else None
            group = corners if axis is None else interior
            group.append((vector, math.hypot(*vector), axis))
    return corners, interior


def _first_violation(groups, normal):
    tolerance = math.hypot(*normal)*RESOLUTION
    for us, vs in groups:
        for (a, la, ia), (b, lb, ib) in product(us, vs):
            direction = cross(a, b)
            if not dot(normal, direction) > tolerance*max(la, lb):
                return ia, ib, direction, RESOLUTION*max(la, lb)
    return None


def _violation(u, v, normal, preferred=0):
    return _first_violation(product(_controls(u, preferred), _controls(v, preferred)), normal)


def _cone_certificate(du, dv, normal):
    """Prove the all-pairs bound in linear time when a uniform margin suffices."""
    # Use common binary units for exact determinant signs and comparisons.
    # The L1 norms bound the Euclidean norms in the required margin.
    us, vs = ([a for net in nets for row in net for a in row] for nets in (du, dv))
    ratios = [[x.as_integer_ratio() for x in a] for a in (normal, *us, *vs)]
    num, den = RESOLUTION.as_integer_ratio()
    scale = max(den, max(q for row in ratios for _, q in row))
    n, *vectors = [tuple(p*(scale//q) for p, q in row) for row in ratios]
    margin = num*(scale//den)*sum(map(abs, n))*max(sum(map(abs, a)) for a in vectors)
    us, vs = vectors[:len(us)], vectors[len(us):]

    def inner(a, b):
        return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]

    # All w = n x u lie in one plane. If d = w.v0 > 0, the normalized
    # w/d lie on a line. Their endpoints are the two extreme rays, ordered
    # by the sign of (n x u1).u2 within this open half-plane.
    v0 = vs[0]
    low = high = cross(n, us[0])
    least = inner(low, v0)
    for u in us:
        w = cross(n, u)
        d = inner(w, v0)
        if d <= 0:
            return False
        least = min(least, d)
        if inner(low, u) < 0:
            low = w
        if inner(high, u) > 0:
            high = w
    # For each v, the minimum of (w/d).v occurs at an endpoint. Restore
    # the smallest d to obtain a lower bound valid for every control pair.
    return all(least*min(inner(w, v) for v in vs) > margin*inner(w, v0) for w in (low, high))


def _clip(polygon, direction, margin):
    """Intersect a convex polygon of candidate normals with one tangent-pair half-space."""
    result = []
    prev = polygon[-1]
    a = dot(prev, direction)-margin
    for point in polygon:
        b = dot(point, direction)-margin
        if (a > 0) != (b > 0):
            t = a/(a-b)
            result.append(tuple(x+t*(y-x) for x, y in zip(prev, point)))
        if b > 0:
            result.append(point)
        prev, a = point, b
    return result


def _common_projection(du, dv, normal):
    # Search the eight faces of the unit L1 ball. Every candidate has
    # Euclidean norm <= 1, so clipping at the full margin is conservative.
    faces = [[(x, 0., 0.), (0., y, 0.), (0., 0., z)] for x, y, z in product((-1., 1.), repeat=3)]
    corners = [[c for net in nets for c in _controls(net)[0]] for nets in (du, dv)]
    counts = [sum(len(g)*len(g[0]) for g in nets) for nets in (du, dv)]
    # Reserve two complete passes even if a subdivision reveals a new
    # tangent constraint late in the first pass. Charge refinements separately.
    base_budget = max(2_000_000, 2*math.prod(counts))
    split_budget = 2_000_000
    for _ in range(64):
        # Eliminate impossible normals across the entire sheet before any
        # interior work. Passing corners alone never certifies a projection.
        failure = _first_violation([corners], normal)
        if failure is None and min(counts) > 32 and _cone_certificate(du, dv, normal):
            return True
        pending = [] if failure else [(u, v, 0) for u in du for v in dv]
        while pending:
            u, v, depth = pending.pop()
            cost = len(u)*len(u[0])*len(v)*len(v[0])
            if depth:
                split_budget -= cost
            else:
                base_budget -= cost
            if min(base_budget, split_budget) < 0:
                return False
            failure = _violation(u, v, normal, depth % 2)
            if failure is None:
                continue
            ia, ib, direction, margin = failure
            if ia is None and ib is None:
                break
            if depth >= 24:
                return False
            if ia is not None:
                pending.extend((half, v, depth+1) for half in _split(u, ia))
            else:
                pending.extend((u, half, depth+1) for half in _split(v, ib))
        if failure is None:
            return True
        # A real pair excludes this normal across the entire sheet.
        # Recheck every span pair after changing projection.
        _, _, direction, margin = failure
        faces = [cut for face in faces if (cut := _clip(face, direction, margin))]
        vertices = [point for face in faces for point in face]
        if not vertices:
            return False
        normal = tuple(math.fsum(coords)/len(vertices) for coords in zip(*vertices))
    return False


def _check_projection(points, weights, u_axis, v_axis):
    normal = cross(sub(points[-1][0], points[0][0]), sub(points[0][-1], points[0][0]))
    du, dv = [], []
    for net, factors in _patches(points, weights, u_axis, v_axis):
        du.append(_directions(net, factors))
        dv.append(_directions(tuple(zip(*net)), None if factors is None else tuple(zip(*factors))))
    # W <= 1 after scaling. A common projected orientation for every pair
    # persists under positive combinations, including integrated tangents
    # along a path varying U then V, even across different patches. The
    # positive span scales preserve the sign, including one-sided tangents.
    need(_common_projection(du, dv, normal), 'cannot establish regular, injective spline above model resolution')


def carrier(points, *, weights=None, basis=None) -> tuple[bytes, float, float]:
    """Return modern 0x34 data and the two positive upper trim parameters.

    points[u][v] are Euclidean XYZ in mm. Supply u_degree, u_knots, u_mults
    and their v counterparts in basis, or omit it for one Bézier patch.
    Optional weights[u][v] must be positive. Invalid bases or failure to
    certify a common regular projection within the search and subdivision
    limits raise ValueError before any data is returned.
    This lab encoder does not verify a native document or its topology.
    """
    sequence = (list, tuple)
    need(isinstance(points, sequence) and len(points) >= 2 and isinstance(points[0], sequence),
         'expected a rectangular spline grid')
    nu, nv = len(points), len(points[0])
    # Stay within one-byte CGM scalars and the lab's control-net budget.
    need(2 <= nv and nu*nv <= 100 and all(isinstance(row, sequence) and len(row) == nv for row in points),
         'expected at most 100 poles in a rectangular grid')
    need(all(isinstance(p, sequence) and len(p) == 3 and
             all(type(x) in (int, float) and abs(x) <= MAX_COORDINATE for x in p)
             for row in points for p in row), 'expected finite XYZ within model range')
    if weights is not None:
        need(isinstance(weights, sequence) and len(weights) == nu and
             all(isinstance(row, sequence) and len(row) == nv and
                 all(type(w) in (int, float) and 0 < w <= sys.float_info.max for w in row)
                 for row in weights), 'expected matching finite positive weights')
        if all(w == weights[0][0] for row in weights for w in row):
            weights = None
        else:
            # The common homogeneous factor has no geometric meaning. Check
            # and encode the same weights, without huge homogeneous products.
            scale = max(map(max, weights))
            weights = [[w/scale for w in row] for row in weights]
            need(min(map(min, weights)) > 0, 'normalized weight underflow')
    need(basis is None or isinstance(basis, dict) and
         set(basis) == {'u_degree', 'v_degree', 'u_knots', 'v_knots', 'u_mults', 'v_mults'},
         'expected explicit degrees, knots and multiplicities for both axes')
    u, v = (sum(sum(math.dist(a, b) for a, b in zip(line, line[1:])) for line in lines) / len(lines)
            for lines in (tuple(zip(*points)), points))
    u_axis, v_axis = _axis(basis, 'u', nu, u), _axis(basis, 'v', nv, v)
    _check_projection(points, weights, u_axis, v_axis)
    data = bytearray()
    # Compact scalars (value << 2 | 1). Explicit multiplicities follow
    # the distinct doubles unless the clamped sequence is implicit.
    for degree, knots, mults in (u_axis, v_axis):
        implicit = len(knots) == 2 or degree == 3 and all(m == 1 for m in mults[1:-1])
        data.extend(struct.pack(f'<BBB{len(knots)}d', degree*4+1, len(knots)*4+1,
                                0x0c if implicit else 0x04, *knots))
        if not implicit:
            data.extend(m*4+1 for m in mults)
    data.append(5 if weights is not None else 1)
    for row in points:
        for point in row:
            data.extend(struct.pack('<3d', *point))
    if weights is not None:
        for row in weights:
            # Use the single-omission form only for a constant row, where
            # the position of the repeated value is immaterial. Otherwise
            # write all weights explicitly, independent of adjacent rows.
            if nv > 2 and all(w == row[0] for w in row):
                data.extend(struct.pack(f'<BH{nv-1}d', 1, 1, *row[1:]))
            else:
                data.extend(struct.pack(f'<B{nv}d', 0, *row))
    # One-based span ranges and local bounds on the last span. The outer
    # loop and its isoparametric curves use the full [0,u] x [0,v] chart.
    uk, vk = u_axis[1], v_axis[1]
    data.extend(struct.pack('<4B8d3B8dHHBB', 5, (len(uk)-1)*4+1, 5, (len(vk)-1)*4+1,
                            0., u-uk[-2], 0., v-vk[-2], 1., 0., 1., 0.,
                            1, 1, 1, *([0.]*8), 1, 1, 7, 7))
    return bytes(data), u, v
