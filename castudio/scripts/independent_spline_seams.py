"""Certify the original STEP shared sides before writing regenerated independent sheets."""
from fractions import Fraction
from math import comb

from independent_design import _require
from independent_spline_carrier import _refine
from independent_spline_design import _axis, _shape


def _side(face, edge):
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Curve2d
    from OCP.TopAbs import TopAbs_REVERSED

    # _spline_net has verified four complete, monotone isoparametric sides.
    # Use increasing *edge parameter* on both owners, independent of wire sense.
    curve = BRepAdaptor_Curve2d(edge, face)
    u0, u1, v0, v1 = BRep_Tool.Surface_s(face).Bounds()
    ends = []
    for t in (curve.FirstParameter(), curve.LastParameter()):
        uv = curve.Value(t).Coord()
        corner = []
        for x, lo, hi in zip(uv, (u0, v0), (u1, v1)):
            _require(min(abs(x-lo), abs(x-hi)) <= 1e-12*(hi-lo), 'Shared spline edge misses a corner')
            corner.append(int(abs(x-hi) < abs(x-lo)))
        if face.Orientation() == TopAbs_REVERSED:
            corner[0] = 1-corner[0]
        ends.append(corner)
    a, b = ends
    _require(sum(x != y for x, y in zip(a, b)) == 1, 'Ambiguous shared spline side')
    axis = 0 if a[0] != b[0] else 1
    return axis, -a[1-axis], a[axis] > b[axis]


def _boundary(original, revised, side):
    axis, fixed, reverse = side
    points, weights, basis = original
    degree, knots, mults = _axis(basis, 'uv'[axis], _shape(points)[axis])
    knots = list(map(Fraction, knots))
    if reverse:
        knots, mults = knots[::-1], mults[::-1]
    knots = [(t-knots[0])/(knots[-1]-knots[0]) for t in knots]
    rows = []
    for index in range(_shape(points)[axis]):
        i, j = (index, fixed) if axis == 0 else (fixed, index)
        w = Fraction(weights[i][j])
        coords = (*points[i][j], *revised[0][i][j])
        rows.append([(w, *(w*Fraction(x) for x in coords))])
    return degree, dict(zip(knots, mults)), rows[::-1] if reverse else rows


def _certify(left, right, edge):
    # Insert the union of normalized breaks to full Bézier multiplicity.
    # Exact fractions retain even very close distinct knots from either face.
    knots = sorted(left[1].keys() | right[1].keys())
    p, q = left[0], right[0]
    a, b = [[row[0] for row in _refine(rows, degree, knots, [counts.get(t, 0) for t in knots])]
            for degree, counts, rows in (left, right)]
    for span in range(len(knots)-1):
        for k in range(p+q+1):
            # Express A/B - C/D over the positive common denominator B*D.
            # Each product coefficient has a common 1/binomial(p+q,k) factor.
            denominator, diff = 0, [0]*6
            for i in range(max(0, k-q), min(k, p)+1):
                j = k-i
                x, y = a[span*p+i], b[span*q+j]
                factor = comb(p, i)*comb(q, j)
                denominator += factor*x[0]*y[0]
                for n in range(6):
                    diff[n] += factor*(x[n+1]*y[0]-y[n+1]*x[0])
            # Positive Bernstein weights bound the whole span by its control
            # vectors. Respect the STEP boundary budget and the tighter affine
            # pole budget for differential motion across an existing seam.
            old, new = diff[:3], diff[3:]
            motion = [v-u for u, v in zip(old, new)]
            for vector, scale in ((old, 10**4), (new, 10**4), (motion, 10**8)):
                _require(sum(x*x for x in vector)*scale**2 <= denominator**2,
                         f'Shared spline edge {edge} has inconsistent boundaries or displacement')


def check_seams(record, step, original_patches, revised_patches):
    """Return the number of shared edges checked in original STEP occurrence order.

    Pass checked_spline_set and checked_set_update results before document sorting.
    Only shared topology imposes a constraint. Reject nonmanifold edges, stale nets
    and boundaries without a certified common normalized parameterization.
    """
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS
    from OCP.TopTools import TopTools_IndexedMapOfShape
    from independent_sheet_source import _published_data, _sheet_faces, _spline_net, _transfer

    shape, count = _transfer(_published_data(record, step), multiple=True)
    _require(count == len(original_patches) == len(revised_patches), 'Spline face count changed')
    edges, owners = TopTools_IndexedMapOfShape(), {}
    rows = zip(_sheet_faces(shape), original_patches, revised_patches, strict=True)
    for index, (face, original, revised) in enumerate(rows):
        _require(_spline_net(face) == original, 'Stale or reordered original spline grid')
        _require(original[1:] == revised[1:] and _shape(original[0]) == _shape(revised[0]),
                 'Regeneration changed spline grid dimensions, weights or basis')
        it = TopExp_Explorer(face, TopAbs_EDGE)
        while it.More():
            edge = TopoDS.Edge_s(it.Current())
            owners.setdefault(edges.Add(edge), []).append((index, face, edge))
            it.Next()
    checked = 0
    for number, uses in owners.items():
        if len(uses) == 1:
            continue
        _require(len(uses) == 2 and uses[0][0] != uses[1][0], 'Nonmanifold or repeated spline edge')
        left, right = [_boundary(original_patches[i], revised_patches[i], _side(face, edge))
                       for i, face, edge in uses]
        _certify(left, right, number)
        checked += 1
    return checked
