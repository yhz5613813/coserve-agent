"""Lab checks for individual modern CGM spline payloads, without document framing."""
import math
from io import BytesIO
from pathlib import Path
import struct
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))

from b33_datums_reader import Geometry
from independent_spline_carrier import _patches, carrier


def net(nu, nv):
    return [[(13*i + j/4 - 27, 8*j - i/3 + 19, (i-j)**2/5 - i*j/2 + 3)
             for j in range(nv)] for i in range(nu)]


def evaluate(points, weights, u, v):
    """Evaluate the source by de Casteljau in homogeneous coordinates."""
    def blend(line, t):
        while len(line) > 1:
            line = [tuple((1-t)*x + t*y for x, y in zip(a, b)) for a, b in zip(line, line[1:])]
        return line[0]

    rows = []
    for i, row in enumerate(points):
        w = [1.]*len(row) if weights is None else weights[i]
        rows.append(blend([tuple(x*q for x in p) + (q,) for p, q in zip(row, w)], v))
    x, y, z, w = blend(rows, u)
    return x/w, y/w, z/w


def basis_values(axis, t):
    """Cox-de Boor recurrence, independent of the encoder's knot insertion."""
    degree, knots, mults = axis
    repeated = [x for x, m in zip(knots, mults) for _ in range(m)]
    if t == knots[-1]:
        return [0.]*(len(repeated)-degree-2) + [1.]
    values = [float(a <= t < b) for a, b in zip(repeated, repeated[1:])]
    for d in range(1, degree+1):
        next_values = []
        for i, (left, right) in enumerate(zip(values, values[1:])):
            a, b = repeated[i], repeated[i+d]
            c, e = repeated[i+1], repeated[i+d+1]
            next_values.append((left*(t-a)/(b-a) if a < b else 0.) +
                               (right*(e-t)/(e-c) if c < e else 0.))
        values = next_values
    return values


class SplineCarrier(unittest.TestCase):
    def check_patch(self, points, weights=None, basis=None):
        payload, u, v = carrier(points, weights=weights, basis=basis)
        stream = BytesIO(payload)

        def scalar():
            value, at = Geometry.scalar(payload, stream.tell())
            stream.seek(at)
            return value

        def read(fmt):
            return struct.unpack('<'+fmt, stream.read(struct.calcsize('<'+fmt)))

        axes = []
        for axis, lines, end in (('u', list(zip(*points)), u), ('v', points, v)):
            degree, count = scalar(), scalar()
            flag, = read('B')
            knots = read(f'{count}d')
            if flag == 12:
                self.assertTrue(count == 2 or degree == 3)
                mults = [degree+1] + [1]*(count-2) + [degree+1]
            else:
                self.assertEqual(flag, 4)
                mults = [scalar() for _ in range(count)]
            self.assertEqual(sum(mults)-degree-1, len(lines[0]))
            self.assertEqual((knots[0], knots[-1]), (0., end))
            if basis is None:
                self.assertEqual((degree, count, flag), (len(lines[0])-1, 2, 12))
            else:
                self.assertEqual(degree, basis[axis+'_degree'])
                self.assertEqual(mults, basis[axis+'_mults'])
                source = basis[axis+'_knots']
                for x, y in zip(knots, source):
                    self.assertAlmostEqual(x/end, (y-source[0])/(source[-1]-source[0]), places=14)
            axes.append((degree, knots, mults))
            lengths = [math.dist(a, b) for line in lines for a, b in zip(line, line[1:])]
            self.assertAlmostEqual(end, math.fsum(lengths)/len(lines))
        nu, nv = len(points), len(points[0])
        rational = scalar()
        self.assertEqual(rational, weights is not None)
        poles = [[read('3d') for _ in range(nv)] for _ in range(nu)]
        factors = []
        for i in range(nu):
            self.assertEqual(poles[i], list(map(tuple, points[i])))
            if not rational:
                factors.append([1.]*nv)
                continue
            marker, = read('B')
            if marker == 0:
                row = read(f'{nv}d')
            else:
                self.assertEqual((marker, read('H')), (1, (1,)))
                explicit = read(f'{nv-1}d')
                self.assertEqual(len(set(explicit)), 1)
                row = explicit + (explicit[0],)
            self.assertEqual(row, tuple(w/max(map(max, weights)) for w in weights[i]))
            factors.append(row)

        uk, vk = axes[0][1], axes[1][1]
        self.assertEqual([scalar() for _ in range(4)], [1, len(uk)-1, 1, len(vk)-1])
        self.assertEqual(read('8d'), (0., u-uk[-2], 0., v-vk[-2], 1., 0., 1., 0.))
        self.assertEqual([scalar() for _ in range(3)], [0]*3)
        self.assertEqual(read('8d'), (0.,)*8)
        self.assertEqual(read('HHBB'), (1, 1, 7, 7))
        self.assertEqual(stream.read(), b'')

        # Evaluate the decoded spline against the actual Bézier patches
        # used by the regularity check, including every interior seam.
        patches = _patches(points, weights, *axes)
        for u0, u1 in zip(uk, uk[1:]):
            for v0, v1 in zip(vk, vk[1:]):
                patch, ws = next(patches)
                for a, b in ((0., 0.), (1., 0.), (0., 1.), (1., 1.), (.13, .69), (.55, .28), (.89, .91)):
                    bu = basis_values(axes[0], (1-a)*u0+a*u1)
                    bv = basis_values(axes[1], (1-b)*v0+b*v1)
                    terms = [(x*y*factors[i][j], poles[i][j]) for i, x in enumerate(bu) for j, y in enumerate(bv)]
                    denominator = sum(w for w, _ in terms)
                    actual = [sum(w*p[k] for w, p in terms)/denominator for k in range(3)]
                    self.assertLess(math.dist(actual, evaluate(patch, ws, a, b)), 1e-11)
        self.assertIsNone(next(patches, None))

    def test_multispan(self):
        for p, uk, um, q, vk, vm in (
                (3, [-6, 2, 3, 13], [4, 1, 1, 4], 2, [4, 5], [3, 3]),
                (4, [1, 3, 9, 10], [5, 2, 1, 5], 3, [-5, -4, -2, 3], [4, 1, 2, 4]),
                (1, [2, 3, 4], [2, 1, 2], 2, [0, 1, 4, 7], [3, 1, 2, 3]),
                (3, [1, 3, 4, 6, 10], [4, 1, 1, 1, 4], 4, [-5, 0, 3], [5, 1, 5]),
                (2, [0, 1], [3, 3], 5, [0, .25, .5, .75, 1], [6, 1, 3, 2, 6])):
            with self.subTest(p=p, q=q):
                basis = dict(u_degree=p, u_knots=uk, u_mults=um, v_degree=q, v_knots=vk, v_mults=vm)
                nu, nv = sum(um)-p-1, sum(vm)-q-1
                points = net(nu, nv)
                self.check_patch(points, basis=basis)
                self.check_patch(points, [[1+(i*j+2*j+i)%7/50 for j in range(nv)] for i in range(nu)], basis)

    def test_explicit_bezier_equivalence(self):
        basis = dict(u_degree=2, u_knots=[-13, -4], u_mults=[3, 3], v_degree=3, v_knots=[4, 21], v_mults=[4, 4])
        points = net(3, 4)
        for weights in (None, [[1., 1., .9, 1.1]]*3):
            self.assertEqual(carrier(points, weights=weights, basis=basis), carrier(points, weights=weights))

    def test_steep_graph_in_oblique_frame(self):
        # The chord normal gives a negative determinant for the U tangent
        # at (0,0) paired with the V tangent at (1,0). The graph normal works.
        points = []
        for i in range(4):
            row = []
            for j in range(4):
                x, y, z = 8*i, 7*j, 14*(i*i-j*j+i*j)
                row.append((2*x-y+2*z, 2*x+2*y-z, -x+2*y+2*z))
            points.append(row)
        for grid in (points, points[::-1], list(zip(*points))):
            with self.subTest(first=grid[0][0], second=grid[1][0]):
                self.check_patch(grid)
        self.check_patch(points, [[1 + (i*j % 4)/8 for j in range(4)] for i in range(4)])

    def test_rational_quintic_graph_across_25_spans(self):
        # A steep graph in an orthogonal frame. The chord normal is
        # unsuitable, but projection along the height axis is regular.
        basis = dict(u_degree=5, u_knots=[0, 1, 3, 4, 7, 9], u_mults=[6, 1, 1, 1, 1, 6],
                     v_degree=5, v_knots=[-3, -2, 0, 2, 3, 6], v_mults=[6, 1, 1, 1, 1, 6])
        weights = [[1 + (i+3*j+i*j)%11/80 for j in range(10)] for i in range(10)]
        points = []
        for i in range(10):
            row = []
            for j in range(10):
                x, y, z = 12*i, 9*j, 5*(i*j+j*j-2*i*i)
                row.append((x-2*y-2*z, 2*x+2*y-z, 2*x-y+2*z))
            points.append(row)
        self.check_patch(points, weights, basis)
        self.check_patch(list(zip(*points)), list(zip(*weights)), basis)

    def test_rational_quintic_interior_fold(self):
        # All four corners have positively oriented, axis-aligned tangents.
        # Opposing shears peak inside the patch and reverse its orientation.
        weights = [[1 + (i-j)**2/100 for j in range(6)] for i in range(6)]
        for sign in (-1, 1):
            shear = [0]*3 + [40*sign]*3
            points = [[(10*i+shear[j], 10*j+shear[i], 0.) for j in range(6)] for i in range(6)]
            with self.subTest(sign=sign):
                x, y, _ = evaluate(points, weights, .5, .5)
                xu, yu, _ = evaluate(points, weights, .50001, .5)
                xv, yv, _ = evaluate(points, weights, .5, .50001)
                self.assertLess((xu-x)*(yv-y) - (xv-x)*(yu-y), 0.)
                with self.assertRaisesRegex(ValueError, 'regular'):
                    carrier(points, weights=weights)

    def test_multispan_with_reversing_control_edges(self):
        # In the first cubic span the X derivative divided by three is
        # 10(1-u)^2 - 18u(1-u) + 13u^2, strictly positive on [0,1].
        xs = [0, 10, 1, 14, 27, 18, 28]
        points = [[(x, 8*j, (i-3)**2 - j*j + 2*i*j) for j in range(4)] for i, x in enumerate(xs)]
        basis = dict(u_degree=3, u_knots=[0, 1, 2], u_mults=[4, 3, 4],
                     v_degree=2, v_knots=[0, 1, 3], v_mults=[3, 1, 3])
        for weights in (None, [[1 + (i*j % 5)/100 for j in range(4)] for i in range(7)]):
            with self.subTest(rational=weights is not None):
                self.check_patch(points, weights, basis)

    def test_narrow_minimum_of_cubic_tangent(self):
        # X'(u)/3 = 100*(u-t)^2 + offset. The fold can fall entirely
        # between inspection sites, or the tangent can merely touch zero.
        t = .37123
        for offset in (-1e-7, 0., .0002, .01):
            xs = [0.]
            for d in (t*t, t*(t-1), (1-t)**2):
                xs.append(xs[-1]+100*d+offset)
            points = [[(x, y, 0.) for y in (0., 12.)] for x in xs]
            with self.subTest(offset=offset):
                if offset == .01:
                    self.check_patch(points)
                else:
                    with self.assertRaisesRegex(ValueError, 'regular'):
                        carrier(points)

    def test_transverse_minimum_of_sheet_width(self):
        # The U tangent varies only in V. A negative minimum reverses
        # both boundaries through a collapsed ruling inside the sheet.
        for offset in (.2, -.2):
            points = [[(i*(d+offset), 7*j, 0.) for j, d in enumerate((9., -21., 49.))] for i in range(2)]
            if offset > 0:
                self.check_patch(points)
            else:
                with self.assertRaisesRegex(ValueError, 'regular'):
                    carrier(points)

    def test_invalid_basis(self):
        points = net(5, 3)
        basis = dict(u_degree=3, u_knots=[0, 1, 2], u_mults=[4, 1, 4], v_degree=2, v_knots=[0, 1], v_mults=[3, 3])
        for bad in ([], {}, dict(basis, other=True), dict(basis, v_degree=False), dict(basis, u_degree=26),
                    dict(basis, u_degree=3.), dict(basis, v_degree=0), dict(basis, v_knots=[0, math.inf]),
                    dict(basis, u_knots=[0, 1, 1]), dict(basis, u_knots=[0, 2, 1]), dict(basis, u_knots=[0, True, 2]),
                    dict(basis, u_knots=[0, math.nan, 1]), dict(basis, u_knots=[0, 1e-300, 1e300]),
                    dict(basis, u_knots=[0, 1e-13, 1]),
                    dict(basis, u_mults=[4, 4]), dict(basis, u_mults=[3, 2, 4]), dict(basis, u_mults=[4, 0, 4]),
                    dict(basis, u_mults=[4, 2, 4]), dict(basis, u_mults=[4, True, 4]),
                    dict(basis, u_degree=1, u_mults=[2, 3, 2])):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                carrier(points, basis=bad)

    def test_overlapping_regular_spans(self):
        rays = [(1, 0), (0, 1), (-1, 0), (0, -1), (1, 0), (0, 1)]
        points = [[(r*x, r*y, 0.) for r in (5, 8)] for x, y in rays]
        for a, b in zip(points, points[1:]):
            carrier([a, b])
        basis = dict(u_degree=1, u_knots=list(range(6)), u_mults=[2, 1, 1, 1, 1, 2],
                     v_degree=1, v_knots=[0, 1], v_mults=[2, 2])
        with self.assertRaisesRegex(ValueError, 'regular'):
            carrier(points, basis=basis)

    def test_asymmetric_spans(self):
        for nu, nv in ((2, 4), (6, 3), (4, 7), (5, 5)):
            with self.subTest(nu=nu, nv=nv):
                points = net(nu, nv)
                self.check_patch(points)
                self.check_patch(points, [[.65 + (2*i+j+i*j%5)/19 for j in range(nv)] for i in range(nu)])

    def test_constant_and_repeated_weights(self):
        points = net(4, 5)
        self.assertEqual(carrier(points, weights=[[3.5]*5]*4), carrier(points))
        self.check_patch(points, [[1.2]*5, [1., 1., .8, 1., 1.], [1.2]*5, [1.2]*5])
        self.check_patch(net(3, 2), [[1., 1.], [math.sqrt(.5)]*2, [1., 1.]])

    def test_invalid_grid(self):
        points = net(3, 4)
        for bad in ([], points[:1], [row[:1] for row in points], [points[0][1:], *points[1:]],
                    [points[0]]*3, [row[::-1] if i == 1 else row for i, row in enumerate(points)]):
            with self.assertRaises(ValueError):
                carrier(bad)
        for invalid in ((1, 2), (0, 1, math.nan), (math.inf, 2, 3), (True, 4, 5), (2e6, 0, 0)):
            points[1][1] = invalid
            with self.assertRaises(ValueError):
                carrier(points)

    def test_invalid_weights(self):
        points = net(2, 2)
        self.assertEqual(carrier(points, weights=[[1e300, 5e299], [1e300, 1e300]]),
                         carrier(points, weights=[[1., .5], [1., 1.]]))
        with self.assertRaisesRegex(ValueError, 'underflow'):
            carrier(points, weights=[[1e300, 1e-300], [1., 1.]])
        points = net(4, 3)
        for bad in ([], [[1]*4]*3, [[1]*3]*3 + [[1]], [[1]*3]*3 + [None]):
            with self.assertRaises(ValueError):
                carrier(points, weights=bad)
        for invalid in (False, 0, -1, math.nan, math.inf, '1'):
            with self.assertRaises(ValueError):
                carrier(points, weights=[[1]*3]*3 + [[1, invalid, 1]])

    def test_weights_can_fold_a_regular_control_net(self):
        # The middle column is shorter but still increases in Y. Give
        # three poles with reversed triangle orientation most of the mass.
        points = [[(10*i, (3 if i == 1 else 10)*j, 0.) for j in range(3)] for i in range(3)]
        weights = [[100, 1, 1], [1, 1, 100], [1, 1, 100]]
        carrier(points)
        for t, sign in ((0., 1), (.5, -1)):
            x, y, _ = evaluate(points, weights, t, t)
            xu, yu, _ = evaluate(points, weights, t+1e-5, t)
            xv, yv, _ = evaluate(points, weights, t, t+1e-5)
            self.assertGreater(sign*((xu-x)*(yv-y) - (xv-x)*(yu-y)), 0.)
        with self.assertRaisesRegex(ValueError, 'regular'):
            carrier(points, weights=weights)
        # Preserve the fold in the second patch of a C0 join. A check of
        # the first patch alone or the unweighted net would accept it.
        extended = [[(10*i, 10*j, 0.) for j in range(3)] for i in (-2, -1)] + points
        basis = dict(u_degree=2, u_knots=[-5, 1, 3], u_mults=[3, 2, 3],
                     v_degree=2, v_knots=[0, 9], v_mults=[3, 3])
        carrier(extended, basis=basis)
        with self.assertRaisesRegex(ValueError, 'regular'):
            carrier(extended, weights=[weights[0]]*2 + weights, basis=basis)


if __name__ == '__main__':
    unittest.main()
