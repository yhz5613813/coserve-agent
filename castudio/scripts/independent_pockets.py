"""Emit positioned circular sketches for a Pad or an ordered sequence of Pockets.

The pinned writer exposes per-profile and per-cut constructors. Its K12
document builder requires an initial rectangular recess. Here the first
Pocket has a circular profile, so the type order is that of K4.
"""
from collections import Counter
from dataclasses import dataclass, replace
from functools import partial
from itertools import combinations
from math import cos, isfinite, pi, sin

from catre import body_modes, cgm_pad, construct, display, foundation, k1, links, pocket, spec_stream
from catre.cgm_check import face_cycles, objects
from catre.check_document import read_regions
from catre.display_mesh import steps_for_sag
from catre.document import project
from catre.k4 import shell_check
from catre.lineage import confirmed, serial_fields
from catre.position import verify_position
from catre.q2 import pack_result
from catre.radius import verify_radius
from catre.results import scope_stream
from catre.scope import first_pad, need, read_graph
from catre.sections import end_of, section
from catre.sketch_dimension import verify_dimensions
from tools import solver77
from tools.mixed55 import Experiment
from independent_model import separate_depths
import independent_upper
import independent_placement as placement
import independent_round


@dataclass(frozen=True)
class CircularCut(pocket.Plate):
    start: float = 0


def _cylinder_spec(part, *, identity, origin, center, explicit_start, cuts=(), pocket_origin=None):
    """Combine a first Pad's operation records with the fully dimensioned circle solver."""
    labels = ('Sketch_Circle', 'Pad_Cylinder')
    aliases, words = independent_round.cylinder_dictionary(len(cuts))
    ctx, root = identity({name: i for i, name in enumerate(words, 52)})
    ctx = replace(ctx, stamp=ctx.stamp-100*len(cuts))
    args = (part, ctx, *labels, ctx.stamp-13, ctx.group)
    pad = construct.specification(*args)
    # The constructors place the operation between the circle and its dimensions.
    # Both layouts use the same local serials for the sketch and its seven members.
    profile = construct.specification(*args, previous=ctx, ordinal=0, center=center, swap=True,
                                      radial=True, free_center=True, positioned=True, radial_ordinal=1)
    profile.update({k: v for k, v in pad.items() if k not in ('sketch', 'solver', 'circle')})
    placement.place_profile(profile, ctx, origin, 0, part.height, explicit_start=explicit_start)
    refs = links.profile_links(ctx, circle=True)
    sketch = pocket.pocket_rows(ctx, radial=True, free_center=True, xy=center)
    refs[:7] = sketch[:7]
    refs.extend(sketch[len(pad):])
    records = list(profile.values())
    members = [(ctx.serial-6, ctx.ident+39), (ctx.serial+1, ctx.ident+48)]
    previous = ctx
    for i, (cut, names) in enumerate(zip(cuts, aliases, strict=True), 1):
        op = replace(ctx, serial=ctx.serial+len(records), ident=ctx.ident+50*i, stamp=ctx.stamp+100*i)
        tool = construct.Cylinder(*cut.feature.size, cut.feature.height)
        profile = construct.specification(tool, op, *names, op.stamp-13, op.group, previous=previous,
                                          center=cut.center, plane_id=root.plane_base, ordinal=i, swap=True,
                                          radial=True, free_center=True, positioned=True)
        placement.place_profile(profile, op, (*pocket_origin, cut.feature.start), 0, tool.height,
                                explicit_start=explicit_start, world_end=cut.end)
        records.extend(profile.values())
        refs.extend(pocket.pocket_rows(op, previous=members[-1][0], radial=True, free_center=True, xy=cut.center))
        members.extend([(op.serial-6, op.ident+39), (op.serial+1, op.ident+48)])
        previous = op
    root = replace(root, current_index=len(members)-1, feature_count=len(cuts)+1, result=members[-1][1]+1)
    # These member serials already include each variable-length circle profile.
    refs = links.references(ctx, root, members)[:14] + refs
    values = construct.frame(4, b''.join(foundation.prefix(ctx, root).values()) + b''.join(records) + b'\xde')
    fragment = bytearray(values + construct.frame(8, b''.join(refs)))
    # Circular stock has no rectangular sketch in its type directory.
    # Remap both the object header and relationship header in first-use order.
    rows, _ = section(fragment, 0, len(fragment), words)
    types = {}
    for row in rows[1:]:
        index = types.setdefault(row.kind, len(types)+1)
        header = end_of(fragment, row.offset+7, row.end, 6)
        fragment[header-1] = fragment[row.link+8] = foundation.compact(index)[0]
    return spec_stream.assemble(bytes(fragment) + spec_stream.dictionary(words), visual=True)


def cylinder_display(plain, identity, radius):
    half_steps = independent_round.rim_steps(radius, display.SAG)
    if half_steps > 60:
        return round_display(plain, identity, radius, 0)
    raw = display.with_display(plain, variant='curved')
    if half_steps <= 24:
        return raw
    from independent_preview import refine_cylinder
    return refine_cylinder(raw, identity, half_steps)


def build_cylinder(stock, identity, *, explicit_start=False):
    part = construct.Cylinder(*stock.size, stock.height)
    need(all(isfinite(v) for v in (stock.x, stock.y, stock.start, stock.start+stock.height))
         and stock.start+stock.height > stock.start, 'Invalid cylinder placement')
    # Use a fixed datum below both coordinates so that even a zero world coordinate
    # has a positive, editable distance. The datum stays fixed when the radius changes.
    distance = max(1., part.radius)
    origin = (stock.x-distance, stock.y-distance)
    center = (distance, distance)
    make = partial(_cylinder_spec, origin=(*origin, stock.start), center=center, explicit_start=explicit_start)
    entries = project(identity, 'Cylinder.CATPart', part, make=make, check=spec_stream.parse)
    journal = placement.cylinder_journal(stock, origin, center)
    raw = pack_result(identity, entries, journal, mode_builder=body_modes.modes)
    raw = order_constraints(cylinder_display(raw, identity, part.radius))
    regions = read_regions(raw)
    e = Experiment(raw)
    stream = spec_stream.parse(e.s)
    sketch = e.chain[0].sketch
    position = verify_position(e.s, stream, e.nodes, sketch)
    verify_radius(e.s, stream, e.nodes, sk=sketch, free_center=True, position=position)
    circle = pocket.read_profile(e.s, e.rows[sketch+6])
    scopes, cells, _ = read_graph(regions[23].payload)
    placement.verify_cylinder(e, objects(regions[20].payload), {s.feature: s for s in scopes.values()},
                              cells, stock, origin, circle, explicit_start)
    return raw, dict(backend='PlacedCylinder', stock_origin_mm=list(origin))


def round_display(plain, identity, radius, tool_count, chord_limit=display.SAG, *, with_mesh=False):
    """Reconstruct the cylindrical stock and Pocket display from the stored charts."""
    from catre.circle_check import cylinder
    regions = read_regions(plain)
    cgm = regions[20].payload
    book = objects(cgm)
    radii = [cylinder(book, tag)[3] for tag, (kind, _) in book.items() if kind == 40]
    need(len(radii) == tool_count+1 and radii[0] == radius, 'Unexpected cylinder history')
    steps = independent_round.display_steps(radii, chord_limit)
    mesh = _plate_mesh(cgm, regions[23].payload, steps, round_stock=True)
    independent_round.check_chords(mesh, chord_limit)
    raw = _pack_curved(plain, regions, identity, mesh, wide_plate=len(mesh[5]) > 256)
    return (raw, mesh) if with_mesh else raw


def _pack_curved(plain, regions, identity, mesh, *, wide_plate=False):
    from catre import curved_display
    components = curved_display.components
    if wide_plate:
        from independent_preview import wide_plate_components
        components = wide_plate_components
    return pack_display(plain, regions, identity, components(mesh))


def pack_display(plain, regions, identity, components):
    """Register the checked solid display without changing any modelling streams."""
    from struct import unpack_from
    from catre import archive, q2
    from catre.document import Container, records, tolerances
    from catre.properties import storage

    need(len(regions) == 37 and regions[3].name == 'CATIA1', 'Expected an uncached part')
    low, high = unpack_from('>II', regions[2].times)
    ticks = low + (high << 32)
    cache = display.pack_components(components, identity, ticks)
    containers = [Container(n, p, identity.uid(k)) for n, p, k in q2.BASE]
    containers.extend(Container(n, 'CATContainer', identity.uid(k)) for n, k in q2.EXTRA)
    need(records(containers) == (regions[6].payload, regions[7].payload), 'Unknown round part containers')
    current = replace(identity, epoch=identity.epoch + identity.elapsed)
    name, label, guid = 'CATCGRCont', current.label(0xc0), current.uid(0xc0)
    index, table = records([*containers, Container(name, 'CATContainer', guid)])
    changes = {5: tolerances(index, table), 6: index, 7: table}
    entries = [archive.Entry(r.name, r.parent, changes.get(i, r.payload) if r.kind == 2 else None, r.marker)
               for i, r in regions.items()]
    entries[33:33] = [archive.Entry(label, 3), archive.Entry('Cont_'+label, 35, cache),
                      archive.Entry('CATStorageProperty', 35, storage(name, name, [guid]), 3)]
    raw = archive.pack(entries, regions[2].name, ticks)
    need(display.uncached(read_regions(raw)) == plain, 'Adaptive display changed the model')
    return raw


def build_round(stock, tools, identity, *, explicit_start=False, pocket_origin=None):
    """Write a circular Pad and ordered vertical Pockets from world-space features in mm."""
    part, origin, datum, cuts = independent_round.prepare(stock, tools, pocket_origin)
    center = (stock.x-origin[0], stock.y-origin[1])
    make = partial(_cylinder_spec, origin=(*origin, stock.start), center=center, explicit_start=explicit_start,
                   cuts=cuts, pocket_origin=datum)
    entries = project(identity, 'Pockets.CATPart', part, make=make, check=spec_stream.parse,
                      product_id=identity.line_id + 50*(len(cuts)+1) + 3)
    journal = independent_round.journal(stock, origin, datum, cuts)
    graph = partial(independent_round.graph, ids=journal.ids, cuts=cuts)
    plain = pack_result(identity, entries, journal, graph_builder=graph, mode_builder=body_modes.modes)
    chord_limit = independent_round.chord_limit(stock, tools)
    raw = round_display(plain, identity, part.radius, len(cuts), chord_limit)
    stages = independent_round.verify(raw, stock, origin, datum, cuts, explicit_start)
    return order_constraints(raw), dict(backend='RoundPockets', topology=stages, display_sag_mm=chord_limit,
                                        stock_origin_mm=list(origin), pocket_origin_mm=list(datum))


def _anchor_stock(base, pad, stock):
    """Constrain the shared low XY corner to the fixed sketch axes instead of imposing symmetry."""
    # Keep the pad's object and solver roster. The two former symmetry slots now
    # own distances. Their LENGTHs follow the pad group, before any tool sketch.
    serial = {name: pad.serial-6+i for i, name in enumerate(base)}
    sketch, point = serial['sketch'], serial['point_0']
    axes = [serial['VDirection'], serial['HDirection']]
    frame, integer, ref = construct.frame, construct.integer, foundation.compact
    offset_links = []
    for i, span in enumerate((stock.width, stock.depth)):
        key = f'center_{i}'
        constraint = serial[key]
        length = sketch + len(base)
        ident = pad.ident + 18 + i  # immediately after the four shared endpoints
        fields = construct.offset_fields(pad.ref, ident)
        ids = construct.byte(130+4+i) + integer(pad.ident+24+i) + integer(pad.group)*2
        # Four shared points occupy ticks 27..34. Each distance needs three
        # ticks (length, constraint tail, constraint) before alignment at 44.
        tick = pad.stamp + 37 + 3*i
        base[key] = foundation.obj(pad, 'ConstraintDYS', 'ConstraintDYS', constraint, tick,
                                   ids, 0x9c, 8, fields, tick-1)
        header = (b'\0\0' + pad.ref('LENGTH') + pad.ref('Offset') + b'\xea' + construct.u32(length)
                  + foundation.stamp(tick-2) + integer(ident) + integer(pad.group) + b'\x81\x03\x96')
        literal = b'\x84\x96\x82' + pad.ref('LENGTH') + construct.scalar(span/2) + b'\x81\x49'
        base[f'anchor_{i}'] = frame(5, b'\x02' + frame(6, header) + frame(7, b'\xfe') + literal)
        targets = links.offset_links(sketch, axes[i], point, length, ident)
        data = b''.join(pad.ref(k) + (ref(v) if isinstance(v, int) else v) for k, v in targets)
        offset_links.append((constraint, frame(9, b'\x54\x01' + ref(27) + ref(sketch) + ref(2)
                                               + frame(10, data + b'\xfe')),
                             frame(9, b'\x14\x01' + ref(21) + ref(constraint) + frame(10, b'\xfe'))))
    axes_and_lines = [serial[key] for key in ('line_0', 'HDirection', 'line_2', 'line_1', 'VDirection', 'line_3')]
    children = pad.ref('bloc_children')
    return (sketch, children + links.vector(*axes_and_lines, serial['Origin']),
            children + links.vector(*axes_and_lines, point), offset_links)


def _plate_dictionary(cuts):
    aliases = [(f'Circle_{i}', f'Cut_{i}') for i in range(1, len(cuts) + 1)]
    names = [name for pair in aliases for name in pair]
    words = list(dict.fromkeys([*foundation.PREFIX, *construct.vocabulary(False),
                                'Sketch_Block', 'Pad_Block', '2DCircle', 'Circle', 'Pocket', 'Depth',
                                'Center', 'Offset', 'Radius', 'CstAttr_Dimension', 'CstAttr_DimensionAxis', *names]))
    # The profile constructors use one-byte references from 0x34 through 0xfd.
    need(0x34 + len(words) - 1 <= 0xfd, 'Pocket feature dictionary exceeds short references')
    return aliases, words


def _spec(cuts, *, identity, stock, origin, centers, sketch_origin, explicit_start):
    aliases, words = _plate_dictionary(cuts)
    pad, root = identity({name: i for i, name in enumerate(words, 52)})
    pad = replace(pad, stamp=pad.stamp - 100 * len(cuts))
    base = construct.specification(stock, pad, 'Sketch_Block', 'Pad_Block', pad.stamp - 13,
                                   pad.group, shared=True, axis_constraints=True, dimensions=True, centered=True)
    placement.place_profile(base, pad, origin, 0, stock.height, explicit_start=explicit_start)
    stock_sketch, before, after, offsets = _anchor_stock(base, pad, stock)
    records = list(base.values())
    members = [(15, pad.ident + 39), (25, pad.ident + 48)]
    edges = []
    previous = pad
    for i, (cut, labels, xy) in enumerate(zip(cuts, aliases, centers, strict=True), 1):
        # Give every sketch its own object ID range. Serial numbers follow
        # actual records and are independent of object IDs.
        sketch = 15 + len(records)
        ctx = replace(pad, serial=sketch + 6, ident=pad.ident + 50*i, stamp=pad.stamp + 100*i)
        tool = replace(cut.tool(), height=cut.base.height) if cut.start else cut.tool()
        profile = construct.specification(tool, ctx, *labels, ctx.stamp - 13, ctx.group,
                                          previous=previous, center=xy,
                                          plane_id=root.plane_base, ordinal=i, swap=True,
                                          radial=True, free_center=True, positioned=True)
        placement.place_profile(profile, ctx, sketch_origin, cut.start, tool.height, explicit_start=explicit_start)
        edges.extend(pocket.pocket_rows(ctx, previous=members[-1][0], radial=True,
                                        free_center=True, xy=xy))
        records.extend(profile.values())
        members.extend([(sketch, ctx.ident + 39), (sketch + 7, ctx.ident + 48)])
        previous = ctx
    root = replace(root, current_index=len(members)-1, feature_count=len(cuts)+1, result=members[-1][1]+1)
    refs = links.references(pad, root, members, centered_base=True)
    # Both axes already occur in the alignment constraints. The last new
    # solver operand is now the shared point, not the sketch origin.
    row = refs[stock_sketch-1]
    need(row.count(before) == 1 and len(before) == len(after), 'Unexpected stock sketch solver operands')
    refs[stock_sketch-1] = row.replace(before, after)
    for constraint, rule, length in offsets:
        refs[constraint-1] = rule
        refs.append(length)
    values = construct.frame(4, b''.join(foundation.prefix(pad, root).values()) + b''.join(records) + b'\xde')
    relations = construct.frame(8, b''.join(refs + edges))
    data = bytearray(spec_stream.assemble(values + relations + spec_stream.dictionary(words), visual=True))
    # The positioned fragment assumes Pocket was declared before 2DCircle.
    # Match the two object headers to the actual first-use type directory.
    stream = spec_stream.parse(bytes(data))
    for row in stream.rows:
        if row.kind in ('2DCircle', 'Pocket'):
            pos = end_of(data, row.offset + 7, row.end, 6) - 1
            other = 'Pocket' if row.kind == '2DCircle' else '2DCircle'
            need(data[pos:pos+1] == foundation.compact(stream.kinds.index(other)+1), 'Unexpected circle type')
            data[pos:pos+1] = foundation.compact(stream.kinds.index(row.kind)+1)
    return bytes(data)


def order_constraints(raw):
    """Number constraints across sketches and store solver targets in first-use order."""
    e = Experiment(raw)
    result = bytearray(raw)
    for n, (_, _, start, end) in enumerate(solver77.ordinals(e), 1):
        encoded = foundation.compact(n)
        need(len(encoded) == end-start, 'Constraint number needs a wider slot')
        result[start:end] = encoded
    for i in e.group('PRTSketch'):
        row = e.rows[i]
        targets = serial_fields(row, e.w).get('bloc_children', [])
        if not any(e.rows[k].kind == '2DCircle' for k in targets):
            continue
        uses = [key for c in e.groups[i] if e.rows[c].kind == 'ConstraintDYS'
                for key, _ in solver77.constraint(e.rows[c].data, e.w)['elts']]
        ordered = list(dict.fromkeys(uses))
        if targets == ordered:
            continue
        # At X=0 a coincidence refers to the point before the vertical axis.
        before, after = links.vector(*targets), links.vector(*ordered)
        need(set(targets) == set(ordered) and len(before) == len(after), 'Inconsistent circle targets')
        lo, hi = e.base + row.link, e.base + row.link_end
        token = spec_stream.ref(e.w, 'bloc_children') + before
        need(raw.count(token, lo, hi) == 1, 'Missing circle target vector')
        end = raw.index(token, lo, hi) + len(token)
        result[end-len(before):end] = after
    raw = bytes(result)
    solver77.trace(raw)
    return raw


def _verify_constructed(raw, cuts, stock, origin, pocket_origin, explicit_start=False):
    """Verify before solver normalization. verify_radius expects constructor order."""
    regions = read_regions(raw)
    spec, cgm, history = (regions[i].payload for i in (16, 20, 23))
    chain = confirmed(spec, history)
    need([step.kind for step in chain] == ['Pad'] + ['Pocket'] * len(cuts), 'Incorrect Pocket history')
    e = Experiment(raw)
    stream = spec_stream.parse(spec)
    width, length = verify_dimensions(spec, e.rows, e.w, chain[0].sketch, centered=True)
    need([e.nodes[i-1].value for i in (width, length)] == [stock.width, stock.depth], 'Pad sketch dimensions')
    scopes, cells, _ = read_graph(history)
    by_feature = {s.feature: s for s in scopes.values()}
    book = objects(cgm)
    placement.verify_stock_sketch(e, book, by_feature, stock, origin)
    if any(origin):
        placement.verify_pad(e, book, by_feature, stock, origin, explicit_start=explicit_start)
    else:
        pad = first_pad(cgm, history, {i: row.kind for i, row in e.rows.items()})
        need(pad['stored_mm'] == [stock.width, stock.depth, stock.height], 'Stored Pad dimensions')
        if explicit_start:
            placement.check_limits(e, chain[0].operation, 0, stock.height, explicit_start=True)
    before = by_feature[chain[0].result]
    through = 0
    # Each result replaces its bottom cap and, on breakthrough, its top
    # cap. All retained tool walls and blind floors face into the opening.
    exterior = set(before.nodes) - {before.nodes[1]}
    top = before.nodes[0]
    stages = []
    openings = ([], [])
    for n, (step, cut) in enumerate(zip(chain[1:], cuts, strict=True), 1):
        circle = pocket.read_profile(spec, e.rows[step.sketch + 6])
        position = verify_position(spec, stream, e.nodes, step.sketch)
        verify_radius(spec, stream, e.nodes, sk=step.sketch, free_center=True, position=position)
        placement.check_limits(e, step.operation, origin[2]+cut.start,
                               origin[2]+(stock.height if cut.start else cut.depth), explicit_start=explicit_start)
        if pocket_origin is None:
            need(tuple(circle) == (cut.radius, cut.x, cut.y), 'Stored circle changed')
        placement.verify_pocket(e, book, by_feature, step.sketch, circle, cut, origin, pocket_origin or origin[:2])
        tool, after = by_feature[step.operation], by_feature[step.result]
        need(tool.inputs == (before.serial, by_feature[step.sketch].serial)
             and after.inputs == (tool.serial, before.serial), 'Incorrect Pocket predecessor')
        placement.verify_pocket_caps(book, cells, tool, after, cut, origin, openings)
        if cut.through or cut.start:
            through += int(cut.through)
            exterior.remove(top)
            top = after.nodes[int(cut.through)]
            exterior.add(top)
            if cut.start:
                exterior.add(tool.nodes[0])
        flags = {int.from_bytes(cells[i].details[-5:-1], 'little'): int(i not in exterior) for i in after.nodes}
        if any(origin):
            # shell_check expects its single body extent in the local plate frame.
            # Check the world extent first, then normalize only that extent.
            kind, data = book[after.body]
            need(data[-26:-2] == placement.bounds(stock, origin), 'Translated result bounds')
            book[after.body] = (kind, data[:-26] + placement.bounds(stock, (0, 0, 0)) + data[-2:])
        stages.append(shell_check(book, after.body, stock, flags, through, n))
        before = after
    need([s.feature for s in scopes.values() if s.flag] == [9, 11, 13, chain[-1].result], 'Visible solid')
    need(regions[30].payload == body_modes.modes(spec), 'Incorrect sketch roster')
    return stages


def _refine_plate(cuts):
    # Preserve the pinned 24-step rims wherever they already meet the sag.
    return len(cuts) <= 2 and any(c.radius*(1-cos(pi/48)) > display.SAG for c in cuts)


def _small_rim(radius):
    # Three segments per quadrant retain all extrema and limit each turn
    # to 30 degrees. Reserve the same float32 headroom as steps_for_sag.
    return radius*(1-cos(pi/12)) <= display.SAG-1e-5


def _plate_resolution(cuts):
    """Choose half-rim counts once for preflight, tessellation and the thumbnail."""
    if len(cuts) <= 2 and not _refine_plate(cuts):
        return None
    minimum = 24 if len(cuts) <= 2 else 0
    radii = Counter(c.radius for c in cuts)
    steps = {r: steps_for_sag(r, display.SAG) for r in radii}

    def point_count(counts):
        # Eight box corners and two half-arcs on each of the two rims.
        return 8 + 4*sum(radii[r]*n for r, n in counts.items())

    if minimum:
        preferred = {r: max(minimum, n) for r, n in steps.items()}
        if point_count(preferred) < 255:
            return preferred
    if point_count(steps) >= 255:
        compact = {r: 6 if _small_rim(r) else n for r, n in steps.items()}
        if point_count(compact) < 255:
            return compact
        # At 256 points the maximum index still fits in a byte. Refine
        # rather than assume which width a reader chooses at that boundary.
        if point_count(steps) == 256:
            steps[min(steps, key=steps.get)] += 2
        need(point_count(steps) < 65535, 'Circle display exceeds the R21 rank limit')
    return steps


def check_capacity(cuts):
    _plate_dictionary(cuts)
    _plate_resolution(cuts)


def _boundary(strips):
    from catre.display_mesh import triangles
    directed = Counter()
    for strip in strips:
        for a, b, c in triangles(strip):
            directed.update(((a, b), (b, c), (c, a)))
    return directed - Counter({(b, a): n for (a, b), n in directed.items()})


def _plate_mesh(cgm, history, steps, *, round_stock=False, exterior_count=1):
    """Read the complete shell, preserving outward stock and inward cut orientations."""
    from struct import unpack
    from catre.cgm_check import counted, decode_targets, lift, payload
    from catre.circle_check import cylinder
    from catre.display_mesh import f32, flat

    book = objects(cgm)
    scopes, _, _ = read_graph(history)
    solid = [s for s in scopes.values() if s.flag][-1]
    root = solid.body
    for kind in (91, 101, 96):
        (root,), _ = counted(root, payload(book, root, kind))
    roster, control = counted(root, payload(book, root, 97))
    mask = int.from_bytes(control[:-2], 'little')
    need(len(roster) == len(set(roster)) == len(solid.nodes)
         and len(control) == (len(roster)+11)//8 + 2 and control[-2:] == b'\xff\xff'
         and mask & 15 == 1 and not mask >> (len(roster)+4), 'Invalid plate shell')
    reverse = {face for i, face in enumerate(roster) if mask & (16 << i)}
    paths = {face: face_cycles(book, face) for face in sorted(roster)}
    vertices, edges, uses, patches, normals, walls = {}, {}, {}, {}, {}, {}

    def add_edge(segment, points):
        edge, a, b, _, sense = segment
        for vertex, point in ((a, points[0]), (b, points[-1])):
            need(vertices.setdefault(vertex, point) == point, 'Inconsistent plate vertex')
        line = points if sense == 7 else points[::-1]
        need(edges.setdefault(edge, line) == line, 'Inconsistent plate seam')

    # Sample each half-cylinder once. Caps and floors reuse these exact rim
    # points, so even compact sampling leaves no cracks or duplicate ranks.
    for face, cycles in paths.items():
        surface, loop = cycles[0]
        if book[surface][0] == 39:
            continue
        need((round_stock or face in reverse) and len(cycles) == 1 and len(loop) == 4, 'Invalid cylindrical wall')
        sign = -1 if face in reverse else 1
        x, y, z, radius, lo, hi = cylinder(book, surface)
        seam = loop[0][3]
        (support,), params = decode_targets(seam, payload(book, seam, 24), 1)
        mode, u, _, _ = unpack('<H3d', params)
        half = round(u/(pi*radius))
        need(support == surface and mode == 1 and half in (0, 1)
             and abs(u-half*pi*radius) < 1e-8, 'Invalid Pocket seam')
        need(radius in steps, 'Unexpected Pocket radius')
        n = steps[radius]
        bottom, top = [], []
        for j in range(n+1):
            angle = ((half*n+j) % (2*n))*pi/n
            dx, dy = cos(angle), sin(angle)
            if j == 0 or j == n:
                dx, dy = round(dx), 0.
            for rim, h in ((bottom, lo), (top, hi)):
                p = f32((x+radius*dx, y+radius*dy, z+h))
                normals[p] = (sign*dx, sign*dy)
                rim.append(p)
        sides = ([top[0], bottom[0]], bottom, [bottom[-1], top[-1]], top[::-1])
        for segment, line in zip(loop, sides, strict=True):
            add_edge(segment, line)
        walls[face] = x, y, radius
        strips = (bottom, top) if face in reverse else (top, bottom)
        patches[face] = [[p for pair in zip(*strips) for p in pair]]

    for face, cycles in paths.items():
        contours, expected = [], Counter()
        for surface, loop in cycles:
            contour = []
            for segment in loop:
                edge, a, b, curve, sense = segment
                uses.setdefault(edge, []).append(face)
                if book[surface][0] == 39 and book[curve][0] == 24:
                    line = list(map(f32, lift(book, surface, curve)))
                    add_edge(segment, line if sense == 7 else line[::-1])
                line = edges[edge] if sense == 7 else edges[edge][::-1]
                need((vertices[a], vertices[b]) == (line[0], line[-1]), 'Plate edge winding')
                contour.extend(line[:-1])
            if face in reverse:
                contour.reverse()
            contours.append(contour)
            expected.update(zip(contour, contour[1:]+contour[:1]))
        if face not in walls:
            patches[face] = flat(contours)
        need(_boundary(patches[face]) == expected, 'Pocket triangulation changed the oriented boundary')
    need(len(walls.keys()-reverse) == (2*exterior_count if round_stock else 0), 'Incorrect exterior cylinder count')
    need(all(len(pair) == 2 for pair in uses.values()), 'Open plate shell')
    need(len(set(vertices.values())) == len(vertices), 'Plate vertices collapsed in float32')
    need(len(normals) == 2*sum(steps[r] for _, _, r in walls.values()),
         'Pocket rim points collapsed in float32')
    return solid, vertices, edges, uses, dict(sorted(patches.items())), normals, walls


def plate_display(plain, identity, cuts):
    """Return the cached document and the adaptive mesh for its thumbnail."""
    steps = _plate_resolution(cuts)
    if steps is None:
        return display.with_display(plain, variant='curved' if cuts else 'original'), None
    regions = read_regions(plain)
    mesh = _plate_mesh(regions[20].payload, regions[23].payload, steps)
    independent_round.check_chords(mesh, display.SAG)
    return _pack_curved(plain, regions, identity, mesh, wide_plate=len(mesh[5])+8 > 256), mesh


def build(cuts, identity, *, stock=None, origin=(0, 0, 0), pocket_origin=None, explicit_start=False):
    need(cuts or stock, 'Expected plate stock')
    stock = stock or cuts[0].base
    check_capacity(cuts)
    if pocket_origin is None:
        sketch_origin = origin
        centers = [(c.x, c.y) for c in cuts]
        need(all(v == 0 or abs(v) >= .01 for xy in centers for v in xy), 'Offset below the R21 length limit')
    else:
        sketch_origin = (*pocket_origin, origin[2])
        centers = [(origin[0]+c.x-pocket_origin[0], origin[1]+c.y-pocket_origin[1]) for c in cuts]
        need(all(.01 < abs(v) <= 100000 for xy in centers for v in xy),
             'Fixed sketch offsets must have magnitude in (0.01, 100000] mm. Choose fixed axes for all edits.')
    for a, b in combinations(cuts, 2):
        if not separate_depths(a.start, a.tool().height, b.start, b.tool().height):
            pocket.Pair((a, b))
        else:
            need(a.base == b.base, 'Different plates')
    make = partial(_spec, stock=stock, origin=origin, centers=centers, sketch_origin=sketch_origin,
                   explicit_start=explicit_start)
    entries = project(identity, 'Pockets.CATPart', cuts, make=make,
                      check=spec_stream.parse,
                      product_id=identity.line_id + 50*(len(cuts)+1) + 3)
    journal = cgm_pad.pad_journal(stock)
    if cuts:
        journal.items[-1] = replace(journal.items[-1], name='base_result')
        journal.ids['base_result'] = journal.ids.pop('solid')
    loops, caps, inherited = dict(b=[], t=[]), dict(b='face4', t='face5'), []
    upper = any(c.start for c in cuts)
    charts = {}
    for i, cut in enumerate(cuts, 1):
        append = independent_upper.append if cut.start else k1.append_cut
        prefix = 'cut_' if i == 1 else f'cut{i}_'
        # k1 only constructs the local cut. Complete the shell using its
        # predecessors and validate every result with shell_check above.
        added = []
        append(journal, cut, prefix, loops, caps, added, i == len(cuts))
        independent_upper.complete_shell(journal, caps['b'], inherited)
        inherited.extend(added)
        if pocket_origin is not None:
            charts[prefix] = centers[i-1]
    graph = partial(independent_upper.graph, cuts=cuts) if upper else k1.graph
    if any(origin):
        placement.translate(journal, stock, origin)
    if pocket_origin is not None:
        placement.place_pockets(journal, charts, pocket_origin)
    plain = pack_result(identity, entries, journal, graph_builder=partial(graph, j=journal) if cuts else scope_stream,
                        mode_builder=body_modes.modes)
    raw, _ = plate_display(plain, identity, cuts)
    stages = _verify_constructed(raw, cuts, stock, origin, pocket_origin, explicit_start)
    return order_constraints(raw), stages
