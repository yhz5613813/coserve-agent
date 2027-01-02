"""R21 rectangular features with independent world XY sketch frames.

The pinned constructors share local rectangular profiles with their solver
constraints. Keep those local dimensions, translate the support and side
planes, and translate trims on the *stock* planes in stock UV.
"""
from collections import Counter, defaultdict
from dataclasses import dataclass, replace
from functools import partial
from itertools import combinations
from math import cos, pi
from struct import pack, unpack_from

from catre import display, display_mesh, k1, pocket, sketch_plane, spec_stream
from catre.cgm_check import counted, face_cycles, lift, objects, payload
from catre.check_document import read_regions
from catre.construct import Block
from catre.document import project
from catre.lineage import confirmed
from catre.q2 import pack_result
from catre.scope import need, read_graph
from tools.mixed55 import Experiment

import b33_datums_part as part
import b33_datums_reader as reader
import independent_placement as placement
from independent_model import rectangle_layout
from independent_pockets import order_constraints, pack_display
from independent_relations_design import _sketch


# The pinned dispatch uses isinstance. Its Mixed/MountingPlate constructors
# test an opening at (0,0), which could overlap a genuinely disjoint circle.
# Use rectangle_layout for the placed web and operation checks. Keep the
# remaining pinned layout limits and primitive validators.
@dataclass(frozen=True)
class _Mixed(pocket.Mixed):
    def __post_init__(self):
        need(len(self.cuts) == 2 and {type(c) for c in self.cuts} == {pocket.Window, pocket.Plate}
             and all(c.base == self.base and c.through for c in self.cuts), 'Expected two through cuts')


@dataclass(frozen=True)
class _Mounting(pocket.MountingPlate):
    def __post_init__(self):
        window, *circles = self.cuts
        need(self.positioned and self.radial_chain and isinstance(window, pocket.Window) and not window.through
             and 1 <= len(circles) <= 6 and all(type(c) is pocket.Plate and c.base == self.base for c in circles),
             'Expected one recess and positioned circular pockets')
        for pair in combinations(circles, 2):
            pocket.Pair(pair)
        need(11+sum(2 if c.through else 3 for c in circles) <= 26, 'shell exceeds surveyed width')
        steps = [display_mesh.steps_for_sag(c.radius, display.SAG) if len(circles) > 2 else 24 for c in circles]
        need(16+4*sum(steps) < 255, 'too many rim samples for one display')
        need(all(c.radius*(1-cos(pi/(2*n))) <= display.SAG for c,n in zip(circles,steps)),
             'circle exceeds the display tolerance')


def prepare(features):
    backend, index = rectangle_layout(features)
    stock, rect = features[0], features[index]
    base = Block(*stock.size, stock.height)
    cutter = Block(*rect.size, rect.height)
    if backend == 'K7':
        model = pocket.Boss(base, cutter)
    elif backend == 'K5':
        model = pocket.Window(base, cutter)
    else:
        cuts = tuple(pocket.Window(base, cutter) if f is rect else
                     pocket.Plate(base, f.size[0], f.height, f.x-stock.x, f.y-stock.y) for f in features[1:])
        model = _Mounting(cuts, radial_chain=True, positioned=True) if backend == 'K12' else _Mixed(cuts)
    return backend, model, index


def _translate(journal, prefix, stock, rect):
    x, y = rect.x, rect.y
    for i, row in enumerate(journal.items):
        if not row.name.startswith(prefix):
            continue
        data = row.data
        if row.kind in (2, 14, 39):
            a, b = unpack_from('<2d', data)
            data = pack('<2d', a+x, b+y) + data[16:]
        elif row.name == prefix+'sketch':
            a, b, c, d = unpack_from('<4f', data, 5)
            data = data[:5] + pack('<4f', a+x, b+x, c+y, d+y) + data[21:]
        elif row.kind == 24 and row.refs in (('supportplane',), ('top',)):
            # On the common material plane, shift the line origin, keeping
            # its original parameter domain, incidences and wall mapping.
            mode, = unpack_from('<H', data)
            if mode == 0:
                u, v, du, dv, lo, hi = unpack_from('<6d', data, 2)
            else:
                need(mode in (1, 2), 'Unexpected rectangular trim')
                value, lo, hi = unpack_from('<3d', data, 2)
                u, v, du, dv = (value, 0, 0, 1) if mode == 1 else (0, value, 1, 0)
            data = pack('<H6d', 0, u+(x-stock.x), v+(y-stock.y), du, dv, lo, hi)
        else:
            continue
        journal.items[i] = replace(row, data=data)


def _move_axes(sections, features):
    spec, *_ = part.lift(sections[14].payload, sections[10].payload)
    need(spec.dump() == sections[14].payload, 'Unexpected specification layout')
    axes = [r for r in spec_stream.parse(sections[14].payload).rows if r.kind == 'SketchSupport']
    for i, (axis, f) in enumerate(zip(axes, features, strict=True)):
        origin = f if f.profile == 'box' else features[0]
        if not (origin.x or origin.y):
            continue
        z = f.start if i and f.kind == 'Pad' else 0
        lead, head, values, end = part.split_object(spec.objects[axis.serial-1])
        values = part.replace_once(values, placement.axis_record(0, 0, z),
                                   placement.axis_record(origin.x, origin.y, z), 'sketch frame')
        spec.objects[axis.serial-1] = part.join_object(lead, head, values, end)
    sections[14] = replace(sections[14], payload=spec.dump())


def _shell(book, body):
    for kind in (91, 101, 96):
        (body,), _ = counted(body, payload(book, body, kind))
    faces, flags = counted(body, payload(book, body, 97))
    mask = int.from_bytes(flags[:-2], 'little')
    need(len(set(faces)) == len(faces) and flags[-2:] == b'\xff\xff' and len(flags) == (len(faces)+11)//8+2
         and mask & 15 == 1 and not mask >> (len(faces)+4), 'Unexpected result shell')
    return {face: bool(mask & (16 << i)) for i, face in enumerate(faces)}


def verify(raw, features, index):
    """Read the final shell independently from the sketch and the intermediate tool."""
    regions = read_regions(raw)
    data, cgm, graph = (regions[i].payload for i in (16, 20, 23))
    chain = confirmed(data, graph)
    spec, e, book = reader.Features(data), Experiment(raw), objects(cgm)
    scopes, cells, _ = read_graph(graph)
    by = {s.feature:s for s in scopes.values()}
    stock = features[0]
    base = Block(*stock.size, stock.height)
    for i, (step, f) in enumerate(zip(chain, features, strict=True)):
        need(step.kind == f.kind, 'Unexpected rectangular history')
        _sketch(spec, step, f)
        placement.check_limits(e, step.operation, 0, f.height)
        if i:
            op, result = by[step.operation], by[step.result]
            need(op.inputs == (by[step.prior].serial, by[step.sketch].serial)
                 and result.inputs == (op.serial, by[step.prior].serial), 'Unexpected tool ancestry')
            height = stock.height + (f.height if step.kind == 'Pad' else 0)
            _, tail = counted(result.body, payload(book, result.body, 91))
            need(tail[5:29] == placement.bounds(base, (stock.x, stock.y, 0), height=height),
                 'Incorrect intermediate result bounds')
        if f.profile == 'box':
            block = Block(*f.size, f.height)
            origin = (f.x, f.y, f.start)
            sketch_plane.require_local(book, by[step.sketch+2].body, by[step.sketch].body)
            placement.verify_stock_sketch(e, book, by, block, origin, sketch=step.sketch)
            placement.verify_prism(book, by[step.operation if i else step.result].body, block, origin, bounded=not i)
        else:
            placement.verify_circle_sketch(e, book, by, step.sketch, f, (stock.x, stock.y),
                                           (*f.size, f.x-stock.x, f.y-stock.y))

    result = by[chain[-1].result]
    faces = _shell(book, result.body)
    need(result.flag and set(faces) == {int.from_bytes(cells[n].details[-5:-1], 'little') for n in result.nodes},
         'Final face roster differs from history')
    # The four wall faces must be inherited by the final shell. Each shared
    # rim must have exactly the same edges and 3D endpoints as the prism.
    rect = features[index]
    tool = by[chain[index].operation]
    tags = [int.from_bytes(cells[n].details[-5:-1], 'little') for n in tool.nodes]
    walls = tags[1:-1]
    cut = rect.kind == 'Pocket'
    need(len(walls) == 4 and all(faces.get(tag) == cut for tag in walls), 'Missing or inverted rectangle wall')
    retained = not cut or rect.height < stock.height
    need(tags[0] not in faces and (tags[-1] in faces) == retained, 'Unexpected rectangular end face')
    if retained:
        need(faces[tags[-1]] == cut, 'Inverted rectangular end face')
    # Opening boundaries must reuse the exact prism rim on the same carrier,
    # with reversed traversal. Do not compare rounded display coordinates.
    rims = []
    openings = tags[:1] if retained else (tags[0], tags[-1])
    for tag in openings:
        (plane, loop), = face_cycles(book, tag)
        rims.append((plane, [(edge,b,a,curve,2) for edge,a,b,curve,_ in reversed(loop)]))
    uses = Counter()
    for face in faces:
        for i, (surface, loop) in enumerate(face_cycles(book, face)):
            uses.update(edge for edge, *_ in loop)
            if i and len(loop) == 4:
                need((surface, loop) in rims, 'Unexpected rectangular opening')
                rims.remove((surface, loop))
    need(not rims and set(uses.values()) == {2}, 'Missing opening or open result shell')


def _planar(regions):
    """Build planar strips by corner order within each loop, including all-positive XY."""
    book = objects(regions[20].payload)
    solid = [s for s in read_graph(regions[23].payload)[0].values() if s.flag][-1]
    vertices, edges, uses, patches = {}, {}, defaultdict(list), {}
    for face, reverse in sorted(_shell(book, solid.body).items()):
        contours = []
        for surface, loop in face_cycles(book, face):
            path = []
            for edge, a, b, curve, sense in loop:
                line = list(map(display_mesh.f32, lift(book, surface, curve)))
                need(edges.setdefault(edge, line) == line, 'Inconsistent rectangular trim')
                u, v = line if sense == 7 else line[::-1]
                need(vertices.setdefault(a, u) == u and vertices.setdefault(b, v) == v, 'Inconsistent vertex')
                uses[edge].append(face)
                path.append(u)
            need(len(path) == 4, 'Unexpected rectangular loop')
            contours.append(path[::-1] if reverse else path)
        if len(contours) == 1:
            patches[face] = display_mesh.flat(contours)
        else:
            outer, inner = contours
            def corners(loop):
                left, bottom = (min(p[i] for p in loop) for i in (0, 1))
                return [(x == left, y == bottom) for x, y, _ in loop]
            ring = dict(zip(corners(inner), inner))
            need(len(ring) == 4, 'Collapsed rectangular trim')
            pairs = [(ring[key], p) for key, p in zip(corners(outer), outer)]
            patches[face] = [[p for pair in pairs+pairs[:1] for p in pair]]
        expected, directed = Counter(), Counter()
        for loop in contours:
            expected.update(zip(loop, loop[1:]+loop[:1]))
        for strip in patches[face]:
            for a, b, c in display_mesh.triangles(strip):
                directed.update(((a,b), (b,c), (c,a)))
        need(directed-Counter({(b,a):n for (a,b),n in directed.items()}) == expected, 'Invalid display boundary')
    need(all(len(pair) == 2 for pair in uses.values()) and len(set(vertices.values())) == len(vertices),
         'Open or collapsed planar shell')
    return solid, vertices, edges, uses, patches, {}, {}


def planar_mesh(raw, identity):
    plain = display.uncached(read_regions(raw))
    regions = read_regions(plain)
    mesh = _planar(regions)
    need(pack_display(plain, regions, identity, display.representations(mesh)) == raw, 'Stale rectangular display')
    return mesh


def emit(features, index, backend, model, journal, identity, make):
    stock, rect = features[0], features[index]
    product = 160
    if backend == 'K5':
        make = partial(make, shared=True, axis_constraints=True, dimensions=True, centered=True, centered_base=True)
        product = 103
    elif backend == 'K12':
        product = 110 + 27*(len(features)-2)
    sections = project(identity, backend+'.CATPart', model, make=make, check=spec_stream.parse,
                       product_id=identity.line_id+product)
    _move_axes(sections, features)
    prefix = 'cut2_' if index == 2 else 'cut_'
    if stock.x or stock.y:
        placement.translate(journal, model.base, (stock.x, stock.y, 0), separate_tool=prefix,
                            result_height=stock.height+rect.height if backend == 'K7' else None)
    _translate(journal, prefix, stock, rect)
    plain = pack_result(identity, sections, journal, graph_builder=partial(k1.graph, j=journal),
                        mode_builder=pocket.modes)
    if backend in ('K5', 'K7'):
        regions = read_regions(plain)
        raw = pack_display(plain, regions, identity, display.representations(_planar(regions)))
    elif backend == 'K12':
        raw = order_constraints(display.with_display(plain, variant='curved'))
    else:
        raw = display.with_display(plain)
    verify(raw, features, index)
    return raw, dict(backend=backend, rectangle_origin_mm=[rect.x, rect.y, rect.start],
                     stock_origin_mm=[stock.x, stock.y], local_sketch_plane=True, offline_only=True)
