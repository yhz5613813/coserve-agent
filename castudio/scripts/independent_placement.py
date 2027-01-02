"""Translate native sketch axes, extrusion limits and solid geometry together."""
from dataclasses import replace
from math import ulp
from struct import pack, unpack_from

from catre import cgm_circle, cgm_pad, construct, foundation
from catre.cgm_check import counted, decode_targets, face_cycles, lift, payload
from catre.circle_check import circle as read_arc
from catre.scope import need
from catre.sections import end_of

from independent_upper import set_limits


def axis_record(x, y, z=0):
    # XY references keep Z in the limits. A boss uses its supporting face's Z.
    return (bytes.fromhex('d540e8e007378a81e7e8e8e8e7e8') + foundation.scalar(x) + foundation.scalar(y)
            + (construct.scalar(z) if z else b'\xe8'))


def place_profile(profile, ctx, origin, start, stop, *, explicit_start=False, world_end=None):
    x, y, z = origin
    if x or y:
        support = profile['support']
        attrs = end_of(support, 7, len(support), 6)
        end = end_of(support, attrs, len(support), 7)
        data = support[attrs+6:end]
        need(data.count(axis_record(0, 0)) == 1, 'Unknown sketch basis')
        data = data.replace(axis_record(0, 0), axis_record(x, y))
        profile['support'] = construct.frame(5, support[6:attrs] + construct.frame(7, data) + support[end:])
    if z or world_end is not None:
        length = profile['length']
        need(length[-11] == 0xe6, 'Expected dimensional first limit')
        profile['length'] = length[:-11] + construct.scalar(z+stop if world_end is None else world_end) + length[-2:]
    if z + start or explicit_start:
        set_limits(profile, ctx, z+start)


def _check_bounds(data, limits):
    stored = unpack_from('<6f', data)
    need(all(lo <= a <= b <= hi
             for lo, hi, (a, b) in zip(stored[::2], stored[1::2], limits)),
         'Float32 bounding box clips geometry')


def _solid_bounds(x, y, z, a, b, height):
    data = pack('<6f', x-a-.1, x+a+.1, y-b-.1, y+b+.1, z-.1, z+height+.1)
    _check_bounds(data, ((x-a, x+a), (y-b, y+b), (z, z+height)))
    return data


def bounds(stock, origin, *, height=None):
    x, y, z = origin
    return _solid_bounds(x, y, z, stock.width/2, stock.depth/2, stock.height if height is None else height)


def translate(journal, stock, origin, *, separate_tool=None, result_height=None):
    x, y, z = origin
    # A raised Pad can no longer share its lower trimming curves with the
    # sketch on XY. Allocate the private plane and rim in the gap before Pad.
    if z:
        plane = next(r for r in journal.items if r.name == 'supportplane')
        i = next(i for i, r in enumerate(journal.items) if r.name == 'pad')
        rim = cgm_pad.Journal()
        rim.add('floor', plane.kind, data=plane.data, step=journal.items[i-1].tag+1)
        cgm_pad.box_curves(rim, 'floorc', 'floor', stock.width/2, stock.depth/2)
        need(rim.items[-1].tag < journal.items[i].tag, 'No room for Pad floor')
        journal.items[i:i] = rim.items
        journal.ids.update(rim.ids)
    floor = {'supportplane': 'floor', **{f'skc{i}': f'floorc{i}' for i in range(4)}}
    for i, row in enumerate(journal.items):
        if row.tag < journal.ids['supportplane']:
            continue  # Leave the three reference planes at the world origin.
        if separate_tool and row.name.startswith(separate_tool) and row.name != separate_tool+'result':
            continue  # Its sketch and prism are placed directly in world coordinates.
        refs, data = row.refs, row.data
        if z and row.tag >= journal.ids['pad']:
            refs = tuple(floor.get(r, r) for r in refs)
        if row.kind in (2, 14, 39, 40):
            a, b, c = unpack_from('<3d', data)
            local = row.kind in (2, 14) or row.name.endswith('supportplane')
            data = pack('<3d', x+a, y+b, c if local else z+c) + data[24:]
        elif row.kind == 91 and data[4]:
            if row.name.endswith('sketch'):
                a, b, c, d, lo, hi = unpack_from('<6f', data, 5)
                box = pack('<6f', a+x, b+x, c+y, d+y, lo, hi)
            else:
                box = bounds(stock, origin, height=result_height if row.name == 'solid' else None)
            data = data[:5] + box + data[29:]
        journal.items[i] = replace(row, refs=refs, data=data)


def place_pockets(journal, charts, pocket_origin):
    """Move each private sketch frame in XY and compensate its circle in local UV."""
    targets = {}
    planes = set()
    for prefix, center in charts.items():
        plane = prefix+'supportplane'
        planes.add(plane)
        for role, kind in [('supportplane', 39), ('origin', 2), ('u', 14), ('v', 14)]:
            targets[prefix+role] = (kind, pocket_origin)
        targets[prefix+'circle'] = (25, center)
    for i, row in enumerate(journal.items):
        if row.name not in targets:
            need(not planes.intersection(row.refs) or row.name.startswith(tuple(p+'support' for p in charts)),
                 'Pocket sketch plane shared with solid geometry')
            continue
        kind, xy = targets.pop(row.name)
        need(row.kind == kind and (kind != 25 or row.refs == (row.name.removesuffix('circle')+'supportplane',)),
             'Unexpected pocket sketch primitive')
        journal.items[i] = replace(row, data=pack('<2d', *xy)+row.data[16:])
    need(not targets, 'Incomplete pocket sketch frame')


def cylinder_journal(stock, sketch_origin, center, *, tool=False):
    """Keep the sketch on XY. Both cap circles use world XY on their own Z planes."""
    x, y, z = stock.x, stock.y, stock.start
    r, = stock.size
    if tool:
        j = cgm_pad.Journal()
        cgm_pad.support(j, 'support', 0xee, step=34)
    else:
        j = cgm_pad.base_journal()
    cgm_pad.axes(j)
    cgm_circle.profile(j, r, x, y)
    place_pockets(j, {'': center}, sketch_origin)
    j.add('floor', 39, data=pack('<3dB2d', 0, 0, z, 0xee, 1, 1))
    first = len(j.items)
    cgm_circle.cylinder_shell(j, r, stock.height, x, y)
    for i in range(first, len(j.items)):
        row = j.items[i]
        refs = tuple('floor' if k == 'supportplane' else k for k in row.refs)
        data = row.data
        if row.name in ('top', 'mantle'):
            data = data[:16] + pack('<d', z + unpack_from('<d', data, 16)[0]) + data[24:]
        j.items[i] = replace(row, refs=refs, data=data)
    if not tool:
        bbox = _solid_bounds(x, y, z, r, r, stock.height)
        cgm_pad.body(j, 'solid', 'domain', bbox=bbox)
    return j


def _sketch_curves(e, book, scopes, sketch, xy, limits, *, plane_z=0):
    """Follow the stored axes and each sketch edge independently of journal names."""
    def refs(tag, kind):
        return counted(tag, payload(book, tag, kind))[0]

    def curves(feature):
        wire, = refs(scopes[feature].body, 91)
        result = set()
        for edge in refs(wire, 92):
            _, _, left, right = decode_targets(edge, payload(book, edge, 94), 4)[0]
            pair = set()
            for incidence in (left, right):
                mapping, tag = refs(incidence, 6)
                need(tag in refs(mapping, 36), 'Sketch mapping points to another curve')
                pair.add(tag)
            need(len(pair) == 1, 'Sketch edge uses inconsistent endpoint curves')
            result.update(pair)
        return result

    axis, = (n for n in e.group('SketchSupport') if e.owners[n] == sketch)
    row = e.rows[axis]
    axis_bytes = axis_record(*xy, plane_z)
    need(axis_bytes in e.s[row.offset:row.end], 'Wrong absolute sketch origin')
    point, = (n for n in e.group('2DAxis_Origin') if e.owners[n] == axis)
    point_ref, = refs(scopes[point].body, 91)
    _, use = decode_targets(point_ref, payload(book, point_ref, 100), 2)[0]
    node, = refs(use, 5)
    need(payload(book, node, 2) == pack('<3d', *xy, plane_z), 'Incorrect sketch origin in CGM')
    for kind, direction in [('2DAxis_HDirection', (1, 0, 0)), ('2DAxis_VDirection', (0, 1, 0))]:
        n, = (n for n in e.group(kind) if e.owners[n] == axis)
        axis_curve, = curves(n)
        need(unpack_from('<6d', payload(book, axis_curve, 14)) == (*xy, plane_z, *direction), 'Wrong CGM axis')
    body = scopes[sketch].body
    _, tail = counted(body, payload(book, body, 91))
    _check_bounds(tail[5:29], (*limits, (plane_z, plane_z)))
    return curves(sketch)


def verify_stock_sketch(e, book, scopes, stock, origin, *, sketch=None):
    """A stock sketch stays on XY. A boss sketch lies on the supporting Pad face."""
    x, y, _ = origin
    limits = ((x-stock.width/2, x+stock.width/2), (y-stock.depth/2, y+stock.depth/2))
    z = 0 if sketch is None else origin[2]
    curves = _sketch_curves(e, book, scopes, sketch or e.chain[0].sketch, (x, y), limits, plane_z=z)
    need(len(curves) == 4, 'Expected four stored stock edges')
    planes = {decode_targets(c, payload(book, c, 24), 1)[0][0] for c in curves}
    plane, = planes
    need(unpack_from('<3dB2d', payload(book, plane, 39)) == (x, y, z, 0xee, 1, 1), 'Wrong stock sketch plane')
    edges = {lift(book, plane, c) for c in curves}
    expected = {((x+a, y+b, z), (x+c, y+d, z)) for (a,b), (c,d) in stock.edges()}
    need(edges == expected, 'Stored stock sketch does not match the Pad corners')


def verify_pocket(e, book, scopes, sketch, circle, cut, origin, pocket_origin):
    x, y, r = origin[0]+cut.x, origin[1]+cut.y, cut.radius
    curve, = _sketch_curves(e, book, scopes, sketch, pocket_origin, ((x-r, x+r), (y-r, y+r)))
    plane, u, v, radius = read_arc(book, curve)
    need(unpack_from('<3dB2d', payload(book, plane, 39)) == (*pocket_origin, 0, 0xee, 1, 1), 'Wrong sketch plane')
    need(tuple(circle) == (radius, u, v) and radius == cut.radius, 'Sketch definition and curve disagree')
    for zero, offset, target, size in zip(pocket_origin, (u, v), (x, y), (cut.base.width, cut.base.depth)):
        tolerance = 4*ulp(max(abs(zero), abs(offset), abs(target), size))
        need(abs(zero+offset-target) <= tolerance, 'Sketch center moved in world coordinates')


def verify_pocket_caps(book, cells, tool, result, cut, origin, openings):
    """Match the tool rims to the retained blind floor and every opening on each changed stock face."""
    def cycles(node):
        tag = int.from_bytes(cells[node].details[-5:-1], 'little')
        return face_cycles(book, tag)

    x, y, z = origin
    levels = (z+cut.start, z+(cut.base.height if cut.start else cut.depth))
    for side, node in enumerate((tool.nodes[0], tool.nodes[-1])):
        (plane, rim), = cycles(node)
        need(payload(book, plane, 39) == pack('<3dB2d', x, y, levels[side], 0xee, 1, 1)
             and len(rim) == 2 and all(sense == 7 and read_arc(book, arc) == (plane, cut.x, cut.y, cut.radius)
                                       for _, _, _, arc, sense in rim), 'Pocket cap mismatch')
        if not cut.through and side != bool(cut.start):
            need(node in result.nodes, 'Missing blind Pocket floor')
            continue
        openings[side].append([(edge, arc) for edge, _, _, arc, _ in rim])
        outer, *holes = cycles(result.nodes[side if cut.through else 0])
        need(outer[0] == plane and all(sense == 2 for _, loop in holes for *_, sense in loop)
             and [[(edge, arc) for edge, _, _, arc, _ in loop] for _, loop in holes] == openings[side],
             'Pocket opening trim mismatch')


def verify_circle_sketch(e, book, scopes, sketch, feature, sketch_origin, circle):
    x, y = feature.x, feature.y
    r, = feature.size
    curve, = _sketch_curves(e, book, scopes, sketch, sketch_origin, ((x-r, x+r), (y-r, y+r)))
    support, u, v, radius = read_arc(book, curve)
    need(payload(book, support, 39) == pack('<3dB2d', *sketch_origin, 0, 0xee, 1, 1)
         and tuple(circle) == (radius, u, v) and radius == r, 'Circular sketch mismatch')
    for zero, offset, target in zip(sketch_origin, (u, v), (x, y)):
        need(abs(zero+offset-target) <= 4*ulp(max(abs(zero), abs(offset), abs(target), r)), 'Circular center mismatch')
    return support


def verify_cylinder(e, book, scopes, cells, stock, sketch_origin, circle, explicit_start):
    """Check the stored sketch, cap planes, rims and Pad ancestry against world coordinates."""
    step = e.chain[0]
    sketch, pad, solid = (scopes[key] for key in (step.sketch, step.operation, step.result))
    need(step.kind == 'Pad' and pad.inputs == (sketch.serial,) and solid.inputs == (pad.serial,)
         and pad.nodes == solid.nodes and solid.flag == (len(e.chain) == 1) and not pad.flag, 'Invalid circular Pad history')
    need([cells[n].parents for n in pad.nodes] == [(), (), (sketch.nodes[1],), (sketch.nodes[0],)],
         'Incorrect cylinder rim ancestry')
    x, y, z = stock.x, stock.y, stock.start
    r, = stock.size
    top = z + stock.height
    check_limits(e, step.operation, z, top, explicit_start=explicit_start)
    support = verify_circle_sketch(e, book, scopes, step.sketch, stock, sketch_origin, circle)
    (domain,), tail = counted(solid.body, payload(book, solid.body, 91))
    need(tail[5:29] == _solid_bounds(x, y, z, r, r, stock.height)
         and counted(pad.body, payload(book, pad.body, 91))[0] == [domain], 'Circular Pad result mismatch')
    shell = domain
    for kind in (101, 96):
        (shell,), _ = counted(shell, payload(book, shell, kind))
    faces, senses = counted(shell, payload(book, shell, 97))
    tags = [int.from_bytes(cells[n].details[-5:-1], 'little') for n in pad.nodes]
    need(faces == [tags[3], tags[2], tags[0], tags[1]] and senses == b'\x81\xff\xff', 'Circular Pad face order')
    for face, level in zip(faces[2:], (top, z)):
        (plane, loop), = face_cycles(book, face)
        need(plane != support and payload(book, plane, 39) == pack('<3dB2d', 0, 0, level, 0xee, 1, 1)
             and len(loop) == 2 and all(sense == 7 and read_arc(book, arc) == (plane, x, y, r)
                                        for _, _, _, arc, sense in loop), 'Circular Pad cap mismatch')


def verify_pad(e, book, scopes, stock, origin, *, explicit_start=False):
    verify_prism(book, scopes[26].body, stock, origin, bounded=True)
    check_limits(e, 25, origin[2], origin[2]+stock.height, explicit_start=explicit_start)


def verify_prism(book, shell, stock, origin, *, bounded=False):
    x, y, z = origin
    limits = ((x-stock.width/2, x+stock.width/2), (y-stock.depth/2, y+stock.depth/2), (z, z+stock.height))
    for kind in (91, 101, 96):
        need(book[shell][0] == kind, 'Incorrect Pad body')
        (shell,), tail = counted(shell, book[shell][1])
        if kind == 91 and bounded:
            need(tail[5:29] == bounds(stock, origin), 'Translated Pad bounds')
    faces, _ = counted(shell, book[shell][1])
    vertices, sides = {}, set()
    for face in faces:
        (surface, loop), = face_cycles(book, face)
        corners = set()
        for _, u, v, curve, sense in loop:
            points = lift(book, surface, curve)
            for node, point in zip((u, v), points if sense == 7 else points[::-1]):
                # The top and side charts evaluate (x + w/2) and (x - w/2) + w.
                # Match each end to its source plane before testing incidence.
                corner = []
                for value, (lo, hi) in zip(point, limits):
                    side = int(value > (lo+hi)/2)
                    need(abs(value-(hi if side else lo)) <= 4*ulp(max(abs(lo), abs(hi))),
                         'Translated Pad corner differs from source')
                    corner.append(side)
                need(vertices.setdefault(node, corner) == corner, 'Inconsistent Pad vertex')
                corners.add(tuple(corner))
        need(len(corners) == 4 and len(loop) == 4, 'Expected a rectangular Pad face')
        sides.update((axis, values[0]) for axis, values in enumerate(zip(*corners)) if len(set(values)) == 1)
    need(len(vertices) == 8 and len(faces) == len(sides) == 6, 'Incomplete Pad')


def check_limits(e, operation, start, stop, *, explicit_start=False):
    for role, expected in [('EndLimit', stop), ('StartLimit', -start)]:
        limit = e.link(operation, role, 'Limit')
        if role == 'StartLimit' and expected == 0 and not explicit_start:
            need(e.nodes[e.fields(limit)['Length']] is None, 'Expected implicit zero limit')
        else:
            length = e.nodes[e.link(limit, 'Length', 'LENGTH')]
            need(length.value == expected, 'Translated extrusion limit mismatch')
