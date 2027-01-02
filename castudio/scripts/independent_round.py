"""Analytic CGM and face history for disjoint axial cuts in circular stock."""
from dataclasses import dataclass, replace
from math import asin, cos, hypot, isfinite, pi, sqrt, tau
from struct import pack, unpack

from catre import body_modes, cgm_pad, construct, display, foundation, pocket, spec_stream
from catre.cgm_check import counted, decode_targets, face_cycles, objects, payload
from catre.check_document import read_regions
from catre.circle_check import circle as arc, cylinder
from catre.construct import Cylinder
from catre.display_mesh import steps_for_sag
from catre.position import verify_position
from catre.radius import verify_radius
from catre.results import scope_stream
from catre.scope import need, read_graph
from tools.mixed55 import Experiment

import independent_placement as placement
from b33_datums_reader import Features
from independent_model import Feature, _solid_web, check_pocket_spacing, check_round_rim
from independent_relations_design import _sketch
from independent_revision import MAX_OFFSET_MM, MIN_OFFSET_MM


@dataclass(frozen=True)
class Cut:
    feature: Feature
    center: tuple
    end: float
    openings: tuple


def cylinder_dictionary(tool_count):
    """Keep aliases and the short word references in specification order."""
    aliases = [(f'Circle_{i}', f'Cut_{i}') for i in range(1, tool_count+1)]
    words = list(dict.fromkeys([*foundation.PREFIX, *construct.vocabulary(False), *construct.vocabulary(True),
                                'Sketch_Circle', 'Pad_Cylinder', 'Pocket', 'Depth', 'Center', 'Offset', 'Radius',
                                'CstAttr_Dimension', 'CstAttr_DimensionAxis', *[v for pair in aliases for v in pair]]))
    need(0x34 + len(words) - 1 <= 0xfd, 'Pocket feature dictionary exceeds short references')
    return aliases, words


def rim_steps(radius, sag):
    """Extend the pinned even half-rim rule to the R21 point budget."""
    allowance = sag-1e-5
    need(isfinite(radius) and radius > 0 and isfinite(allowance) and allowance > 0, 'Invalid cylinder display sag')
    if radius*(1-cos(tau/240)) <= allowance:
        return steps_for_sag(radius, sag)
    # Solve r*(1-cos(pi/(2*n))) <= allowance using the half-angle
    # identity, then apply the original comparison at the even boundary.
    n = 2*int(pi/(8*asin(sqrt(allowance/(2*radius)))))
    while radius*(1-cos(tau/(4*n))) > allowance:
        n += 2
    need(4*n < 65535, 'Circle display exceeds the R21 rank limit')
    return n


def display_steps(radii, sag):
    """Half-rim counts for the stock followed by every tool, including repeats."""
    steps = {r: rim_steps(r, sag) for r in dict.fromkeys(radii)}
    if len(radii) == 2 and steps[radii[0]] <= 24 and sag == display.SAG:
        return dict.fromkeys(radii, 24)
    # Two half-arcs per rim, two rims per cylinder. At 256 points the
    # highest rank still fits in a byte. Refine the unique outer wall to
    # disambiguate the index width while preserving all four extrema.
    points = 4*sum(steps[r] for r in radii)
    if points == 256:
        steps[radii[0]] += 2
    need(points < 65535, 'Circle display exceeds the R21 rank limit')
    return steps


def prepare(stock, tools, pocket_origin):
    """Resolve the exterior rims and sketch offsets in world millimetres."""
    need(stock.kind == 'Pad' and stock.profile == 'cylinder' and tools, 'Expected circular stock and Pockets')
    cylinder_dictionary(len(tools))
    r, = stock.size
    base = Cylinder(r, stock.height)
    top = stock.start + stock.height
    need(all(isfinite(v) for v in (stock.x, stock.y, stock.start, top)) and top > stock.start,
         'Invalid circular stock placement')
    d = max(1., r)
    datum = (stock.x-d, stock.y-d) if pocket_origin is None else tuple(pocket_origin)
    need(len(datum) == 2 and all(isfinite(v) for v in datum), 'Expected a finite XY sketch origin')
    # When the same parameter moves the stock and its cutters, their
    # dimensions must be able to travel relative to the same fixed axes.
    origin = datum
    need(all(MIN_OFFSET_MM < abs(v) <= MAX_OFFSET_MM for v in (stock.x-origin[0], stock.y-origin[1])),
         'Choose a sketch origin with stock offsets in (0.01, 100000] mm')
    cuts = []
    for f in tools:
        need(f.kind == 'Pocket' and f.profile == 'cylinder', 'Expected a circular Pocket')
        tool = Cylinder(*f.size, f.height)
        check_round_rim(stock, f.x, f.y, tool.radius)
        center = (f.x-datum[0], f.y-datum[1])
        need(all(MIN_OFFSET_MM < abs(v) <= MAX_OFFSET_MM for v in center),
             'Choose a sketch origin with offsets in (0.01, 100000] mm')
        if f.start == stock.start:
            through = f.height == stock.height
            need(through or _solid_web(f.start+f.height, top, f.start, f.height), 'Invalid lower Pocket depth')
            openings = ('b', 't') if through else ('b',)
            end = f.start+f.height
        else:
            need(_solid_web(stock.start, f.start) and f.height == top-f.start, 'Invalid upper Pocket interval')
            openings = ('t',)
            end = top
        need(end > f.start, 'Collapsed Pocket interval')
        cuts.append(Cut(f, center, end, openings))
    check_pocket_spacing(tools, circular_stock=True)
    display_steps([r, *(f.size[0] for f in tools)], chord_limit(stock, tools))
    return base, origin, datum, cuts


def journal(stock, origin, datum, cuts):
    """Share a tool plane only at a stock opening. Preserve each prior shell."""
    j = placement.cylinder_journal(stock, origin, (stock.x-origin[0], stock.y-origin[1]))
    base = j.items[-1]
    j.items[-1] = replace(base, name='base_result')
    j.ids['base_result'] = j.ids.pop('solid')
    caps = {'b': 'bface', 't': 'tface'}
    planes = {'b': 'floor', 't': 'top'}
    apertures = {'b': [], 't': []}
    surfaces = {'face0': False, 'face1': False}
    for i, cut in enumerate(cuts, 1):
        prefix = f'cut{i}_'
        local = placement.cylinder_journal(cut.feature, datum, cut.center, tool=True)
        shared = {planes[side] for side in cut.openings}
        last = 0
        for row in local.items:
            if row.name in shared:
                continue
            refs = [name if name in shared else prefix+name for name in row.refs]
            j.add(prefix+row.name, row.kind, refs, row.data, counted=row.counted, flags=row.flags, step=row.tag-last)
            last = row.tag
        for side in cut.openings:
            rim = prefix+side
            plane = planes[side]
            # Both half-arcs run opposite to the cap perimeter.
            j.add(rim+'inner', 98, [rim+'cap', rim+'e0', rim+'cap', rim+'e1', plane],
                  pack('<BBBH', 0x82, 0x50, 2 | (2 << 3), 0), counted=True)
            apertures[side].append(rim+'inner')
            caps[side] = rim+'trim'
            j.add(caps[side], 95, [plane, side+'loop', *apertures[side]], b'\1\0', counted=True)
        surfaces[prefix+'face0'] = surfaces[prefix+'face1'] = True
        if len(cut.openings) == 1:
            lower = cut.openings == ('b',)
            surfaces[prefix+('tface' if lower else 'bface')] = lower
        oriented = {**surfaces, caps['t']: False, caps['b']: True}
        mask = 1 | sum(16 << index for index, reverse in enumerate(oriented.values()) if reverse)
        control = mask.to_bytes((len(oriented)+11)//8, 'little') + b'\xff\xff'
        j.add(prefix+'shell_out', 97, oriented, control, counted=True)
        j.add(prefix+'region_out', 96, [prefix+'shell_out'], counted=True)
        j.add(prefix+'domain_out', 101, [prefix+'region_out'], pack('<IH', 1, 3), counted=True)
        cgm_pad.body(j, 'solid' if i == len(cuts) else prefix+'result', prefix+'domain_out', bbox=base.data[5:29])
    return j


def graph(cgm, spec, identity, *, ids, cuts):
    """Extend the generated circular Pad history, replacing only the opened cap cells."""
    initial = scope_stream(cgm, spec, identity)
    scopes, cells, tail = read_graph(initial)
    split = min(c.offset for c in cells.values())
    steps = bytearray(initial[11:split-4])
    links = bytearray(initial[split:tail])
    base = next(reversed(scopes.values()))
    steps[base.offset-11+10+15] = 0  # Intermediate Solid is hidden.
    previous, faces = base.serial, list(base.nodes)
    caps = {'t': faces[0], 'b': faces[1]}
    next_id = previous+7  # Six reserved slots before the first tool support.
    ns, nc = len(scopes), len(cells)

    def add(feature, body, geometry, inputs=(), inherited=()):
        nonlocal next_id, ns, nc
        owner = next_id
        nodes = []
        for name, label, parent, used in geometry:
            next_id += 1
            nodes.append(next_id)
            parents = () if parent is None else (parent,)
            detail = b'' if label is None else pack('<IB', 1, ord('0')+label)
            cell = pack(f'<IH{len(parents)}I', owner, len(parents), *parents)
            cell += pack('<BH', bool(parents) and label is None, len(detail)) + detail
            cell += pack('<HBHHHIB', 0, used, 0, 1, 4, ids[name], 0)
            links.extend(pack('<HII', 3, next_id, len(cell)) + cell)
            nc += 1
        members = [*nodes, *inherited]
        data = pack('<BIIHIBI', 0, identity.epoch+1, 10000+ns*1000, 4, feature, body == 'solid', len(members))
        data += pack(f'<{len(members)}IHHHIH{len(inputs)}II', *members, 0, 1, 4, ids[body], len(inputs), *inputs, 0)
        steps.extend(pack('<HII', 2, owner, len(data)) + data)
        ns += 1
        next_id += 1
        return owner, members

    operations = [row.serial for row in spec_stream.parse(spec).rows if row.kind == 'Pocket']
    for i, (op, cut) in enumerate(zip(operations, cuts, strict=True), 1):
        p = f'cut{i}_'
        for offset, body, children in (
            (2, 'supportbody', ['supportface', *[f'supporte{k}' for k in range(4)]]),
            (3, 'origin_body', ['origin_vertex']),
            (4, 'ubody', ['uedge', 'uvertexa', 'uvertexb']),
            (5, 'vbody', ['vedge', 'vvertexa', 'vvertexb']),
        ):
            add(op-7+offset, p+body, [(p+name, j+1 if j else None, None, False) for j, name in enumerate(children)])
        sketch, edges = add(op-7, p+'sketch', [(p+'ske0', 1, None, False), (p+'ske1', 1, None, False)])
        tool, nodes = add(op, p+'pad', [
            (p+'bface', 1, None, 'b' not in cut.openings),
            (p+'face1', 0, edges[1], True), (p+'face0', 0, edges[0], True),
            (p+'tface', 2, None, 't' not in cut.openings)], (previous, sketch))
        changed = [(p+side+'trim', None, caps[side], False) for side in cut.openings]
        kept = nodes[1:3]
        if len(cut.openings) == 1:
            kept.append(nodes[-1] if 'b' in cut.openings else nodes[0])
        replaced = {caps[side] for side in cut.openings}
        kept.extend(n for n in faces if n not in replaced)
        previous, faces = add(op+1, 'solid' if i == len(cuts) else p+'result', changed, (tool, previous), kept)
        caps.update(zip(cut.openings, faces))
    return initial[:3] + pack('<II', previous, ns) + steps + pack('<I', nc) + links + initial[tail:]


def chord_limit(stock, tools):
    # The outer inscribed polygon must leave room for every aperture,
    # including holes close to a chord midpoint. rim_steps reserves
    # rounding headroom and the actual float32 chords are checked below.
    gap = min(stock.size[0]-f.size[0]-hypot(f.x-stock.x, f.y-stock.y) for f in tools)
    return min(display.SAG, gap)


def check_chords(mesh, sag):
    """Float32 rounding at a displaced axis can consume the nominal sag allowance."""
    _, _, edges, uses, _, _, walls = mesh
    for edge, line in edges.items():
        if len(line) == 2:
            continue
        (x, y, r), = (walls[face] for face in uses[edge] if face in walls)
        for a, b in zip(line, line[1:]):
            dx, dy = b[0]-a[0], b[1]-a[1]
            length = hypot(dx, dy)
            distance = abs((a[0]-x)*dy-(a[1]-y)*dx)
            need(length > 0 and distance > (r-sag)*length, 'Round display chord-error limit')


def _shell(book, body, bounds, expected, through):
    """Check face orientation, paired coedges and genus on every Boolean result."""
    for kind in (91, 101, 96):
        (body,), tail = counted(body, payload(book, body, kind))
        if kind == 91:
            need(tail[5:29] == bounds, 'Round result bounds')
    faces, flags = counted(body, payload(book, body, 97))
    need(len(faces) == len(expected) and set(faces) == expected.keys(), 'Round result face membership')
    bits = 1 | sum(16 << i for i, face in enumerate(faces) if expected[face])
    need(flags == bits.to_bytes((len(faces)+11)//8, 'little') + b'\xff\xff', 'Round result face orientation')
    vertices, edges = set(), {}
    loops = 0
    for face in faces:
        for _, loop in face_cycles(book, face):
            loops += 1
            for edge, a, b, _, _ in loop:
                vertices.update((a, b))
                edges.setdefault(edge, []).append((b, a) if expected[face] else (a, b))
    need(all(len(pair) == 2 and pair[0] == pair[1][::-1] for pair in edges.values()), 'Open round shell')
    euler = len(vertices)-len(edges)+2*len(faces)-loops
    need(euler == 2-2*through, 'Incorrect round shell genus')
    return dict(vertices=len(vertices), edges=len(edges), loops=loops, faces=len(faces), euler=euler)


def _wall_parameters(book):
    """Check the decoded seams and rim parameters against the cylinder itself."""
    curves, incidences = {}, {}
    for tag, (kind, data) in book.items():
        if kind == 24:
            (surface,), raw = decode_targets(tag, data, 1)
            if book[surface][0] != 40:
                continue
            _, _, _, r, low, high = cylinder(book, surface)
            mode, at, start, stop = unpack('<H3d', raw)
            if mode == 1:
                need((start, stop) == (low, high) and at in (0., pi*r, 2*pi*r), 'Wrong vertical seam')
                curves[tag] = (low, high)
            else:
                need(mode == 2 and at in (low, high) and start == 0 and stop == pi*r, 'Wrong cylinder rim')
                curves[tag] = (0., pi*r, 2*pi*r)
        elif kind == 6:
            (mapping, curve), raw = counted(tag, data)
            first, mode, second, other = unpack('<dIdI', raw)
            need(first == second and mode == other == 1, 'Inconsistent curve incidence')
            targets, _ = counted(mapping, payload(book, mapping, 36))
            need(curve in targets, 'Incidence on unrelated curve')
            incidences.setdefault(mapping, []).append(first)
    for mapping, values in incidences.items():
        targets, raw = counted(mapping, payload(book, mapping, 36))
        if targets[0] not in curves:
            continue
        expected = curves[targets[0]]
        need(tuple(sorted(values)) == expected, 'Wrong cylinder edge parameters')
        limits = unpack('<2d', raw[1:]) if len(targets) == 1 else unpack('<2d', raw[-24:-8])
        need(limits == (expected[0], expected[-1]), 'Wrong cylinder map limits')


def verify(raw, stock, origin, datum, cuts, explicit_start):
    """Match solved circles and the complete cap history to the input feature sequence."""
    regions = read_regions(raw)
    book = objects(regions[20].payload)
    scopes, cells, _ = read_graph(regions[23].payload)
    by_feature = {q.feature: q for q in scopes.values()}
    e = Experiment(raw)
    stream = spec_stream.parse(e.s)
    need([s.kind for s in e.chain] == ['Pad']+['Pocket']*len(cuts), 'Round history order')
    need([q.feature for q in scopes.values() if q.flag] == [9, 11, 13, e.chain[-1].result], 'Round result visibility')
    need(regions[30].payload == body_modes.modes(e.s), 'Round sketch roster')
    # The history graph and solid can be correct while the next CATIA
    # regeneration consumes a different sketch, direction or limit.
    spec = Features(e.s)
    dimension = b'\x81\x92\x81' + spec_stream.ref(stream.words, 'PrismLimitType') + b'\x81\x81\x49'
    for step, feature in zip(e.chain, [stock, *(cut.feature for cut in cuts)], strict=True):
        _sketch(spec, step, feature)
        for role in ('StartLimit', 'EndLimit'):
            limit = e.link(step.operation, role, 'Limit')
            kind = e.rows[e.fields(limit)['Type']]
            need(kind.kind == 'PrismLimitType' and e.s[kind.offset:kind.end].endswith(dimension),
                 'Expected a dimension extrusion limit')

    _wall_parameters(book)
    # Also check serialization against the intended construction records.
    # This comparison alone cannot establish geometric correctness.
    expected_geometry = journal(stock, origin, datum, cuts)
    for row in expected_geometry.items:
        if row.kind not in (6, 24, 36, 39, 40):
            continue
        data = payload(book, row.tag, row.kind)
        refs, coords = counted(row.tag, data) if row.counted else decode_targets(row.tag, data, len(row.refs))
        need(refs == [expected_geometry.ids[name] for name in row.refs] and coords == row.data,
             'Round edge or support geometry differs from construction')

    def tag(node):
        return int.from_bytes(cells[node].details[-5:-1], 'little')

    def profile(sketch):
        position = verify_position(e.s, stream, e.nodes, sketch)
        verify_radius(e.s, stream, e.nodes, sk=sketch, free_center=True, position=position)
        return pocket.read_profile(e.s, e.rows[sketch+6])

    pad = e.chain[0]
    placement.verify_cylinder(e, book, by_feature, cells, stock, origin, profile(pad.sketch), explicit_start)
    previous = by_feature[pad.result]
    caps = {'b': previous.nodes[1], 't': previous.nodes[0]}
    expected = {tag(n): n == caps['b'] for n in previous.nodes}
    r, = stock.size
    bounds = placement._solid_bounds(stock.x, stock.y, stock.start, r, r, stock.height)
    stages, through = [], 0
    for i, (step, cut) in enumerate(zip(e.chain[1:], cuts, strict=True), 1):
        f = cut.feature
        placement.verify_circle_sketch(e, book, by_feature, step.sketch, f, datum, profile(step.sketch))
        placement.check_limits(e, step.operation, f.start, cut.end, explicit_start=explicit_start)
        sketch, tool, result = (by_feature[k] for k in (step.sketch, step.operation, step.result))
        need(tool.inputs == (previous.serial, sketch.serial) and result.inputs == (tool.serial, previous.serial),
             'Incorrect round Pocket predecessor')
        prefix = f'cut{i}_'
        ids = expected_geometry.ids
        need(tool.body == ids[prefix+'pad'] and result.body == ids['solid' if i == len(cuts) else prefix+'result']
             and [tag(n) for n in tool.nodes] == [ids[prefix+name] for name in ('bface', 'face1', 'face0', 'tface')],
             'Incorrect round Pocket body or face links')
        retained = set(previous.nodes).difference(caps[side] for side in cut.openings)
        retained.update(tool.nodes[1:3])
        for node, edge in zip(tool.nodes[1:3], reversed(sketch.nodes), strict=True):
            need(cells[node].parents == (edge,) and node in result.nodes, 'Pocket wall ancestry')
            (surface, _), = face_cycles(book, tag(node))
            need(cylinder(book, surface) == (f.x, f.y, f.start+f.height/2, *f.size, -f.height/2, f.height/2),
                 'Incorrect Pocket wall')
            expected[tag(node)] = True
        for side, node, level in [('b', tool.nodes[0], f.start), ('t', tool.nodes[-1], cut.end)]:
            (plane, rim), = face_cycles(book, tag(node))
            need(payload(book, plane, 39) == pack('<3dB2d', 0, 0, level, 0xee, 1, 1)
                 and len(rim) == 2 and all(sense == 7 and arc(book, curve) == (plane, f.x, f.y, *f.size)
                                            for _, _, _, curve, sense in rim), 'Pocket cap geometry')
            if side not in cut.openings:
                need(node in result.nodes, 'Missing blind Pocket floor')
                retained.add(node)
                expected[tag(node)] = side == 't'
                continue
            old = caps[side]
            new, = (n for n in result.nodes if cells[n].parents == (old,))
            need(cells[new].owner == result.serial, 'Incorrect round cap owner')
            retained.add(new)
            paths = face_cycles(book, tag(new))
            need(paths[:-1] == face_cycles(book, tag(old)) and paths[-1] ==
                 (plane, [(edge, b, a, curve, 2) for edge, a, b, curve, _ in rim]), 'Incorrect opening trim')
            caps[side] = new
            expected[tag(new)] = expected.pop(tag(old))
        need(len(result.nodes) == len(expected) and set(result.nodes) == retained
             and {tag(n) for n in result.nodes} == expected.keys(),
             'Incorrect retained Pocket faces')
        through += len(cut.openings) == 2
        stages.append(_shell(book, result.body, bounds, expected, through))
        previous = result
    return stages
