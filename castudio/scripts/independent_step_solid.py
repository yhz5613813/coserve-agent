"""Conservative recognition of a direct, millimetre STEP BREP without a build record."""
from collections import Counter, defaultdict
from functools import partial
from io import BytesIO
import math
import re
import secrets
import time

from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepBndLib import BRepBndLib
from OCP.Bnd import Bnd_Box
from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_Sphere, GeomAbs_Torus
from OCP.IFSelect import IFSelect_RetDone
from OCP.Standard import Standard_ConstructionError, Standard_DomainError, Standard_NullObject
from OCP.STEPControl import STEPControl_Reader
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_REVERSED, TopAbs_WIRE
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS

from independent_brep import _body, _boolean, verify_material, verify_target
from independent_model import Feature, check_pocket_spacing, resolve
from independent_writer import check_capacity, generate


# Restrict the exchange dialect before handing any bytes to OCCT. In particular
# there are no document links, external sources, assembly items or mapped shapes.
_TYPES = set("""
APPLICATION_PROTOCOL_DEFINITION APPLICATION_CONTEXT PRODUCT PRODUCT_CONTEXT
PRODUCT_DEFINITION PRODUCT_DEFINITION_CONTEXT PRODUCT_DEFINITION_FORMATION
PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE PRODUCT_DEFINITION_SHAPE
PRODUCT_CATEGORY PRODUCT_CATEGORY_RELATIONSHIP PRODUCT_RELATED_PRODUCT_CATEGORY
SHAPE_DEFINITION_REPRESENTATION SHAPE_REPRESENTATION SHAPE_REPRESENTATION_RELATIONSHIP
ADVANCED_BREP_SHAPE_REPRESENTATION MANIFOLD_SOLID_BREP CLOSED_SHELL ADVANCED_FACE
FACE_BOUND FACE_OUTER_BOUND EDGE_LOOP ORIENTED_EDGE EDGE_CURVE VERTEX_POINT
PLANE CYLINDRICAL_SURFACE CONICAL_SURFACE TOROIDAL_SURFACE AXIS2_PLACEMENT_2D AXIS2_PLACEMENT_3D CARTESIAN_POINT
DIRECTION VECTOR LINE CIRCLE SURFACE_CURVE SEAM_CURVE PCURVE DEFINITIONAL_REPRESENTATION
GEOMETRIC_REPRESENTATION_CONTEXT GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT
GLOBAL_UNIT_ASSIGNED_CONTEXT PARAMETRIC_REPRESENTATION_CONTEXT REPRESENTATION_CONTEXT
LENGTH_UNIT NAMED_UNIT SI_UNIT PLANE_ANGLE_UNIT SOLID_ANGLE_UNIT LENGTH_MEASURE
UNCERTAINTY_MEASURE_WITH_UNIT MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION
COLOUR_RGB FILL_AREA_STYLE FILL_AREA_STYLE_COLOUR PRESENTATION_STYLE_ASSIGNMENT
STYLED_ITEM SURFACE_SIDE_STYLE SURFACE_STYLE_FILL_AREA SURFACE_STYLE_USAGE
""".split())


# Accepted for topology inspection. A valid closed shell is not by
# itself sufficient to choose or unlock an offline CATPart writer.
_TOPOLOGY_TYPES = _TYPES | set("""
VERTEX_LOOP AXIS1_PLACEMENT SPHERICAL_SURFACE
SURFACE_OF_REVOLUTION SURFACE_OF_LINEAR_EXTRUSION ELLIPSE
B_SPLINE_CURVE_WITH_KNOTS B_SPLINE_CURVE RATIONAL_B_SPLINE_CURVE
B_SPLINE_SURFACE_WITH_KNOTS B_SPLINE_SURFACE RATIONAL_B_SPLINE_SURFACE
REPRESENTATION_ITEM GEOMETRIC_REPRESENTATION_ITEM CURVE SURFACE BOUNDED_CURVE BOUNDED_SURFACE
""".split())


_RATIONAL_RIM = re.compile(
    r"BOUNDED_CURVE\(\)B_SPLINE_CURVE\(2,\((#\d+(?:,#\d+){6,32})\),\.UNSPECIFIED\.,\.T\.,\.F\.\)"
    r"B_SPLINE_CURVE_WITH_KNOTS\(\(([123,]+)\),\(([-+0-9.E,]+)\),\.UNSPECIFIED\.\)"
    r"CURVE\(\)GEOMETRIC_REPRESENTATION_ITEM\(\)RATIONAL_B_SPLINE_CURVE\(\(([-+0-9.E,]+)\)\)"
    r"REPRESENTATION_ITEM\(''\)")


def _check_rims(rims, records, links):
    """Accept planar rational pcurves only when every span follows its actual 3D circle."""
    from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Vec

    parents = defaultdict(list)
    for key, refs in links.items():
        for child in refs:
            parents[child].append(key)

    def require(ok):
        if not ok:
            raise ValueError('Invalid rational circular boundary')

    def record(key, kind):
        actual, body = records[key]
        require(actual == kind)
        return body

    def parent(key, kind):
        owner, = parents[key]
        record(owner, kind)
        return owner

    def vector(key, kind, dim):
        match = re.fullmatch(r"'',\(([-+0-9.E,]+)\)", record(key, kind))
        require(match)
        coords = tuple(map(float, match[1].split(',')))
        require(len(coords) == dim and all(math.isfinite(v) for v in coords))
        return coords

    def frame(key):
        record(key, 'AXIS2_PLACEMENT_3D')
        origin, normal, x = links[key]
        n = gp_Vec(*vector(normal, 'DIRECTION', 3))
        u = gp_Vec(*vector(x, 'DIRECTION', 3))
        require(min(n.Magnitude(), u.Magnitude(), n.Crossed(u).Magnitude()) > 1e-8)
        return gp_Ax2(gp_Pnt(*vector(origin, 'CARTESIAN_POINT', 3)), gp_Dir(n), gp_Dir(u))

    for key, match in rims.items():
        definition = parent(key, 'DEFINITIONAL_REPRESENTATION')
        use = parent(definition, 'PCURVE')
        carrier = parent(use, 'SURFACE_CURVE')
        edge = parent(carrier, 'EDGE_CURVE')
        start, end, geometry = links[edge]
        plane, ref = links[use]
        circle, *pcurves = links[carrier]
        require(geometry == carrier and use in pcurves and ref == definition
                and len(links[definition]) == 2 and links[definition][0] == key)
        record(plane, 'PLANE')
        placement, = links[plane]
        support = frame(placement)
        placement, = links[circle]
        axis = frame(placement)
        radius = float(record(circle, 'CIRCLE').rsplit(',', 1)[-1])
        # OCCT also emits a complete rational circle as the pcurve of a
        # bounded arc. Its trim is set by the vertices, not the pole count.
        if start != end:
            for vertex in (start, end):
                record(vertex, 'VERTEX_POINT')
                point, = links[vertex]
                delta = gp_Vec(axis.Location(), gp_Pnt(*vector(point, 'CARTESIAN_POINT', 3)))
                require(abs(delta.Dot(gp_Vec(axis.Direction()))) < 1e-7
                        and abs(delta.Magnitude()-radius) < 1e-7)
        offset = gp_Vec(support.Location(), axis.Location())
        sign = support.Direction().Dot(axis.Direction())
        require(.01 <= radius <= 1e7 and abs(offset.Dot(gp_Vec(support.Direction()))) < 1e-7
                and abs(abs(sign)-1) < 1e-10)
        cx, cy = (offset.Dot(gp_Vec(d)) for d in (support.XDirection(), support.YDirection()))
        poles = [complex(x-cx, y-cy) for x, y in (vector(k, 'CARTESIAN_POINT', 2) for k in links[key])]
        mult = list(map(int, match[2].split(',')))
        knots, weights = (list(map(float, s.split(','))) for s in (match[3], match[4]))
        spans = len(poles)//2
        require(len(weights) == len(poles) == 2*spans+1 and min(weights) >= 1e-8
                and len(knots) == len(mult) and all(a < b for a, b in zip(knots, knots[1:]))
                and mult in ([3]+[2]*(spans-1)+[3], [1]+[2]*(spans+1)+[1])
                and abs(poles[-1]-poles[0]) < 1e-7)
        sweep = 0.
        for i in range(0, 2*spans, 2):
            # A circular rational quadratic has endpoint tangents meeting
            # at the middle pole and normalized weight cos(half sweep).
            a, b, c = poles[i:i+3]
            require(abs(abs(a)-radius) < 1e-7 and abs(abs(c)-radius) < 1e-7)
            direction = c * a.conjugate()
            angle = math.atan2(direction.imag, direction.real)
            cosine = math.cos(angle/2)
            require(angle*sign > 0 and cosine > 1e-6 and abs(b-(a+c)/(2*cosine**2)) < 1e-7
                    and abs(weights[i+1]/math.sqrt(weights[i]*weights[i+2])-cosine)*radius < 1e-7)
            sweep += angle
        require(abs(abs(sweep)-math.tau) < 1e-8)


def _check_intersection_spline(body):
    """A clamped nonrational curve, with explicit poles and bounded knot data."""
    match = re.fullmatch(
        r"'',([1-9]|1[0-5]),\((#\d+(?:,#\d+){1,255})\),\.UNSPECIFIED\.,\.[TF]\.,\.F\.,"
        r"\(([0-9,]+)\),\(([-+0-9.E,]+)\),\.(?:UNSPECIFIED|PIECEWISE_BEZIER_KNOTS)\.", body)
    if not match:
        raise ValueError('Invalid intersection spline')
    degree = int(match[1])
    mults = list(map(int, match[3].split(',')))
    knots = list(map(float, match[4].split(',')))
    if (not 2 <= len(knots) == len(mults) or not all(a < b for a, b in zip(knots, knots[1:]))
            or mults[0] != degree+1 or mults[-1] != degree+1
            or any(m < 1 or m > degree for m in mults[1:-1])
            or sum(mults) != match[2].count('#')+degree+1):
        raise ValueError('Invalid intersection knot sequence')


def _check_linear_splines(keys, groups, records, links):
    from independent_step_topology import check_straight_poles

    # Only promote direct 3D edge geometry, never a support p-curve.
    direct = {links[e][-1] for e in groups['EDGE_CURVE'] if len(links[e]) == 3}
    for key in keys:
        if key not in direct or not 2 <= len(links[key]) <= 64:
            raise ValueError('Expected a bounded 3D edge spline')
        points = []
        for point in links[key]:
            kind, body = records[point]
            coords = re.fullmatch(r"'',\(([-+.0-9E]+),([-+.0-9E]+),([-+.0-9E]+)\)", body)
            if kind != 'CARTESIAN_POINT' or not coords:
                raise ValueError('Expected a 3D spline pole')
            points.append(tuple(map(float, coords.groups())))
        check_straight_poles(points)


def _masked_text(data):
    # Consume an unterminated token once, even on a large malformed file.
    def mask(match):
        value = match[0]
        if value[0] == "'":
            if len(value) == 1 or not value.endswith("'"):
                raise ValueError('Unterminated STEP name')
            return "''"
        if len(value) < 4 or not value.endswith('*/'):
            raise ValueError('Unterminated STEP comment')
        return ' '

    return re.sub(r"'[^']*(?:'|\Z)|/\*.*?(?:\*/|\Z)", mask, data.decode('latin1'), flags=re.S)


def _screen(data, *, investigate=False, intersections=False):
    if type(data) is not bytes or not 0 < len(data) <= 2_000_000 or b'\0' in data:
        raise ValueError('Invalid STEP size or encoding')
    # Mask quoted names and Part 21 comments in the same pass. A quote
    # inside a comment (or comment punctuation in a name) is ordinary text.
    text = _masked_text(data)
    if "'" in text.replace("''", "") or re.search(r"[^A-Z0-9_.,#*+$()='; \t\r\n-]", text):
        raise ValueError('Unsupported STEP syntax')
    text = re.sub(r'\s+', '', text)
    if text.count(';') > 10009:
        raise ValueError('Excessive STEP records')
    lines = text.split(';')
    if (not 10 <= len(lines) <= 10010 or lines[:2] != ['ISO-10303-21', 'HEADER']
            or not all(re.fullmatch(name + r"\([()',]*\)", line) and line.count('(') <= 8
                       for line, name in zip(
                lines[2:5], ('FILE_DESCRIPTION', 'FILE_NAME', 'FILE_SCHEMA')))
            or lines[5:7] != ['ENDSEC', 'DATA'] or lines[-3:] != ['ENDSEC', 'END-ISO-10303-21', '']
            or text.count('LENGTH_UNIT()') != 1 or 'SI_UNIT(.MILLI.,.METRE.)' not in text):
        raise ValueError('Expected one millimetre STEP data section')
    allowed = _TOPOLOGY_TYPES if investigate else _TYPES
    if intersections:
        allowed = allowed | {'SPHERICAL_SURFACE'}
    groups = defaultdict(list)
    links = {}
    records, rims, linear = {}, {}, set()
    senses = {}
    for line in lines[7:-3]:
        if len(line) > (32768 if investigate else 4096) or re.search(r'\d{32}', line):
            raise ValueError('Excessive STEP record or numeric field')
        for number in re.findall(r'(?<![A-Z_])[-+]?(?:\d+\.?\d*|\.\d+)(?:E[+-]?\d+)?', line):
            if abs(float(number)) > 1e7:
                raise ValueError('Excessive STEP parameter')
        match = re.fullmatch(r'#([1-9]\d{0,5})=(\w*)\((.*)\)', line)
        if not match:
            raise ValueError('Invalid STEP record')
        key, kind, body = match.groups()
        if key in links:
            raise ValueError('Duplicate STEP entity')
        names = re.findall(r'[A-Z][A-Z_0-9]*\(', line)
        # OCCT may encode a straight pcurve as a degree-one Bezier span.
        # Check higher-degree spatial curves separately before transfer.
        if kind == 'B_SPLINE_CURVE_WITH_KNOTS' and intersections:
            _check_intersection_spline(body)
        elif kind == 'B_SPLINE_CURVE_WITH_KNOTS' and not investigate:
            span = re.fullmatch(
                r"'',1,\(#\d+,#\d+\),\.UNSPECIFIED\.,\.F\.,\.F\.,\(2,2\),"
                r"\(([-+0-9.E]+),([-+0-9.E]+)\),\.PIECEWISE_BEZIER_KNOTS\.", body)
            if not span:
                # CATIA may leave the self-intersection flag unknown. The
                # monotonicity proof below also rules out self-intersections.
                _check_intersection_spline(body.replace('.F.,.U.,', '.F.,.F.,'))
                linear.add(key)
            elif not float(span[1]) < float(span[2]):
                raise ValueError('Expected a single linear STEP span')
        elif not kind and not investigate and (rim := _RATIONAL_RIM.fullmatch(body)):
            rims[key] = rim
        elif not names or any(name[:-1] not in allowed for name in names):
            raise ValueError('Unsupported STEP entity')
        depth = 0
        for c in body:
            depth += (c == '(') - (c == ')')
            if not 0 <= depth <= 8:
                raise ValueError('Invalid STEP nesting')
        refs = re.findall(r'#(\d+)', body)
        limit = 256 if intersections and kind == 'B_SPLINE_CURVE_WITH_KNOTS' else 128
        if depth or len(refs) > (512 if investigate else limit) or len(refs) != body.count('#'):
            raise ValueError('Invalid STEP references')
        if kind in ('FACE_BOUND', 'FACE_OUTER_BOUND', 'ORIENTED_EDGE'):
            if len(refs) != 1 or not body.endswith(('.T.', '.F.')):
                raise ValueError('Invalid STEP orientation')
            senses[key] = body.endswith('.T.')
        groups[kind].append(key)
        links[key] = refs
        records[key] = kind, body

    # Bound recursive traversal even on a malformed reference graph.
    heights = {}

    def height(key, depth):
        if depth > 32 or key not in links:
            raise ValueError('Invalid STEP reference graph')
        if key not in heights:
            heights[key] = 1 + max((height(child, depth+1) for child in links[key]), default=0)
        return heights[key]

    if not links or max(height(key, 1) for key in links) > 32:
        raise ValueError('Excessive STEP depth')
    if rims:
        _check_rims(rims, records, links)
    if linear:
        _check_linear_splines(linear, groups, records, links)
    if intersections:
        # Every spline must actually belong to the solid, either as a
        # spatial edge or through that edge's surface representations.
        reachable = set()
        pending = list(groups['EDGE_CURVE'])
        while pending:
            key = pending.pop()
            if key not in reachable:
                reachable.add(key)
                pending.extend(links[key])
        if len(groups['CYLINDRICAL_SURFACE']) < 2 or not groups['B_SPLINE_CURVE_WITH_KNOTS']:
            raise ValueError('Expected cylindrical intersections')
        points = set(groups['CARTESIAN_POINT'])
        for key in groups['B_SPLINE_CURVE_WITH_KNOTS']:
            if key not in reachable or not all(ref in points for ref in links[key]):
                raise ValueError('Detached or invalid spline')
    for kind in ('PRODUCT', 'ADVANCED_BREP_SHAPE_REPRESENTATION', 'MANIFOLD_SOLID_BREP', 'CLOSED_SHELL'):
        if len(groups[kind]) != 1:
            raise ValueError('Expected one STEP product, BREP, solid and shell')
    faces = groups['ADVANCED_FACE']
    shell = groups['CLOSED_SHELL'][0]
    if (not (1 if investigate else 3) <= len(faces) <= (128 if investigate else 127) or links[groups['MANIFOLD_SOLID_BREP'][0]] != [shell]
            or Counter(links[shell]) != Counter(faces) or len(groups['EDGE_CURVE']) > (512 if investigate else 192)):
        raise ValueError('Incomplete or oversized STEP shell')
    # Reject unused topology and missing faces even if transfer would heal them.
    bounds = groups['FACE_BOUND'] + groups['FACE_OUTER_BOUND']
    face_bounds = [ref for face in faces for ref in links[face][:-1]]
    if Counter(face_bounds) != Counter(bounds):
        raise ValueError('Incomplete STEP face bounds')
    if groups['VERTEX_LOOP']:
        # A complete spherical surface may be bounded at a single pole.
        # The reader recovers the seam and degenerate edges for inspection.
        if (not investigate or len(faces) != 1 or len(bounds) != 1 or len(groups['VERTEX_LOOP']) != 1
                or groups['EDGE_LOOP'] or groups['EDGE_CURVE'] or groups['ORIENTED_EDGE']
                or len(groups['SPHERICAL_SURFACE']) != 1 or links[faces[0]][-1:] != groups['SPHERICAL_SURFACE']
                or links[bounds[0]] != groups['VERTEX_LOOP'] or len(groups['VERTEX_POINT']) != 1
                or links[groups['VERTEX_LOOP'][0]] != groups['VERTEX_POINT']):
            raise ValueError('Incomplete STEP vertex boundary')
        return len(links), 1
    for parents, children, count in (
            (bounds, groups['EDGE_LOOP'], 1),
            (groups['EDGE_LOOP'], groups['ORIENTED_EDGE'], 1),
            (groups['ORIENTED_EDGE'], groups['EDGE_CURVE'], 2)):
        uses = Counter(ref for parent in parents for ref in links[parent])
        if not uses or uses != Counter({key: count for key in children}):
            raise ValueError('Incomplete STEP edge incidence')

    # OCCT can silently reorder and reverse bad wire uses during transfer.
    balance = Counter()
    for bound in bounds:
        loop, = links[bound]
        segments = []
        for oriented in links[loop]:
            curve, = links[oriented]
            start, end, _ = links[curve]
            segments.append((start, end) if senses[oriented] else (end, start))
            balance[curve] += 1 if senses[bound] == senses[oriented] else -1
        if not segments or any(a[1] != b[0] for a, b in zip(segments, segments[1:] + segments[:1])):
            raise ValueError('Open or unordered STEP edge loop')
    if any(balance.values()) and groups['TOROIDAL_SURFACE']:
        # OCCT can reverse the entire loop on a periodic blend. Accept only
        # the two closed rims of a single chart, both backwards, with an
        # oppositely traversed seam. Never heal an individual edge.
        for face in faces:
            if len(links[face]) != 2 or records[links[face][-1]][0] != 'TOROIDAL_SURFACE':
                continue
            bound, _ = links[face]
            if not records[face][1].endswith('.F.' if senses[bound] else '.T.'):
                continue
            oriented = links[links[bound][0]]
            counts = Counter(links[o][0] for o in oriented)
            rims = [e for e, n in counts.items() if n == 1 and links[e][0] == links[e][1]]
            if (sorted(counts.values()) == [1, 1, 2] and len(rims) == 2
                    and all(abs(balance[e]) == 2 for e in rims)
                    and all(balance[e] == 0 for e in counts if e not in rims)):
                for e in rims:
                    balance[e] = 0
    if any(balance.values()):
        raise ValueError('Inconsistent STEP shell orientation')
    return len(links), len(faces)


def _bounds(shape):
    box = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, box, False, False)
    values = box.Get()
    if not all(abs(v) <= 100000 for v in values):
        raise ValueError('STEP coordinates outside supported range')
    return values


def _rectangle(planes, stock):
    """Require two nested sets of four vertical walls, each with one Z interval."""
    if stock['base'][2] != 0:
        raise ValueError('Expected one rectangular feature on a Z=0 plate')
    outer, inner = set(), set()
    center, size = [], []
    for axis in (0, 1):
        sides = [_bounds(face) for face in planes[axis]]
        sides.sort(key=lambda bounds: bounds[axis])
        low, a, b, high = (bounds[axis] for bounds in sides)
        if not low < a < b < high:
            raise ValueError('Expected strictly nested rectangular walls')
        center.append((a+b)/2)
        size.append(b-a)
        for i, bounds in enumerate(sides):
            (outer if i in (0, 3) else inner).add((bounds[2], bounds[5]))
    if len(outer) != 1 or len(inner) != 1:
        raise ValueError('Inconsistent rectangular wall heights')
    (bottom, top), = outer
    (start, stop), = inner
    if bottom != 0:
        raise ValueError('Unsupported rectangular stock placement')
    if start == top and stop > top:
        action = 'union'
    elif start == 0 and stop <= top:
        action = 'cut'
        if stop < top and center != stock['base'][:2]:
            raise ValueError('Only centered bottom-entry rectangular recesses are supported')
    else:
        raise ValueError('Unsupported rectangular feature interval')
    if sorted(_bounds(f)[2] for f in planes[2]) != sorted({bottom, top, stop}):
        raise ValueError('Unexpected horizontal faces')
    stock['dims'][2] = top
    tool = dict(op='box', axis=[0, 0, 1], base=[*center, start], dims=[*size, stop-start])
    return [stock, tool, dict(op=action, inputs=[0, 1])]


def _write_shaft(features):
    from catre.product import Identity
    from independent_shaft import build

    return build(features, Identity(int(time.time()), secrets.randbelow(0xf000) + 0x1000))


def _shaft(data, walls, planes):
    from independent_shaft import prepare

    if planes[0] or planes[1] or len(planes[2]) != len(walls)+1:
        raise ValueError('Expected one planar shoulder between consecutive Pads')
    # Sort by actual world height, never by diameter or STEP axis direction.
    features = []
    for sense, x, y, r, lo, hi in sorted(walls, key=lambda wall: wall[4]):
        if sense != TopAbs_FORWARD or not .01 <= hi-lo <= 100000 or not .01 <= r <= 100000:
            raise ValueError('Expected exterior circular Pad walls')
        features.append(Feature('Pad', 'cylinder', (r,), hi-lo, x, y, lo))
    prepare(features)
    verify_material(data, features)
    return partial(_write_shaft, features)


def _counterbore(data, stock, walls):
    from catre import display, display_mesh
    from catre.construct import Block
    from catre.counterbore import Counterbore

    # K15 stores one flat-bottom Hole from the XY datum. The pilot extends
    # through the head, although only its exposed wall occurs in the STEP.
    (_, x, y, big, bottom, shoulder), (_, u, v, small, start, end) = sorted(walls, key=lambda w: w[4])
    if (any(stock['base']) or bottom != 0 or shoulder != start or (x, y) != (u, v)
            or not big > small or not 0 < shoulder < end):
        raise ValueError('Unsupported counterbore placement or intervals')
    block = Block(*stock['dims'])
    Counterbore(x, y, 2*small, end, 2*big, shoulder)
    if end+.1 > block.height or abs(x)+big+.1 > block.width/2 or abs(y)+big+.1 > block.depth/2:
        raise ValueError('Insufficient counterbore stock')
    # The K15 display indexes eight plate corners and two rims per diameter
    # using one byte per point, with at least 24 segments per half-rim.
    if 8 + 4*sum(max(24, display_mesh.steps_for_sag(r, display.SAG)) for r in (big, small)) >= 255:
        raise ValueError('Counterbore display capacity exceeded')
    nodes = [stock]
    for radius, depth in ((small, end), (big, shoulder)):
        n = len(nodes)
        nodes.extend([dict(op='cylinder', axis=[0, 0, 1], base=[x, y, 0], dims=[radius, depth]),
                      dict(op='cut', inputs=[n-1, n])])
    features = resolve(dict(version=1, nodes=nodes))
    check_capacity(features)
    verify_material(data, features)
    return partial(generate, features, native_holes=True)


def _single_wire(cap):
    loops = TopExp_Explorer(cap, TopAbs_WIRE)
    if not loops.More():
        raise ValueError('Missing outline')
    wire = TopoDS.Wire_s(loops.Current())
    loops.Next()
    return None if loops.More() else wire


def _outline(data, planes, height):
    from OCP.BRep import BRep_Tool
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
    from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
    from OCP.BRepTools import BRepTools_WireExplorer
    from OCP.gp import gp_Pnt, gp_Vec
    from independent_outline import _validate, emit

    bottom, top = sorted(planes[2], key=lambda face: _bounds(face)[2])
    base = _single_wire(bottom)
    if base is None or _single_wire(top) is None:
        return None  # Interior loops belong to the rectangular window path.
    for side in planes[0]+planes[1]:
        _, _, lo, _, _, hi = _bounds(side)
        if (lo, hi) != (0, height):
            raise ValueError('Incomplete profile wall')
    ring = []
    edges = BRepTools_WireExplorer(base, bottom)
    while edges.More():
        p = BRep_Tool.Pnt_s(edges.CurrentVertex())
        ring.append((p.X(), p.Y()))
        edges.Next()
    if len(ring) != len(planes[0])+len(planes[1]) or len(ring) < 6:
        raise ValueError('Incomplete extrusion outline')
    # Keep open edge slots outside this route. Each horizontal or vertical
    # section must be connected. Edge direction changes twice on each axis.
    for axis in (0, 1):
        coords = [p[axis] for p in ring]
        directions = [a < b for a, b in zip(coords, coords[1:]+coords[:1]) if a != b]
        if sum(a != b for a, b in zip(directions, directions[1:]+directions[:1])) != 2:
            raise ValueError('Expected an orthogonally convex profile')
    x0, y0 = ring[0]
    if math.fsum((x-x0)*(v-y0)-(y-y0)*(u-x0) for (x,y),(u,v) in zip(ring,ring[1:]+ring[:1])) < 0:
        ring.reverse()
    volume = _validate(ring, height)
    polygon = BRepBuilderAPI_MakePolygon()
    for x, y in ring:
        polygon.Add(gp_Pnt(x, y, 0))
    polygon.Close()
    face = BRepBuilderAPI_MakeFace(polygon.Wire(), True).Face()
    target = BRepPrimAPI_MakePrism(face, gp_Vec(0, 0, height)).Shape()
    verify_target(data, target, volume)
    return partial(emit, ring, height)


def _transfer(data, *, investigate=False, intersections=False):
    entities, count = _screen(data, investigate=investigate, intersections=intersections)
    reader = STEPControl_Reader()
    if reader.ReadStream('solid.step', BytesIO(data)) != IFSelect_RetDone:
        raise ValueError('Cannot read STEP')
    model = reader.StepModel()
    reader.SetSystemLengthUnit(1.0)
    if (model.NbEntities() != entities or model.GlobalCheck().NbFails()
            or any(model.IsErrorEntity(i) for i in range(1, entities+1))
            or reader.NbRootsForTransfer() != 1 or reader.TransferRoots() != 1
            or reader.NbShapes() != 1 or not reader.WS().TransferReader().LastCheckList().IsEmpty(False)):
        raise ValueError('Incomplete STEP transfer')
    return _body(reader.OneShape()), count


def topology_inventory(data):
    """Read a full OCCT BREP without entering any CATPart generation path."""
    from independent_step_topology import prepare_solid
    try:
        solid, face_count = _transfer(data, investigate=True)
        _bounds(solid)
        _, report = prepare_solid(solid)
    except (Standard_ConstructionError, Standard_DomainError, Standard_NullObject) as exc:
        raise ValueError('Invalid STEP topology') from exc
    if report['faces'] != face_count:
        raise ValueError('STEP transfer changed the number of faces')
    return report


def refusal_reason(data):
    """Classify rejections using measured topology. Never authorize a write."""
    from independent_step_topology import TrimDeviation
    try:
        summary = topology_inventory(data)
    except TrimDeviation:
        return 'trim-deviation'
    except ValueError:
        # Hints only. None of these classifications authorize transfer.
        if isinstance(data, bytes) and len(data) <= 2_000_000:
            try:
                text = _masked_text(data).encode('latin1')
            except ValueError:
                return 'unclassified'
            if re.search(rb'=\s*NEXT_ASSEMBLY_USAGE_OCCURRENCE\s*\(', text):
                return 'assembly'
            if len(re.findall(rb'=\s*MANIFOLD_SOLID_BREP\s*\(', text)) > 1:
                return 'multiple-solids'
            if re.search(rb'=\s*BREP_WITH_VOIDS\s*\(', text):
                return 'sealed-void'
            if re.search(rb'=\s*ELLIPSE\s*\(', text):
                return 'elliptic-trim'
        return 'unclassified'
    faces = summary['surfaces']
    if any(kind in faces for kind in ('bspline', 'bezier', 'revolution', 'extrusion')):
        return 'swept-or-spline'
    if 'sphere' in faces or 'torus' in faces:
        return 'sphere-or-torus'
    if 'cone' in faces:
        return 'cone'
    if 'bspline' in summary['pcurves']:
        return 'curved-trims'
    return 'layout'


def _annular(data, solid, count):
    """Trace a coaxial meridian, closed around a bore or between two disk faces."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeEdge
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeRevol
    from OCP.GC import GC_MakeArcOfCircle
    from OCP.gp import gp_Ax2, gp_Pnt
    from independent_closed_solid import generate_closed
    from independent_step_topology import inspect_solid

    if not 3 <= count <= 20:
        raise ValueError('Unsupported band count')
    faces = TopExp_Explorer(solid, TopAbs_FACE)
    surfaces, axis = [], None
    while faces.More():
        face = TopoDS.Face_s(faces.Current())
        faces.Next()
        surface = BRepAdaptor_Surface(face)
        if surface.GetType() == GeomAbs_Plane:
            surfaces.append((face, surface.Plane(), GeomAbs_Plane))
            continue
        if surface.GetType() == GeomAbs_Cylinder and abs(surface.LastUParameter() - surface.FirstUParameter() - math.tau) > 1e-8:
            raise ValueError('Incomplete revolution')
        if surface.GetType() == GeomAbs_Cylinder:
            obj = surface.Cylinder()
            axis = axis or obj.Axis()
        elif surface.GetType() == GeomAbs_Sphere:
            obj = surface.Sphere()
        else:
            raise ValueError('Unsupported revolved surface')
        surfaces.append((face, obj, surface.GetType()))
    if axis is None or len(surfaces) != count or inspect_solid(solid)['faces'] != count:
        raise ValueError('Expected a common axis')
    base, normal = axis.Location().Coord(), axis.Direction().Coord()
    if max(map(abs, base)) > 100000:
        raise ValueError('Reference origin outside range')

    def z(point):
        delta = [x - y for x, y in zip(point.Coord(), base)]
        result = sum(t * d for t, d in zip(delta, normal))
        if math.dist(delta, [v * result for v in normal]) > 1e-7:
            raise ValueError('Not coaxial')
        return result

    # Group actual common edges before looking at the circular trim. A STEP
    # seam can split a ring in two or encode it as a closed spline.
    from OCP.BRep import BRep_Tool
    from OCP.GeomAbs import GeomAbs_BSplineCurve

    boundaries = []
    for fi, (face, obj, kind) in enumerate(surfaces):
        edges = TopExp_Explorer(face, TopAbs_EDGE)
        while edges.More():
            edge = TopoDS.Edge_s(edges.Current())
            edges.Next()
            if BRep_Tool.IsClosed_s(edge, face) or BRep_Tool.Degenerated_s(edge):
                continue
            for other, owners in boundaries:
                if other.IsSame(edge):
                    owners.append(fi)
                    break
            else:
                boundaries.append((edge, [fi]))

    # A spherical patch may cross the source chart's pole or seam, splitting
    # into several faces. Merge only adjacent patches on the same sphere.
    groups = list(range(count))
    for edge, pair in boundaries:
        if len(pair) != 2 or pair[0] == pair[1]:
            raise ValueError('Unpaired trim')
        left, right = (surfaces[i] for i in pair)
        if (left[2] == right[2] == GeomAbs_Sphere and left[0].Orientation() == right[0].Orientation()
                and left[1].Radius() == right[1].Radius() and left[1].Location().Coord() == right[1].Location().Coord()):
            a, b = sorted(groups[i] for i in pair)
            groups = [a if k == b else k for k in groups]
    arcs = defaultdict(float)
    neighbors = defaultdict(list)
    rims, bands = [], {}
    for edge, pair in boundaries:
        pair = sorted(groups[i] for i in pair)
        if pair[0] == pair[1]:
            continue
        curve = BRepAdaptor_Curve(edge)
        lo, hi = curve.FirstParameter(), curve.LastParameter()
        if curve.GetType() == GeomAbs_Circle:
            circle = curve.Circle()
            if not circle.Axis().IsParallel(axis, 1e-10):
                raise ValueError('Oblique rim')
            height, radial, span = z(circle.Location()), circle.Radius(), hi - lo
        elif curve.GetType() == GeomAbs_BSplineCurve and curve.IsClosed():
            # The two analytic carriers define this circle exactly. No spline
            # fitting or substitution based on a bounding box is allowed.
            supports = {surfaces[i][2]: surfaces[i][1] for i in pair}
            if set(supports) != {GeomAbs_Cylinder, GeomAbs_Sphere}:
                raise ValueError('Unresolved intersection')
            radial = supports[GeomAbs_Cylinder].Radius()
            ball = supports[GeomAbs_Sphere]
            c = z(ball.Location())
            if ball.Radius() < radial:
                raise ValueError('Disjoint surfaces')
            delta = math.sqrt(ball.Radius() ** 2 - radial**2)

            def coordinates(t):
                p = curve.Value(t)
                h = sum((x - y) * d for x, y, d in zip(p.Coord(), base, normal))
                return h, math.dist(p.Coord(), [x + h * d for x, d in zip(base, normal)])

            height = c + math.copysign(delta, coordinates(lo)[0] - c)
            span = math.tau
            if any(math.dist(coordinates(lo + (hi - lo) * i / 64), (height, radial)) > 1e-6 for i in range(65)):
                raise ValueError('Inexact circular trim')
        else:
            raise ValueError('Expected circular seam')
        if radial < 0.01:
            raise ValueError('Tiny rim')
        owners = tuple(pair)
        for i, (h, r, neighbors_of_ring) in enumerate(rims):
            if neighbors_of_ring == owners and math.dist((h, r), (height, radial)) <= 1e-7:
                break
        else:
            i = len(rims)
            rims.append((height, radial, owners))
            for owner in pair:
                neighbors[owner].append(i)
        arcs[i] += span
    if any(abs(v - math.tau) > 1e-8 for v in arcs.values()):
        raise ValueError('Incomplete rim')

    # A section can close away from the axis or end on it twice. Determine
    # the path from the actual rings before constructing either endpoint.
    ends_on_axis = {}
    for i, (face, obj, kind) in enumerate(surfaces):
        if groups[i] != i:
            continue
        ends = neighbors[i]
        if face.Orientation() not in (TopAbs_REVERSED, TopAbs_FORWARD):
            raise ValueError('Unsupported face orientation')
        if len(ends) == 1 and kind in (GeomAbs_Plane, GeomAbs_Sphere):
            rim, = ends
            if rim in ends_on_axis:
                raise ValueError('Disconnected axial endpoints')
            ends_on_axis[rim] = face, obj, kind
            continue
        if len(ends) != 2:
            raise ValueError('Expected two adjacent rings')
        if kind == GeomAbs_Plane:
            # The plane's local origin need not lie on the axis. The shared
            # circular edges determine the two radii and the axial position.
            if not obj.Axis().IsParallel(axis, 1e-10):
                raise ValueError('Oblique shoulder')
            positive = obj.Axis().Direction().Dot(axis.Direction()) > 0
            first, last = sorted(ends, key=lambda e: rims[e][1],
                                 reverse=positive == (face.Orientation() == TopAbs_FORWARD))
            a, r1, _ = rims[first]
            b, r2, _ = rims[last]
            if abs(a - b) > 1e-7 or abs(r1 - r2) < 0.01 or max(r1, r2) > 100000 or first in bands:
                raise ValueError('Ambiguous or degenerate shoulder')
            bands[first] = (last, 'plane', (r1, r2))
            continue
        radius = obj.Radius()
        center = z(obj.Location()) if kind == GeomAbs_Sphere else None
        if not 0.01 <= radius <= 100000 or (center is None and not axis.IsCoaxial(obj.Axis(), 1e-10, 1e-7)):
            raise ValueError('Unsupported band radius or axis')
        first, last = sorted(ends, key=lambda e: rims[e][0], reverse=face.Orientation() == TopAbs_REVERSED)
        for i in ends:
            height, radial, _ = rims[i]
            if center is not None:
                if abs(height - center) >= radius:
                    raise ValueError('Invalid zone latitude')
                expected = math.sqrt(radius**2 - (height - center) ** 2)
            else:
                expected = radius
            if abs(expected - radial) > 1e-7:
                raise ValueError('Inconsistent rim')
        if first in bands or abs(rims[first][0] - rims[last][0]) < 0.01:
            raise ValueError('Ambiguous or degenerate profile')
        bands[first] = (last, center, radius)
    if not bands or len(bands) != len(rims) - bool(ends_on_axis):
        raise ValueError('Unpaired ring')
    if ends_on_axis and len(ends_on_axis) != 2:
        raise ValueError('Unpaired axial endpoints')
    x = gp_Ax2(axis.Location(), axis.Direction()).XDirection().Coord()

    def point(z, r):
        return gp_Pnt(*(c + v * z + w * r for c, v, w in zip(base, normal, x)))

    def endpoint(index, first):
        face, obj, kind = ends_on_axis[index]
        height, radius, _ = rims[index]
        forward = face.Orientation() == TopAbs_FORWARD
        if kind == GeomAbs_Plane:
            positive = obj.Axis().Direction().Dot(axis.Direction()) > 0
            if not obj.Axis().IsParallel(axis, 1e-10) or (positive == forward) == first or radius > 100000:
                raise ValueError('Invalid end disk')
            return ('plane', (0., radius) if first else (radius, 0.), height, height)
        center, R = z(obj.Location()), obj.Radius()
        if not 0.01 <= R <= 100000 or abs(center) > 100000 or abs(math.hypot(height-center, radius)-R) > 1e-7:
            raise ValueError('Invalid spherical rim')
        pole = center - R if first == forward else center + R
        if abs(pole-height) < 0.01 or abs(height-center) >= R:
            raise ValueError('Degenerate spherical end')
        return (center, R, pole, height) if first else (center, R, height, pole)

    wire = BRepBuilderAPI_MakeWire()
    sequence = []
    def add(segment, r1, r2):
        center, r, a, b = segment
        p, q = point(a, r1), point(b, r2)
        if center == 'plane' or center is None:
            edge = BRepBuilderAPI_MakeEdge(p, q)
        else:
            def latitude(h, radial):
                if not radial:
                    return math.copysign(math.pi/2, h-center)
                return math.atan2(h-center, radial)
            angle = (latitude(a, r1) + latitude(b, r2)) / 2
            mid = point(center + r * math.sin(angle), r * math.cos(angle))
            edge = BRepBuilderAPI_MakeEdge(GC_MakeArcOfCircle(p, mid, q).Value())
        wire.Add(edge.Edge())
        sequence.append(segment)

    i = 0
    if ends_on_axis:
        starts = set(ends_on_axis).intersection(bands)
        if len(starts) != 1:
            raise ValueError('Ambiguous axial profile')
        i, = starts
        end, = set(ends_on_axis) - starts
        add(endpoint(i, True), 0., rims[i][1])
    while i in bands:
        j, center, r = bands.pop(i)
        a, r1, _ = rims[i]
        b, r2, _ = rims[j]
        add((center, r, a, b), r1, r2)
        i = j
    if ends_on_axis:
        if i != end:
            raise ValueError('Disconnected axial profile')
        add(endpoint(end, False), rims[end][1], 0.)
        z0, z1 = sequence[0][2], sequence[-1][3]
        if z1-z0 < 0.01:
            raise ValueError('Degenerate axial web')
        wire.Add(BRepBuilderAPI_MakeEdge(point(z1, 0), point(z0, 0)).Edge())
    if any(left[0] == right[0] == 'plane' for left, right in zip(sequence, sequence[1:])) or (
        not ends_on_axis and sequence[-1][0] == sequence[0][0] == 'plane'
    ):
        raise ValueError('Adjacent planar bands')
    if bands or (not ends_on_axis and i != 0) or not wire.IsDone():
        raise ValueError('Profile must form one closed cycle')
    section = BRepBuilderAPI_MakeFace(wire.Wire(), True).Face()
    target = BRepPrimAPI_MakeRevol(section, axis).Shape()
    verify_target(data, target, 1000.0)
    return partial(generate_closed, 'annular', base, tuple(sequence), normal)


def _analytic(data):
    """Choose an exact carrier family from *all* faces. Never discard a trim."""
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeSphere, BRepPrimAPI_MakeTorus
    from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt
    from independent_closed_solid import generate_closed
    from independent_step_topology import inspect_solid

    solid, count = _transfer(data, investigate=True)
    _bounds(solid)
    spheres, rings = set(), set()
    faces = TopExp_Explorer(solid, TopAbs_FACE)
    while faces.More():
        face = TopoDS.Face_s(faces.Current())
        faces.Next()
        surface = BRepAdaptor_Surface(face)
        # A hollow profile can list the inner wall before the outer one.
        # Orientation belongs to the complete shell, not its first face.
        if surface.GetType() in (GeomAbs_Plane, GeomAbs_Cylinder) or face.Orientation() != TopAbs_FORWARD:
            return _annular(data, solid, count)
        if surface.GetType() == GeomAbs_Sphere:
            obj = surface.Sphere()
            spheres.add((obj.Location().Coord(), obj.Radius()))
        elif surface.GetType() == GeomAbs_Torus:
            obj = surface.Torus()
            rings.add((obj.Location().Coord(), obj.MajorRadius(), obj.MinorRadius(), obj.Axis().Direction().Coord()))
        else:
            raise ValueError('Additional surface on analytic solid')
    if inspect_solid(solid)['faces'] != count:
        raise ValueError('STEP analytic face count mismatch')
    if len(rings) == 1 and not spheres:
        center, major, minor, axis = rings.pop()
        if minor < 0.01 or major - minor < 0.01:
            raise ValueError('Not a regular ring torus')
        target = BRepPrimAPI_MakeTorus(gp_Ax2(gp_Pnt(*center), gp_Dir(*axis)), major, minor).Shape()
        verify_target(data, target, 2 * math.pi**2 * major * minor**2)
        return partial(generate_closed, 'torus', center, (major, minor), axis)
    if rings or len(spheres) != 1:
        raise ValueError('Incompatible analytic carriers')
    origin, radius = spheres.pop()
    if radius < 0.01:
        raise ValueError('Spherical radius outside range')
    target = BRepPrimAPI_MakeSphere(gp_Pnt(*origin), radius).Shape()
    verify_target(data, target, 4 * math.pi * radius**3 / 3)
    return partial(generate_closed, 'sphere', origin, (radius,))


def _recognize(data):
    from independent_step_topology import inspect_solid

    try:
        solid, count = _transfer(data)
    except ValueError:
        if type(data) is not bytes or len(data) > 2_000_000:
            raise
        if re.search(rb'#\d+\s*=\s*(?:SPHERICAL|TOROIDAL)_SURFACE\s*\(', data, re.I):
            try:
                return _analytic(data)
            except ValueError:
                if b'TOROIDAL_SURFACE' in data or b'B_SPLINE_CURVE_WITH_KNOTS' not in data:
                    raise
        if b'B_SPLINE_CURVE_WITH_KNOTS' in data and data.count(b'CYLINDRICAL_SURFACE') >= 2:
            from independent_face_solid import generate_faces
            from independent_intersection_solid import prepare as prepare_intersections
            solid, count = _transfer(data, intersections=True)
            return partial(generate_faces, *prepare_intersections(data, solid, count, _bounds(solid)))
        raise
    # Do not rely on the reader's IsValid flag alone. Each paired edge must
    # agree with both trimmed faces before reconstructing the material.
    if inspect_solid(solid)['faces'] != count:
        raise ValueError('Transferred STEP face count mismatch')
    # A full ring may be written as several patches of the same torus.
    if b'TOROIDAL_SURFACE' in data:
        faces = TopExp_Explorer(solid, TopAbs_FACE)
        while faces.More():
            if BRepAdaptor_Surface(TopoDS.Face_s(faces.Current())).GetType() != GeomAbs_Torus:
                break
            faces.Next()
        else:
            return _analytic(data)
    try:
        return _feature_or_revolution(data, solid, count)
    except ValueError:
        # The feature catalogue and the single-axis writer cannot represent
        # every checked shell. Re-encode the *actual* faces, then reconstruct
        # the encoded CGM and compare it with the STEP before offering it.
        from independent_face_solid import generate_faces, prepare
        return partial(generate_faces, *prepare(data, solid, _bounds(solid)))


def _feature_or_revolution(data, solid, count):
    x, y, z, X, Y, Z = _bounds(solid)
    face_count = count
    walls = defaultdict(float)
    planes = defaultdict(list)
    faces = TopExp_Explorer(solid, TopAbs_FACE)
    while faces.More():
        face = TopoDS.Face_s(faces.Current())
        faces.Next()
        count -= 1
        surface = BRepAdaptor_Surface(face)
        if surface.GetType() == GeomAbs_Plane:
            normal = surface.Plane().Axis().Direction()
            if sorted(map(abs, normal.Coord())) != [0, 0, 1]:
                return _annular(data, solid, face_count)
            planes[tuple(map(abs, normal.Coord())).index(1)].append(face)
            continue
        if surface.GetType() != GeomAbs_Cylinder:
            raise ValueError('Unsupported surface')
        cylinder = surface.Cylinder()
        p = cylinder.Location()
        if cylinder.Axis().Direction().Coord()[:2] != (0, 0):
            return _annular(data, solid, face_count)
        _, _, lo, _, _, hi = _bounds(face)
        # A CATIA export can split a wall into two half cylinders.
        key = (face.Orientation(), p.X(), p.Y(), cylinder.Radius(), lo, hi)
        walls[key] += surface.LastUParameter() - surface.FirstUParameter()
    if count or any(abs(angle-math.tau) > 1e-8 for angle in walls.values()):
        raise ValueError('Missing face or partial cylinder')

    outside = sum(w[0] == TopAbs_FORWARD for w in walls)
    if outside and outside < len(walls) and len(walls) > 2:
        # Stepped concentric bores and hollow shafts can contain more than
        # one outside or inside diameter. Keep the pocket writer for disks.
        cuts_z = sorted((w[4], w[5]) for w in walls if w[0] == TopAbs_REVERSED)
        joined = any(abs(left[1] - right[0]) < 1e-7 for left, right in zip(cuts_z, cuts_z[1:]))
        if (outside > 1 or joined) and len({w[1:3] for w in walls}) == 1:
            return _annular(data, solid, face_count)
    if outside > 1:
        return _shaft(data, walls, planes)
    if not walls and z == 0 and .01 <= Z <= 100000 and len(planes[2]) == 2 and len(planes[0])+len(planes[1]) > 4:
        outline = _outline(data, planes, Z)
        if outline is not None:
            return outline

    plate = dict(op='box', axis=[0, 0, 1], base=[(x+X)/2, (y+Y)/2, z], dims=[X-x, Y-y, Z-z])
    if len(walls) == 2 and all(w[0] == TopAbs_REVERSED for w in walls):
        lower, upper = sorted(walls, key=lambda w: w[4])
        if lower[1:3] == upper[1:3] and lower[5] == upper[4]:
            return _counterbore(data, plate, walls)

    stock = None
    cuts = []
    for (sense, a, b, r, lo, hi) in walls:
        node = dict(op='cylinder', axis=[0, 0, 1], base=[a, b, lo], dims=[r, hi-lo])
        if sense == TopAbs_FORWARD and stock is None:
            stock = node
        elif sense == TopAbs_REVERSED and (abs(lo-z) < 1e-7 or abs(hi-Z) < 1e-7):
            cuts.append(node)
        else:
            raise ValueError('Unsupported stock or internal cylinder')
    if stock is None:
        stock = plate
    # Face and edge limits bound this pass. The plate/round writers check the
    # actual dictionary and mesh capacity below, before material verification.
    if any(not .01 <= d <= 100000 for n in [stock, *cuts] for d in n['dims']):
        raise ValueError('STEP layout outside supported range')
    nodes = [stock]
    for cut in sorted(cuts, key=lambda n: n['base']):
        index = len(nodes)
        nodes.extend([cut, dict(op='cut', inputs=[index-1, index])])
    if not walls and len(planes[2]) in (2, 3) and len(planes[0]) == len(planes[1]) == 4:
        nodes = _rectangle(planes, stock)
    features = resolve(dict(version=1, nodes=nodes))
    check_pocket_spacing(features[1:], circular_stock=stock['op'] == 'cylinder')
    check_capacity(features)
    verify_material(data, features)
    circular = len(features) > 1 and features[1].profile == 'cylinder'
    return partial(generate, features, positioned_pockets=circular)


def _prism_operation(op, node, classic, nodes, world):
    """Rebuild a captured, closed polygon before comparing the complete solid."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
    from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
    from OCP.BRepCheck import BRepCheck_Analyzer
    from OCP.gp import gp_Pnt, gp_Vec
    from independent_design import _number, _require, _vector

    p = node['params']
    inputs = [nodes[key] for key in node['inputs']]
    if op in ('circle', 'circle_edge', 'rectangle'):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeWire
        from OCP.gp import gp_Ax2, gp_Circ, gp_Dir

        _require(not inputs, 'Unexpected profile input')
        center = _vector(p['center'])
        normal = gp_Vec(*_vector(p['normal']))
        _require(normal.Magnitude() > 1e-12, 'Missing profile axis')
        normal.Normalize()
        if op != 'rectangle':
            _require(p.keys() == {'center','normal','radius'} and .01 <= _number(p['radius']) <= 1e5,
                     'Invalid circle')
            axis = gp_Ax2(gp_Pnt(*world(center, point=True)), gp_Dir(*world(normal.Coord())))
            ring = BRepBuilderAPI_MakeEdge(gp_Circ(axis, p['radius'])).Edge()
            return BRepBuilderAPI_MakeFace(BRepBuilderAPI_MakeWire(ring).Wire(), True).Face()
        _require(classic and p.keys() == {'center','normal','width','height'}
                 and all(.01 <= _number(p[key]) <= 1e5 for key in ('width','height')), 'Invalid rectangle')
        # Match CadFlow's local plane axes before applying the node frame.
        ref = gp_Vec(1,0,0) if abs(normal.Z()) > .9 else gp_Vec(0,0,1)
        x = normal.Crossed(ref).Normalized()
        y = normal.Crossed(x)
        corners = [gp_Pnt(*center).Translated(x.Multiplied(i*p['width']/2)).Translated(
            y.Multiplied(j*p['height']/2)) for i,j in ((-1,-1),(1,-1),(1,1),(-1,1))]
        p = dict(points=[list(point.Coord()) for point in corners], closed=True)
        op = 'polyline'
    if op == 'wire' and len(inputs) == 1 and inputs[0][1] == 'circle_edge':
        _require(p == {'edge_count': 1}, 'Invalid circle wire')
        return inputs[0][2]
    if op == 'line':
        _require(not inputs and p.keys() == {'start', 'end'}, 'Invalid outline line')
        return tuple(world(_vector(p[k]), point=True) for k in ('start', 'end'))
    if op in ('polyline', 'wire'):
        if op == 'polyline':
            _require(not inputs and p.keys() == {'points', 'closed'} and type(p['closed']) is bool
                     and type(p['points']) is list and 3 <= len(p['points']) <= 64, 'Invalid polyline')
            points = [world(_vector(v), point=True) for v in p['points']]
            if points[-1] == points[0]:
                points.pop()
            else:
                _require(p['closed'], 'Open polyline')
        else:
            _require(p == {'edge_count': len(inputs)} and all(t == 'line' for _,t,_ in inputs), 'Invalid polygon')
            edges = [e for _,_,e in inputs]
            _require(all(a[1] == b[0] for a,b in zip(edges,edges[1:]+edges[:1])), 'Open polygon')
            points = [a for a,_ in edges]
        _require(3 <= len(points) <= 63 and len(set(points)) == len(points)
                 and all(.01 <= math.dist(a,b) <= 2e5 for a,b in zip(points,points[1:]+points[:1])),
                 'Degenerate polygon')
        wire = BRepBuilderAPI_MakePolygon()
        for point in points:
            wire.Add(gp_Pnt(*point))
        wire.Close()
        _require(wire.IsDone(), 'Invalid outline')
        face = BRepBuilderAPI_MakeFace(wire.Wire(), True)
        _require(face.IsDone() and BRepCheck_Analyzer(face.Face()).IsValid(), 'Invalid planar outline')
        return face.Face()
    _require(len(inputs) == 1 and inputs[0][1] in ('polyline', 'wire', 'face', 'circle', 'rectangle'), 'Expected a closed profile')
    face = inputs[0][2]
    if op == 'face':
        _require(inputs[0][1] != 'face' and p.keys() == ({'normal'} if classic else set()), 'Invalid planar face')
        if classic:
            axis = gp_Vec(*world(_vector(p['normal'])))
            normal = gp_Vec(BRepAdaptor_Surface(face).Plane().Axis().Direction())
            _require(axis.Magnitude() > 1e-12 and axis.IsParallel(normal, 1e-9), 'Incorrect face normal')
        return face
    if classic:
        _require(p.keys() == {'direction', 'distance'} and .01 <= _number(p['distance']) <= 1e5,
                 'Invalid extrusion distance')
        delta = gp_Vec(*world(_vector(p['direction'])))
        _require(delta.Magnitude() > 1e-12, 'Missing extrusion direction')
        delta = delta.Normalized().Multiplied(p['distance'])
    else:
        _require(p.keys() == {'x','y','z'}, 'Invalid extrusion')
        delta = gp_Vec(*world([_number(p[k]) for k in ('x','y','z')]))
    _require(.01 <= delta.Magnitude() <= 1e5, 'Bad extrusion length')
    return _body(BRepPrimAPI_MakePrism(face, delta).Shape())


def _replay_fillet(node, classic, nodes, parameters):
    from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedMapOfShape
    from independent_design import _arguments, _number, _require, _vector
    from independent_fillet import _graph_edge

    p = node['params']
    _arguments(dict(node, params={'radius':p['radius']}), parameters)
    radius, selected = _number(p['radius']), p['selected_edges']
    _require(.01 <= radius <= 1e5 and type(selected) is list and 1 <= len(selected) <= 64,
             'Invalid fillet radius or selection')
    owner, *selectors = node['inputs']
    stock = _body(nodes[owner][2])
    edges = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(stock, TopAbs_EDGE, edges)
    _require(1 <= edges.Extent() <= 512, 'Oversized fillet operand')
    if classic:
        _require(p.keys() == {'radius','edge_count','selected_edges','selected_edge_node_ids'}
                 and type(p['selected_edge_node_ids']) is list and type(p['edge_count']) is int
                 and len(selected) == p['edge_count'] == len(selectors) == len(p['selected_edge_node_ids'])
                 and all(nodes[k][1] == 'selector' and nodes[k][0]['inputs'] == [owner] for k in selectors),
                 'Fillet selectors must belong to the evaluated stock')
    else:
        _require(not selectors and p.keys() == {'radius','edges','edge_indices','selected_edges'}
                 and (p['edges'] is None) != (p['edge_indices'] is None), 'Missing fillet indices')
        indices = p['edge_indices'] if p['edges'] is None else p['edges']
        _require(type(indices) is list and len(indices) == len(selected), 'Invalid edge count')

    def matches(edge, ends, meta):
        curve = BRepAdaptor_Curve(edge)
        endpoints = [curve.Value(t).Coord() for t in (curve.FirstParameter(), curve.LastParameter())]
        if not any(max(math.dist(a,b) for a,b in zip(pair,ends)) <= 1e-6
                   for pair in (endpoints, endpoints[::-1])):
            return False
        props = GProp_GProps()
        BRepGProp.LinearProperties_s(edge, props)
        return (abs(props.Mass()-_number(meta['length'])) <= 1e-6
                and math.dist(props.CentreOfMass().Coord(), _vector(meta['center'])) <= 1e-6)

    chosen = set()
    maker = BRepFilletAPI_MakeFillet(stock)
    for j, meta in enumerate(selected):
        if classic:
            single = dict(p, edge_count=1, selected_edges=[meta],
                          selected_edge_node_ids=[p['selected_edge_node_ids'][j]])
            ends, spec, _ = _graph_edge(nodes[selectors[j]][0]['params'], single)
            candidates = [i for i in range(edges.Extent())
                          if matches(TopoDS.Edge_s(edges.FindKey(i+1)), ends, spec)]
            _require(len(candidates) == 1, 'Missing or ambiguous selected edge')
            index, = candidates
        else:
            index = indices[j]
            _require(meta.keys() == {'index','length','center','endpoints'} and type(index) is int
                     and type(meta['index']) is int and index == meta['index'] and 0 <= index < edges.Extent()
                     and len(meta['endpoints']) == 2, 'Invalid edge index or selection')
            ends = tuple(map(_vector, meta['endpoints']))
            _require(matches(TopoDS.Edge_s(edges.FindKey(index+1)), ends, meta), 'Stale fillet selection')
        _require(index not in chosen, 'Repeated fillet selection')
        chosen.add(index)
        maker.Add(radius, TopoDS.Edge_s(edges.FindKey(index+1)))
    maker.Build()
    return _body(_boolean(maker))


def _verify_axis_design(data, design):
    """Replay a limited, captured primitive graph independently of the STEP recognizer.

    A placement or feature layout refusal must not permit an unrelated,
    otherwise supported STEP to replace a design.
    """
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
    from OCP.gp import gp_Ax1, gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec
    from independent_design import _arguments, _decode, _frame, _require, _vector, read_design_graph

    if len(design['nodes']) > 64 or sum(len(n['inputs']) for n in design['nodes']) > 64:
        raise ValueError('Axis replay exceeds capacity')

    def replay(node, op, classic, parameters, nodes, untraced):
        if op in ('selector', 'fillet'):
            origin, axes = _frame(node)
            _require(all(v.value == 0 for v in origin) and axes == [(0,1),(1,1),(2,1)],
                     'Expected world-space edge evidence')
            if op == 'selector':
                _arguments(dict(node, params={}), parameters)
                _require(len(node['inputs']) == 1, 'Expected one selector owner')
                return None
            return _replay_fillet(node, classic, nodes, parameters)
        _require(all(nodes[k][1] != 'selector' for k in node['inputs']), 'Unexpected selector operand')
        profile = op in ('polyline', 'line', 'wire', 'face', 'extrude', 'circle_edge', 'circle', 'rectangle')
        if not profile and op not in ('box', 'cylinder', 'cut', 'union', 'translate', 'rotate', 'mirror', 'scale'):
            raise ValueError('Unsupported axial operation')
        p, frame = node['params'], node['frame']
        # Reuse the feature decoder for arity, options and parameter bindings.
        # Orientation is read separately from the original checked record.
        _arguments(node, parameters, outline=profile)
        canonical = dict(node, frame=dict(origin=[0, 0, 0], x_axis=[1, 0, 0], y_axis=[0, 1, 0], z_axis=[0, 0, 1]))
        if op == 'rotate' or (op == 'cylinder' and classic):
            canonical['params'] = dict(p, axis=[0, 0, 1])
        if op == 'mirror':
            canonical['params'] = {**p, ('plane_normal' if classic else 'normal'):[0,0,1]}
        if not profile:
            _decode(canonical, op, classic, parameters, nodes, untraced)
        origin = _vector(frame['origin'])
        axes = [_vector(frame[k]) for k in ('x_axis', 'y_axis', 'z_axis')]
        x, y, z = axes
        cross = tuple(x[i-2]*y[i-1] - x[i-1]*y[i-2] for i in range(3))
        if (any(abs(math.hypot(*a)-1) > 1e-10 for a in axes)
                or abs(sum(a*b for a,b in zip(x,y))) > 1e-10 or math.dist(cross,z) > 1e-10):
            raise ValueError('Invalid local frame')

        def world(vector, *, point=False):
            return tuple((origin[i] if point else 0.) + sum(x * a[i] for x, a in zip(vector, axes))
                         for i in range(3))

        if profile:
            return _prism_operation(op, node, classic, nodes, world)
        if op == 'box':
            names = ('width', 'height', 'depth') if classic else ('width', 'depth', 'height')
            dims = tuple(p[key] for key in names)
            if not all(.01 <= d <= 100000 for d in dims):
                raise ValueError('Box outside replay limits')
            # GraphSession measures from the bottom centre, Model from a corner.
            corner = origin
            if classic:
                a, b, c = p['bottom_face_center']
                corner = world((a-dims[0]/2, b-dims[1]/2, c), point=True)
            placement = gp_Ax2(gp_Pnt(*corner), gp_Dir(*z), gp_Dir(*x))
            return BRepPrimAPI_MakeBox(placement, *dims).Shape()
        if op == 'cylinder':
            base = world(p['bottom_face_center'], point=True) if classic else origin
            direction = world(p['axis']) if classic else axes[2]
            if not all(.01 <= p[key] <= 100000 for key in ('radius', 'height')):
                raise ValueError('Cylinder outside replay limits')
            placement = gp_Ax2(gp_Pnt(*base), gp_Dir(*direction))
            return BRepPrimAPI_MakeCylinder(placement, p['radius'], p['height']).Shape()
        stock, *tools = [nodes[key][2] for key in node['inputs']]
        if op in ('cut', 'union'):
            operation = BRepAlgoAPI_Cut if op == 'cut' else BRepAlgoAPI_Fuse
            for tool in tools:
                stock = _body(_boolean(operation(stock, tool)))
            return stock
        pose = gp_Trsf()
        if op == 'translate':
            delta = p['vector'] if classic else [p[key] for key in ('x', 'y', 'z')]
            pose.SetTranslation(gp_Vec(*world(delta)))
        elif op == 'scale':
            pose.SetScale(gp_Pnt(*world(p['center'], point=True)), p['factor'])
        elif op == 'mirror':
            center = world(p['plane_origin' if classic else 'origin'], point=True)
            normal = world(_vector(p['plane_normal' if classic else 'normal']))
            pose.SetMirror(gp_Ax2(gp_Pnt(*center), gp_Dir(*normal)))
        else:
            axis = gp_Ax1(gp_Pnt(*world(p['origin'], point=True)), gp_Dir(*world(p['axis'])))
            pose.SetRotation(axis, math.radians(p['angle' if classic else 'degrees']))
        return BRepBuilderAPI_Transform(stock, pose, True).Shape()

    try:
        nodes, _, _ = read_design_graph(design, decode=replay, extra_ops={
            'Model': {'fillet':'fillet'},
            'GraphSession': {'make_select_redge':'selector', 'make_fillet_rsolid':'fillet'},
        })
    except (KeyError, TypeError, IndexError, AttributeError, OverflowError, RuntimeError) as exc:
        raise ValueError('Invalid primitive replay') from exc
    verify_target(data, nodes[design['root']][2], 1.)


def geometry_result(data: bytes, *, write: bool, axis_design=None):
    """Use the pinned writer on the caller's import path. No feature history is inferred."""
    try:
        emit = _recognize(data)
        if axis_design is not None:
            _verify_axis_design(data, axis_design)
    except (Standard_ConstructionError, Standard_DomainError, Standard_NullObject) as exc:
        raise ValueError('Invalid STEP geometry') from exc
    if not write:
        return b'', None
    raw, details = emit()
    from independent_closed_solid import generate_closed
    from independent_face_solid import generate_faces
    return bytes(raw), details if getattr(emit, 'func', None) in (generate_closed, generate_faces) else None


def geometry_only(data: bytes, *, write: bool) -> bytes:
    return geometry_result(data, write=write)[0]
