"""Read five radius observations independently on generated R21 blind plates only."""
from math import hypot, isclose, isfinite
from struct import unpack_from, pack

from .assembly import indexed
from .cgm_check import objects
from .check_document import read_regions
from .circle_check import circle, cylinder
from .graph import decode
from .lineage import serial_fields
from .profile_guard import sketch_paths
from .radius import parse_radius
from .scope import need
from .spec_stream import parse


def radius_slots(spec):
    """Return payload-relative tag offsets, not positions of matching doubles."""
    _, _, sk = sketch_paths(spec)['Pocket']
    stream = parse(spec)
    rows = {r.serial: r for r in stream.rows}
    fields = serial_fields(rows[sk], stream.words)
    solver = rows[fields['SolveManager']]
    need(solver.kind == 'SolveManager', 'solver class')
    links, _ = indexed(solver.data, stream.words, 'Constraints')
    need(len(links) == 1, 'ambiguous constraint')
    key, _ = links[0]
    info = parse_radius(spec, rows, stream.words, key)
    row = rows[info['circle']]
    need(key in fields['_FtrList'] and row.serial in fields['_FtrList'] and
         rows[key].kind == 'ConstraintDYS' and info['center'] == [0, 0], 'circle context')
    start, end = info['circle_value_span']
    need(end == start+9, 'variable circle field')
    value, stop = info['value_span']
    need(stop == value+9 and spec[value:stop] == b'\xe6'+pack('<d', info['stored'])
         and spec[start:start+9] == b'\xe6'+pack('<d', info['radius']), 'fixed scalar')
    return {'length': value, 'circle': start}


def depth_slot(spec):
    """Trace the Pocket end limit, requiring agreement of serials and object IDs."""
    pocket = sketch_paths(spec)['Pocket'][0]
    stream = parse(spec)
    rows = {r.serial: r for r in stream.rows}

    def node(row):
        return decode(spec, row.offset, row.end, stream.words)

    row = rows[pocket]
    for attr, kind in [('EndLimit', 'Limit'), ('Length', 'LENGTH')]:
        fields = serial_fields(row, stream.words)
        child = rows[fields[attr]]
        need(child.kind == kind and fields['_FtrList'].count(child.serial) == 1 and
             node(row).refs[attr] == node(child).ident, 'depth link')
        row = child
    item = node(row)
    pos = item.payload
    need(item.role == 'Depth' and pos is not None and
         spec[pos-1:pos+8] == b'\xe6'+pack('<d', item.value), 'depth scalar')
    return pos


def cgm_dimensions(raw, height=16):
    book = objects(raw)
    walls = [cylinder(book, tag) for tag, (kind, _) in book.items() if kind == 40]
    rings = [circle(book, tag) for tag, (kind, _) in book.items() if kind == 25]
    need(len(walls) == 1 and len(rings) == 3, 'expected one cutter and three circles')
    x, y, z, r, low, high = walls[0]
    need((x, y) == (0, 0) and all(t[1:] == (x, y, r) for t in rings), 'CGM radius conflict')
    need(z == -low == high and 0 < high-low < height, 'cylinder depth')
    return r, high-low


def position_table(scene, counts):
    """Read the fixed-size vertex count and the two-bit prefix stream."""
    magic = bytes.fromhex('ffff020001')
    need(scene.count(magic) == 1, 'point table')
    i = scene.index(magic)+len(magic)
    n, m = unpack_from('BB', scene, i)
    need((n, m) == counts and scene[i+2:i+6] == bytes(4), 'point counts')
    i += 6
    table = scene[i:i+(n+3)//4]
    i += len(table)
    size = scene[i]
    need(size < 255, 'long point table')
    i += 1
    end = i+size*4
    prev, points = (), []
    for j in range(n):
        code = (table[j//4] >> (2*(j%4))) & 3
        need(code != 1 and (j or not code), 'point prefix')
        k = (0, None, 2, 1)[code]
        prev = prev[:k] + unpack_from('<'+'f'*(3-k), scene, i)
        i += (3-k)*4
        points.append(prev)
    need(i == end and all(isfinite(x) for pt in points for x in pt), 'position extent')
    return points, m


def single(value):
    return unpack_from('<f', pack('<f', value))[0]


def corners(stock):
    x, y, z = stock
    return {(a, b, h) for a in (-single(x/2), single(x/2))
            for b in (-single(y/2), single(y/2)) for h in (0, single(z))}


def scene_dimensions(scene, stock=(140, 80, 16)):
    """Decode both rings and the stock corners."""
    points, m = position_table(scene, (104, 96))
    levels = sorted({z for _, _, z in points[:m]})
    need(len(levels) == 2 and levels[0] == 0 and levels[1] > 0, 'rim planes')
    rims = [{(x, y) for x, y, z in points[:m] if z == h} for h in levels]
    need(len(rims[0]) == m//2 and rims[0] == rims[1], 'rim pairing')
    r = max(x for x, _ in rims[0])
    need(r > 0 and all(isclose(hypot(x, y), r, abs_tol=0, rel_tol=2e-7)
                       for x, y in rims[0]), 'scene radius conflict')
    need(set(points[m:]) == corners(stock), 'plate corners')
    return r, levels[1]


def rep_dimensions(raw, height=16):
    """Read both cylindrical faces and four arc descriptors in SurfacicReps."""
    need(raw[0] == 255 and unpack_from('<I', raw, 1)[0] == len(raw), 'rep size')
    i, walls, arcs = 14, [], []
    for _ in range(9):
        size = unpack_from('<H', raw, i+4)[0]
        need((size, raw[i+6:i+8]) in ((2, b'32'), (26, b'33')), 'face type')
        if size == 26:
            walls.append(unpack_from('>6f', raw, i+8))
        i += size+47
    for _ in range(18):
        size = unpack_from('<H', raw, i+5)[0]
        need(raw[i] == 96 and (size, raw[i+7:i+9]) in ((2, b'36'), (18, b'37')), 'edge type')
        if size == 18:
            arcs.append(unpack_from('>4f', raw, i+9))
        i += size+9
    need(len(walls) == 2 and len(arcs) == 4, 'surface counts')
    r = arcs[0][3]
    depth = max(a[2] for a in arcs)
    need(isfinite(r) and r > 0 and 0 < depth < single(height) and
         walls == [(0, 0, depth/2, 0, 0, -r)]*2 and
         sorted(arcs) == [(0, 0, 0, r)]*2 + [(0, 0, depth, r)]*2, 'surface conflict')
    return r, depth


def measure(raw, *, stock=(140, 80, 16)):
    """Dimension agreement only. Never infers a successful native edit."""
    r = read_regions(raw)
    spec = r[16].payload
    values = {k: unpack_from('<d', spec, pos+1)[0] for k, pos in radius_slots(spec).items()}
    depths = {'limit': unpack_from('<d', spec, depth_slot(spec))[0]}
    cache = read_regions(r[36].payload)
    values['cgm'], depths['cgm'] = cgm_dimensions(r[20].payload, stock[2])
    values['scene'], depths['scene'] = scene_dimensions(cache[12].payload, stock)
    values['surfaces'], depths['surfaces'] = rep_dimensions(cache[13].payload, stock[2])

    def matches(samples, target):
        display = single(target)
        return samples['cgm'] == target and samples['scene'] == samples['surfaces'] == display

    radius, depth = values['length'], depths['limit']
    need(0 < radius < min(stock[:2])/2 and 0 < depth < stock[2], 'invalid dimensions')
    return dict(radius_mm=values, depth_mm=depths,
                consistent_radii=values['circle'] == radius and matches(values, radius),
                consistent_depths=matches(depths, depth), native_edit_verified=False)
