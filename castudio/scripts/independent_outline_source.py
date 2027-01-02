"""Lower a single orthogonal prism and check the source STEP before writing it."""
import hashlib
import math

from independent_design import (_arguments, _decode, _frame, _Length, _number, _principal, _require, _vector,
                                _world, read_design_graph)


def _point(node, p, *, vector=False):
    origin, axes = _frame(node)
    base = [_Length(0)]*3 if vector else origin
    return tuple(v.value for v in _world(axes, [_Length(x) for x in _vector(p)], base))


def _operation(node, op, graph, parameters, nodes, untraced):
    if op in ('translate', 'mirror', 'rotate', 'scale'):
        return _decode(node, op, graph, parameters, nodes, untraced)
    p = node['params']
    inputs = [nodes[key] for key in node['inputs']]
    _arguments(node, parameters, outline=True)
    _frame(node)
    if op == 'polyline':
        _require(not inputs and p.keys() == {'points', 'closed'} and type(p['closed']) is bool
                 and type(p['points']) is list and len(p['points']) >= 4, 'Invalid polyline')
        vertices = [_point(node, q) for q in p['points']]
        if vertices[-1] == vertices[0]:
            vertices.pop()
        else:
            _require(p['closed'], 'Open polyline')
        return vertices
    if op == 'line':
        _require(not inputs and p.keys() == {'start','end'}, 'Invalid profile edge')
        return _point(node,p['start']), _point(node,p['end'])
    if op == 'wire':
        _require(all(kind == 'line' for _,kind,_ in inputs) and p == {'edge_count':len(inputs)}
                 and len(inputs) >= 4, 'Expected a closed wire of lines')
        edges = [item[2] for item in inputs]
        _require(all(a[1] == b[0] for a,b in zip(edges,edges[1:]+edges[:1])), 'Disconnected profile')
        return [a for a,_ in edges]
    _require(len(inputs) == 1 and inputs[0][1] in ('wire','polyline','face'), 'Expected one outline')
    vertices = inputs[0][2]
    if op == 'face':
        _require(inputs[0][1] != 'face' and p.keys() == ({'normal'} if graph else set()), 'Invalid face')
        if graph:
            _require(_principal(_point(node,p['normal'],vector=True))[0] == 2, 'Expected an XY face')
        return vertices
    _require(op == 'extrude', 'Unsupported outline operation')
    if graph:
        _require(p.keys() == {'distance','direction'} and _number(p['distance']) > 0, 'Invalid extrusion')
        axis, sign = _principal(_point(node,p['direction'],vector=True))
        _require(axis == 2, 'Expected a vertical extrusion')
        dz = sign*p['distance']
    else:
        _require(p.keys() == {'x','y','z'}, 'Invalid extrusion')
        dx,dy,dz = _point(node,[p['x'],p['y'],p['z']],vector=True)
        _require(dx == dy == 0, 'Expected a vertical extrusion')
    _require(dz and all(z == vertices[0][2] for x,y,z in vertices), 'Expected a planar outline')
    return vertices, dz


def _corners(ring):
    """Drop only strict interior points of straight runs, including across the seam."""
    corners = []
    for i, (x, y) in enumerate(ring):
        a, b = ring[i - 1]
        c, d = ring[(i + 1) % len(ring)]
        if (a == x == c and (b < y < d or d < y < b)
                or b == y == d and (a < x < c or c < x < a)):
            continue
        corners.append((x, y))
    return corners


def check(design):
    from independent_outline import _validate
    nodes, _, _ = read_design_graph(design, decode=_operation)
    tip, kind, data = nodes[design['root']]
    moves = []
    while kind in ('translate','mirror','rotate','scale'):
        moves.append((tip['id'], kind, data))
        tip, kind, data = nodes[tip['inputs'][0]]
    _require(kind == 'extrude', 'Expected a single outline Pad')
    vertices, dz = data
    z = vertices[0][2]
    ring = _corners([(x,y) for x,y,_ in vertices])
    for _, kind, data in reversed(moves):
        if kind == 'translate':
            a,b,c = [v.value for v in data]
            ring = [(x+a,y+b) for x,y in ring]
            z += c
        elif kind == 'rotate':
            center, axis, degrees = data
            _require(axis == 2 and degrees % 90 == 0, 'Expected an orthogonal XY rotation')
            a,b = center[0].value,center[1].value
            for _ in range(int(degrees/90) % 4):
                ring = [(a+b-y,b-a+x) for x,y in ring]
        elif kind == 'mirror':
            center, axis = data
            twice = 2*center[axis].value
            if axis == 2:
                z, dz = twice-z, -dz
            else:
                ring = [(twice-x,y) if axis == 0 else (x,twice-y) for x,y in ring]
        else:
            center, factor = data
            a,b,c = [v.value*(1-factor) for v in center]
            ring = [(factor*x+a,factor*y+b) for x,y in ring]
            z, dz = factor*z+c, factor*dz
    _require(min(z,z+dz) == 0, 'Outline base must lie on the XY datum')
    x0,y0 = ring[0]
    if sum((x-x0)*(v-y0)-(y-y0)*(u-x0) for (x,y),(u,v) in zip(ring,ring[1:]+ring[:1])) < 0:
        ring.reverse()
    volume = _validate(ring, abs(dz))
    profile = tip['inputs'].copy()
    for key in profile:
        profile.extend(nodes[key][0]['inputs'])
    evidence = dict(sourceId=tip['id'], placements=[key for key,_,_ in moves],
                    profileSources=[dict(sourceIds=profile, placements=[])])
    return ring, abs(dz), volume, evidence, dz < 0


def export(record, step):
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
    from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
    from OCP.gp import gp_Pnt, gp_Vec
    from independent_brep import verify_target
    from independent_outline import emit

    data = step.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    from independent_design import captured_solid
    _require(captured_solid(record) and record.get('source_sha256') == digest,
             'Expected a captured matching solid build')
    design = record['design_record']
    ring, height, volume, evidence, reversed_axis = check(design)
    if 'volume_mm3' in record:
        _require(math.isclose(_number(record['volume_mm3']),volume,rel_tol=1e-7), 'Recorded volume disagrees with the feature tree')
    polygon = BRepBuilderAPI_MakePolygon()
    for x,y in ring:
        polygon.Add(gp_Pnt(x,y,0))
    polygon.Close()
    face = BRepBuilderAPI_MakeFace(polygon.Wire(), True).Face()
    target = BRepPrimAPI_MakePrism(face, gp_Vec(0,0,height)).Shape()
    comparison = verify_target(data,target,volume)
    raw, info = emit(ring,height)
    info.update(source_sha256=digest, input_verification=dict(method='occt',**comparison),
                outline_edges=len(ring), outline_height_mm=height, normalized_extrusion_direction=reversed_axis)
    if design['parameters']:
        info['parameter_links'] = dict(native_constraints=False, unavailable={
            p['name']:'outline-dimension-not-linked' for p in design['parameters']})
    sketch, pad = info['expected_history']
    info['history_features'] = [dict(step=1,kind='pad',**evidence,
                                     treeName=pad,label=pad,sketchName=sketch,driverInputs=[])]
    return raw, info
