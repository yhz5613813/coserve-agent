"""Read-only cross-check of one blind circular Pocket in an R21 solid chain."""
from hashlib import sha256
import json
from math import hypot
from pathlib import Path
from struct import pack, unpack
import sys

from catre.cgm_check import counted, decode_targets, face_cycles, objects, payload
from catre.check_document import read_regions
from catre.circle_check import read_cylinder
from catre.foundation import compact
from catre.pocket import read_profile
from catre.scope import need, read_graph
from catre.spec_stream import ref
from tools import lineage70
from tools.hole58 import closure
from tools.mixed55 import Experiment
from tools.roster48 import DEV


def location(data, base, prefix, field):
    token = prefix + field
    need(data.count(token) == 1, 'missing or ambiguous reference')
    start = base + data.index(token) + len(prefix)
    return [start, start + len(field)]


def operands(e, step, profile):
    """Absolute file intervals, excluding key and numeric tags."""
    op = step.operation
    prior, key = e.fields(op)['ResultIN']
    need(key == 'ResultOUT', 'indirect input')
    value, offset = e.value(op)

    def body(i):
        row = e.rows[i]
        return row.data, e.base + row.link_end - 1 - len(row.data)

    def oid(label, serial):
        return location(value, offset, ref(e.w, label) + b'\x80', pack('<I', e.nodes[serial].ident))

    return dict(input_oid=oid('ResultIN', step.prior), output_oid=oid('ResultOUT', step.result),
                profile_oid=oid('Profile', profile),
                previous_op=location(*body(op), ref(e.w, 'ResultIN') + b'\xfd', compact(prior)),
                indexed_sketch=location(*body(profile), ref(e.w, 'ProfileList') + b'\x82\x81',
                                        compact(step.sketch)))


def arc_span(book, edge):
    """Read the curve parameters of a type 94 edge directly from its type 6 endpoints."""
    (_, _, lo, hi), _ = decode_targets(edge, payload(book, edge, 94), 4)
    points = []
    for endpoint in (lo, hi):
        (_, curve), data = counted(endpoint, payload(book, endpoint, 6))
        payload(book, curve, 25)
        u, a, v, b = unpack('<dIdI', data)
        need(a == b == 1 and u == v, 'arc point')
        points.append(u)
    return points


def trace(raw):
    """Check both the input and result of the sole Pocket, including hidden stages."""
    e = Experiment(raw)
    e.run()
    step, = [v for v in e.chain if v.kind == 'Pocket']
    op, sk = step.operation, step.sketch
    profile = e.link(op, 'Profile', 'Profile')
    circle, = [i for i in e.groups[sk] if e.rows[i].kind == '2DCircle']
    radius, x, y = read_profile(e.s, e.rows[circle])
    length = e.length(e.link(op, 'EndLimit', 'Limit'), 'Length', 'Depth')
    spans = operands(e, step, profile)
    spans['depth'] = [length['offset'], length['offset'] + 8]
    regions = read_regions(raw)
    cgm, history = regions[20].payload, regions[23]
    book = objects(cgm)
    scopes, cells, _ = read_graph(history.payload)
    by_feature = {s.feature: s for s in scopes.values()}
    need(len(by_feature) == len(scopes), 'ambiguous feature history')
    prior, sketch, tool, result = [by_feature[k] for k in (step.prior, sk, op, step.result)]
    need(tool.inputs == (prior.serial, sketch.serial) and
         result.inputs == (tool.serial, prior.serial), 'Pocket scope inputs')

    def tag(i):
        detail = cells[i].details
        need(detail[-9:-5] == b'\x01\0\x04\0' and detail[-1] == 0, 'cell target')
        return int.from_bytes(detail[-5:-1], 'little')

    def shell(scope):
        t = scope.body
        for kind in (91, 101, 96):
            t, = counted(t, payload(book, t, kind))[0]
        faces = counted(t, payload(book, t, 97))[0]
        need(len(faces) == len(set(faces)) and sorted(faces) == sorted(map(tag, scope.nodes)),
             'Pocket shell membership')
        return set(scope.nodes)

    def parent(i):
        p, = cells[i].parents
        start = history.offset + cells[i].offset + 16
        spans['parent_' + str(i)] = [start, start + 4]
        return p

    old, cutter, new = map(shell, (prior, tool, result))
    need(not old & cutter and all(cells[i].owner == tool.serial for i in cutter),
         'Pocket tool ownership')
    removed, = old - new
    changed, = new - old - cutter
    cap, = cutter - new
    floor, = [i for i in cutter & new if not cells[i].parents]
    need(not cells[cap].parents and cells[changed].owner == result.serial and
         cells[changed].details[0] == 1 and parent(changed) == removed, 'skipped entry trim')
    walls = sorted(cutter - {floor, cap})
    pairs = sorted((parent(i), i) for i in walls)
    need(len(pairs) == 2 and [p for p, _ in pairs] == sorted(sketch.nodes), 'arc parents')
    # Compare each arc independently of tool face order, even when both parents are valid.
    def edges(i):
        (_, cycle), = face_cycles(book, tag(i))
        return {edge for edge, *_ in cycle}

    intervals = []
    for generator, face in pairs:
        bottom, = edges(face) & edges(cap)
        top, = edges(face) & edges(floor)
        span = arc_span(book, tag(generator))
        need(arc_span(book, bottom) == span == arc_span(book, top), 'crossed arc intervals')
        intervals.append(span)
    # Now verify the wire, cylinder, rims and seam incidence against the full roster.
    wall = dict(pairs)
    first, second = sketch.nodes
    shape = read_cylinder(cgm, sketch.body, tool.body, None, list(map(tag, sketch.nodes)),
                          list(map(tag, [floor, cap, wall[second], wall[first]])))
    need((x, y) == shape['center'] and radius == shape['radius'] and
         length['mm'] == shape['height'], 'Pocket dimensions')

    def loops(i):
        t = tag(i)
        plane, *ids = counted(t, payload(book, t, 95))[0]
        return plane, {k: set(edges) for k, (_, edges) in zip(ids, face_cycles(book, t), strict=True)}

    before, old_loops = loops(removed)
    after, new_loops = loops(changed)
    support, disk = loops(cap)
    need(before == after == support and old_loops.keys() < new_loops.keys(), 'entry loop reuse')
    opening, = new_loops.keys() - old_loops.keys()
    rim, = disk.values()
    reverse = {(edge, b, a, curve, 2) for edge, a, b, curve, sense in rim if sense == 7}
    need(len(reverse) == 2 and new_loops[opening] == reverse, 'entry rim orientation')
    return dict(operation=op, profile=profile, sketch=sk, circle=circle, prior=step.prior,
                result=step.result, previous_op=e.fields(op)['ResultIN'][0],
                input_oid=e.nodes[step.prior].ident, output_oid=e.nodes[step.result].ident,
                center_mm=[x, y], radius_mm=radius, depth_mm=length['mm'],
                entry=[removed, changed], cap=cap, floor=floor, walls=[list(p) for p in pairs],
                arc_intervals_mm=intervals,
                carried=sorted(old & new), scopes=[prior.serial, sketch.serial, tool.serial, result.serial],
                opening=opening, markers=list(step.markers), spans=spans)


def controls(raw, row):
    """Change references or depth in memory. All graphics and CGM stay byte-identical."""
    e = Experiment(raw)
    _, cells, _ = read_graph(read_regions(raw)[23].payload)
    old, new = row['entry']
    prior, = cells[old].parents
    (a, left), (b, right) = row['walls']
    edits = {
        'skipped_solid': [('input_oid', pack('<I', e.nodes[e.chain[0].result].ident))],
        'skipped_operation': [('previous_op', compact(e.chain[-3].operation))],
        'other_sketch': [('indexed_sketch', compact(e.chain[-2].sketch))],
        'skipped_trim': [('parent_' + str(new), pack('<I', prior))],
        'crossed_halves': [('parent_' + str(left), pack('<I', b)),
                           ('parent_' + str(right), pack('<I', a))],
        'wrong_depth': [('depth', pack('<d', row['depth_mm'] + 1))],
    }
    rejected = {}
    for key, patches in edits.items():
        bad = raw
        for name, patch in patches:
            lo, hi = row['spans'][name]
            need(len(patch) == hi - lo and bad[lo:hi] != patch, 'invalid control')
            bad = bad[:lo] + patch + bad[hi:]
        if key in ('skipped_trim', 'crossed_halves', 'wrong_depth'):
            lineage70.trace(bad)
        try:
            trace(bad)
        except ValueError as exc:
            rejected[key] = dict(fields=[name for name, _ in patches], reason=str(exc))
        else:
            raise ValueError('accepted ' + key)
    return rejected


def display(raw, row):
    from catpart.geometry.export import export_mesh_with_faces
    _, vertices, _, groups = export_mesh_with_faces(raw)
    x, y = row['center_mm']
    rims = {i for i, (u, v, _) in enumerate(vertices) if abs(hypot(u-x, v-y)-row['radius_mm']) < 1e-5}
    low, high = [{vertices[i][:2] for i in rims if abs(vertices[i][2]-z) < 1e-5}
                 for z in (0, row['depth_mm'])]
    need(low == high and len(low) * 2 == len(rims) and len(low) >= 3, 'display rims')
    patches = []
    for group in groups:
        points = {k for triangle in group.triangles for k in triangle}
        if points and points <= rims:
            patches.append((group.face_id, len(group.triangles), min(vertices[i][2] for i in points)))
    need(sorted(n for _, n, z in patches if abs(z) < 1e-5) == [len(low)] * 2 and
         [n for _, n, z in patches if abs(z-row['depth_mm']) < 1e-5] == [len(high)-2],
         'display half walls and floor')
    return dict(points_per_rim=len(low), faces=[p[0] for p in patches])


def compare(older, updated, row):
    """Observed deltas across the two revisions. Report exact file bytes for every difference."""
    a, b = Experiment(older), Experiment(updated)
    before, after = read_regions(older), read_regions(updated)
    for k in (20, 23):
        need(before[k].payload == after[k].payload, 'geometry/history delta')

    def bodies(e, i):
        link = e.rows[i]
        return e.value(i), (link.data, e.base + link.link_end - 1 - len(link.data))

    records = []
    for key in ('sketch', 'operation'):
        root = row[key]
        group = closure(a, root)
        need(group == closure(b, root) and not set(group) & set(records), 'ownership changed')
        records.extend(group)
    roster = (ref(a.w, '_FtrList'), ref(b.w, '_FtrList'))
    markers = {row['spans'][name][1]+1 for name in ('input_oid', 'output_oid')}
    delta = dict(values=[], links=[])
    for i in records:
        for name, (old, start), (new, other) in zip(delta, bodies(a, i), bodies(b, i), strict=True):
            need(start == other and len(old) == len(new), 'shifted record')
            for pos, (x, y) in enumerate(zip(old, new)):
                if x != y:
                    if start+pos in markers:
                        need(name == 'values' and old[pos-1] == 0xe8 and
                             (x, y) in ((0xc4, 0xd4), (0xc8, 0xd8)), 'unexpected marker change')
                    else:
                        need((old[pos:pos+1], new[pos:pos+1]) == roster, 'unexpected key change')
                    delta[name].append([i, start+pos, x, y])
    return dict(records=len(records), same_cgm=True, same_history=True, **delta)


def audit(folder):
    samples, saves = {}, []
    for digest, _, _ in DEV[3:5]:
        raw = (folder/digest).read_bytes()
        need(sha256(raw).hexdigest() == digest, 'input digest')
        saves.append(raw)
        prior = lineage70.trace(raw)
        row = trace(raw)
        need(len(prior['stages']) == 5 and set(prior['surviving']) <= set(row['carried']),
             'lost Hole face')
        samples[digest] = dict(row, hole_faces=len(prior['surviving']),
                               controls=controls(raw, row), display=display(raw, row))
    return dict(samples=samples, changes=compare(*saves, row))


if __name__ == '__main__':
    print(json.dumps(audit(Path(sys.argv[1])), indent=2, allow_nan=False))
