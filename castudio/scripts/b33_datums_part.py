"""Join a datum skeleton to a freshly generated solid. Internal experiment.

`attach(base, skeleton)` takes a document just written by the catre generator and a skeleton as
described in `b33_datums.py`. It returns the new document and a description of every datum. All
objects, geometry and history of the solid stay as they are. Only the part changes, because it
lists the sets. The drawing cache does not contain the datums.

The base is recognized by the layout of its streams, not by a release name. Any other layout is
refused, also that of documents saved by V5-6R2023. Release texts and version numbers of the base
are kept. The results have only been opened, edited and saved in V5-6R2023 SP4. The datums do not
drive the solid. Keep the output outside application packages.

Import only after selecting the isolated checkout, like `independent_writer.py`.
"""
import struct

from catre import archive, check_document

import b33_datums as datums
from b33_datums import frame, integer, need, u32
from b33_datums_layout import FAMILIES, METHODS
import b33_datums_reader as reader


def u32_at(data, at):
    return struct.unpack_from('<I', data, at)[0]


# --- Specification -----------------------------------------------------------------------

def lift(payload, product):
    """Load a generated specification. Returns the Spec, identifiers of part and product, and the part planes."""
    source = reader.Features(payload)
    rows = list(source.rows.values())
    need([r.serial for r in rows] == list(range(1, len(rows) + 1)), 'expected consecutive objects')
    need(rows[1].kind == 'MechanicalPart', 'expected a part')
    # The catalog manager comes first, outside the type table. Short attribute records have no type either.
    objects, kinds = [r for r in rows[1:] if r.type], [None] * len(source.types)
    for r in objects:
        need(kinds[r.type - 1] in (None, r.kind), f'{r.kind}: type of another object')
        kinds[r.type - 1] = r.kind
    need(all(r.tick is not None for r in objects), 'expected a document that was never edited')
    ticks = [r.tick for r in objects]
    for r in objects:
        if r.raw[0][6] == 0:
            need(r.end[-6] == 0x80, 'unexpected object end')
            ticks.append(int.from_bytes(r.end[-5:], 'little'))
    # The product has a feature list of its own, whose identifiers must stay free as well.
    outer = reader.Features(product).rows
    used = [r.ident for r in (*objects, *outer.values()) if r.ident and r.ident < 2**31]
    planes = {r.role.removesuffix('-plane'): (r.serial, r.ident) for r in rows
              if r.kind == 'GSMPlane' and r.role.removesuffix('-plane') in datums.PART_PLANES}
    need(set(planes) == set(datums.PART_PLANES), 'the part has not all three planes')
    # The closing byte is the same for all lengths of a document.
    marks = {r.end[-1] for r in rows if r.kind == 'LENGTH'}
    need(len(marks) == 1, 'lengths end differently')
    spec = datums.Spec(
        head=source.head, words=list(source.words), kinds=kinds, descriptors=list(source.types),
        objects=[r.raw[0] for r in rows], links=[r.raw[1] for r in rows], visuals=[source.display],
        serial=len(rows) + 1, ident=max(used) + 1, tick=max(ticks) + 1, group=rows[1].group, mark=marks.pop(),
        versions=source.versions())
    return spec, rows[1].ident, outer[2].ident, planes


def split_object(item):
    """Lead byte, header, values and end of an object record."""
    head_end = 7 + u32_at(item, 9)
    value_end = head_end + u32_at(item, head_end + 2)
    return item[6:7], item[13:head_end], item[head_end + 6:value_end], item[value_end:]


def join_object(lead, head, values, end):
    return frame(5, lead + frame(6, head) + frame(7, values) + end)


def replace_once(data, old, new, what):
    need(data.count(old) == 1, f'{what}: expected exactly one occurrence')
    return data.replace(old, new)


def register(spec, part, roots):
    """Hang the sets under the part and give the part the next identifier, as B33 does."""
    part_ident = spec.take('ident')
    lead, head, values, end = split_object(spec.objects[1])
    head = replace_once(head, integer(part), integer(part_ident), 'part identifier')
    key = spec.ref('_FtrList')
    at = values.index(key + b'\x80') + len(key)
    need(values[at + 5:at + 10] == bytes.fromhex('e8f41a37fe'), 'unexpected part member field')
    values = values[:at] + integer(roots[-1][1]) + values[at + 5:]
    spec.objects[1] = join_object(lead, head, values, end)

    link = spec.links[1]
    inner = link.index(b'|\x0a')
    data = link[inner + 6:]
    start = data.index(key) + len(key)
    count, at = reader.compact(data, start)
    need(data[at] == 0x81, 'unexpected part member list')
    at += 1
    members = []
    for _ in range(count):
        serial, at = reader.compact(data, at)
        need(data[at] == 0x80, 'part member without identifier')
        members.append((serial, u32_at(data, at + 1)))
        at += 5
    data = data[:start] + datums.listing(members + roots) + data[at:]
    spec.links[1] = frame(9, link[6:inner] + frame(10, data))
    return part_ident


# --- Dependent streams ----------------------------------------------------------------------

def number_at(data, at):
    """Counter of the geometry stream header."""
    if data[at] >= 0x80:
        return data[at] - 0x80, at + 1
    if data[at] == 8:
        return data[at + 1], at + 2
    if data[at] == 0x10:
        return data[at + 1] * 256, at + 2
    need(data[at] == 0x18, 'unknown geometry counter')
    return struct.unpack_from('<H', data, at + 1)[0], at + 3


def number_bytes(n):
    """Only the nonzero bytes are stored, after a mark that tells which ones follow."""
    need(n < 65536, 'too many geometry records for the observed layout')
    low, high = n % 256, n // 256
    if n < 128:
        return bytes([0x80 + n])
    return bytes([8, low]) if not high else bytes([0x10, high]) if not low else bytes([0x18, low, high])


def add_geometry(payload, items):
    """Append records and list the new bodies. Returns the stream and the written bodies."""
    need(payload[:1] == b'\1' and u32_at(payload, 1) == len(payload) - 5, 'unexpected geometry stream')
    start = 5
    for _ in range(2):  # Release texts, kept as they are.
        start += 4 + u32_at(payload, start)
    need(payload[start:start + 2] == b'\xb5\x77', 'geometry is not in the generated layout')
    # Bodies of the solid hold no level. Those of sketches and part planes name that of the document.
    levels = {r.data[-2:] for r in reader.Geometry(payload).records.values() if r.kind == datums.BODY} - {b'\xff\xff'}
    need(len(levels) == 1, 'bodies of different software levels')
    count, at = number_at(payload, start + 2)
    shown, at = number_at(payload, at)
    bodies = []
    for _ in range(shown):
        tag, at = number_at(payload, at)
        bodies.append(tag)
    middle = payload[at:at + 5]
    size = u32_at(payload, at + 9)
    records = payload[at + 13:at + 13 + size]
    footer = payload[at + 13 + size:]
    need(middle == bytes.fromhex('1700a8067a') and u32_at(payload, at + 5) == len(footer) - 12
         and footer[:1] == b'\x80', 'unexpected geometry index')
    last, tail = number_at(footer, 1)
    data, added, last, written = datums.geometry([p.datum for p in items], last, levels.pop())
    bodies += [body for body, _ in written]
    end = b'\x80' + number_bytes(last) + footer[tail:]
    head = b'\xb5\x77' + number_bytes(count + added) + number_bytes(len(bodies)) + b''.join(map(number_bytes, bodies))
    content = (payload[5:start] + head + middle + u32(len(end) - 12) + u32(len(records) + len(data))
               + records + data + end)
    return b'\1' + u32(len(content)) + content, written


def add_history(payload, items, written, planes, solid, epoch):
    """One history step per datum with its topological cells, linked to the steps it depends on."""
    need(payload[:3] == b'\x0d\0\1', 'history is not in the generated layout')
    at, groups = 7, []
    for kind in (2, 3):
        count = u32_at(payload, at)
        at, start = at + 4, at + 4
        keys = {}
        for _ in range(count):
            tag, key, size = struct.unpack_from('<HII', payload, at)
            need(tag == kind, 'unexpected history record')
            keys[key] = payload[at + 10:at + 10 + size]
            at += 10 + size
        groups.append((count, payload[start:at], keys))
    (steps, step_data, step_keys), (cells, cell_data, cell_keys) = groups
    key = max([*step_keys, *cell_keys]) + 1
    by_feature = {u32_at(r, 11): k for k, r in step_keys.items()}
    source = {name: by_feature[serial] for name, serial in planes.items()}
    tick = max(u32_at(r, 5) for r in step_keys.values())
    for placed, (body, parts) in zip(items, written):
        datum, tick, step = placed.datum, tick + 1000, key
        source[datum.key] = step
        record = struct.pack('<BIIHIBI', 0, epoch, tick, 4, placed.serial, 1, len(parts))
        record += b''.join(u32(step + 1 + i) for i in range(len(parts))) + struct.pack('<HHHI', 0, 1, 4, body)
        record += struct.pack('<H', len(datum.refs)) + b''.join(u32(source[r]) for r in datum.refs) + bytes(4)
        step_data += struct.pack('<HII', 2, step, len(record)) + record
        for i, (tag, label) in enumerate(parts, 1):
            role = b'' if label is None else struct.pack('<IB', 1, 48 + label)
            record = struct.pack('<IHBH', step, 0, 0, len(role)) + role
            record += struct.pack('<HBHHHIB', 0, 1, 0, 1, 4, tag, 0)
            cell_data += struct.pack('<HII', 3, step + i, len(record)) + record
        key += 1 + len(parts)
        steps, cells = steps + 1, cells + len(parts)
    # The header names the step of the final solid in all compared native files. The generator uses another number.
    return payload[:3] + u32(by_feature[solid]) + u32(steps) + step_data + u32(cells) + cell_data + payload[at:]


def add_visible(payload, bodies):
    count = u32_at(payload, 0)
    need(len(payload) == 4 + 4*count + 16 and payload[4 + 4*count:] == bytes(16), 'unexpected list of visible bodies')
    return u32(count + len(bodies)) + payload[4:4 + 4*count] + b''.join(map(u32, bodies)) + bytes(16)


def vectors(payload):
    out, at = [], 0
    while at < len(payload):
        need(len(out) != 8 or u32_at(payload, at) == 7, 'unexpected mode tables')
        if len(out) == 8:
            out.append(7)
            at += 4
            continue
        count = u32_at(payload, at)
        need(at + 4 + 4*count <= len(payload), 'unexpected mode vector')
        out.append(list(struct.unpack_from(f'<{count}i', payload, at + 4)))
        at += 4 + 4*count
    return out


def add_modes(payload, items, roots, part, new_part):
    """Register sets as roots and datums as their members. Also returns the solid shown by the body."""
    table = vectors(payload)

    def build(rows):
        return b''.join(u32(r) if type(r) is int else struct.pack(f'<I{len(r)}i', len(r), *r) for r in rows)

    need(len(table) == 16 and build(table) == payload and table[1] == [2, 3] and table[5][0] == part,
         'unexpected mode tables')
    solid = table[2][-1]
    sets = [serial for serial, _ in roots]
    table[1] = [2, *sets, 3]
    for i in (2, 3, 4):
        table[i] = [table[i][0], *[-1]*len(sets), *table[i][1:]]
    ids = table[5]
    table[5] = [new_part, *[ident for _, ident in roots], *ids[1:], *[p.ident for p in items]]
    table[6] += [p.serial for p in items]
    table[7] += [p.owner for p in items]
    return build(table), solid


def add_references(payload, added):
    """Raise the use counts of the feature catalogs in the document properties."""
    mark, done = b'\xe0\x03\0\0\0\0"', set()
    data, at = bytearray(payload), payload.find(b'\xe0\x03\0\0\0\0"')
    while at >= 0:
        size, start = u32_at(payload, at + 7), at + 11
        end = start + 3*size
        need(set(payload[start:end:3]) == {0x3b} and set(payload[start + 1:end:3]) == {1}
             and payload[end:end + 13] == bytes.fromhex('9f22000000002200000000') + b'#'[:1] + payload[end + 12:end + 13],
             'unexpected document reference')
        raw = payload[start + 2:end:3]
        for family, count in added.items():
            if raw[2:18] == bytes.fromhex(FAMILIES[family][0]):
                need(family not in done, 'ambiguous feature catalog')
                done.add(family)
                struct.pack_into('<I', data, end + 12, u32_at(payload, end + 12) + 2*count)
        at = payload.find(mark, end)
    need(done == set(added), 'missing feature catalog in the document properties')
    return bytes(data)


# --- Document ----------------------------------------------------------------------------------

def rebuild(data, changes):
    """Pack a generated document again with new contents, given by region number."""
    regions = check_document.read_regions(data)
    low, high = struct.unpack_from('>II', regions[2].times)
    entries = [archive.Entry(r.name, r.parent, changes.get(i, r.payload) if r.kind == 2 else None, r.marker)
               for i, r in regions.items()]
    return archive.pack(entries, regions[2].name, low + (high << 32))


def locate(regions, streams):
    """Region number of each stream."""
    index = {}
    for name, content in streams.items():
        found = [i for i, r in regions.items() if r.kind == 2 and r.payload == content]
        need(len(found) == 1, f'expected one {name} stream')
        index[name] = found[0]
    return index


def attach(base, skeleton):
    """Return a new document with the solid of `base` and the sets of `skeleton`, and what it contains."""
    sets = datums.resolve(skeleton)
    need(sets, 'the skeleton is empty')
    regions = check_document.read_regions(base)
    need(rebuild(base, {}) == base, 'container is not understood completely')
    stream = reader.streams(base)
    index = locate(regions, stream)

    spec, part, product, planes = lift(stream['spec'], stream['product'])
    placed, roots = datums.append_sets(spec, sets, planes=planes)
    new_part = register(spec, part, roots)
    geometry, written = add_geometry(stream['geometry'], placed)
    modes, solid = add_modes(stream['modes'], placed, roots, part, new_part)
    changes = {
        'product': replace_once(stream['product'], integer(product), integer(new_part + 1), 'product identifier'),
        'spec': spec.dump(), 'geometry': geometry, 'modes': modes,
        'history': add_history(stream['history'], placed, written, {k: n for k, (n, _) in planes.items()}, solid, spec.group),
        'visible': add_visible(stream['visible'], [body for body, _ in written])}
    properties = next(i for i, r in regions.items() if r.name == 'CATDocumentProperty')
    added = {'mechanical': len(roots), 'shape': 2*len(placed),
             'literal': sum(len(METHODS[p.datum.method][4]) for p in placed)}
    result = {index[name]: data for name, data in changes.items()}
    result[properties] = add_references(regions[properties].payload, {k: n for k, n in added.items() if n})
    output = rebuild(base, result)
    found = check(output, base, skeleton)
    return output, dict(reference_skeleton=True, skeleton_drives_solid=False, base_release=found.spec.release,
                        datums=describe(sets, placed))


def describe(sets, placed):
    """Where to find each datum in CATIA, its editable lengths in mm and its geometry.

    Set and name identify a datum for good. `object` is its number in this file, which CATIA may change
    when it saves. Parameters have the names stored in the file. `label` is the full text of a
    shortened name.
    """
    out, serials = [], {p.datum.key: p.serial for p in placed}
    parts = {'point': ('at',), 'line': ('origin', 'direction', 'length'), 'plane': ('origin', 'u', 'v')}
    for title, members in sets:
        for d in members:
            shape = dict(zip(parts[d.kind], (d.shape,) if d.kind == 'point' else d.shape))
            if d.kind == 'plane':
                # CATIA may choose other in-plane directions when it updates a normal plane.
                shape = dict(origin=d.shape[0], normal=datums.unit(datums.cross(*d.shape[1:])))
            names = METHODS[d.method][4] if d.values else ()
            out.append(dict(id=d.key, set=title, name=d.name, label=d.label, type=d.kind, method=d.method, inputs=list(d.refs),
                            parameters_mm=dict(zip(names, d.values)), object=serials[d.key], **shape))
    return out


def check(output, base, skeleton):
    """Read the document back with independent code. Compare it with the request and the base."""
    found, before = reader.read(output, strict=True), reader.read(base, strict=True)
    reader.compare(found.sets, skeleton['sets'])
    need(not found.hidden, 'a datum is hidden')
    need(found.product == found.spec.rows[2].ident + 1, 'product and part identifiers do not follow')
    # Only the part may differ, because it lists the sets.
    old, new = before.spec, found.spec
    need(old.words == new.words[:len(old.words)] and old.types == new.types[:len(old.types)], 'names or types of the solid changed')
    need(all(new.rows[n].raw == row.raw for n, row in old.rows.items() if n != 2)
         and new.display.startswith(old.display), 'objects of the solid changed')
    need(new.versions().items() >= old.versions().items(), 'algorithm versions changed')
    need(found.geometry.stored.startswith(before.geometry.stored), 'geometry of the solid changed')
    need(all(found.history.raw[k] == item for k, item in before.history.raw.items()), 'history of the solid changed')
    return found
