"""Experimental additive circular Pad chains. Adapted from catre 08ee0785 (Apache-2.0) and r13."""

from dataclasses import replace
from functools import partial
from math import cos, hypot, isfinite, pi, sin
from struct import pack
from catre import body_modes, cgm_pad, construct, display, foundation, links, pocket, spec_stream, face_support
from catre.check_document import read_regions
from catre.construct import frame, byte, integer, CONFIG
from catre.foundation import compact, stamp
from catre.lineage import serial_fields
from catre.links import vector
from catre.sections import section, end_of
from catre.results import scope_stream, roster
from catre.scope import need, read_graph
from catre.document import project
from catre.q2 import pack_result
from catre.cgm_check import counted, face_cycles, objects, payload
from catre.circle_check import circle, cylinder
from catre.position import verify_position
from catre.radius import verify_radius
from catre.display_mesh import f32

from tools.mixed55 import Experiment
from tools import key80, solver77

import independent_round as rd
import independent_placement as placement
from independent_model import _solid_web
from independent_pockets import _plate_mesh, _pack_curved
from independent_relations_design import _sketch
from b33_datums_reader import Features


class BossSketches(solver77.Sketches):
    """Validate all support members, returning just the axes used by OutputGeoms."""

    def support_axes(self, sketch, axis):
        members = super().support_axes(sketch, axis)
        support = serial_fields(self.rows[axis], self.w)['GenerElts']
        if self.rows[support].kind == 'GSMPlane':
            return members
        need(
            len(members) == 4
            and members[-1] == support
            and self.rows[support].kind == 'FeatureFSUR'
            and self.nodes[axis].refs['GenerElts'] == self.nodes[support].ident,
            'Invalid face support',
        )
        return members[:3]


def trace(raw):
    region = read_regions(raw)[16]
    return BossSketches(region.payload, region.offset).all()


def order_constraints(raw):
    """Number constraints across sketches and store solver targets in first-use order."""
    e = Experiment(raw)
    result = bytearray(raw)
    for n, (_, _, start, end) in enumerate(solver77.ordinals(e), 1):
        encoded = foundation.compact(n)
        need(len(encoded) == end - start, 'Constraint number needs a wider slot')
        result[start:end] = encoded
    for i in e.group('PRTSketch'):
        row = e.rows[i]
        targets = serial_fields(row, e.w).get('bloc_children', [])
        if not any(e.rows[k].kind == '2DCircle' for k in targets):
            continue
        uses = [
            key
            for c in e.groups[i]
            if e.rows[c].kind == 'ConstraintDYS'
            for key, _ in solver77.constraint(e.rows[c].data, e.w)['elts']
        ]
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
        result[end - len(before) : end] = after
    raw = bytes(result)
    trace(raw)
    return raw


X = bytes.fromhex


def surface(ctx, base, first, scope):
    # Resolve the previous Pad's upper cap, labelled 2 in its own operation scope.
    W = ctx.ref
    obj, links = [], []

    def add(kind, serial, flags, delta, attrs, parents, refs):
        ty = 29 + serial - first
        h = bytes((0, flags)) + W(kind) * 2 + b'\xea' + serial.to_bytes(4, 'little')
        h += (
            stamp(ctx.stamp + 77 + 2 * (serial - first))
            + byte(130)
            + integer(ctx.ident + delta)
            + integer(ctx.group) * 2
        )
        h += bytes((3, 129 + ty))
        fields = b'\xfe'.join(W(k) + (X(v) if isinstance(v, str) else v) for k, v in attrs) + b'\xfe\xfe'
        obj.append(frame(5, b'\0' + frame(6, h) + frame(7, fields) + stamp(ctx.stamp + 78 + 2 * (serial - first))))
        head = bytes(((4, 20, 84)[len(parents)], 1)) + compact(ty) + b''.join(map(compact, parents))
        data = b''.join(W(k) + v for k, v in refs)
        links.append(frame(9, head + frame(10, data + b'\xfe')))

    config = CONFIG[:-20] + X('6c7f7aba6aded511804a001083ff913c06000000')
    add(
        'FeatureFSUR',
        first,
        8,
        55,
        [
            ('_AlgorithmConfiguration', config),
            ('Label', integer(ctx.ident + 54) + X('e8d41a37fe')),
            ('Support', integer(base.ident + 48) + X('e8d41737fe')),
            ('BRepType', 'd4b4e8c01c378020241010'),
            ('CurrentResolveScopeInfo', X('d4b8e8c01c37') + compact(scope)),
            ('SuperBRep', 'd4b6e9d4170437fe'),
            ('IntersectionBRepShape1', 'd4b8e9d4170437fe'),
            ('IntersectionBRepShape2', 'd4bae9d4170437fe'),
        ],
        (ctx.serial - 4,) * 2,
        [('Label', compact(first + 1)), ('Support', compact(base.serial + 1))],
    )
    add(
        'BrpRsur',
        first + 1,
        8,
        54,
        [
            ('_Algo', '82e8c01c378c'),
            ('_Support', '82e8c01a37fe'),
            ('_Strategy', X('82e8c01237') + W('None')),
            ('_Limits', '81e8e01a37fe'),
        ],
        (first,),
        [('_Support', compact(first + 2))],
    )
    add(
        'ShortBrpLocation',
        first + 2,
        12,
        53,
        [('_Label', X('a3e8e00a378781') + b'2(E,2)'), ('_SpecList', '82e9e0170837fe')],
        (first + 1,),
        [('_SpecList', vector(base.serial + 1))],
    )
    return obj, links


def boss_scope(i):
    # R21 circular base Pad scope; 5 records to Solid, 7 to the
    # next group, then face support (3), axes (16), sketch (3).
    return 45 if not i else 45 + 34 + 29 * (i - 1)


def _dictionary(count):
    _, words = rd.cylinder_dictionary(0)
    aliases = [(f'Circle_{i}', f'Boss_{i}') for i in range(1, count)]
    words = list(dict.fromkeys([*words, *face_support.NAMES[2:], *[n for pair in aliases for n in pair]]))
    need(0x34 + len(words) - 1 <= 0xFD, 'Stepped Pad feature dictionary exceeds short references')
    return aliases, words


def _cylinder_spec(part, *, identity, origin, center, bosses, dictionary):
    """Use the native face-supported Pad and the positioned circle's solver records."""
    labels = ('Sketch_Circle', 'Pad_Cylinder')
    aliases, words = dictionary
    ctx, root = identity({name: i for i, name in enumerate(words, 52)})
    ctx = replace(ctx, stamp=ctx.stamp - 100 * len(bosses))
    args = (part, ctx, *labels, ctx.stamp - 13, ctx.group)
    pad = construct.specification(*args)
    # The constructors place the operation between the circle and its dimensions.
    # Both layouts use the same local serials for the sketch and its seven members.
    profile = construct.specification(
        *args,
        previous=ctx,
        ordinal=0,
        center=center,
        swap=True,
        radial=True,
        free_center=True,
        positioned=True,
        radial_ordinal=1,
    )
    profile.update({k: v for k, v in pad.items() if k not in ('sketch', 'solver', 'circle')})
    placement.place_profile(profile, ctx, origin, 0, part.height, explicit_start=False)
    refs = links.profile_links(ctx, circle=True)
    sketch = pocket.pocket_rows(ctx, radial=True, free_center=True, xy=center)
    refs[:7] = sketch[:7]
    refs.extend(sketch[len(pad) :])
    records = list(profile.values())
    members = [(ctx.serial - 6, ctx.ident + 39), (ctx.serial + 1, ctx.ident + 48)]
    previous = ctx
    for i, (boss, names) in enumerate(zip(bosses, aliases, strict=True), 1):
        op = replace(ctx, serial=ctx.serial + len(records), ident=ctx.ident + 60 * i, stamp=ctx.stamp + 100 * i)
        tool = construct.Cylinder(*boss.size, boss.height)
        profile = construct.specification(
            tool,
            op,
            *names,
            op.stamp - 13,
            op.group,
            previous=previous,
            center=(boss.x - origin[0], boss.y - origin[1]),
            plane_id=root.plane_base,
            ordinal=i,
            swap=True,
            radial=True,
            free_center=True,
            positioned=True,
        )
        pad_records = construct.specification(
            tool,
            op,
            *names,
            op.stamp - 13,
            op.group,
            previous=previous,
            plane_id=op.ident + 55,
            boss_z=boss.start,
            ordinal=i,
        )
        profile.update({k: v for k, v in pad_records.items() if k not in ('sketch', 'solver', 'circle')})
        # The pinned boss constructor emits Pad.2. Continue the Pad numbering.
        record = profile['pad']
        at = end_of(record, 7, len(record), 6)
        head = record[13:at]
        key = b'\xea' + pack('<I', op.serial + 1)
        pos = head.index(key) + len(key) + 6
        need(head[pos] == 131, 'Pad ordinal')
        profile['pad'] = frame(5, record[6:7] + frame(6, head[:pos] + byte(130 + i) + head[pos + 1 :]) + record[at:])
        support = profile['support']
        a = end_of(support, 7, len(support), 6)
        b = end_of(support, a, len(support), 7)
        axis = placement.axis_record(0, 0)[:-1] + construct.scalar(boss.start)
        data = support[a + 6 : b]
        need(data.count(axis) == 1, 'boss basis')
        level = construct.scalar(boss.start) if boss.start else b'\xe8'
        profile['support'] = frame(
            5,
            support[6:a] + frame(7, data.replace(axis, placement.axis_record(*origin[:2])[:-1] + level)) + support[b:],
        )
        first = op.serial - 6 + len(profile)
        extra, rel = surface(op, previous, first, boss_scope(i - 1))
        records.extend(profile.values())
        records.extend(extra)
        rows = pocket.pocket_rows(
            op, previous=members[-1][0], radial=True, free_center=True, xy=(boss.x - origin[0], boss.y - origin[1])
        )
        k = op.serial - 4
        head = rows[2][6 : end_of(rows[2], 0, len(rows[2]), 9)]
        old = op.ref('_FtrList') + vector(k + 1, k + 2, k + 3) + op.ref('GenerElts') + compact(9) + b'\xfe'
        need(head.endswith(frame(10, old)), 'axis links')
        rows[2] = frame(
            9,
            head[: -len(old) - 6]
            + frame(
                10,
                op.ref('_FtrList')
                + vector(k + 1, k + 2, k + 3, first)
                + op.ref('GenerElts')
                + compact(first)
                + b'\xfe',
            ),
        )
        refs.extend(rows + rel)
        members.extend([(op.serial - 6, op.ident + 39), (op.serial + 1, op.ident + 48)])
        previous = op
    root = replace(root, current_index=len(members) - 1, feature_count=len(bosses) + 1, result=members[-1][1] + 1)
    # These member serials already include each variable-length circle profile.
    refs = links.references(ctx, root, members)[:14] + refs
    values = construct.frame(4, b''.join(foundation.prefix(ctx, root).values()) + b''.join(records) + b'\xde')
    fragment = bytearray(values + construct.frame(8, b''.join(refs)))
    # Circular stock has no rectangular sketch in its type directory.
    # Remap both the object header and relationship header in first-use order.
    rows, _ = section(fragment, 0, len(fragment), words)
    types = {}
    for row in rows[1:]:
        index = types.setdefault(row.kind, len(types) + 1)
        header = end_of(fragment, row.offset + 7, row.end, 6)
        fragment[header - 1] = fragment[row.link + 8] = foundation.compact(index)[0]
    return spec_stream.assemble(bytes(fragment) + spec_stream.dictionary(words), visual=True)


def graph(cgm, spec, identity, *, ids):
    """Extend the generated circular Pad history, replacing only the opened cap cells."""
    initial = scope_stream(cgm, spec, identity)
    scopes, cells, tail = read_graph(initial)
    split = min(c.offset for c in cells.values())
    steps = bytearray(initial[11 : split - 4])
    links = bytearray(initial[split:tail])
    base = next(reversed(scopes.values()))
    steps[base.offset - 11 + 10 + 15] = 0  # Intermediate Solid is hidden.
    previous, faces = base.serial, list(base.nodes)
    need(scopes[base.inputs[0]].serial == boss_scope(0), 'Base Pad scope numbering')
    next_id = previous + 7  # Six reserved slots before the first tool support.
    ns, nc = len(scopes), len(cells)

    def add(feature, body, geometry, inputs=(), inherited=(), before=()):
        nonlocal next_id, ns, nc
        owner = next_id
        nodes = []
        for name, label, parent, used in geometry:
            next_id += 1
            nodes.append(next_id)
            parents = () if parent is None else (parent,)
            detail = b'' if label is None else pack('<IB', 1, ord('0') + label)
            cell = pack(f'<IH{len(parents)}I', owner, len(parents), *parents)
            cell += pack('<BH', bool(parents) and label is None, len(detail)) + detail
            cell += pack('<HBHHHIB', 0, used, 0, 1, 4, ids[name], 0)
            links.extend(pack('<HII', 3, next_id, len(cell)) + cell)
            nc += 1
        members = [*before, *nodes, *inherited]
        data = pack('<BIIHIBI', 0, identity.epoch + 1, 10000 + ns * 1000, 4, feature, body == 'solid', len(members))
        data += pack(f'<{len(members)}IHHHIH{len(inputs)}II', *members, 0, 1, 4, ids[body], len(inputs), *inputs, 0)
        steps.extend(pack('<HII', 2, owner, len(data)) + data)
        ns += 1
        next_id += 1
        return owner, members

    rows = spec_stream.parse(spec).rows
    operations = [row.serial for row in rows if row.kind == 'Pad'][1:]
    anchors = [row.serial for row in rows if row.kind == 'FeatureFSUR']
    top = faces[0]
    parent = ''
    for i, (op, anchor) in enumerate(zip(operations, anchors, strict=True), 1):
        p = f'boss{i}_'
        add(anchor, p + 'fsur_body', [(parent + 'te' + str(k), None, None, False) for k in range(2)], before=(top,))
        for offset, body, children in (
            (2, 'supportbody', ['supportface', *[f'supporte{k}' for k in range(4)]]),
            (3, 'origin_body', ['origin_vertex']),
            (4, 'ubody', ['uedge', 'uvertexa', 'uvertexb']),
            (5, 'vbody', ['vedge', 'vvertexa', 'vvertexb']),
        ):
            add(
                op - 7 + offset,
                p + body,
                [(p + name, j + 1 if j else None, None, False) for j, name in enumerate(children)],
            )
        sketch, edges = add(op - 7, p + 'sketch', [(p + 'ske0', 1, None, False), (p + 'ske1', 1, None, False)])
        tool, nodes = add(
            op,
            p + 'pad',
            [
                (p + 'bface', 1, None, True),
                (p + 'face1', 0, edges[1], True),
                (p + 'face0', 0, edges[0], True),
                (p + 'tface', 2, None, True),
            ],
            (previous, sketch),
        )
        need(tool == boss_scope(i), 'Pad scope numbering')
        kept = nodes[1:] + [n for n in faces if n != top]
        previous, faces = add(
            op + 1,
            'solid' if i == len(operations) else p + 'result',
            [(p + 'trim', None, top, False)],
            (tool, previous),
            kept,
        )
        top, parent = nodes[-1], p
    return initial[:3] + pack('<II', previous, ns) + steps + pack('<I', nc) + links + initial[tail:]


def journal(stock, origin, bosses):
    j = placement.cylinder_journal(stock, origin, (stock.x - origin[0], stock.y - origin[1]))
    j.items[-1] = replace(j.items[-1], name='base_result')
    j.ids['base_result'] = j.ids.pop('solid')
    parent = ''
    faces = {'face0': False, 'face1': False, 'bface': True, 'tface': False}
    for i, f in enumerate(bosses, 1):
        p = f'boss{i}_'
        cgm_pad.body(j, p + 'fsur_body', p + 'fsur_shell')
        j.add(p + 'fsur_shell', 97, [parent + 'tface'], b'\x03\xff\xff', counted=True)
        local = placement.cylinder_journal(f, origin, (f.x - origin[0], f.y - origin[1]), tool=True)
        last = 0
        for row in local.items:
            if row.name == 'floor':
                continue
            data = row.data
            if row.name in ('origin', 'u', 'v', 'supportplane'):
                data = data[:16] + pack('<d', f.start) + data[24:]
            if row.name == 'sketch':
                data = data[:21] + pack('<ff', f.start - 0.001, f.start + 0.001) + data[29:]
            refs = [parent + 'top' if name == 'floor' else p + name for name in row.refs]
            j.add(p + row.name, row.kind, refs, data, counted=row.counted, flags=row.flags, step=row.tag - last)
            last = row.tag
        j.add(
            p + 'inner',
            98,
            [p + 'bcap', p + 'be0', p + 'bcap', p + 'be1', parent + 'top'],
            pack('<BBBH', 0x82, 0x50, 18, 0),
            counted=True,
        )
        j.add(p + 'trim', 95, [parent + 'top', parent + 'tloop', p + 'inner'], b'\x01\x00', counted=True)
        del faces[parent + 'tface']
        faces.update({p + name: False for name in ('trim', 'face0', 'face1', 'tface')})
        mask = 1 | sum(16 << k for k, v in enumerate(faces.values()) if v)
        j.add(p + 'shell_out', 97, faces, mask.to_bytes((len(faces) + 11) // 8, 'little') + b'\xff\xff', counted=True)
        j.add(p + 'region_out', 96, [p + 'shell_out'], counted=True)
        j.add(p + 'domain_out', 101, [p + 'region_out'], pack('<IH', 1, 3), counted=True)
        bb = placement._solid_bounds(
            stock.x, stock.y, stock.start, *stock.size, *stock.size, f.start + f.height - stock.start
        )
        cgm_pad.body(j, 'solid' if i == len(bosses) else p + 'result', p + 'domain_out', bbox=bb)
        parent = p
    return j


def _check_rims(features, steps, sag):
    """Check the float32 CGR levels and chord clearances before triangulation."""
    previous = None
    for f in features:
        (r,) = f.size
        half = f.height / 2
        mid = f.start + half
        low, high, _ = f32((mid - half, mid + half, 0))
        need(low < high and (previous is None or low == top), 'Disconnected or collapsed Pad rims in float32')
        n = steps[r]
        ring = []
        for k in range(2 * n):
            angle = k * pi / n
            x, y, _ = f32((f.x + r * cos(angle), f.y + (r * sin(angle) if k % n else 0), 0))
            ring.append((x, y))
        radii = [hypot(x - f.x, y - f.y) for x, y in ring]
        need(max(abs(d - r) for d in radii) < 1e-4, 'Invalid float32 Pad rim')
        if previous is not None:
            need(
                hypot(f.x - previous.x, f.y - previous.y) + max(radii) < inradius, 'Pad shoulder collapses in float32'
            )
        inradius = r
        for (x, y), (u, v) in zip(ring, ring[1:] + ring[:1]):
            dx, dy = u - x, v - y
            length = hypot(dx, dy)
            distance = (x - f.x) * dy - (y - f.y) * dx
            need(length > 0 and distance > max(0, r - sag) * length, 'Pad display chord-error limit')
            inradius = min(inradius, distance / length)
        previous, top = f, high


def prepare(features):
    """Check upward nested disks and R21 capacities without NumPy, SciPy or OCCT."""
    need(len(features) >= 2, 'Expected at least two circular Pads')
    dictionary = _dictionary(len(features))
    stock = features[0]
    sag = display.SAG
    for i, f in enumerate(features):
        need(f.kind == 'Pad' and f.profile == 'cylinder' and len(f.size) == 1, 'Expected only circular Pads')
        (r,) = f.size
        construct.Cylinder(r, f.height)
        need(
            all(isfinite(v) for v in (f.x, f.y, f.start, f.start + f.height)) and f.start + f.height > f.start,
            'Invalid Pad placement',
        )
        if i:
            prev = features[i - 1]
            need(f.start == prev.start + prev.height, 'Disconnected Pad')
            reach = hypot(prev.x - f.x, prev.y - f.y) + r
            need(_solid_web(reach, prev.size[0], prev.x, prev.y, f.x, f.y), 'Pad needs a shoulder of at least 0.01 mm')
            sag = min(sag, prev.size[0] - reach)
    # Fixed XY axes outside every circle leave nonzero editable center offsets.
    origin = (stock.x - stock.size[0] - 1, stock.y - stock.size[0] - 1)
    for f in features:
        need(
            all(rd.MIN_OFFSET_MM < abs(v) <= rd.MAX_OFFSET_MM for v in (f.x - origin[0], f.y - origin[1])),
            'Pad sketch offset',
        )
    steps = rd.display_steps([f.size[0] for f in features], sag)
    _check_rims(features, steps, sag)
    return origin, dictionary, steps, sag


def _cache(plain, identity, steps, sag):
    regions = read_regions(plain)
    # Strict nesting makes each radius unique.
    mesh = _plate_mesh(regions[20].payload, regions[23].payload, steps, round_stock=True, exterior_count=len(steps))
    rd.check_chords(mesh, sag)
    need(len(mesh[5]) == 4 * sum(steps.values()), 'Unexpected Pad display rank count')
    return _pack_curved(plain, regions, identity, mesh, wide_plate=len(mesh[5]) > 256), mesh


def build(features, identity):
    """Write native face-supported Pads with a checked display cache and thumbnail."""
    origin, dictionary, steps, sag = prepare(features)
    from independent_preview import attach

    stock, *bosses = features
    part = construct.Cylinder(*stock.size, stock.height)
    make = partial(
        _cylinder_spec,
        origin=(*origin, stock.start),
        center=(stock.x - origin[0], stock.y - origin[1]),
        bosses=bosses,
        dictionary=dictionary,
    )
    entries = project(
        identity,
        'Shaft.CATPart',
        part,
        make=make,
        check=spec_stream.parse,
        product_id=identity.line_id + 60 * len(features) + 3,
    )
    j = journal(stock, origin, bosses)
    plain = pack_result(identity, entries, j, graph_builder=partial(graph, ids=j.ids), mode_builder=body_modes.modes)
    verify(plain, features, origin, constructor=True)
    raw, mesh = _cache(plain, identity, steps, sag)
    raw = order_constraints(raw)
    need(_cache(display.uncached(read_regions(raw)), identity, steps, sag)[0] == raw, 'Stale Pad display cache')
    raw = attach(raw, features, mesh=mesh)
    stages, e = verify(raw, features, origin)
    history = [e.nodes[k].alias for step in e.chain for k in (step.sketch, step.operation)]
    points = len(mesh[5])
    info = dict(
        backend='SteppedPads',
        expected_history=history,
        operations=[step.kind for step in e.chain],
        topology=stages,
        volume_mm3=sum(f.area * f.height for f in features),
        source_features_mm=[f.parameters() for f in features],
        offline_only=True,
        parameter_linkage='none',
        reference_skeleton=False,
        catia_verified=False,
        step_geometry_verified=False,
        stock_origin_mm=list(origin),
        display_sag_mm=sag,
        round_display=dict(shell_faces=len(mesh[4]), points=points, index_bytes=2 if points > 256 else 1),
    )
    return raw, info


def verify(raw, features, origin, constructor=False):
    """Read back every sketch, selected support, operation body and accumulated shell."""
    regions = read_regions(raw)
    e = Experiment(raw)
    stream = spec_stream.parse(e.s)
    spec = Features(e.s)
    book = objects(regions[20].payload)
    rd._wall_parameters(book)
    scopes, cells, _ = read_graph(regions[23].payload)
    by = {q.feature: q for q in scopes.values()}
    need(len(by) == len(scopes) == 10 + 8 * (len(features) - 1), 'Scope count')
    visible = [q for q in scopes.values() if q.flag]
    need(
        [q.feature for q in visible] == [9, 11, 13, e.chain[-1].result]
        and regions[26].payload == roster([q.body for q in visible])
        and regions[30].payload == body_modes.modes(e.s),
        'Visible result',
    )
    if not constructor:
        key80.inspect(raw)
        trace(raw)
        need(any(v.name == 'CATPreview' for v in regions.values()), 'Missing preview')

    def tag(k):
        return int.from_bytes(cells[k].details[-5:-1], 'little')

    stock = features[0]
    identifiers = [n.ident for n in e.nodes.values() if n and n.ident]
    need(len(set(identifiers)) == len(identifiers), 'Repeated feature identifier')
    results = []
    for i, (step, f) in enumerate(zip(e.chain, features, strict=True)):
        need(step.kind == f.kind == 'Pad' and step.serial_ok and step.scope_ok, 'Pad history')
        _sketch(spec, step, f)
        if constructor:
            end = step.sketch + 31
            if i:
                need(
                    [e.rows[end + j].kind for j in (1, 2, 3)] == ['FeatureFSUR', 'BrpRsur', 'ShortBrpLocation'],
                    'Support records',
                )
            pos = verify_position(e.s, replace(stream, rows=stream.rows[:end]), e.nodes, step.sketch)
            verify_radius(e.s, stream, e.nodes, sk=step.sketch, free_center=True, position=pos)
        profile = pocket.read_profile(e.s, e.rows[step.sketch + 6])
        sk, op, res = (by[n] for n in (step.sketch, step.operation, step.result))
        for role in ('StartLimit', 'EndLimit'):
            lim = e.link(step.operation, role, 'Limit')
            typ = e.rows[e.fields(lim)['Type']]
            need(
                typ.kind == 'PrismLimitType'
                and e.s[typ.offset : typ.end].endswith(
                    b'\x81\x92\x81' + spec_stream.ref(stream.words, 'PrismLimitType') + b'\x81\x81\x49'
                ),
                'Non-dimensional Pad',
            )
        (r,) = f.size
        if not i:
            placement.verify_cylinder(e, book, by, cells, f, origin, profile, False)
            top, bottom, *walls = op.nodes
        else:
            placement.check_limits(e, step.operation, 0, f.height)
            need(
                step.prior == prior.feature
                and op.inputs == (prior.serial, sk.serial)
                and res.inputs == (op.serial, prior.serial),
                'Pad inputs',
            )
            support = e.link(step.sketch + 2, 'GenerElts', 'FeatureFSUR')
            label = e.fields(support)['Label']
            location = e.fields(label)['_Support']
            need(
                (support, label, location) == (step.sketch + 32, step.sketch + 33, step.sketch + 34)
                and e.owners[label] == support
                and e.owners[location] == label
                and spec_stream.ref(e.w, 'Label') + integer(e.nodes[label].ident) + X('e8d41a37fe')
                in e.s[e.rows[support].offset : e.rows[support].end],
                'Face label chain',
            )
            need(
                e.fields(support)['Support'] == previous.feature
                and e.nodes[support].refs['Support'] == e.nodes[previous.feature].ident
                and e.rows[location].data == spec_stream.ref(e.w, '_SpecList') + vector(previous.feature),
                'Wrong supporting Pad',
            )
            row = e.rows[support]
            need(
                X('d4b8e8c01c37') + compact(previous.serial) + b'\xfe' in e.s[row.offset : row.end]
                and b'2(E,2)' in e.s[e.rows[location].offset : e.rows[location].end],
                'Unresolved top face',
            )
            anchor = by[support]
            (shell,), _ = counted(anchor.body, payload(book, anchor.body, 91))
            need(
                counted(shell, payload(book, shell, 97)) == ([tag(top)], b'\x03\xff\xff') and anchor.nodes[0] == top,
                'Wrong support sheet',
            )
            ((plane, outer),) = face_cycles(book, tag(top))
            need(set(map(tag, anchor.nodes[1:])) == {q[0] for q in outer}, 'Support edges')
            (curve,) = placement._sketch_curves(
                e, book, by, step.sketch, origin, ((f.x - r, f.x + r), (f.y - r, f.y + r)), plane_z=f.start
            )
            chart, u, v, radius = circle(book, curve)
            need(
                payload(book, chart, 39) == pack('<3dB2d', *origin, f.start, 0xEE, 1, 1)
                and tuple(profile) == (radius, u, v)
                and radius == r,
                'Boss sketch placement',
            )
            base, *walls, new_top = op.nodes
            shell = op.body
            for kind in (91, 101, 96):
                (shell,), _ = counted(shell, payload(book, shell, kind))
            need(
                counted(shell, payload(book, shell, 97))
                == ([tag(walls[1]), tag(walls[0]), tag(new_top), tag(base)], b'\x81\xff\xff'),
                'Incorrect Pad tool body',
            )
            need(cells[new_top].details[3:8] == pack('<IB', 1, ord('2')), 'Unlabelled top cap')
            ((floor, rim),) = face_cycles(book, tag(base))
            trim = res.nodes[0]
            need(
                floor == plane
                and cells[trim].parents == (top,)
                and cells[trim].owner == res.serial
                and face_cycles(book, tag(trim))
                == [(plane, outer), (plane, [(edge, b, a, c, 2) for edge, a, b, c, _ in rim])],
                'Shoulder trim',
            )
            need(set(res.nodes) == (set(prior.nodes) - {top}) | {trim, *walls, new_top}, 'Retained faces')
            top = new_top
        for wall, edge in zip(walls, reversed(sk.nodes), strict=True):
            ((surface, _),) = face_cycles(book, tag(wall))
            need(
                cells[wall].parents == (edge,)
                and cylinder(book, surface) == (f.x, f.y, f.start + f.height / 2, r, -f.height / 2, f.height / 2),
                'Pad wall',
            )
        for node, z in ((top, f.start + f.height), (base if i else bottom, f.start)):
            ((plane, rim),) = face_cycles(book, tag(node))
            need(
                payload(book, plane, 39) == pack('<3dB2d', 0, 0, z, 0xEE, 1, 1)
                and len(rim) == 2
                and all(sense == 7 and circle(book, c) == (plane, f.x, f.y, r) for *_, c, sense in rim),
                'Pad cap',
            )
        bounds = placement._solid_bounds(
            stock.x, stock.y, stock.start, *stock.size, *stock.size, f.start + f.height - stock.start
        )
        expected = {tag(n): n == bottom for n in res.nodes}
        need(len(expected) == len(res.nodes) == 4 + 3 * i, 'Face count')
        results.append(rd._shell(book, res.body, bounds, expected, 0))
        prior, previous = res, op
    return results, e
