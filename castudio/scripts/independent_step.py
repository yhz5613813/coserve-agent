"""Cross-check analytic faces and their trims in a single unplaced OCCT STEP solid.

This checks the geometry recorded by the build. It does not sew a BREP or
establish equivalence to a CATIA rebuild.
"""
from collections import Counter
import math
import re

from independent_model import counterbore


def walls(features):
    pair = counterbore(features)
    for feature in features:
        if feature.profile == 'cylinder':
            start = pair[1].height if pair and feature == pair[0] else feature.start
            yield (feature.x, feature.y, feature.size[0], start, feature.start + feature.height)


def _expected(features):
    stock = features[0]
    planes, corners = [], set()
    for i, f in enumerate(features):
        sign = 1 if f.kind == 'Pad' else -1
        start = f.start
        stop = start + f.height
        if not i:
            planes.append((2, stock.start, -1))
        if f.kind != 'Pad' and f.start > stock.start:
            planes.append((2, f.start, 1))
        elif f.kind == 'Pad' or f.height < stock.height:
            planes.append((2, stop, sign))
        if f.profile == 'box':
            for axis, length in enumerate(f.size):
                center = (f.x, f.y)[axis]
                planes.extend([(axis, center-length/2, -sign), (axis, center+length/2, sign)])
            corners.update((x, y, z) for x in (f.x-f.size[0]/2, f.x+f.size[0]/2)
                           for y in (f.y-f.size[1]/2, f.y+f.size[1]/2) for z in (start, stop))
    return planes, corners


def _match(actual, expected, name):
    unmatched = list(expected)
    for value in actual:
        for i, target in enumerate(unmatched):
            if math.dist(value, target) <= 1e-7:
                unmatched.pop(i)
                break
        else:
            raise ValueError(f'STEP {name} disagree with build at {value}')
    if unmatched:
        raise ValueError(f'STEP is missing {name} from the build')


def check_step(data, features):
    # Only the direct advanced BREP written by CAStudio. Assemblies and mapped
    # shapes require resolving additional coordinate systems.
    text = re.sub(r'\s+', '', data.decode('latin1'))
    if (not text.startswith('ISO-10303-21;') or not text.endswith('END-ISO-10303-21;')
            or text.count('LENGTH_UNIT()') != 1 or 'SI_UNIT(.MILLI.,.METRE.)' not in text
            or 'MAPPED_ITEM(' in text or 'REPRESENTATION_RELATIONSHIP' in text):
        raise ValueError('Expected one unplaced STEP solid in millimetres')
    entities = {}
    kinds = Counter()
    for key, name, body in re.findall(r'#(\d+)=(\w+)\(([^;]*)\);', text):
        if key in entities:
            raise ValueError('Duplicate STEP entity')
        entities[key] = name, body, re.findall(r'#(\d+)', body)
        kinds[name] += 1

    def get(key, *names):
        if key not in entities or entities[key][0] not in names:
            raise ValueError(f'Unsupported STEP reference #{key}, expected {names}')
        return entities[key]

    def vector(key, name):
        body = get(key, name)[1]
        xyz = tuple(map(float, body.split('(')[-1].rstrip(')').split(',')))
        if len(xyz) != 3 or not all(map(math.isfinite, xyz)):
            raise ValueError('Invalid STEP coordinate')
        return xyz

    def placement(key):
        point, axis, _ = get(key, 'AXIS2_PLACEMENT_3D')[2]
        return vector(point, 'CARTESIAN_POINT'), vector(axis, 'DIRECTION')

    if any(kinds[k] != 1 for k in ('ADVANCED_BREP_SHAPE_REPRESENTATION', 'MANIFOLD_SOLID_BREP', 'CLOSED_SHELL')):
        raise ValueError('Expected a single STEP representation, solid and shell')
    origin, solid, _ = next(refs for name, _, refs in entities.values() if name == 'ADVANCED_BREP_SHAPE_REPRESENTATION')
    if (placement(origin) != ((0, 0, 0), (0, 0, 1))
            or vector(entities[origin][2][2], 'DIRECTION') != (1, 0, 0)):
        raise ValueError('Unsupported STEP placement')
    shell, = get(solid, 'MANIFOLD_SOLID_BREP')[2]
    faces = get(shell, 'CLOSED_SHELL')[2]
    if len(set(faces)) != len(faces) or len(faces) != kinds['ADVANCED_FACE']:
        raise ValueError('STEP shell has missing or repeated faces')
    planes, cylinders, corners = [], [], set()
    edge_uses = Counter()
    for face in faces:
        _, body, refs = get(face, 'ADVANCED_FACE')
        bounds, surface = refs[:-1], refs[-1]
        kind, fields, keys = get(surface, 'PLANE', 'CYLINDRICAL_SURFACE')
        point, axis = placement(keys[0])
        direction = {'.T.': 1, '.F.': -1}.get(body.split(',')[-1])
        if not direction or not bounds or sorted(map(abs, axis)) != [0, 0, 1]:
            raise ValueError('Unsupported STEP face orientation or bounds')
        rims, vertices = [], set()
        for bound in bounds:
            loop, = get(bound, 'FACE_BOUND', 'FACE_OUTER_BOUND')[2]
            edges = get(loop, 'EDGE_LOOP')[2]
            if len(edges) not in (1, 4):
                raise ValueError('Expected a full circle or a four-edge face loop')
            for oriented in edges:
                edge, = get(oriented, 'ORIENTED_EDGE')[2]
                edge_uses[edge] += 1
                a, b, curve = get(edge, 'EDGE_CURVE')[2]
                curve_kind, _, links = get(curve, 'SURFACE_CURVE', 'SEAM_CURVE', 'LINE', 'CIRCLE')
                if curve_kind in ('SURFACE_CURVE', 'SEAM_CURVE'):
                    curve = links[0]
                geometry, params, links = get(curve, 'LINE', 'CIRCLE')
                if geometry == 'CIRCLE':
                    center, normal = placement(links[0])
                    if a != b or abs(normal[2]) != 1 or normal[:2] != (0, 0):
                        raise ValueError('Expected a full XY circle')
                    rims.append((*center, float(params.split(',')[-1])))
                elif kind == 'PLANE':
                    segment = []
                    for vertex in (a, b):
                        coord, = get(vertex, 'VERTEX_POINT')[2]
                        segment.append(vector(coord, 'CARTESIAN_POINT'))
                    if sum(abs(a-b) > 1e-7 for a, b in zip(*segment)) != 1:
                        raise ValueError('Expected an axis-aligned rectangular edge')
                    vertices.update(segment)
        if kind == 'PLANE':
            index = next(i for i, value in enumerate(axis) if value)
            if (any(index != 2 or abs(rim[2] - point[2]) > 1e-7 for rim in rims)
                    or any(abs(p[index] - point[index]) > 1e-7 for p in vertices)):
                raise ValueError('STEP boundary outside its plane')
            if len(vertices) + 4*len(rims) != 4*len(bounds):
                raise ValueError('Unexpected planar STEP boundary')
            corners.update(vertices)
            planes.append((index, point[index], axis[index] * direction))
        else:
            radius = float(fields.split(',')[-1])
            if (not axis[2] or len(rims) != 2 or
                    any(math.dist((x, y, r), (*point[:2], radius)) > 1e-7 for x, y, z, r in rims)):
                raise ValueError('Invalid STEP cylindrical wall or rim')
            cylinders.append((*point[:2], radius, *sorted(rim[2] for rim in rims), direction))
    if len(edge_uses) != kinds['EDGE_CURVE'] or set(edge_uses.values()) != {2}:
        raise ValueError('STEP edges must be shared twice')
    expected_planes, expected_corners = _expected(features)
    _match(planes, expected_planes, 'planes')
    _match(corners, expected_corners, 'corners')
    # A round blank and its bores have opposite material sides, even when
    # they share an axis. Bind the face sense to the specific trimmed wall.
    senses = (1 if f.kind == 'Pad' else -1 for f in features if f.profile == 'cylinder')
    _match(cylinders, ((*wall, sense) for wall, sense in zip(walls(features), senses, strict=True)), 'cylindrical trims')
