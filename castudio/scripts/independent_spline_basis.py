"""Sparse change of basis for clamped, nonperiodic tensor-product splines."""
from bisect import bisect_right
import math
import sys

from independent_design import _Length, _require


def knot_comparison(a, b):
    # STEP rounds the unnormalized knots. Bound both endpoint distances and
    # each adjacent interval so a short span cannot disappear in that budget.
    da, db = a[-1]-a[0], b[-1]-b[0]
    tolerance = (1e-12 + 8*math.ulp(1.0)) * (max(1, abs(a[0]), abs(a[-1]))/da
                                             + max(1, abs(b[0]), abs(b[-1]))/db)

    def same(x, y):
        u, v = x/da, y/db
        return abs(u-v) <= min(tolerance, 1e-8*min(u, v))

    return same


def _blossom(knots, p, args):
    """Average the source blossom over all p-subsets of q target knots.

    Each level combines equal de Boor branches for subsets of that size.
    Descending updates retain the subsets that omit the current argument.
    """
    q = len(args)
    levels = [{} for _ in range(p+1)]
    for j, t in enumerate(args):
        for r in range(min(j+1, p), max(0, j-(q-p)), -1):
            if r == 1:
                span = min(bisect_right(knots, t)-1, len(knots)-p-2)
                levels[0] = {span: 1.}
            row = levels[r]
            for i, c in levels[r-1].items():
                lo, hi = knots[i], knots[i+r]
                _require(lo < hi and lo <= t <= hi, 'Invalid spline blossom interval')
                for index, distance in ((i-1, hi-t), (i, t-lo)):
                    if distance:
                        term = c*(distance/(hi-lo))
                        _require(term >= sys.float_info.min, 'Unresolved spline refinement coefficient')
                        row[index] = row.get(index, 0.) + term
    count = math.comb(q, p)
    _require(math.isclose(math.fsum(levels[p].values()), count, rel_tol=1e-13),
             'Spline refinement does not preserve constants')
    coefficients = [(i, c/count) for i, c in levels[p].items()]
    _require(all(c >= sys.float_info.min for _, c in coefficients), 'Unresolved normalized spline coefficient')
    return coefficients


def refinement_rows(source, target, reverse):
    """Return rows in oriented source order, or None for non-nested axes."""
    p, a, mults = source
    q, b, counts = target
    if q < p:
        return None
    if reverse:
        a, mults = [-x for x in reversed(a)], mults[::-1]
    same = knot_comparison(a, b)
    mapped = [b[0]]
    previous = 0
    for i in range(1, len(a)-1):
        matches = [j for j in range(1, len(b)-1)
                   if same(a[i]-a[0], b[j]-b[0]) and same(a[-1]-a[i], b[-1]-b[j])]
        if len(matches) != 1:
            return None
        j = matches[0]
        # Elevating by q-p must retain the original continuity at every break.
        if j <= previous or counts[j] < mults[i]+q-p or not same(a[i]-a[i-1], b[j]-b[previous]):
            return None
        mapped.append(b[j])
        previous = j
    mapped.append(b[-1])
    old = [t for t, m in zip(mapped, mults) for _ in range(m)]
    new = [t for t, m in zip(b, counts) for _ in range(m)]
    return [_blossom(old, p, new[i+1:i+q+1]) for i in range(len(new)-q-1)]


def refined_pole(terms):
    """Project the tensor product in homogeneous coordinates, including each length rule."""
    if len(terms) == 1:
        xyz, weight, _ = terms[0]
        return xyz, weight
    parts = [w*c for _, w, c in terms]
    weight = math.fsum(parts)
    _require(all(c >= sys.float_info.min and part >= sys.float_info.min for (_, _, c), part in zip(terms, parts))
             and math.isfinite(weight), 'Unresolved homogeneous spline weight')
    fractions = [part/weight for part in parts]
    _require(min(fractions) >= sys.float_info.min, 'Unresolved rational spline contribution')
    xyz = []
    for k in range(3):
        lengths = [point[k].times(f) for (point, _, _), f in zip(terms, fractions)]
        scales = {}
        for length in lengths:
            for name, scale in length.scales.items():
                scales.setdefault(name, []).append(scale)
        # Opposing contributions can cancel at a refined pole. Bound rounding
        # by this driver's terms, never by the size of another drive or the part.
        coefficients = {name: s for name, contributions in scales.items()
                        if abs(s := math.fsum(contributions)) > 32*math.ulp(1.)*math.fsum(map(abs, contributions))}
        value = math.fsum(length.value for length in lengths)
        offset = math.fsum(length.constant for length in lengths)
        _require(math.isfinite(value) and math.isfinite(offset) and all(map(math.isfinite, coefficients.values())),
                 'Invalid refined spline length')
        xyz.append(_Length(value, coefficients, offset))
    return xyz, weight
