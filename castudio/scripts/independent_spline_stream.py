"""Lab only. Generate a fresh compact CGM stream inside the R21 sheet document.

The product, feature catalog, history and archive retain the generator's native
formats. Only CGMGeom uses the compact record protocol. CATIA rejected the
fixed-width header controls on Open. The counted header passed the 1.13 lab
cases on one release. Each new file still needs its own native round trip.
No stored document, display cache or source file is an input to either builder.
"""
from dataclasses import replace
import math
import secrets
import struct
import time

from catre import product, results
from catre.properties import blob
import b33_datums as d
from b33_datums import doubles, need, u32
from b33_datums_part import number_bytes as counter
import b33_datums_reader as reader
import independent_sheet_geometry as sheet
import independent_sheet_part as part


# CGM serialization dialect and corresponding body algorithm level. These do
# not change the OSMX release or the document's algorithm configuration.
_FORMAT = b'2022Fall@3DExperience'
_LEVEL = 10904


def _plane(origin, x, y):
    """Encode zero coordinates and implicit positive unit basis vectors."""
    mask = 0x1800
    values = []
    for vector, shift, implicit in ((origin, 0, 0), (x, 4, 8), (y, 8, 128)):
        mask |= sum(1 << (shift+i) for i, a in enumerate(vector) if a == 0)
        nonzero = [a for a in vector if a]
        if implicit and nonzero == [1.]:
            mask |= implicit
        else:
            values.extend(nonzero)
    return struct.pack('<BH', 8, mask) + doubles(*values)


def _block(store, kind, payload, box=None, spans=None):
    """Allocate a carrier, one shell and four edges in a single local link range."""
    reference = spans is None
    if reference:
        # Standard reference planes span the entire modeling interval. Their
        # last two lines run backwards, so all four edge uses are positive.
        curves = [b'\x1e', b'\x0d'+doubles(d.LIMIT), b'\xa4', b'\x54']
        vertices = [(i, (i+1) % 4) for i in range(4)]
        senses = 0xfff
    else:
        u, v = spans
        sides = [(1, 0., v), (2, 0., u), (1, u, v), (2, v, u)]
        if kind == 0x34:
            # Both chart minima are zero. Omit the first parameter (bit 2)
            # and the fixed minimum (bit 4) on each lower boundary.
            curves = [bytes([axis | 4 | (16 if fixed == 0 else 0)]) +
                      (doubles(fixed, end) if fixed else doubles(end)) for axis, fixed, end in sides]
        else:
            curves = [bytes([axis])+doubles(fixed, 0., end) for axis, fixed, end in sides]
        vertices = [(1, 0), (1, 2), (2, 3), (0, 3)]
        senses = 0x5fa

    loop = struct.pack('<BBHB', 0x84, 0x41, senses, 13 if kind == 0x34 else 1)
    if kind == 0x34:
        loop += doubles(0., 0., *spans) + b'\x01' + box

    # Geometry.block handles short records and local relative links. Reserve
    # the first tag for a separately framed, possibly long, support record.
    start = len(store.records)
    items = [('support', kind, [], b'', False, 3),
             ('body', d.BODY, ['shell'], bytes((5, int(not reference))) + (box or b''), True, 0x13)]
    for i, curve in enumerate(curves):
        items.append((f'iso{i}', 0x18, ['support'], curve, False, 3))
    pairs = [f'{name}{i}' for i in range(4) for name in ('iso', 'edge')]
    items += [('shell', 0x61, ['face'], b'\0\x13\x03', True, 3),
              ('face', 0x5f, ['support', 'loop'], b'\x05', True, 0x83 if reference else 3),
              ('loop', 0x62, pairs+['support'], loop, True, 3)]
    uses = [[] for _ in vertices]
    for i, (a, b) in enumerate(vertices):
        uses[a].append(f'low{i}')
        uses[b].append(f'high{i}')
    for i, (a, b) in enumerate(vertices):
        mapping, iso = f'map{i}', f'iso{i}'
        items += [(f'vertex{i}', 0x5d, [f'place{i}'], b'\0', False, 3),
                  (f'place{i}', 5, uses[i], b'', True, 3),
                  (f'edge{i}', 0x5e, [mapping, f'vertex{a}', f'vertex{b}', f'low{i}', f'high{i}'], b'!', False, 3),
                  (mapping, 0x24, [iso], b'\x0f\x87', True, 3),
                  (f'low{i}', 6, [mapping, iso], b'\x88', True, 3),
                  (f'high{i}', 6, [mapping, iso], b'\x84', True, 3)]
    tags = store.block(items)
    size = len(payload)
    header = struct.pack('<5B', 0xb2, 3, kind, size, 5) if size < 256 else struct.pack('<BBBIB', 0xa5, 3, kind, size, 5)
    store.records[start] = header + payload
    cells = d.CELLS['plane'] if reference else [('face', None), *((f'edge{i}', i+2) for i in range(4))]
    return tags['body'], [(tags[name], role) for name, role in cells]


def _datum_body(store, datum):
    """Write an editable pole or a segment with explicit endpoint parameters."""
    if datum.kind == 'point':
        items = [('point', 2, [], doubles(*datum.shape), False, 3),
                 ('body', d.BODY, ['use'], b'\x05\x01' + d.bounds(datum.shape), True, 0x13),
                 ('use', 0x64, ['vertex'], b'\x0d', False, 3),
                 ('place', 5, ['point'], b'', True, 3),
                 ('vertex', 0x5d, ['place'], b'\0', False, 3)]
    else:
        need(datum.kind == 'line', 'expected a control polygon segment')
        origin, direction, length = datum.shape
        end = tuple(o + length*x for o, x in zip(origin, direction))
        # Full-range endpoint markers used for surface isos leave a standalone
        # segment at zero measured length on first open. Write both parameters.
        items = [('curve', 0x0e, [], doubles(*origin, *direction, 1., 0., length), False, 3),
                 ('body', d.BODY, ['wire'], b'\x05\x01' + d.bounds(origin, end), True, 0x13),
                 ('wire', 0x5c, ['edge'], b'\x81' + struct.pack('<HHBB', 1, 1, 5, 13), True, 3),
                 ('map', 0x24, ['curve'], b'\x0f\x85' + doubles(length), True, 3),
                 ('low', 6, ['map', 'curve'], b'\x80' + doubles(0.) + b'\x05', True, 3),
                 ('high', 6, ['map', 'curve'], b'\x80' + doubles(length) + b'\x05', True, 3),
                 ('place0', 5, ['low'], b'', True, 3), ('place1', 5, ['high'], b'', True, 3),
                 ('vertex0', 0x5d, ['place0'], b'\0', False, 3), ('vertex1', 0x5d, ['place1'], b'\0', False, 3),
                 ('edge', 0x5e, ['map', 'vertex0', 'vertex1', 'low', 'high'], b'!', False, 3)]
    tags = store.block(items)
    return tags['body'], [(tags[name], label) for name, label in d.CELLS[datum.kind]]


def _geometry(identity, patches, placed=()):
    store = d.Geometry(0, struct.pack('<BH', 8, _LEVEL))
    bodies = [_block(store, 0x27, _plane(*frame)) for frame in d.PART_PLANES.values()]
    bodies.extend(_datum_body(store, feature.datum) for feature in placed)
    bodies.extend(_block(store, *patch) for patch in patches)
    return _stream(identity, store, bodies)


def _stream(identity, store, bodies):
    visible = [body for body, _ in bodies]
    # Treat the two tagged 64-bit fields as fresh identifiers in this probe.
    # Their semantics are unconfirmed. The next size matches the length
    # of the encoded record count and zero in both native counter widths.
    ids = b'\x32'+secrets.token_bytes(8)+b'\x01'+secrets.token_bytes(8)
    head = blob(_FORMAT)*2 + b'\x08\xb5\x75\xc1\x0f' + ids + blob(counter(len(store.records)) + b'\0')
    head += counter(len(visible)) + b''.join(map(counter, visible))
    head += struct.pack('<4BH', 0, 23, 0, 0xa8, 0x7a06)
    uid = replace(identity, epoch=identity.epoch+identity.elapsed).uid(0x100)
    tail = b'\x80' + counter(store.tag) + b'\x01'
    tail += doubles(d.RESOLUTION, d.MAX_COORDINATE, d.RESOLUTION, d.LIMIT, .0087266463, .0001)
    tail += counter(21)*2 + uid + counter(_LEVEL) + bytes(2) + (b'\x01'+blob(counter(0)))*2
    data = head + u32(len(tail)-12) + blob(b''.join(store.records)) + tail
    return b'\x01'+blob(data), results.roster(visible), bodies


def _check(data, kind, payload, box, spans, skeleton=None):
    doc, _ = _check_many(data, [(kind, payload, box, spans)], skeleton)
    return doc


def _check_many(data, patches, skeleton=None, *, surface_names=None):
    doc, sheets = part._read_checked(data, skeleton, len(patches), surface_names=surface_names)
    need(doc.geometry.modern and doc.geometry.release == _FORMAT.decode('ascii'), 'unexpected geometry protocol')
    used = set()
    for ids, patch in zip(sheets, patches, strict=True):
        tags = _check_patch(doc.geometry, ids, *patch)
        need(used.isdisjoint(tags), 'shared geometry between explicit sheets')
        used.update(tags)
    return doc, sheets


def _check_patch(geom, ids, kind, payload, box, spans):
    shell, actual = geom.body(ids['body'])
    shell_record = geom.get(shell, 0x61)
    (face_tag,), at = geom.links(shell_record, 1)
    need(face_tag == ids['face'] and shell_record.data[at:] == bytes((0, 19, 3)), 'invalid sheet shell')
    need(actual == struct.unpack('<6f', box), 'sheet bounds mismatch')
    need(geom.get(ids['carrier'], kind).data == payload, 'sheet carrier mismatch')
    face = geom.get(ids['face'], 0x5f)
    (_, loop), at = geom.links(face, 2)
    need(face.data[at:] == b'\x05', 'unexpected orientation')
    boundary = geom.get(loop, 0x62)
    links, at = geom.links(boundary, 9)
    u, v = spans
    size, flags, senses, limits = struct.unpack_from('<BBHB', boundary.data, at)
    need((size, flags, senses) == (0x84, 0x41, 0x5fa), 'unexpected loop senses')
    extra = boundary.data[at+5:]
    if kind == 0x34:
        need(limits == 13 and len(extra) == 57 and struct.unpack_from('<4dB', extra) == (0., 0., u, v, 1)
             and extra[33:] == box, 'spline loop bounds mismatch')
    else:
        need(limits == 1 and not extra, 'unexpected plane loop limits')
    corners = []
    tags = {ids['body'], shell, face_tag, loop, ids['carrier']}
    for i, (side, edge) in enumerate(zip(links[:8:2], ids['edges'])):
        curve = geom.get(side, 0x18)
        (carrier,), at = geom.links(curve, 1, counted=False)
        code = curve.data[at]
        axis = code & 3
        count = 3 - (code & 0x14).bit_count()
        need(code & ~0x17 == 0 and len(curve.data) == at+1+8*count, 'unrecognized isoparametric line')
        values = iter(struct.iter_unpack('<d', curve.data[at+1:]))
        fixed = 0. if code & 16 else next(values)[0]
        low = 0. if code & 4 else next(values)[0]
        high = next(values)[0]
        need(carrier == ids['carrier'] and (axis, fixed, low, high) ==
             (1+i%2, (0., 0., u, v)[i], 0., (v, u)[i%2]), 'incorrect isoparametric boundary')
        # The datum reader resolves the full-range marker to +/- LIMIT on
        # reference planes. On a bounded iso it means the full iso interval.
        ends, source, _ = geom.edge(edge)
        (mapping, _, _, low_tag, high_tag), _ = geom.links(geom.get(edge, 0x5e), 5, counted=False)
        interval = geom.get(mapping, 0x24)
        _, at = geom.links(interval, 1)
        need(source == side and interval.data[at:] == b'\x0f\x87', 'edge and trim disagree')
        for tag, marker in ((low_tag, b'\x88'), (high_tag, b'\x84')):
            param = geom.get(tag, 6)
            _, at = geom.links(param, 2)
            need(param.data[at:] == marker, 'unexpected sheet edge endpoint')
        tags.update((side, edge, mapping, low_tag, high_tag, ends[0], geom.vertex(ends[0]).tag))
        tags.update((ends[1], geom.vertex(ends[1]).tag))
        corners.append(ends if i in (1, 2) else ends[::-1])
    need(len({a for a, _ in corners}) == 4 and all(b == corners[(i+1)%4][0] for i, (_, b) in enumerate(corners)),
         'open or collapsed sheet boundary')
    # Five common records, five per side, one vertex and one place per corner.
    need(len(tags) == 5 + 4*5 + 4*2, 'aliased records within an explicit sheet')
    return tags


def _build(filename, patches, skeleton=None, *, surface_names=None):
    need(filename.isascii() and filename.endswith('.CATPart') and 8 < len(filename) <= 120
         and all(c.isalnum() or c in '._-' for c in filename), 'expected a simple ASCII .CATPart filename')
    identity = product.Identity(int(time.time())-1, 4096+secrets.randbelow(61440))
    sets = d.resolve(skeleton) if skeleton is not None else []
    spec, ident, placed, surfaces = part._specification(identity, sets, len(patches), surface_names=surface_names)
    features = reader.Features(spec)
    geometry, visible, bodies = _geometry(identity, patches, placed)
    streams = dict(CATProdCont=product.product(identity, product_id=ident+1), CATPrtCont=spec, CGMGeom=geometry,
                   CATSeeBodyCont=visible, CATMFBRP=part._history(identity, placed, bodies, surfaces),
                   CATBRepModeContainer=part._modes(features, placed + surfaces), CATStdCont=results.layers())
    data = part._archive(identity, filename, features, streams)
    doc, sheets = _check_many(data, patches, skeleton, surface_names=surface_names)
    report = dict(solids=0, sheets=len(sheets), sheet_kind='plane' if patches[0][0] == 0x27 else 'experimental_spline',
                  sheet_parametric=False, sheet_follows_datums=False, reference_features=len(placed),
                  catia_verified=False, base_release=doc.spec.release, geometry_release=doc.geometry.release)
    if len(sheets) == 1:
        report.update(u_length=patches[0][3][0], v_length=patches[0][3][1])
    if len(sheets) > 1 or surface_names is not None:
        report['geometry_records'] = len(doc.geometry.records)
        report['surfaces'] = [dict(ids, name=feature['name'], history=doc.history.by_feature[ids['object']].key,
                                   u_length=patch[3][0], v_length=patch[3][1])
                              for ids, feature, patch in zip(sheets, doc.unsupported, patches, strict=True)]
    return data, report


def build_plane(filename, analytic):
    """Return (bytes, metadata) for the compact-stream plane control, dimensions in mm."""
    need(analytic.get('kind') == 'plane', 'expected a plane control')
    origin, x, y, u, v, radius = sheet._analytic(analytic)
    box = sheet._bounds(origin, x, y, u, v, radius)
    return _build(filename, [(0x27, _plane(origin, x, y), box, (u, v))])


def _spline(points, weights, basis):
    from independent_spline_carrier import carrier
    payload, u, v = carrier(points, weights=weights, basis=basis)
    need(payload and all(math.isfinite(x) and x > 0 for x in (u, v)), 'invalid compact carrier or UV interval')
    bounds = []
    for values in zip(*(point for row in points for point in row)):
        low, high = min(values), max(values)
        need(-d.MAX_COORDINATE <= low <= high <= d.MAX_COORDINATE, 'sheet exceeds model range')
        bounds.extend((low-.1, high+.1))
    return 0x34, payload, struct.pack('<6f', *bounds), (u, v)


def build(filename, points, *, weights=None, basis=None, reference_skeleton=False, surface_names=None):
    """Return lab (bytes, metadata) for one clamped [u][v] control net in mm."""
    patch = _spline(points, weights, basis)
    skeleton = None
    if reference_skeleton:
        skeleton, details = _reference_nets([(points, weights, basis)], surface_names=surface_names)
    data, report = _build(filename, [patch], skeleton, surface_names=surface_names)
    if reference_skeleton and surface_names is not None:
        report['surfaces'][0].update(details[0])
    return data, report


def _reference_nets(patches, *, surface_names=None):
    """Keep coincident boundary poles in separate, independently editable nets."""
    groups, details = [], []
    many = len(patches) > 1
    names = part._surface_names(len(patches), surface_names)
    records = 33*(len(d.PART_PLANES)+len(patches))
    for index, ((points, _, _), name) in enumerate(zip(patches, names, strict=True), 1):
        # Use the actual stream counter. Short omitted lines consume no records.
        poles = len(points)*len(points[0])
        records += 5*poles
        counter(records)
        sets, skipped = part._pole_sets(points, lines=True, omit_short=many)
        records += 11*(2*poles-len(points)-len(points[0])-skipped)
        counter(records)
        for group, suffix in zip(sets, (' poles', ' net')):
            if surface_names is not None:
                group['name'] = name + suffix
            elif many:
                group['name'] += f'.{index}'
            if not many:
                continue
            for item in group['items']:
                for field in ('id', 'name', 'from', 'to'):
                    if field in item:
                        item[field] = f'S{index}_' + item[field]
        groups.extend(sets)
        details.append(dict(reference_sets=[group['name'] for group in sets], skipped_reference_lines=skipped))
    return dict(version=1, units='mm', sets=groups), details


def build_many(filename, patches, *, reference_skeleton=False, surface_names=None):
    """Return (bytes, metadata) for two or more independent full-domain explicit sheets.

    Each (points, weights, basis) uses the oriented U-major world-mm grid of
    build(). A reversed face must already have its U rows, weights and knot
    axis reversed together. Each sheet retains its own four geometric boundaries
    and history. No sewing, shared topology or solid is created. Optional named
    pole nets drive their own line segments only. All poles are retained.
    The report counts omitted sub-resolution segments per sheet and in total.
    """
    need(isinstance(patches, (list, tuple)) and len(patches) >= 2, 'expected at least two spline patches')
    need(all(isinstance(p, (list, tuple)) and len(p) == 3 for p in patches), 'expected (points, weights, basis)')
    counter(33*(len(d.PART_PLANES)+len(patches)))
    encoded = [_spline(*patch) for patch in patches]
    need(surface_names is None or reference_skeleton, 'named sheets require reference poles')
    skeleton, details = _reference_nets(patches, surface_names=surface_names) if reference_skeleton else (None, [])
    data, report = _build(filename, encoded, skeleton, surface_names=surface_names)
    report.update(sheet_topology='independent-explicit-sheets', shared_topology=False, sewn=False)
    for entry, (points, _, basis) in zip(report['surfaces'], patches, strict=True):
        entry.update(u_poles=len(points), v_poles=len(points[0]),
                     u_degree=basis['u_degree'] if basis else len(points)-1,
                     v_degree=basis['v_degree'] if basis else len(points[0])-1)
    if skeleton:
        for entry, detail in zip(report['surfaces'], details, strict=True):
            entry.update(detail)
        report['skipped_reference_lines'] = sum(detail['skipped_reference_lines'] for detail in details)
    return data, report
