"""Lower one portable CadFlow result to the offline writer's XY feature chain.

The returned edit information is a JSON sidecar. It does not install CATIA
constraints. The caller must still match the build and STEP with read_build.
"""

from copy import deepcopy
from dataclasses import dataclass, field
from fractions import Fraction
import math
import re
import sys

from independent_model import MIN_WEB_MM, SNAP_MM, check_pocket_spacing, counterbore, placed_rectangle, resolve


_OPS = {
    'Model': {'box': 'box', 'cylinder': 'cylinder', 'cut': 'cut', 'union': 'union',
              'polyline': 'polyline', 'circle_profile': 'circle', 'face': 'face', 'extrude': 'extrude',
              'translate': 'translate', 'rotate': 'rotate', 'mirror': 'mirror', 'scale': 'scale'},
    'GraphSession': {'make_box_rsolid': 'box', 'make_cylinder_rsolid': 'cylinder',
                     'make_line_redge': 'line', 'make_circle_redge': 'circle_edge',
                     'make_rectangle_face': 'rectangle', 'make_rectangle_wire': 'rectangle',
                     'make_circle_face': 'circle', 'make_circle_wire': 'circle',
                     'make_polyline_wire': 'polyline',
                     'make_wire_from_edges_rwire': 'wire', 'make_face_from_wire_rface': 'face',
                     'make_extrude_rsolid': 'extrude',
                     'make_cut_rsolid': 'cut', 'make_union_rsolid': 'union',
                     'make_translate_rshape': 'translate', 'make_rotate_rshape': 'rotate',
                     'make_mirror_rshape': 'mirror'},
}
_XYZ = ('x', 'y', 'z')
_PROFILES = {'line', 'circle_edge', 'circle', 'rectangle', 'polyline', 'wire', 'face'}
_FRAME = ('origin', 'x_axis', 'y_axis', 'z_axis')
_UNITS = {'mm': 1, 'cm': 10, 'm': 1000, 'in': 25.4, 'ft': 304.8}
_RULES = ('direct_parameters', 'parameter_scales', 'parameter_affines', 'parameter_combinations')


def _require(ok, reason):
    if not ok:
        raise ValueError(reason)


def _number(value):
    _require(type(value) in (int, float) and abs(value) <= 1e12, 'Expected a finite CAD number in range')
    return value


def _name(value):
    return (type(value) is str and 0 < len(value) <= 256 and value.strip()
            and value not in ('__proto__', 'constructor', 'prototype') and min(value) >= ' ')


def _vector(value):
    _require(type(value) is list and len(value) == 3, 'Expected three coordinates')
    return tuple(map(_number, value))


def _principal(vector):
    nonzero = [i for i, x in enumerate(vector) if x]
    _require(len(nonzero) == 1, 'Expected an axis parallel to a world datum')
    i = nonzero[0]
    return i, 1 if vector[i] > 0 else -1


@dataclass(frozen=True)
class _Length:
    value: float
    # Ordered coefficients act on parameter values already converted to mm.
    scales: dict[str, float] = field(default_factory=dict)
    # A literal contributes its measured value. After cancellation keep the
    # computed intercept even if the recorded coordinates differ by rounding.
    offset_mm: float | None = None
    unresolved: frozenset = frozenset()
    # Preserve the size of opposing terms across successive placements.
    magnitudes: dict[str, float] = field(default_factory=dict, compare=False, repr=False)

    @property
    def drivers(self):
        return self.scales.keys() | self.unresolved

    @property
    def constant(self):
        return self.value if self.offset_mm is None else self.offset_mm

    def contributions(self, params):
        return [params[name]['value'] * params[name].get('unit_scale', 1) * scale
                for name, scale in self.scales.items()]

    def matches(self, params, actual, tolerance=0):
        terms = self.contributions(params)
        if len(terms) == 1:
            return math.isclose(terms[0] + self.offset_mm, actual, rel_tol=1e-12, abs_tol=max(tolerance, 1e-12))
        magnitude = max(1, abs(actual), abs(self.offset_mm), sum(map(abs, terms)))
        expected = sum(terms) + self.offset_mm
        return (math.isfinite(magnitude) and math.isfinite(expected)
                and abs(actual - expected) <= max(tolerance, 1e-12*magnitude))

    def project(self, name, params):
        if name not in self.scales:
            return _Length(self.value)
        offset = self.offset_mm + sum(v for k, v in zip(self.scales, self.contributions(params)) if k != name)
        return _Length(self.value, {name: self.scales[name]}, offset)

    def times(self, k):
        if not k:
            return _Length(0)
        scales = {name: scale*k for name, scale in self.scales.items()}
        _require(all(scale and math.isfinite(scale) for scale in scales.values()), 'Invalid transformed scale')
        return _Length(self.value*k, scales, self.constant*k, self.unresolved,
                       {name: magnitude*abs(k) for name, magnitude in self.magnitudes.items()})

    def plus(self, other, *, rotated_from=None):
        scales = self.scales.copy()
        magnitudes = self.magnitudes.copy()
        for name, scale in other.scales.items():
            previous = scales.get(name, 0)
            magnitudes[name] = magnitudes.get(name, abs(previous)) + other.magnitudes.get(name, abs(scale))
            scales[name] = previous + scale
            if not scales[name]:
                del scales[name]
                del magnitudes[name]
            elif rotated_from and abs(scales[name]) < min(abs(previous), abs(scale)):
                # Both products can be small near a quarter turn. When their sum
                # is smaller than either, bound roundoff by this driver's vector.
                magnitude = max(magnitudes[name], *(abs(axis.scales.get(name, 0)) for axis in rotated_from))
                if abs(scales[name]) <= 8*math.ulp(1.0)*magnitude:
                    del scales[name]
                    del magnitudes[name]
        return _Length(self.value + other.value, scales, self.constant + other.constant,
                       self.unresolved | other.unresolved, magnitudes)


def _unit_scale(parameter):
    unit = parameter.get('unit', 'mm')
    scale = parameter.get('unit_scale', 1)
    _require(unit in _UNITS and scale == _UNITS[unit], 'Missing or inconsistent length unit scale')
    return scale


def _combination(rule, names, params, argument):
    _require(type(rule) is dict and rule.keys() == {'terms', 'offset_mm'}
             and type(rule['terms']) is list and 2 <= len(names) == len(rule['terms']) <= 16,
             'Invalid combination binding')
    offset = rule['offset_mm']
    _require(type(offset) in (float, int) and abs(offset) <= sys.float_info.max, 'Invalid combination offset')
    scales = {}
    for name, term in zip(names, rule['terms']):
        _require(type(term) is dict and term.keys() == {'parameter', 'scale'} and term['parameter'] == name
                 and type(term['scale']) in (float, int) and 0 < abs(term['scale']) <= sys.float_info.max,
                 'Invalid combination term')
        _unit_scale(params[name])
        scales[name] = float(term['scale'])
    result = _Length(argument, scales, float(offset))
    _require(result.matches(params, argument), 'Parameter combination disagrees with recorded argument')
    return result


def _arguments(node, params, *, affine_tolerance=0, outline=False):
    """Only declared length rules establish coefficients. References alone remain unresolved."""
    refs = node.get('parameter_refs')
    rules = [node.get(key, {}) for key in _RULES]
    direct, scales, affines, combinations = rules
    _require(all(type(m) is dict for m in (refs, *rules)), 'Expected binding maps')
    paths = set().union(*rules)
    _require(len(paths) == sum(map(len, rules)) and paths <= refs.keys(),
             'Inconsistent binding paths')
    values = {}
    for key, value in node['params'].items():
        if node['op'] in ('polyline', 'make_polyline_wire') and key == 'points':
            _require(type(value) is list and (outline or len(value) in (4, 5)), 'Expected a rectangular polyline')
            for j, point in enumerate(value):
                values.update({f'points.{j}.{i}': v for i, v in enumerate(_vector(point))})
        elif type(value) is list:
            values.update({f'{key}.{i}': v for i, v in enumerate(_vector(value))})
        elif type(value) in (float, int):
            values[key] = _number(value)
    _require(refs.keys() <= values.keys(), 'Binding must address a numeric argument')
    result = {key: _Length(v) for key, v in values.items()}
    for path, names in refs.items():
        _require(type(names) is list and names and all(_name(n) and n in params for n in names)
                 and len(names) == len(set(names)), 'Unknown or duplicate parameter reference')
        argument = values[path]
        if path not in paths:
            result[path] = _Length(argument, unresolved=frozenset(names))
            continue
        if path in combinations:
            result[path] = _combination(combinations[path], names, params, argument)
            continue
        name = names[0]
        parameter = params[name]
        source = parameter['value'] * _unit_scale(parameter)
        factor, offset, expected = 1, 0, source
        if path in affines:
            rule = affines[path]
            _require(type(rule) is dict and rule.keys() == {'parameter', 'scale', 'offset_mm'}
                     and rule['parameter'] == name, 'Invalid affine binding')
            factor, offset = _number(rule['scale']), _number(rule['offset_mm'])
            _require(factor != 0, 'Zero affine scale')
            expected = source*factor + offset
        elif path in scales:
            rule = scales[path]
            _require(type(rule) is dict and rule.keys() == {'parameter', 'op', 'constant'}
                     and rule['op'] in ('multiply', 'divide') and rule['parameter'] == name,
                     'Invalid scaled binding')
            k = _number(rule['constant'])
            _require(k != 0, 'Zero parameter scale')
            factor = k if rule['op'] == 'multiply' else 1/k
            expected = source*k if rule['op'] == 'multiply' else source/k
        else:
            _require(direct[path] == name, 'Direct binding disagrees with reference')
        # The surface decoder permits rounding when a folded offset nearly
        # cancels the scaled length. Keep exact zero for solid dimensions.
        rounding = 2*math.ulp(1.0)
        folded = min(affine_tolerance, rounding*abs(offset))
        _require(len(names) == 1 and math.isfinite(factor)
                 and math.isclose(expected, argument, rel_tol=rounding, abs_tol=folded),
                 'Parameter binding disagrees with recorded argument')
        result[path] = _Length(argument, {name: factor}, offset)
    return result


def _frame(node):
    frame = node.get('frame')
    _require(type(frame) is dict and frame.keys() == set(_FRAME), 'Expected a complete local frame')
    origin, x, y, z = [_vector(frame[key]) for key in _FRAME]
    axes = [_principal(axis) for axis in (x, y, z)]
    cross = tuple(x[i-2]*y[i-1] - x[i-1]*y[i-2] for i in range(3))
    _require(all(sum(map(abs, axis)) == 1 for axis in (x, y, z)) and cross == z, 'Invalid local frame')
    return list(map(_Length, origin)), axes


def _world(axes, vector, origin):
    result = origin.copy()
    for (i, sign), length in zip(axes, vector):
        result[i] = result[i].plus(length.times(sign))
    return result


def _rectangle(edges, untraced, parameters):
    """Prove all four distinct boundary segments in world axes, regardless of edge orientation."""
    levels = [{} for _ in _XYZ]
    segments = set()
    for edge in edges:
        a, b = (tuple(v.value for v in point) for point in edge)
        _require(sum(x != y for x, y in zip(a, b)) == 1, 'Expected a nonzero datum-aligned side')
        segments.add(frozenset((a, b)))
        for point in edge:
            for axis, value in zip(levels, point):
                axis.setdefault(value.value, []).append(value)
    _require(len(segments) == 4 and sorted(map(len, levels)) == [1, 2, 2],
             'Expected one closed rectangle')
    base, dims = [], []
    for i, occurrences in enumerate(levels):
        # A level moves only with coefficients shared by every occurrence.
        # Freeze conflicting inputs here, before combining opposite sides.
        axis = {}
        for coordinate, uses in occurrences.items():
            first = uses[0]
            if all(v.scales == first.scales and not v.unresolved for v in uses):
                axis[coordinate] = first
                continue
            common = {name: scale for name, scale in sorted(first.scales.items())
                      if all(v.scales.get(name) == scale for v in uses)}
            for v in uses:
                untraced.update(v.drivers - common.keys())
            offset = coordinate - sum(_Length(coordinate, common).contributions(parameters))
            axis[coordinate] = _Length(coordinate, common, offset)
        lo, hi = axis[min(axis)], axis[max(axis)]
        if len(axis) == 1:
            normal = i
            base.append(lo)
            dims.append(None)
        else:
            base.append(lo.plus(hi).times(.5))
            dims.append(hi.plus(lo.times(-1)))
    return base, dims, normal


def _decode(node, op, classic, parameters, nodes, untraced):
    p = node['params']
    origin, axes = _frame(node)
    args = _arguments(node, parameters)
    fields = set()

    def number(key):
        fields.add(key)
        _require(key in args, f'Missing numeric argument {key}')
        return args[key]

    def vector(key):
        fields.add(key)
        _vector(p.get(key))
        return [args[f'{key}.{i}'] for i in range(3)]

    def axis(key):
        fields.add(key)
        _require(not any(path.startswith(key+'.') for path in node['parameter_refs']), 'Expected a fixed axis')
        i, sign = _principal(_vector(p.get(key)))
        index, orientation = axes[i]
        return index, orientation*sign

    inputs = [nodes[k] for k in node['inputs']]
    if op in ('line', 'polyline', 'circle_edge', 'circle', 'rectangle'):
        # A through cut may discard the entire profile start coordinate.
        # Its unresolved inputs still disqualify other uses of those roots.
        for argument in args.values():
            untraced.update(argument.unresolved)
        _require(not inputs, 'Profile geometry must have no inputs')
        if op == 'line':
            data = [_world(axes, vector(key), origin) for key in ('start', 'end')]
        elif op in ('circle', 'circle_edge'):
            data = _world(axes, vector('center'), origin), [number('radius')], axis('normal')[0]
        elif op == 'rectangle':
            normal, _ = axis('normal')
            _require(max(map(abs, p['normal'])) > 1e-12, 'Invalid rectangle normal')
            # CadFlow _orthonormal_plane_axes: width follows normal cross
            # local reference, height follows the reference up to sign.
            local_normal, _ = _principal(p['normal'])
            reference = 0 if local_normal == 2 else 2
            width_axis = 3 - local_normal - reference
            sizes = [None]*3
            sizes[axes[width_axis][0]] = number('width')
            sizes[axes[reference][0]] = number('height')
            data = _world(axes, vector('center'), origin), sizes, normal
        else:
            fields.update(('points', 'closed'))
            _require(type(p.get('closed')) is bool and 'points' in p, 'Expected a polyline closure flag')
            points = [_world(axes, [args[f'points.{j}.{i}'] for i in range(3)], origin)
                      for j in range(len(p['points']))]
            if len(points) == 4:
                _require(p['closed'], 'Open polyline')
                points.append(points[0])
            data = _rectangle(list(zip(points, points[1:])), untraced, parameters)
    elif op == 'wire':
        _require(not node['parameter_refs'] and number('edge_count').value == len(inputs),
                 'Invalid wire edge count')
        if len(inputs) == 1 and inputs[0][1] == 'circle_edge':
            data = inputs[0][2]
        else:
            _require(len(inputs) == 4 and all(kind == 'line' for _, kind, _ in inputs),
                     'Expected a circle or four straight edges')
            data = _rectangle([edge for _, _, edge in inputs], untraced, parameters)
    elif op in ('face', 'extrude'):
        allowed = ('wire', 'polyline', 'circle', 'rectangle', 'face')
        _require(len(inputs) == 1 and inputs[0][1] in allowed, 'Expected one closed profile')
        data = inputs[0][2]
        base, sizes, normal = data
        if op == 'face':
            _require(inputs[0][0]['op'] not in ('face', 'make_face_from_wire_rface',
                                                'make_circle_face', 'make_rectangle_face'),
                     'A face requires a wire')
            if classic:
                axis('normal')  # Face orientation does not change the wire plane.
        else:
            if classic:
                i, sign = axis('direction')
                length = number('distance')
                _require(length.value > 0 and max(map(abs, p['direction'])) > 1e-15,
                         'Invalid extrusion direction or distance')
            else:
                delta = _world(axes, [number(k) for k in _XYZ], [_Length(0)]*3)
                i, sign = _principal([v.value for v in delta])
                length = delta[i].times(sign)
                for j, value in enumerate(delta):
                    if j != i:
                        untraced.update(value.drivers)
            _require(i == normal, 'Extrusion must be perpendicular to its profile')
            dims = [sizes[0], length] if len(sizes) == 1 else [length if d is None else d for d in sizes]
            data = base, dims, normal, sign
    elif op in ('cut', 'union'):
        _require(not node['parameter_refs'], 'Boolean options cannot bind length parameters')
        count = len(node['inputs'])
        _require(count >= 2 if classic else count == 2, 'Invalid Boolean operand count')
        if classic:
            cut = op == 'cut'
            _require(number('tool_count' if cut else 'input_count').value == count - int(cut),
                     'Boolean count disagrees with its operands')
            flags = ('skip_non_intersecting',) if cut else ('clean', 'glue')
            fields.update((*flags, 'tracking_policy'))
            _require(all(type(p[k]) is bool for k in flags if k in p)
                     and ('tracking_policy' not in p or _name(p['tracking_policy'])), 'Invalid Boolean options')
            if not cut and 'tol' in p:
                _require(number('tol').value >= 0, 'Invalid union tolerance')
        data = None
    elif op in ('box', 'cylinder'):
        _require(not node['inputs'], 'A primitive cannot consume another feature')
        base = vector('bottom_face_center') if classic else [_Length(0)]*3
        if op == 'box':
            i, sign = axes[2]
            dims = [number(k) for k in (('width', 'height', 'depth') if classic else ('width', 'depth', 'height'))]
            if not classic:
                base[:2] = [d.times(0.5) for d in dims[:2]]
            dims = [d for _, d in sorted(zip(axes, dims))]
        else:
            i, sign = axis('axis') if classic else axes[2]
            dims = [number('radius'), number('height')]
        data = (_world(axes, base, origin), dims, i, sign)
    else:
        _require(len(node['inputs']) == 1, 'A transform needs exactly one input')
        if op == 'translate':
            shift = vector('vector') if classic else [number(k) for k in _XYZ]
            data = _world(axes, shift, [_Length(0)]*3)
        elif op == 'scale':
            factor = number('factor').value
            _require(factor > 0 and 'factor' not in node['parameter_refs'], 'Expected a fixed positive scale')
            data = _world(axes, vector('center'), origin), factor
        elif op == 'rotate':
            i, sign = axis('axis')
            key = 'angle' if classic else 'degrees'
            angle = number(key).value
            _require((i == 2 or angle % 90 == 0) and key not in node['parameter_refs'],
                     'Expected a fixed rotation about Z or a principal-axis quarter turn')
            data = _world(axes, vector('origin'), origin), i, angle*sign
        else:
            i, _ = axis('plane_normal' if classic else 'normal')
            data = _world(axes, vector('plane_origin' if classic else 'origin'), origin), i
    _require(p.keys() <= fields, f'Unsupported arguments for {op}')
    return data


def _place(op, data, transforms, *, round_pad=False):
    base, dims, normal, sign = data
    base, dims = base.copy(), dims.copy()
    for kind, transform in transforms:
        if kind == 'translate':
            base = [a.plus(b) for a, b in zip(base, transform)]
        elif kind == 'scale':
            center, factor = transform
            base = [a.times(factor).plus(c.times(1-factor)) for a, c in zip(base, center)]
            dims = [d.times(factor) for d in dims]
        elif kind == 'rotate':
            pivot, axis, degrees = transform
            if degrees % 90:
                _require(op == 'cylinder' and normal == 2, 'Only vertical cylinders allow non-quarter turns')
                radians = math.radians(math.remainder(degrees, 360))
                c, s = math.cos(radians), math.sin(radians)
                dx = base[0].plus(pivot[0].times(-1))
                dy = base[1].plus(pivot[1].times(-1))
                vector = (dx, dy)
                rx = dx.times(c).plus(dy.times(-s), rotated_from=vector)
                ry = dx.times(s).plus(dy.times(c), rotated_from=vector)
                base[0] = pivot[0].plus(rx, rotated_from=(pivot[0], rx))
                base[1] = pivot[1].plus(ry, rotated_from=(pivot[1], ry))
                continue
            # Exact quarter turns also keep zero coefficients out of the bindings.
            a, b = (axis+1) % 3, (axis+2) % 3
            for _ in range(int(degrees/90) % 4):
                x, y = base[a], base[b]
                base[a] = pivot[a].plus(pivot[b]).plus(y.times(-1))
                base[b] = pivot[b].plus(pivot[a].times(-1)).plus(x)
                if op == 'box':
                    dims[a], dims[b] = dims[b], dims[a]
                if normal == a:
                    normal = b
                elif normal == b:
                    normal, sign = a, -sign
        else:
            pivot, i = transform
            base[i] = pivot[i].times(2).plus(base[i].times(-1))
            if i == normal:
                sign *= -1
    # The source anchor is the centre of the original bottom face. Rebase
    # only once, on the world lower face, preserving the exact length terms.
    if op == 'box':
        if normal != 2:
            base[normal] = base[normal].plus(dims[normal].times(sign * .5))
            base[2] = base[2].plus(dims[2].times(-.5))
        elif sign < 0:
            base[2] = base[2].plus(dims[2].times(-1))
        sign = 1
    else:
        _require(normal == 2, 'Cylinders must be vertical after placement')
        if round_pad and sign < 0:
            base[2] = base[2].plus(dims[1].times(-1))
            sign = 1
    node = dict(op=op, base=[_number(a.value) for a in base], axis=[0, 0, sign], dims=[_number(d.value) for d in dims])
    targets = dict(x=base[0], y=base[1], height=dims[-1])
    if op == 'box':
        targets.update(width=dims[0], length=dims[1])
    else:
        targets['radius'] = dims[0]
    return node, targets, base[2]


def _check_plate_layout(features):
    stock, *tools = features
    # resolve has already applied the R21 clearances to displaced rectangular layouts.
    if not tools or placed_rectangle(features):
        return
    rectangles = [f for f in tools if f.profile == 'box']
    holes = [f for f in tools if f.profile == 'cylinder']
    _require(len(rectangles) <= 1, 'Expected at most one rectangular tool')
    _require(not rectangles or not any(hole.start > stock.start for hole in holes),
             'Upper entry requires a plate with only circular pockets')
    w, h = (d/2 for d in stock.size)
    for rect in rectangles:
        _require(abs(rect.x-stock.x)+rect.size[0]/2 < w and abs(rect.y-stock.y)+rect.size[1]/2 < h,
                 'Rectangle must fit strictly inside stock')
    for hole in holes:
        r = hole.size[0]
        _require(abs(hole.x-stock.x)+r < w and abs(hole.y-stock.y)+r < h,
                 'Circular cut must fit strictly inside stock')
        for rect in rectangles:
            dx = max(0, abs(hole.x-rect.x)-rect.size[0]/2)
            dy = max(0, abs(hole.y-rect.y)-rect.size[1]/2)
            _require(math.hypot(dx, dy) > r, 'Intersecting rectangular and circular pockets')
    if counterbore(features):
        _require(not any((stock.x, stock.y, stock.start)), 'Translated stock does not support a counterbore')
    else:
        check_pocket_spacing(holes)


def _tool_span(z, length, reverse):
    return (z.plus(length.times(-1)), z) if reverse else (z, z.plus(length))


def _conditional_reach(gap, positive_spans):
    """Include moving stock faces even when the cutter itself has a fixed reach."""
    drivers = gap.scales.keys() - gap.unresolved
    if not drivers or gap.unresolved:
        return drivers
    # A gap equal to a positive multiple of a required span plus a nonnegative
    # constant needs no extra condition. Compare coefficients without rounding.
    for span in positive_spans:
        if span.unresolved or gap.scales.keys() != span.scales.keys():
            continue
        name = next(iter(gap.scales))
        ratio = Fraction(gap.scales[name]) / Fraction(span.scales[name])
        if (ratio > 0 and gap.constant >= ratio * Fraction(span.constant)
                and all(scale == ratio * Fraction(span.scales[key]) for key, scale in gap.scales.items())):
            return set()
    return drivers


def _cut_interval(kind, name, parameters, bottom, thickness, z, length, reverse):
    """Intersect nominal axial clearances with all other parameters held fixed."""
    parameter = parameters[name]
    terms = (bottom, thickness, z, length)
    if any(name in term.unresolved for term in terms):
        return None
    bottom, thickness, z, length = (t.project(name, parameters) for t in terms)
    top = bottom.plus(thickness)
    lo, hi = _tool_span(z, length, reverse)
    lower_entry = bottom.plus(lo.times(-1))
    upper_entry = hi.plus(top.times(-1))
    # Each tuple requires gap >= minimum, or gap > minimum for an open end.
    # Do not use snapping to extend the cutter's nominal reach.
    if kind == 'through':
        checks = [(lower_entry, 0, False), (upper_entry, 0, False), (thickness, 0, True)]
    elif kind == 'blind_top':
        checks = [(upper_entry, 0, False), (top.plus(lo.times(-1)), SNAP_MM, True),
                  (lower_entry.times(-1), MIN_WEB_MM, False)]
    else:
        checks = [(lower_entry, 0, False), (hi.plus(bottom.times(-1)), SNAP_MM, True),
                  (upper_entry.times(-1), MIN_WEB_MM, False)]

    lower = upper = None
    lower_inclusive = upper_inclusive = False
    for gap, minimum, strict in checks:
        if not gap.scales:
            if gap.value < minimum or (strict and gap.value == minimum):
                return None
            continue
        slope = gap.scales[name] * parameter.get('unit_scale', 1)
        if not slope or not math.isfinite(slope):
            return None
        edge = (minimum - gap.offset_mm) / slope
        if not math.isfinite(edge):
            return None
        if slope > 0:
            if lower is None or edge > lower or (edge == lower and strict):
                lower, lower_inclusive = edge, not strict
        elif upper is None or edge < upper or (edge == upper and strict):
            upper, upper_inclusive = edge, not strict

    # A snapped coincidence may have no nominal interval containing this edit.
    value = parameter['value']
    if ((lower is not None and (value < lower or (value == lower and not lower_inclusive)))
            or (upper is not None and (value > upper or (value == upper and not upper_inclusive)))):
        return None
    return dict(unit=parameter.get('unit', 'mm'), lower=lower, upper=upper,
                lower_inclusive=lower_inclusive, upper_inclusive=upper_inclusive)


def captured_solid(record):
    # Parallel to modelRecord.notebookSolid. Notebook builds record the
    # versioned engine and omit design_status when capture succeeded.
    if type(record) is not dict or record.get('geometry_kind', 'solid') != 'solid':
        return False
    engine = record.get('engine', 'cadflow')
    if engine == 'cadflow':
        return record.get('design_status') == 'captured'
    return (type(engine) is str and re.fullmatch(r'cadflow [0-9]+\.[0-9]+\.[0-9]+', engine) is not None
            and record.get('schema_version') == 1 and record.get('geometry_kind') == 'solid'
            and type(record.get('template')) is str and bool(record['template'].strip())
            and 'design_status' not in record and type(record.get('design_record')) is dict)


def read_design_graph(record, *, decode=_decode, extra_ops=None):
    """Validate the v2 operation DAG and its parameter declarations before lowering the solid."""
    _require(type(record) is dict and type(record.get('version')) is int and record['version'] == 2
             and record.keys() == {'version', 'engine', 'root', 'parameters', 'nodes'}
             and type(record.get('engine')) is str and record['engine'] in _OPS
             and type(record.get('nodes')) is list and 0 < len(record['nodes']) <= 2048
             and type(record.get('parameters')) is list and len(record['parameters']) <= 1024
             and _name(record.get('root')), 'Expected a single-result design_record v2')
    engine, root = record['engine'], record['root']
    ops = {**_OPS[engine], **(extra_ops or {}).get(engine, {})}
    parameters = {}
    for item in record['parameters']:
        _require(type(item) is dict and _name(item.get('name')) and item['name'] not in parameters
                 and item.keys() <= {'name','value','unit','unit_scale','label'}
                 and ('unit' not in item or _name(item['unit'])) and ('label' not in item or _name(item['label'])),
                 'Invalid or duplicate design parameter')
        _number(item.get('value'))
        if 'unit_scale' in item:
            _require('unit' in item and _number(item['unit_scale']) > 0, 'Invalid unit scale')
        parameters[item['name']] = item

    nodes, cost, depth, used = {}, {}, {}, set()
    untraced = set()
    for n in record['nodes']:
        _require(type(n) is dict and _name(n.get('id')) and n['id'] not in nodes
                 and n.keys() <= {'id','op','inputs','params','frame','parameter_refs',*_RULES,
                                  'untraced_parameters','label','id_source','role'}
                 and n.get('id_source') in ('name', 'section', 'auto')
                 and (n['id_source'] == 'auto' and 'label' not in n or _name(n.get('label')))
                 and _name(n.get('op')) and type(n.get('params')) is dict
                 and type(n.get('inputs')) is list and len(n['inputs']) <= 2048,
                 'Malformed design feature')
        if 'untraced_parameters' in n:
            unknown = n['untraced_parameters']
            _require(type(unknown) is list and unknown and all(_name(k) and k in parameters for k in unknown)
                     and len(set(unknown)) == len(unknown), 'Invalid untraced parameters')
            untraced.update(unknown)
        _require(n['op'] in ops, f"Unsupported {engine} operation: {n['op']}")
        key, op, inputs = n['id'], ops[n['op']], n['inputs']
        _require(all(_name(i) and i in nodes for i in inputs), 'Missing, cyclic or forward input')
        if 'role' in n:
            _require(len(inputs) == 2 and (op, n['role']) in (('union','boss'), ('cut','hole')),
                     'Inconsistent Boolean role')
            tool = nodes[inputs[1]]
            while tool[1] in ('translate', 'rotate', 'scale', 'mirror'):
                tool = nodes[tool[0]['inputs'][0]]
            _require(tool[1] == 'cylinder', 'Expected a circular tool for the declared role')
        cost[key] = 1 + sum(cost[i] for i in inputs)
        depth[key] = 1 + max((depth[i] for i in inputs), default=0)
        _require(cost[key] <= 2048 and depth[key] <= 256, 'Expanded design exceeds offline limits')
        used.update(inputs)
        data = decode(n, op, engine == 'GraphSession', parameters, nodes, untraced)
        if op == 'extrude' and decode is _decode:
            op = 'cylinder' if len(data[1]) == 2 else 'box'
        elif op not in _PROFILES and op != 'extrude':
            _require(all(nodes[k][1] not in _PROFILES for k in inputs), 'Expected solid operands')
        nodes[key] = (n, op, data)
    _require(set(nodes)-used == {root}, 'Expected only the reachable operations of the declared result')
    _require(nodes[root][1] not in _PROFILES, 'Expected a solid result')
    return nodes, parameters, untraced


def compile_design(design_record):
    """Return (Feature list, JSON edit sidecar) for one v2 result, or raise ValueError.

    Feature indices are zero-based. A binding describes the current numeric
    argument in mm as the sum of declared value × unit_scale × scale for
    each term plus offset_mm. Single drivers retain the flat binding and optional offset.
    For extrusions source_id identifies the prism, profile_id its direct input,
    profile_source_ids the input and its construction nodes, and profile_kind
    the proven rectangle or circle. operation_id retains the consuming Boolean.
    bindings_partial flags unresolved references, conditional cutter reach or a
    support mismatch. conditional_reach_parameters lists drivers of clipped
    endpoints whose reach is not guaranteed by the retained dimensions.
    semantic_limits records the current world Z intervals and the
    parameters that can change each cut or support. A cut's parameter_intervals
    are advisory for that cut's Z conditions alone, varying one parameter in
    its declared unit. A null interval means unknown, a null endpoint means
    unbounded. Layout and other features can further restrict edits. Recompile after edits,
    including when a through cut has an exact stock thickness binding.
    Pass metadata['native_tree'] to read_build with the original STEP digest.
    """
    record = design_record
    nodes, parameters, untraced = read_design_graph(record)
    engine, root = record['engine'], record['root']

    tree = dict(version=1, nodes=[])
    leaves = []

    def visit(key, transforms=(), operation=None, groups=()):
        n, op, data = nodes[key]
        if op in ('cut', 'union'):
            refs = []
            for index, child in enumerate(n['inputs']):
                parent = operation or (key if index else None)
                refs.append(visit(child, transforms, parent, groups + ((key,) if operation else ())))
            row = dict(op=op, inputs=refs)
        elif op in ('box', 'cylinder'):
            # Expand shared tools per occurrence. resolve requires single-use v1 operands.
            transform_ids = list(reversed(transforms))
            profile_ids = n['inputs'].copy()
            for source in profile_ids:
                profile_ids.extend(nodes[source][0]['inputs'])
            row, targets, z = _place(op, data, (nodes[t][1:] for t in transform_ids),
                                     round_pad=bool(profile_ids) and not leaves)
            links = {}
            for source in [*profile_ids, key, *transform_ids]:
                raw = nodes[source][0]
                if raw['parameter_refs']:
                    links[source] = {k: deepcopy(raw[k]) for k in ('parameter_refs', *_RULES) if k in raw}
            edit = dict(source_id=key, id_source=n['id_source'], operation_id=operation or key,
                        transform_ids=transform_ids, group_ids=list(groups), source_bindings=links)
            if profile_ids:
                edit.update(profile_id=profile_ids[0], profile_source_ids=profile_ids,
                            profile_kind='rectangle' if op == 'box' else 'circle')
            if 'label' in n:
                edit['label'] = n['label']
            leaves.append((edit, row, targets, z))
        else:
            return visit(n['inputs'][0], transforms + (key,), operation, groups)
        tree['nodes'].append(row)
        return len(tree['nodes'])-1

    visit(root)
    snaps = []
    features = resolve(tree, snaps=snaps)
    snapped = {(s['feature_index'], s['field']) for s in snaps}
    if features[0].profile == 'box':
        _check_plate_layout(features)
    thickness, bottom = leaves[0][2]['height'], leaves[0][3]
    top = bottom.plus(thickness)
    _require(top.value > bottom.value, 'Stock faces are indistinguishable at this placement')
    edits, limits = [], []
    for index, (feature, (edit, row, targets, z)) in enumerate(zip(features, leaves, strict=True)):
        _require(feature.profile == row['op'], 'Feature order differs from the native tree')
        support_mismatch = False
        conditional = set()
        if index == 0 and (feature.start or z.drivers):
            targets['start'] = z
        if index and feature.kind == 'Pad':
            # The writer supports the sketch on the first Pad. A coincident
            # literal or unrelated parameter does not prove that dependency.
            follows = (not untraced and not z.unresolved and not top.unresolved
                       and z.scales == top.scales and (not z.scales or z.offset_mm == top.offset_mm))
            support_mismatch = not follows
            edit['stock_feature_index'] = 0
            targets['start'] = z
            limits.append(dict(kind='boss_on_stock_top', feature_index=index, stock_feature_index=0,
                               source_start_mm=z.value, stock_top_mm=feature.start, source_tracks_support=follows,
                               parameters=sorted(z.drivers | top.drivers)))
        if feature.kind == 'Pocket':
            length = targets['height']
            reverse = row['axis'][2] < 0
            lo, hi = _tool_span(z, length, reverse)
            stock = features[0]
            stock_top = stock.start + stock.height
            edit['clipped'] = stock.start-lo.value > SNAP_MM or hi.value-stock_top > SNAP_MM
            edit['stock_feature_index'] = 0
            upper = feature.start > stock.start
            through = not upper and feature.height == stock.height
            edit['through'] = through
            limit = dict(kind='through' if through else 'blind_top' if upper else 'blind_bottom',
                         feature_index=index, stock_feature_index=0, stock_z_mm=[stock.start, stock_top],
                         tool_z_mm=[lo.value, hi.value],
                         parameters=sorted(bottom.drivers | thickness.drivers | z.drivers | length.drivers))
            limit['parameter_intervals'] = {
                name: None if name in untraced else _cut_interval(
                    limit['kind'], name, parameters, bottom, thickness, z, length, reverse)
                for name in limit['parameters']
            }
            if through and not untraced and not (bottom.drivers or z.drivers or length.drivers):
                reach = hi.value - stock.start
                if reach >= stock.height:
                    limit['max_stock_height_mm'] = reach
            limits.append(limit)
            if upper:
                # The upper Pocket stores the floor Z and the depth below the stock top.
                targets['start'] = lo
                targets['height'] = top.plus(lo.times(-1))
            else:
                if bottom.value or bottom.drivers:
                    targets['start'] = bottom
                if through:
                    targets['height'] = thickness
                else:
                    targets['height'] = hi.plus(bottom.times(-1))
            spans = [thickness]
            if not through:
                # A valid CATIA pocket may break through. Remaining wall thickness
                # is not a guaranteed positive dimension of the native feature.
                spans.append(targets['height'])
            if not upper:
                conditional.update(_conditional_reach(bottom.plus(lo.times(-1)), spans))
            if upper or through:
                conditional.update(_conditional_reach(hi.plus(top.times(-1)), spans))
            conditional.difference_update(untraced)
            limit['conditional_reach_parameters'] = sorted(conditional)
        values = feature.parameters()
        if 'start' in targets:
            # Feature.parameters omits a zero Z even when the floor is above a negative stock base.
            values['start'] = feature.start
        bindings = {}
        unbound = []
        for field, arg in targets.items():
            # Depth can lose bits when subtracting two world coordinates.
            tolerance = 2*max(math.ulp(bottom.value), math.ulp(top.value)) if field == 'height' and index else 0
            if (index, field) in snapped or (field in ('height','start') and (0, 'start') in snapped):
                tolerance += SNAP_MM
            _require(math.isclose(values[field], arg.value, rel_tol=2*math.ulp(1.0), abs_tol=tolerance),
                     'Resolved feature differs from its source argument')
            if (field == 'start' and support_mismatch) or arg.unresolved or arg.drivers & untraced:
                unbound.append(field)
            elif arg.scales:
                _require(arg.matches(parameters, values[field], tolerance), 'Inconsistent transformed binding')
                terms = [dict(name=name, unit_scale=parameters[name].get('unit_scale', 1), scale=scale)
                         for name, scale in arg.scales.items()]
                if len(terms) == 1:
                    bindings[field] = terms[0]
                    if arg.offset_mm:
                        bindings[field]['offset_mm'] = arg.offset_mm
                else:
                    bindings[field] = dict(terms=terms, offset_mm=arg.offset_mm)
        partial = bool(unbound or conditional) or any(
            not untraced.isdisjoint(names) or not any(path in link.get(kind, {}) for kind in _RULES)
            for link in edit['source_bindings'].values() for path, names in link['parameter_refs'].items())
        dependencies = {field: sorted(arg.drivers) for field, arg in targets.items() if arg.drivers}
        edits.append(dict(edit, index=index, values_mm=values, bindings=bindings, field_parameters=dependencies,
                          bindings_partial=partial, unbound_fields=unbound))
    sources = {key: deepcopy(n) for key, (n, _, _) in nodes.items()}
    metadata = dict(version=1, kind='design_edits', native_constraints=False, engine=engine, root=root,
                    bindings_partial=any(edit['bindings_partial'] for edit in edits),
                    parameters=deepcopy(record['parameters']), sources=sources, features=edits, native_tree=tree,
                    semantic_limits=limits, snap_tolerance_mm=SNAP_MM, snaps=snaps)
    if untraced:
        metadata['untraced_parameters'] = [name for name in parameters if name in untraced]
        metadata['bindings_partial'] = True
    return features, metadata
