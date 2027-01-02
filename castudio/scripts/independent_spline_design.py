"""Trace explicit CADFlow spline occurrences to oriented STEP reference poles."""
from itertools import product
import math
import sys

from b33_datums import text
from independent_design import (_FRAME, _Length, _OPS, _RULES, _XYZ, _arguments, _name,
                                _number, _require, _unit_scale, _vector)
from independent_spline_basis import knot_comparison, refined_pole, refinement_rows


_BASIS = {f'{axis}_{key}' for axis in 'uv' for key in ('degree', 'knots', 'mults')}
_IDENTITY = ((1, 0, 0), (0, 1, 0), (0, 0, 1))


def _axis(basis, axis, count):
    if basis is None:
        degree, knots, mults = count-1, [0, 1], [count, count]
    else:
        degree, knots, mults = (basis[f'{axis}_{k}'] for k in ('degree', 'knots', 'mults'))
    _require(type(degree) is int and 1 <= degree <= 25 and type(knots) is list and type(mults) is list
             and 2 <= len(knots) == len(mults) <= count and all(type(m) is int for m in mults)
             and mults[0] == mults[-1] == degree+1 and all(1 <= m <= degree for m in mults[1:-1])
             and sum(mults) == count+degree+1, 'Expected a complete clamped nonperiodic spline axis')
    knots = list(map(_number, knots))
    width = knots[-1]-knots[0]
    _require(width > 0 and all(b-a > 1e-12*width for a, b in zip(knots, knots[1:])),
             'Unresolved spline knot interval')
    return degree, knots, mults


def _same_axis(source, target, reverse):
    degree, a, mults = source
    other, b, counts = target
    if reverse:
        a, mults = [-x for x in reversed(a)], mults[::-1]
    if degree != other or mults != counts:
        return False
    same = knot_comparison(a, b)
    for i in range(1, len(a)-1):
        # An ordered one-to-one match cannot skip a knot. Reject a second
        # candidate within the endpoint rounding budget even at equal counts.
        candidates = [j for j in range(i-1, i+2)
                      if same(a[i]-a[0], b[j]-b[0]) and same(a[-1]-a[i], b[-1]-b[j])]
        if candidates != [i] or not same(a[i]-a[i-1], b[i]-b[i-1]):
            return False
    return True


def _shape(grid):
    _require(type(grid) is list and len(grid) >= 2 and type(grid[0]) is list and len(grid[0]) >= 2
             and all(type(row) is list and len(row) == len(grid[0]) for row in grid),
             'Expected a complete rectangular spline grid')
    return len(grid), len(grid[0])


def _weights(weights, shape):
    _require(_shape(weights) == shape and all(_number(w) > 0 for row in weights for w in row),
             'Expected positive fixed weights for all poles')


def _cross(a, b):
    return [a[i-2]*b[i-1]-a[i-1]*b[i-2] for i in range(3)]


def _component(*terms):
    # Only cancellation of opposing terms warrants dropping a roundoff
    # residue. A small component on its own is still a real displacement.
    value = math.fsum(terms)
    return 0 if abs(value) <= 16*math.ulp(1.)*sum(map(abs, terms)) else value


def _frame(frame):
    _require(type(frame) is dict and frame.keys() == set(_FRAME), 'Expected a complete spline workplane')
    origin, x, y, z = [_vector(frame[k]) for k in _FRAME]
    _require(all(abs(math.hypot(*v)-1) <= 1e-8 for v in (x, y, z))
             and abs(sum(a*b for a, b in zip(x, y))) <= 1e-8 and math.dist(_cross(x, y), z) <= 1e-8,
             'Expected an orthonormal right-handed workplane')
    return list(zip(x, y, z)), list(map(_Length, origin))


def _point(matrix, vector, origin):
    result = []
    for row, value in zip(matrix, origin):
        for k, length in zip(row, vector):
            value = value.plus(length.times(k), rotated_from=vector)
        result.append(value)
    return result


def _lengths(node, fields, parameters, referenced):
    # Only expose length-valued fields to the shared v2 decoder. A reference
    # to a weight, knot, degree, normal, angle or scale factor must fail.
    # Bound folded-offset rounding by the absolute STEP pole tolerance in _matches.
    args = _arguments(dict(node, params=fields), parameters, affine_tolerance=1e-8)
    if referenced is None:
        # Static correspondence uses evaluated lengths, including unresolved references.
        # _arguments has already checked every declared reference and supplied rule.
        return args
    for length in args.values():
        _require(not length.unresolved, 'Spline length reference has no proven linear rule')
        referenced.update(length.scales)
    return args


def _static_weight_inputs(node, weights, parameters):
    """Check dimensionless inputs separately, leaving only length paths for _arguments."""
    refs = node.get('parameter_refs')
    direct, scales = node.get('direct_parameters', {}), node.get('parameter_scales', {})
    _require(all(type(m) is dict for m in (refs, direct, scales)), 'Expected binding maps')
    paths = {path for path in refs if type(path) is str and path.startswith('weights.')}
    if not paths:
        return node
    values = {f'weights.{i}.{j}': w for i, row in enumerate(weights) for j, w in enumerate(row)}
    _require(paths <= values.keys(), 'Invalid weight argument path')
    for path in paths:
        names = refs[path]
        _require(type(names) is list and len(names) == 1 and _name(names[0]) and names[0] in parameters
                 and (path in direct) != (path in scales), 'Expected a direct or scaled weight input')
        name = names[0]
        param = parameters[name]
        scale = param.get('unit_scale', 1)
        _require({'1': 1, '%': .01}.get(param.get('unit', '1')) == scale, 'Invalid weight unit or scale')
        expected = param['value'] * scale
        if path in direct:
            _require(direct[path] == name, 'Direct weight binding disagrees with reference')
        else:
            rule = scales[path]
            _require(type(rule) is dict and rule.keys() == {'parameter', 'op', 'constant'}
                     and rule['parameter'] == name and rule['op'] in ('multiply', 'divide')
                     and _number(rule['constant']) != 0, 'Invalid scaled weight binding')
            k = rule['constant']
            expected = expected*k if rule['op'] == 'multiply' else expected/k
        _require(math.isclose(values[path], expected, rel_tol=2*math.ulp(1.)),
                 'Weight binding disagrees with recorded argument')
    # Leave any competing affine/combination or undeclared rules for rejection.
    return dict(node, parameter_refs={k: v for k, v in refs.items() if k not in paths},
                direct_parameters={k: v for k, v in direct.items() if k not in paths},
                parameter_scales={k: v for k, v in scales.items() if k not in paths})


def _surface(node, graph, parameters, referenced, shapes):
    key = 'control_points' if graph else 'points'
    spline = graph and node['op'] == 'make_bspline_surface_rface'
    _require(spline or node['op'] == ('make_bezier_surface_rface' if graph else 'bezier_surface'),
             'Expected an explicit Bezier or B-spline surface')
    p = node['params']
    allowed = {key, 'weights', 'tag_prefix'} if graph else {key, 'weights'}
    if spline:
        allowed.update(_BASIS)
        _require(_BASIS <= p.keys(), 'Missing B-spline basis')
    _require(p.keys() <= allowed and (p.get('tag_prefix') is None or type(p['tag_prefix']) is str),
             'Unsupported spline arguments')
    points = p.get(key)
    size = _shape(points)
    _require(any(min(size) <= min(s) and max(size) <= max(s) for s in shapes),
             'Source spline has more poles than the STEP basis permits')
    axes = [_axis(p if spline else None, axis, n) for axis, n in zip('uv', size)]
    weights = p.get('weights')
    if weights is None:
        weights = [[1]*size[1] for _ in points]
    _weights(weights, size)
    if referenced is None and p.get('weights') is not None:
        node = _static_weight_inputs(node, weights, parameters)
    matrix, origin = _frame(node.get('frame'))
    fields = {f'{key}.{i}.{j}.{k}': x for i, row in enumerate(points) for j, point in enumerate(row)
              for k, x in enumerate(_vector(point))}
    # CADFlow folds pole offsets before recording them. Near cancellation its
    # two-ulp allowance is relative to the terms, unlike ordinary arguments.
    affines = node.get('parameter_affines', {})
    _require(type(affines) is dict, 'Expected affine pole rules')
    for path, rule in affines.items():
        _require(path in fields and type(rule) is dict and _name(rule.get('parameter'))
                 and rule['parameter'] in parameters, 'Invalid affine pole source')
        param = parameters[rule['parameter']]
        term = param['value']*_unit_scale(param)*_number(rule.get('scale'))
        offset = _number(rule.get('offset_mm'))
        _require(math.isclose(fields[path], term+offset, rel_tol=2*math.ulp(1.),
                              abs_tol=2*math.ulp(1.)*max(abs(term), abs(offset))),
                 'Affine pole rule disagrees with recorded coordinate')
        fields[path] = term+offset
    args = _lengths(node, fields, parameters, referenced)
    grid = [[_point(matrix, [args[f'{key}.{i}.{j}.{k}'] for k in range(3)], origin)
             for j in range(size[1])] for i in range(size[0])]
    return grid, weights, axes


def _placement(node, graph, parameters, referenced):
    p = node['params']
    op = _OPS['GraphSession' if graph else 'Model'].get(node['op'])
    frame, origin = _frame(node.get('frame'))
    if op == 'translate':
        _require(p.keys() == ({'vector'} if graph else set(_XYZ)), 'Incomplete translation')
        args = _lengths(node, p, parameters, referenced)
        keys = ['vector.0', 'vector.1', 'vector.2'] if graph else _XYZ
        _require(args.keys() == set(keys), 'Expected three translation lengths')
        return _IDENTITY, _point(frame, [args[k] for k in keys], [_Length(0)]*3)

    _require(op in ('rotate', 'mirror', 'scale'), 'Unsupported operation above spline surface')
    center = 'center' if op == 'scale' else 'plane_origin' if graph and op == 'mirror' else 'origin'
    _vector(p.get(center))
    args = _lengths(node, {center: p[center]}, parameters, referenced)
    pivot = _point(frame, [args[f'{center}.{i}'] for i in range(3)], origin)
    if op == 'scale':
        _require(p.keys() == {center, 'factor'} and _number(p['factor']) > 0, 'Expected fixed positive scale')
        matrix = [[a*p['factor'] for a in row] for row in _IDENTITY]
    else:
        axis = 'axis' if op == 'rotate' else 'plane_normal' if graph else 'normal'
        angle = 'angle' if graph else 'degrees'
        _require(p.keys() == ({axis, center, angle} if op == 'rotate' else {axis, center}),
                 'Unexpected rigid transform arguments')
        local = _vector(p[axis])
        direction = [_component(*(a*b for a, b in zip(row, local))) for row in frame]
        norm = math.hypot(*direction)
        _require(norm > 0, 'Expected a nonzero transform axis')
        unit = [a/norm for a in direction]
        degrees = _number(p[angle]) if op == 'rotate' else 0
        radians = math.radians(math.remainder(degrees, 360))
        c = 0 if degrees % 180 == 90 else math.cos(radians)
        s = 0 if degrees % 180 == 0 else math.sin(radians)
        # Rodrigues' rotation, or reflection in the plane normal to unit.
        along = 1-c if op == 'rotate' else -2
        matrix = [[_component(c*x, s*y, along*u*v) for x, y, v in zip(row, _cross(row, unit), unit)]
                  for row, u in zip(_IDENTITY, unit)]
    return matrix, _point(matrix, [v.times(-1) for v in pivot], pivot)


def _design(record, *, static=False):
    _require(type(record) is dict and record.keys() == {'version', 'engine', 'root', 'parameters', 'nodes'}
             and type(record['version']) is int and record['version'] == 2 and record['engine'] in ('Model', 'GraphSession')
             and type(record['parameters']) is list and len(record['parameters']) <= 1024
             and type(record['nodes']) is list and 0 < len(record['nodes']) <= 2048,
             'Expected a single-result design_record v2')
    parameters = {}
    for item in record['parameters']:
        _require(type(item) is dict and _name(item.get('name')) and item['name'] not in parameters
                 and item.keys() <= {'name', 'value', 'label', 'unit', 'unit_scale'}
                 and ('label' not in item or _name(item['label'])) and ('unit' not in item or _name(item['unit']))
                 and ('unit_scale' not in item or ('unit' in item and _number(item['unit_scale']) > 0)),
                 'Invalid or duplicate design parameter')
        _number(item.get('value'))
        parameters[item['name']] = item
    graph = record['engine'] == 'GraphSession'
    inputs, used = {}, set()
    for node in record['nodes']:
        _require(type(node) is dict and _name(node.get('id')) and node['id'] not in inputs
                 and node.keys() <= {'id', 'id_source', 'op', 'params', 'inputs', 'frame', 'parameter_refs',
                                     'label', 'untraced_parameters', *_RULES}
                 and node.get('id_source') in ('auto', 'name', 'section')
                 and (node['id_source'] == 'auto' and 'label' not in node or _name(node.get('label')))
                 and _name(node.get('op')) and type(node.get('params')) is dict
                 and type(node.get('inputs')) is list and all(_name(k) and k in inputs for k in node['inputs']),
                 'Expected a topologically ordered spline design with unique node IDs')
        if 'untraced_parameters' in node:
            unknown = node['untraced_parameters']
            _require(type(unknown) is list and 0 < len(unknown) <= len(parameters)
                     and all(_name(k) and k in parameters for k in unknown)
                     and len(set(unknown)) == len(unknown), 'Invalid untraced parameters')
            _require(static, 'Cannot prove spline motion with untraced parameters')
        key, children = node['id'], node['inputs']
        inputs[key] = children
        used.update(children)
    _require(record['root'] == record['nodes'][-1]['id'] and len(used) == len(inputs)-1,
             'Expected a single result covering all nodes at the record root')
    return graph, parameters, inputs


def _sources(record, shapes, *, static=False):
    graph, parameters, inputs = _design(record, static=static)
    surfaces, placements = {}, {}
    referenced = None if static else set()
    sizes = set(shapes)
    for node in record['nodes']:
        key, children = node['id'], node['inputs']
        if node['op'] == ('sew_faces_rshell' if graph else 'sew'):
            p = node['params']
            _require(len(shapes) > 1 and 0 < len(children) <= len(shapes) and len(set(children)) == len(children)
                     and p.keys() <= ({'tolerance', 'face_count', 'tag_prefix'} if graph else {'tolerance'})
                     and (not graph or type(p.get('face_count')) is int and p['face_count'] == len(children))
                     and (p.get('tag_prefix') is None or type(p['tag_prefix']) is str)
                     and _number(p.get('tolerance')) > 0, 'Expected a complete sew with distinct inputs')
            _frame(node.get('frame'))
            _lengths(node, {}, parameters, referenced)
        elif not children:
            surfaces[key] = _surface(node, graph, parameters, referenced, sizes)
        else:
            _require(len(children) == 1, 'Expected a single placement input')
            placements[key] = _placement(node, graph, parameters, referenced)
    _require(static or referenced,
             'Expected a driven spline result covering all nodes at the record root')
    values = {text(name, 'user length'): p['value']*_unit_scale(p)
              for name, p in parameters.items() if referenced is not None and name in referenced}
    _require(len(set(map(str.casefold, values))) == len(values), 'Ambiguous length names')
    # Expand occurrences, not unique leaves. Apply placements from the leaf
    # outwards so a shared surface retains its own motion under each path.
    counts = {}
    for key, children in inputs.items():
        counts[key] = sum(counts[child] for child in children) if children else 1
        _require(counts[key] <= len(shapes), 'More spline occurrences than STEP patches')
    _require(counts[record['root']] == len(shapes), 'Missing spline occurrences for STEP patches')
    pending, sources = [[record['root']]], []
    while pending:
        path = pending.pop()
        key = path[-1]
        if inputs[key]:
            pending.extend(path + [child] for child in inputs[key])
            continue
        grid, weights, axes = surfaces[key]
        for parent in reversed(path[:-1]):
            if parent in placements:
                matrix, shift = placements[parent]
                grid = [[_point(matrix, xyz, shift) for xyz in row] for row in grid]
        sources.append((path, grid, weights, axes))
    return sources, values


def _source(record, shape):
    sources, values = _sources(record, [shape])
    _, grid, weights, axes = sources[0]
    return grid, weights, axes, values


def match_spline(record, geometry, *, weight_uses=None):
    """Match the entire static carrier even when the design has no named drivers."""
    points, weights, basis = geometry
    shape, target = _target(points, weights, basis)
    sources, _ = _sources(record, [shape], static=True)
    (path, grid, source_weights, axes), = sources
    indices = _orient(grid, source_weights, axes, points, weights, target, with_indices=weight_uses is not None)
    if weight_uses is None:
        return
    # _static_weight_inputs validated the original leaf's explicit rules.
    leaf = next(node for node in record['nodes'] if node['id'] == path[-1])
    uses = {}
    for key, names in leaf['parameter_refs'].items():
        if key.startswith('weights.'):
            _, u, v = key.split('.')
            i, j = int(u), int(v)
            uses[i, j] = dict(name=names[0], sourceSlot=[i+1, j+1], weight=source_weights[i][j])
    if not uses:
        return
    # At equal counts _rows already checked degrees, knots and multiplicities.
    # Refined grids retain source uses only, even at a preserved corner.
    if (len(indices), len(indices[0])) == shape:
        for u, row in enumerate(indices, 1):
            for v, slot in enumerate(row, 1):
                if slot in uses:
                    uses[slot]['carrierSlot'] = [u, v]
    weight_uses.extend(uses.values())


def match_rectangle(record, corners):
    """Match the world-space sides of a Model polyline or GraphSession line wire."""
    graph, parameters, _ = _design(record)
    nodes = record['nodes']
    face_op = 'make_face_from_wire_rface' if graph else 'face'
    referenced = set() if graph else None
    transforms = []
    index = len(nodes)-1
    while index > 0 and nodes[index]['op'] != face_op:
        node = nodes[index]
        _require(node['inputs'] == [nodes[index-1]['id']], 'Expected one placed face')
        transforms.append(_placement(node, graph, parameters, referenced))
        index -= 1
    _require(index >= 1, 'Expected a face built from a closed wire')
    face, wire = nodes[index], nodes[index-1]
    _require(face['op'] == face_op and face['inputs'] == [wire['id']], 'Expected one face from a wire')
    _lengths(face, {}, parameters, referenced)
    frame, _ = _frame(face.get('frame'))
    a, b = corners[0]
    c, d = corners[1]
    vertices = [a, c, d, b]

    def vertex(node, args, key):
        matrix, origin = _frame(node.get('frame'))
        point = _point(matrix, [args[f'{key}.{i}'] for i in range(3)], origin)
        for matrix, shift in reversed(transforms):
            point = _point(matrix, point, shift)
        matches = [i for i, value in enumerate(vertices) if _matches(point, value)]
        _require(len(matches) == 1, 'Plane corner differs from STEP')
        return matches[0]

    if not graph:
        points = wire['params'].get('points')
        closed = wire['params'].get('closed')
        _require(not face['params'] and wire['op'] == 'polyline' and not wire['inputs']
                 and wire['params'].keys() == {'points', 'closed'} and type(closed) is bool
                 and type(points) is list and ((len(points) == 4 and closed)
                                               or (len(points) == 5 and points[4] == points[0])),
                 'Expected a closed rectangular polyline')
        # The repeated endpoint has its own source bindings, even though it adds no side.
        fields = {f'points.{i}.{j}': x for i, p in enumerate(points) for j, x in enumerate(_vector(p))}
        args = _lengths(wire, fields, parameters, referenced)
        order = [vertex(wire, args, f'points.{i}') for i in range(4)]
        _require(all(v == (order[0]+i) % 4 for i, v in enumerate(order)), 'Polyline winding or boundary differs from STEP')
        return

    edges = {n['id']: n for n in nodes[:index-1]}
    _require(face['params'].keys() == {'normal'} and wire['op'] == 'make_wire_from_edges_rwire'
             and wire['params'] == {'edge_count': len(edges)} and len(edges) == len(wire['inputs']) == 4
             and set(wire['inputs']) == edges.keys(), 'Expected one rectangular line wire')
    _lengths(wire, {}, parameters, referenced)
    _frame(wire.get('frame'))
    normal = _vector(face['params']['normal'])
    for matrix in [frame, *(m for m, _ in reversed(transforms))]:
        normal = [sum(a*b for a, b in zip(row, normal)) for row in matrix]
    axis = _cross([x-y for x, y in zip(c, a)], [x-y for x, y in zip(b, a)])
    _require(math.hypot(*normal) > 0 and math.dist([x/math.hypot(*axis) for x in axis],
             [x/math.hypot(*normal) for x in normal]) <= 1e-8, 'Plane normal differs from STEP')
    sides = {frozenset((i, (i+1) % 4)) for i in range(4)}
    for key in wire['inputs']:
        edge = edges[key]
        _require(edge['op'] == 'make_line_redge' and not edge['inputs']
                 and edge['params'].keys() == {'start', 'end'}, 'Expected straight boundary segments')
        args = _lengths(edge, edge['params'], parameters, referenced)
        for end in ('start', 'end'):
            _vector(edge['params'][end])
        pair = frozenset(vertex(edge, args, end) for end in ('start', 'end'))
        _require(pair in sides, 'Plane boundary differs from STEP')
        sides.remove(pair)


def _rows(source, target, reverse, count, size):
    if count == size:
        if not _same_axis(source, target, reverse):
            return None
        return [[(i, 1)] for i in range(count)]
    return refinement_rows(source, target, reverse)


def _matches(xyz, point):
    return all(abs(length.value-x) <= min(1e-6, 1e-8+5e-12*abs(x)) for length, x in zip(xyz, point))


def _match_grid(grid, source_weights, indices, rows, cols, points, weights, ratio):
    refined = len(rows) != len(indices) or len(cols) != len(indices[0])
    oriented = []
    for i, row in enumerate(rows):
        oriented.append([])
        for j, col in enumerate(cols):
            terms = []
            for (u, cu), (v, cv) in product(row, col):
                a, b = indices[u][v]
                terms.append((grid[a][b], source_weights[a][b], cu*cv))
            xyz, weight = refined_pole(terms)
            if refined and min(weight, ratio, weights[i][j], weight*ratio) < sys.float_info.min:
                return None
            if not math.isclose(weight*ratio, weights[i][j], rel_tol=2e-11) or not _matches(xyz, points[i][j]):
                return None
            oriented[-1].append(xyz)
    return oriented


def _orient(grid, source_weights, axes, points, weights, target, *, allow_missing=False, with_parity=False,
            with_indices=False):
    """Select a unique UV map. Return oriented lengths or its pre-refinement indices."""
    nu, nv = _shape(points)
    size = len(grid), len(grid[0])
    match = None
    for swap, ru, rv in product((False, True), repeat=3):
        su, sv = size[::-1] if swap else size
        if su > nu or sv > nv:
            continue
        # Clamped refinement preserves the corner used for the global weight ratio.
        a, b = su-1 if ru else 0, sv-1 if rv else 0
        if swap:
            a, b = b, a
        ratio = weights[0][0]/source_weights[a][b]
        if not 0 < ratio < math.inf or not _matches(grid[a][b], points[0][0]):
            continue
        rows = _rows(axes[int(swap)], target[0], ru, su, nu)
        if rows is None:
            continue
        cols = _rows(axes[int(not swap)], target[1], rv, sv, nv)
        if cols is None:
            continue
        indices = [[(j, i) if swap else (i, j) for j in (range(sv)[::-1] if rv else range(sv))]
                   for i in (range(su)[::-1] if ru else range(su))]
        oriented = _match_grid(grid, source_weights, indices, rows, cols, points, weights, ratio)
        if oriented is not None:
            _require(match is None, 'Ambiguous spline UV orientation')
            if with_indices:
                match = indices
            else:
                match = (oriented, swap ^ ru ^ rv) if with_parity else oriented
    _require(allow_missing or match is not None, 'No complete match for STEP spline poles, weights and basis')
    return match


def _target(points, weights, basis):
    shape = _shape(points)
    _require(all(type(p) in (list, tuple) and len(p) == 3 and all(type(x) in (float, int) and math.isfinite(x) for x in p)
                 for row in points for p in row), 'Expected finite world coordinates')
    _weights(weights, shape)
    _require(basis is None or type(basis) is dict and basis.keys() == _BASIS, 'Incomplete STEP spline basis')
    return shape, [_axis(basis, axis, n) for axis, n in zip('uv', shape)]


def _bindings(oriented, points, values):
    bindings, moving = {}, set()
    for i, row in enumerate(oriented):
        for j, xyz in enumerate(row):
            for k, length in enumerate(xyz):
                if not length.scales:
                    continue
                terms = [dict(name=name, scale=scale) for name, scale in length.scales.items()]
                terms_mm = [values[t['name']]*t['scale'] for t in terms]
                actual, offset = points[i][j][k], length.constant
                predicted = sum(terms_mm)+offset
                budget = 1e-12*max(1, abs(actual), abs(offset), sum(map(abs, terms_mm)))
                _require(len(terms) <= 16 and abs(predicted-length.value) <= min(1e-8, budget),
                         'Spline formula cannot reproduce the source pole')
                # The complete net already matched in _orient. Preserve the
                # source motion and absorb only STEP rounding in the intercept.
                if abs(predicted-actual) > min(1e-8, budget):
                    offset += actual - length.value
                _require(abs(sum(terms_mm)+offset-actual) <= min(1e-8, budget),
                         'Spline formula cannot reproduce the checked pole within writer tolerance')
                binding = terms[0] if len(terms) == 1 else dict(terms=terms)
                bindings[i+1, j+1, 'XYZ'[k]] = dict(binding, offset_mm=offset)
                moving.update(length.scales)
    return bindings, moving


def plan(record, points, weights, basis):
    """Return native mm lengths and (one-based U, V, XYZ axis) reference bindings.

    Accept a v2 design_record and checked_spline output. Raise ValueError before
    writing anything if the full correspondence or any length motion is unknown.
    The explicit sheet remains static.
    """
    shape, target = _target(points, weights, basis)
    grid, source_weights, axes, values = _source(record, shape)
    oriented = _orient(grid, source_weights, axes, points, weights, target)
    bindings, moving = _bindings(oriented, points, values)
    _require(moving == values.keys(), 'A referenced length produces no pole motion')
    return values, bindings


def plan_many(design_record, patches, *, static=False):
    """Match a v2 design to checked_spline_set patches in STEP order.

    Return mm lengths, bindings keyed by (sheet, U, V, axis) with one-based
    indices, and each occurrence's root-to-leaf ID path and oriented world
    grid of _Length values in the STEP basis before coordinate rounding.
    Fixed sheets have no bindings.
    """
    _require(isinstance(patches, (list, tuple)) and len(patches) >= 2
             and all(isinstance(p, (tuple, list)) and len(p) == 3 for p in patches),
             'Expected at least two complete STEP spline patches')
    targets = [_target(*patch) for patch in patches]
    sources, values = _sources(design_record, [shape for shape, _ in targets], static=static)
    if static:
        # B33 multi-sheet round trips have unresolved rational weight discrepancies.
        for weights in [p[1] for p in patches] + [s[2] for s in sources]:
            _require(all(w == 1 for row in weights for w in row), 'Expected non-rational spline sheets')
    bindings, moving, matches, used = {}, set(), [], set()
    for sheet, ((points, weights, _), (_, target)) in enumerate(zip(patches, targets), 1):
        match = None
        # Include already matched sources in the search. Removing them would
        # let STEP order resolve an otherwise ambiguous correspondence.
        for path, grid, source_weights, axes in sources:
            oriented = _orient(grid, source_weights, axes, points, weights, target, allow_missing=True)
            if oriented is not None:
                _require(match is None, 'Ambiguous spline occurrence for STEP patch')
                match = dict(path=path, grid=oriented)
        _require(match is not None, 'No complete match for STEP spline poles, weights and basis')
        occurrence = tuple(match['path'])
        _require(occurrence not in used, 'Repeated spline occurrence in STEP patches')
        used.add(occurrence)
        matches.append(match)
        if static:
            continue
        links, drivers = _bindings(match['grid'], points, values)
        bindings.update({(sheet, *key): link for key, link in links.items()})
        moving.update(drivers)
    _require(moving == values.keys(), 'A referenced length produces no pole motion')
    return values, bindings, matches
