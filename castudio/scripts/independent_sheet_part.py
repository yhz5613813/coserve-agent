"""Internal CATPart stream construction using the pinned catre checkout.

build() returns bytes only after checking the datum definitions against stored geometry.
The sheet writer creates an empty PartBody and three reference planes. Optional explicit
geometry is independent of the editable net. A native reopen and geometry comparison
are required before using the result beyond this experiment.
"""
from collections import Counter
from dataclasses import dataclass, replace
import math
import secrets
import struct
import time

from catre import archive, construct, document, foundation, product, properties, q2, results, scope, spec_stream
from catre.archive import Entry, SHORT
from catre.properties import blob
import b33_datums as d
from b33_datums import compact, frame, integer, need, u32
from b33_datums_layout import ALGORITHMS, TYPES
import b33_datums_part as part
import b33_datums_reader as reader


def pole_net(points, *, lines=True):
    """Rectangular [u][v][xyz] world coordinates in mm. Each pole is a distinct editable point."""
    sets, _ = _pole_sets(points, lines=lines, omit_short=False)
    return dict(version=1, units='mm', sets=sets)


def _pole_sets(points, *, lines, omit_short):
    need(isinstance(points, (list, tuple)) and points and all(isinstance(row, (list, tuple)) and row for row in points),
         'expected a non-empty grid of poles')
    nv = len(points[0])
    need(all(len(row) == nv for row in points), 'ragged pole grid')
    poles, edges = [], []
    skipped = 0
    for i, row in enumerate(points):
        for j, xyz in enumerate(row):
            key = f'P{i+1}_{j+1}'
            poles.append(dict(id=key, name=key, type='point', at=xyz))
            if lines:
                for axis, a, b in (('U', i-1, j), ('V', i, j-1)):
                    if a < 0 or b < 0:
                        continue
                    if omit_short and math.dist(points[a][b], xyz) < d.RESOLUTION:
                        skipped += 1
                        continue
                    name = f'{axis}{a+1}_{b+1}'
                    edges.append({'id': name, 'name': name, 'type': 'line', 'from': f'P{a+1}_{b+1}', 'to': key})
    sets = [dict(name='Poles', items=poles)]
    if edges:
        sets.append(dict(name='Control net', items=edges))
    return sets, skipped


def _link(number, parents=(), data=b''):
    head = bytes((4 | (0, 16, 80)[len(parents)], 1)) + compact(number) + b''.join(map(compact, parents))
    return frame(9, head + frame(10, data + d.EMPTY))


@dataclass(frozen=True)
class _Surface:
    serial: int
    owner: int


def _descriptor(peer, uid, slot):
    """Register a persistent feature type with its family's catalog and date."""
    locator = bytes.fromhex(TYPES[peer][1])
    return part.replace_once(d.descriptor(peer, compact(slot)), locator, bytes.fromhex(uid), peer)


class _Spec(d.Spec):
    def type(self, kind):
        if kind in ('GSMBiDim', 'Solid'):
            return compact(self.kinds.index(kind)+1)
        return super().type(kind)


def _surface_names(count, names=None):
    defaults = ['Surface'] if count == 1 else [f'Surface.{i+1}' for i in range(count)]
    if names is None:
        return defaults
    need(len(names) == count, 'expected one alias per explicit surface')
    for base, name in zip(defaults, names, strict=True):
        need(d.text(name, 'surface').startswith(base + ' - '), 'unexpected explicit surface name or order')
    return names


def _add_surfaces(spec, roots, names):
    """Register one feature type and give each explicit sheet its own object and identifier."""
    spec.kinds.append('GSMBiDim')
    spec.descriptors.append(_descriptor('GSMPlane', '809be8250000584b36fa40d90001164c', 8))
    owner = spec.take('serial')
    tick = spec.take('tick')
    features, roster = [], []
    for ordinal, name in enumerate(names, 1):
        serial = spec.take('serial')
        ident = spec.take('ident')
        created = spec.take('tick', 2)
        fields = spec.fields([('VisuGraph', d.field_bytes('83e8c01c37', integer(0x20000001))),
                              ('_AlgorithmConfiguration', d.field_bytes('82e8e00a37')),
                              ('MMAlias', d.field_bytes('d4c9e8c01237', spec.ref(name)))])
        features.append(spec.row('GSMBiDim', 'GSMBiDim', (owner, 2), serial, created+1, spec.owner(ident, ordinal),
                                 fields, d.stamp(created), visuals=[('VPGlobal', '8eea84c4ff00'), ('FromArtToShape', '8382')]))
        roster.append((serial, ident))
    group = spec.take('ident')
    values = spec.fields([('_FtrList', integer(roster[-1][1]) + d.field_bytes('e8f41a37')),
                          ('MMAlias', d.field_bytes('d4c9e8c01237', spec.ref('Sheet')))])
    members = spec.ref('_FtrList') + d.listing(roster)
    tool = spec.row('GSMTool', 'Open_body', (2, 2), owner, tick, spec.owner(group, len(roots)+1),
                    values, d.stamp(spec.take('tick', 2)), members)
    spec.add([tool, *features])
    roots.append((owner, group))
    return [_Surface(serial, owner) for serial, _ in roster]


def _versions():
    """Read the component levels from the selected generator's algorithm configuration."""
    config = construct.CONFIG
    size, at = reader.compact(config, 5)
    vector = config[at+2:]
    need(len(vector) == size-1 and len(vector) % 20 == 0, 'unsupported algorithm configuration')
    return {vector[i:i+16].hex(): reader.u32(vector, i+16) for i in range(0, len(vector), 20)}


_VERSIONS = _versions()
_CGM_LEVEL = _VERSIONS[ALGORITHMS['d'][0]]


def _specification(identity, sets, sheet_count, *, surface_names=None, explicit_solid=False):
    """Use only the foundation objects. Derive all ownership and membership here, including the empty tool."""
    words = list(foundation.PREFIX) + ['HybridBody', '_BooleanOperation', 'FromArtToShape']
    ctx, root = identity.sketch({word: i + 52 for i, word in enumerate(words)})
    base = foundation.prefix(ctx, root)
    kinds = ['MechanicalPart', 'HybridBody', 'DefaultValuesBag', 'MechanicalPartProperties',
             'VOLUME', 'AREA', 'MASS', 'GSMPlane', 'GSMInternal']
    # HybridBody uses a persistent type id in the same mechanical catalog as GSMTool.
    hybrid = _descriptor('GSMTool', '00000000000001bb3d999548000002c3', 4)
    descriptors = [hybrid if k == 'HybridBody' else spec_stream.descriptor(k) for k in kinds]
    body, props = root.result + 1, root.result + 2
    planes = {key: (9 + 2*i, root.plane_base + 2*i) for i, key in enumerate(d.PART_PLANES)}
    spec = _Spec(spec_stream.HEADER, words, kinds, descriptors, serial=15, ident=props+1,
                 tick=root.plane_tail+6, group=root.part_group, versions=_VERSIONS)
    placed, roots = d.append_sets(spec, sets, planes=planes)
    surfaces = _add_surfaces(spec, roots, _surface_names(sheet_count, surface_names)) if sheet_count else []
    current = roots[-1][0] if roots else 3
    members = [*planes.values(), (3, body), (5, props), *roots]
    ident = spec.take('ident')
    # CurrentFeature is a serial link. The operand of _FtrList identifies the last modified child.
    values = [('_PartProperties', '82e8c01737fe')]
    if roots:
        values.append(('ShowNoShowStamp', compact(2+2*len(roots)) + bytes.fromhex('e8c01c37') + integer(spec.group)))
    values += [('_FtrList', integer(max(i for _, i in members)) + bytes.fromhex('e8f41a37fe')),
               ('_DefaultValuesObject', '82e8c01737fe'), ('_ReferencePlanes', '84e8e01737fe'),
               ('CurrentFeature', compact(2+2*len(roots)) + bytes.fromhex('e8c01737fe')),
               ('MainTool', '82e8c01737fe'), ('ExternalPartInputs', 'd498e9f4170437fe'),
               ('_UpdateRegister', 'e304e9f4170437fe')]
    base['part'] = foundation.obj(ctx, 'MechanicalPart', 'Part1', 2, root.part_stamp,
                                  integer(ident)+integer(spec.group)+integer(root.namespace), 0x82, 0, values, root.body_tail+2)
    base['body'] = foundation.obj(ctx, 'HybridBody', 'HybridBody', 3, root.part_stamp+2, spec.owner(body, 1),
                                  0x83, 8, [('_FtrList', '82e8f41a37fe'), ('_BooleanOperation', '82e8c01737fe')], root.body_tail)
    # With no ResultOUT, the properties reference the main tool itself.
    lead, head, values, end = part.split_object(base['properties'])
    values = part.replace_once(values, ctx.ref('ResultIN') + integer(root.result), ctx.ref('ResultIN') + integer(body), 'ResultIN')
    base['properties'] = part.join_object(lead, head, values, end)

    def refs(**fields):
        return b''.join(ctx.ref(k) + (compact(v) if isinstance(v, int) else v) for k, v in fields.items())

    links = [frame(9, b'\1' + ctx.ref('CATCatalogManager') + frame(10, d.EMPTY)),
             _link(1, data=refs(_PartProperties=5, _FtrList=d.listing(members), _DefaultValuesObject=4,
                                _ReferencePlanes=d.listing([(n, 0) for n, _ in planes.values()]), CurrentFeature=current, MainTool=3)),
             _link(2, (2, 2)), _link(3),
             _link(4, (2,), data=refs(_FtrList=d.listing([(6, 0), (8, 0), (7, 0)]), WetArea=7, ResultIN=3, Volume=6, Mass=8)),
             *(_link(n, (5,)) for n in (5, 6, 7))]
    for serial, _ in planes.values():
        links.extend((_link(8, (2,), data=refs(TypeObject=serial+1)), _link(9, (serial,))))
    if explicit_solid:
        # A standalone result belongs to the body itself. A Pad or a sketch
        # referencing it would allow Update to replace the imported geometry.
        need(not sets and not sheet_count, 'Explicit solid must be the sole result')
        spec.kinds.append('Solid')
        spec.descriptors.append(spec_stream.descriptor('Solid'))
        serial, tick = spec.take('serial'), spec.take('tick', 2)
        base['body'] = foundation.obj(ctx, 'HybridBody', 'HybridBody', 3, root.part_stamp+2, spec.owner(body, 1),
                                      0x83, 8, [('_FtrList', integer(root.result)+bytes.fromhex('e8f41a37fe')),
                                                ('_BooleanOperation', '82e8c01737fe')], root.body_tail)
        links[2] = _link(2, (2, 2), data=refs(_FtrList=d.listing([(serial, root.result)])))
        head = bytes(2) + spec.ref('Solid') + spec.ref('Solid.1') + b'\xea' + u32(serial) + d.stamp(tick+1)
        head += spec.owner(root.result) + bytes([3]) + spec.type('Solid')
        fields = spec.fields([('MMAlias', d.field_bytes('82e8c01237'))])
        spec.objects.append(frame(5, b'\0' + frame(6, head) + frame(7, fields) + d.stamp(tick)))
        spec.links.append(_link(len(spec.kinds), (3,)))
        spec.visuals.append(compact(1) + spec.ref('FromArtToShape') + bytes.fromhex('8382'))
        surfaces = [_Surface(serial, 3)]
    spec.objects[:0] = base.values()
    spec.links[:0] = links
    spec.visuals[:0] = [spec_stream.attributes('GSMPlane' if n in (9, 11, 13) else '', words) for n in range(1, 15)]
    return spec.dump(), ident, placed, surfaces


def _modes(features, placed):
    rows = features.rows
    members = features.links(rows[2])
    roots = [2] + [n for n, _ in members['_FtrList'] if rows[n].kind in ('HybridBody', 'GSMTool')]
    children = [n for n, _ in members['_ReferencePlanes']] + [p.serial for p in placed]
    owners = [-1]*3 + [p.owner for p in placed]
    ids = [rows[n].ident for n in roots + children]
    tables = [[2, 2, 0, members['CurrentFeature']], roots, *[[-1]*len(roots)]*3, ids, children, owners]
    # No sketch subobjects. All seven set vectors are present and empty.
    return b''.join(struct.pack(f'<I{len(row)}i', len(row), *row) for row in tables) + u32(7) + bytes(28)


def _record_count(data):
    at = count = 0
    while at < len(data):
        lead = data[at]
        if 0xb2 <= lead <= 0xb5:
            at += 4 + (lead - 0xb1) + data[at+3]
        else:
            need(0xa5 <= lead <= 0xa8, 'unknown CGM record framing')
            at += 7 + (lead - 0xa4) + reader.u32(data, at+3)
        count += 1
    need(at == len(data) and count, 'missing or truncated surface records')
    return count


def _geometry(identity, placed, analytic, points, weights):
    """Generate the standard planes and user features in one CGM allocation space."""
    planes = [d.Datum(key, key+'-plane', 'plane', 'fixed', (), (), shape) for key, shape in d.PART_PLANES.items()]
    level = SHORT(_CGM_LEVEL)
    data, count, last, bodies = d.geometry(planes + [p.datum for p in placed], 0, level)
    if analytic is not None or points is not None:
        if analytic is not None:
            from independent_sheet_geometry import analytic_sheet
            records, ids = analytic_sheet(analytic, last, level)
        else:
            from independent_sheet_geometry import sheet
            records, ids = sheet(points, last, level, weights=weights)
        tags = [ids['body'], ids['face'], *ids['edges']]
        need(len(tags) == len(set(tags)) == 6 and min(tags) > last and max(tags) <= ids['last'],
             'expected one new body, face and four separate boundary edges')
        last = ids['last']
        count += _record_count(records)
        data += records
        bodies.append((ids['body'], [(ids['face'], None), *zip(ids['edges'], range(2, 6))]))
    return _envelope(identity, data, count, last, bodies)


def _envelope(identity, data, count, last, bodies):
    """Build the R21 stream directory and visible-body roster from the same allocations."""
    epoch = identity.epoch + identity.elapsed
    visible = [body for body, _ in bodies]
    # R21 stream format. Counted lists use the nonzero bytes of each counter, even across 255/256.
    number = part.number_bytes
    begin = blob(b'2011Spring@3ds.com')*2 + b'\xb5\x77' + number(count) + number(len(visible))
    begin += b''.join(map(number, visible)) + struct.pack('<HBH', 23, 0xa8, 0x7a06)
    tolerances = struct.pack('<6d', d.RESOLUTION, d.MAX_COORDINATE, d.RESOLUTION, d.LIMIT, .0087266463, .0001)
    end = b'\x80' + number(last) + u32(epoch) + tolerances + number(21)*2 + replace(identity, epoch=epoch).uid(0x100)
    end += number(_CGM_LEVEL) + SHORT(0) + (b'\1' + blob(number(0)))*2
    geometry = b'\1' + blob(begin + u32(len(end)-12) + blob(data) + end)
    return geometry, results.roster(visible), bodies


def _history(identity, placed, bodies, surfaces):
    """Visible feature scopes and named cells. A document without a solid has a null final scope."""
    features = [(9+2*i, name, ()) for i, name in enumerate(d.PART_PLANES)]
    features += [(p.serial, p.datum.key, p.datum.refs) for p in placed]
    features += [(surface.serial, None, ()) for surface in surfaces]
    steps, cells, by_name = [], [], {}
    for index, ((serial, name, refs), (body, topology)) in enumerate(zip(features, bodies, strict=True)):
        plane = index < 3
        if plane:
            topology = [(tag, None if label is None else label+1) for tag, label in reversed(topology)]
        key = 2 + len(steps) + len(cells)
        if name is not None:
            by_name[name] = key
        shape = struct.pack('<BIIHIBI', 0, identity.epoch + (0 if plane else identity.elapsed),
                            10000+1000*index, 4, serial, 1, len(topology))
        for number, (tag, label) in enumerate(topology, key+1):
            shape += u32(number)
            role = b'' if label is None else blob(str(label).encode('ascii'))
            cell = u32(key) + bytes(3) + properties.short(role) + struct.pack('<HBHHHIB', 0, 1, 0, 1, 4, tag, 0)
            cells.append(SHORT(3) + u32(number) + blob(cell))
        shape += struct.pack('<HHHIH', 0, 1, 4, body, len(refs)) + b''.join(u32(by_name[k]) for k in refs) + bytes(4)
        steps.append(SHORT(2) + u32(key) + blob(shape))
    group = struct.pack('<HHII', 1, 4, 14, 1) + properties.short(b'0')
    sections = [steps, cells, [], [SHORT(5) + u32(1) + blob(group)]]
    return struct.pack('<HBI', 13, 1, 0) + b''.join(u32(len(s))+b''.join(s) for s in sections) + struct.pack('<HII', 1, 1, 0)


def _symbols(filename, features):
    """Count instances by catalog slot, including UUID-based datum descriptors and no sketch catalogs in use."""
    slots = [reader.compact(entry, 0)[0] for entry in features.types]
    counts = Counter(slots[row.type-1] for row in features.rows.values() if row.serial != 1)
    need(set(counts) <= {4, 6, 8}, 'unsupported feature catalog')
    catalogs = [(b'CATPart', filename.encode('ascii'), 0)]
    for slot, (name, fixed) in enumerate(properties.SYMBOLS[:12], 1):
        catalogs.append((b'feat', (name+'.feat').encode('ascii'), fixed if fixed is not None else 2*counts[slot]))

    def value(code, n):
        return bytes([code]) + u32(n)

    def field(index, n):
        return value(0xe0, index) + b'\0' + value(0x22, n)

    result = bytearray(properties.REGISTRATION + properties.string(b'CATDocumentProperty'))
    result.extend(value(0x80, 1) + b'\0' + value(0x22, 2) + value(0x22, len(catalogs)-1))
    for slot, (kind, path, uses) in enumerate(catalogs):
        raw = properties.symbol(slot, kind, path)
        if not slot:
            result.extend(b'\0' + properties.string(b'CATSymbolProperty'))
        result.extend(field(2, 2))
        if not slot:
            result.extend(b'\0' + properties.string(b'CATOctetArray'))
        result.extend(field(3, len(raw)))
        result.extend(b''.join(struct.pack('<BBB', 0x3b, 1, char) for char in raw))
        result.extend(b'\x9f' + value(0x22, 0)*2 + value(0x23, uses))
        result.extend(struct.pack('<BHBHB', 0x21, int(slot == 5), 0x21, 0, 0x9f))
    return bytes(result) + b''.join(value(0x24, i) for i in range(1, len(catalogs))) + properties.FIN


def _archive(identity, filename, features, streams):
    """Place streams by their declared container identities in the V5_CFV2 directory."""
    containers = [*q2.BASE, *((name, 'CATContainer', slot) for name, slot in q2.EXTRA if name in streams)]
    index, table = document.records([document.Container(name, parent, identity.uid(slot)) for name, parent, slot in containers])
    options, header = properties.project_options()
    root = '.' + struct.pack('<4I', *struct.unpack('>4I', identity.uid(0x3b))).hex()
    entries = [Entry(root, 1), Entry('CATIA1', 2)]
    project = dict(Format=struct.pack('<6I', 0x01acf45e, 1, 240, 2, 2, 22), GesToler=document.tolerances(index, table),
                   Indexe=index, Data=table, Project=options, ProjectHeader=header, TimeStamp=bytes([205, 2, 2, 4, 4, 3, 1]))
    entries.extend(Entry(k, 3, v) for k, v in project.items())
    flags = {'CATProdCont': properties.flag_set(False), 'CATPrtCont': properties.flag_set(True),
             'CATSeeBodyCont': results.see_flags()}
    for name, _, slot in containers[2:]:
        label = identity.label(slot)
        parent = len(entries)+2
        registration = properties.storage(name, name, [identity.uid(slot)])
        if name == 'CATMFBRP':
            # Eight-character names have a single-byte length tag in the storage property.
            registration = registration.replace(properties.string(name.encode()), b' '+name.encode())
        entries.append(Entry(label, 3))
        entries.append(Entry('Cont_'+label, parent, streams[name]))
        entries.append(Entry('CATStorageProperty', parent, registration, 3))
        if name in flags:
            entries.append(Entry('CATPropertySets', parent, flags[name], 3))
    epoch = identity.epoch + identity.elapsed
    entries.append(Entry('CATStorageProperty', 3, properties.storage('CATPart', 'CATPart', [bytes(16), identity.uid(0x3d)]), 3))
    entries.append(Entry('CATDocumentProperty', 3, _symbols(filename, features), 3))
    entries.append(Entry('CATPropertySets', 3, properties.summary(epoch), 3))
    entries.append(Entry('CATStorageProperty', 2, properties.storage('CATIA', '', [bytes(16)]), 3))
    return archive.pack(entries, root, (11644473600 + epoch)*10_000_000)


def inspect_sheet(doc, *, analytic=None):
    """Resolve the carrier through history and topology. With analytic, also verify the world-space patch."""
    need(len(doc.unsupported) == 1 and doc.unsupported[0]['kind'] == 'GSMBiDim', 'expected one explicit surface')
    return _inspect_surface(doc, doc.unsupported[0]['object'], analytic)


def inspect_sheets(doc, *, surface_names=None, saved=False):
    """Resolve each explicit surface of a generated Sheet set in feature-list order."""
    rows = doc.spec.rows
    if saved:
        # Changing the current work object does not change sheet membership.
        owners = [s for s, ident in doc.spec.links(rows[2])['_FtrList']
                  if doc.spec.target(s, ident).kind == 'GSMTool' and doc.spec.alias(rows[s]) == 'Sheet']
        need(len(owners) == 1, 'expected one explicit Sheet set')
        owner = owners[0]
    else:
        owner = doc.spec.links(rows[2])['CurrentFeature']
    tool = rows[owner]
    need(tool.kind == 'GSMTool' and doc.spec.alias(tool) == 'Sheet', 'expected the active Sheet set')
    roster = doc.spec.links(tool)['_FtrList']
    need(roster and doc.spec.fields(tool)['_FtrList'][0] == roster[-1][1], 'unexpected last sheet member')
    names = _surface_names(len(roster), surface_names)
    if surface_names is None and doc.unsupported and doc.unsupported[0]['name'] != names[0]:
        # A single geometry-only sheet has no pole set. Any reference net
        # must still carry the corresponding occurrence names.
        names = _surface_names(len(roster), [item['name'] for item in doc.unsupported])
        if len(names) != 1 or doc.sets != [dict(name='Sheet', items=[])] or doc.driven:
            need([g['name'] for g in doc.sets if g['name'].endswith(' poles')] == [n + ' poles' for n in names],
                 'unexpected named pole sets')
    sheets = []
    for (serial, ident), name in zip(roster, names, strict=True):
        row = doc.spec.target(serial, ident)
        need(row.kind == 'GSMBiDim' and row.parents == (owner, 2) and doc.spec.alias(row) == name,
             'unexpected explicit surface name or owner')
        sheets.append(_inspect_surface(doc, serial, saved=saved))
    return sheets


def _inspect_surface(doc, serial, analytic=None, *, saved=False):
    row = doc.spec.rows[serial]
    need(not row.links and (saved or doc.spec.fields(row)['VisuGraph'][2] == integer(0x20000001)),
         'unexpected surface definition')
    step = doc.history.by_feature[serial]
    need(step.shown and not step.inputs and len(step.cells) == 5, 'expected an independent visible sheet')
    geom = doc.geometry
    shell, _ = geom.body(step.body)
    (face,), _ = geom.links(geom.get(shell, 0x61), 1)
    (carrier, loop), _ = geom.links(geom.get(face, 0x5f), 2)
    bounds, _ = geom.links(geom.get(loop, 0x62), 9)
    need(bounds[-1] == carrier, 'surface and loop carriers differ')
    kinds = {0x27: 'plane', 0x28: 'cylinder', 0x34: 'spline'}
    need(carrier in geom.records and geom.records[carrier].kind in kinds, 'unsupported sheet carrier')
    kind = kinds[geom.records[carrier].kind]
    edges = bounds[1:8:2]
    need(len(set(edges)) == 4, 'unexpected sheet edge')
    for edge in edges:
        geom.get(edge, 0x5e)
    cells = [doc.history.cells[k] for k in step.cells]
    expected = [(step.key, None, face)] + [(step.key, i, edge) for i, edge in enumerate(edges, 2)]
    need(set(cells) == set(expected) if saved else cells == expected, 'sheet history and boundary order differ')
    if analytic is not None:
        from independent_sheet_geometry import check_analytic_sheet
        need(isinstance(analytic, dict) and kind == analytic.get('kind'), 'sheet carrier differs from requested analytic kind')
        need(check_analytic_sheet(geom, step.body, analytic) == (face, edges), 'analytic topology differs from history')
    return dict(object=serial, body=step.body, face=face, edges=edges, carrier=carrier, kind=kind)


def check(data, skeleton=None, *, analytic=None):
    """Reject missing, extra, stale or hidden datum geometry and any nonempty main tool."""
    return _check(data, skeleton, analytic, analytic is not None)


def _check(data, skeleton, analytic, with_sheet):
    doc, _ = _read_checked(data, skeleton, int(with_sheet), analytic)
    return doc


def _read_checked(data, skeleton, sheet_count, analytic=None, *, surface_names=None):
    doc = reader.read(data, strict=not sheet_count)
    sheets = []
    if sheet_count:
        need(len(doc.unsupported) == sheet_count and all(x['kind'] == 'GSMBiDim' for x in doc.unsupported),
             'unexpected explicit surface count or type')
        need(doc.sets[-1] == dict(name='Sheet', items=[]) and not doc.driven, 'unexpected sheet set or formulas')
        sheets = inspect_sheets(doc, surface_names=surface_names) if analytic is None else [inspect_sheet(doc, analytic=analytic)]
        need([s['object'] for s in sheets] == [x['object'] for x in doc.unsupported],
             'explicit surfaces differ from the Sheet set')
    reader.compare(doc.sets[:-1] if sheet_count else doc.sets, skeleton['sets'] if skeleton is not None else [])
    rows = doc.spec.rows
    need(rows[3].kind == 'HybridBody' and not rows[3].links and 'ResultOUT' not in doc.spec.fields(rows[3]),
         'expected an empty main body')
    need(doc.spec.links(rows[5])['ResultIN'] == 3 and doc.spec.fields(rows[5])['ResultIN'][0] == rows[3].ident,
         'properties must reference the main body')
    need(not doc.hidden and not doc.history.last, 'hidden datum or nonempty solid result')
    streams = reader.streams(data)
    steps, _, _ = scope.read_graph(streams['history'])
    expected = {n for n, row in rows.items() if row.kind in ('GSMPoint', 'GSMLine', 'GSMPlane', 'GSMBiDim')}
    need(len(steps) == len(expected) == 3 + sheet_count + sum(len(g['items']) for g in doc.sets)
         and set(doc.history.by_feature) == expected, 'unexpected feature history')
    bodies = {tag for tag, record in doc.geometry.records.items() if record.kind == d.BODY}
    need(len(bodies) == len(steps) and bodies == {s.body for s in steps.values()} == set(doc.geometry.shown),
         'unexpected geometry body')
    modes = reader.mode_vectors(streams['modes'])
    need(modes[0][-1] == doc.spec.links(rows[2])['CurrentFeature'] and all(n == -1 for n in modes[2]),
         'invalid current feature or solid mode')
    if sheets:
        serials = tuple(s['object'] for s in sheets)
        need(modes[6][-sheet_count:] == serials and modes[5][-sheet_count:] == tuple(rows[n].ident for n in serials)
             and modes[7][-sheet_count:] == tuple(rows[n].parents[0] for n in serials), 'unexpected sheet mode entries')
        need(doc.geometry.shown[-sheet_count:] == [s['body'] for s in sheets], 'unexpected visible sheet order')
    return doc, sheets


def build(filename, skeleton=None, *, analytic=None, identity=None):
    """Return (CATPart bytes, metadata) for an optional analytic patch and optional datum sets.

    Both kinds take origin, orthonormal x_axis and y_axis, width and height in mm.
    For a plane the axes follow width and height from the first corner. For a cylinder
    supply radius and arc length as width. The origin is the bottom center, x_axis
    the starting radial direction, y_axis the positive tangent and x cross y the axis.
    """
    if analytic is not None:
        need(isinstance(analytic, dict) and analytic.get('kind') in ('plane', 'cylinder'),
             'expected an analytic plane or cylinder')
        fields = {'kind', 'origin', 'x_axis', 'y_axis', 'width', 'height'}
        if analytic['kind'] == 'cylinder':
            fields.add('radius')
        need(set(analytic) == fields, 'missing or unsupported analytic patch fields')
    return _build(filename, skeleton, identity, analytic=analytic)


def build_experimental_spline(filename, skeleton=None, *, points, weights=None, identity=None):
    """Isolated research only. Native Open failed for this spline layout. Never publish these bytes."""
    need(points is not None, 'expected a spline grid')
    return _build(filename, skeleton, identity, points=points, weights=weights)


def _build(filename, skeleton, identity, *, analytic=None, points=None, weights=None):
    need(filename.isascii() and filename.endswith('.CATPart') and 8 < len(filename) <= 120
         and all(c.isalnum() or c in '._-' for c in filename), 'expected a simple ASCII .CATPart filename')
    if skeleton is None:
        skeleton = dict(version=1, units='mm', sets=[])
    sets = d.resolve(skeleton)
    with_sheet = analytic is not None or points is not None
    need(not with_sheet or all(name != 'Sheet' for name, _ in sets), 'Sheet is reserved for the explicit surface')
    if identity is None:
        identity = product.Identity(int(time.time())-1, 4096+secrets.randbelow(61440))
    spec, ident, placed, surfaces = _specification(identity, sets, int(with_sheet))
    features = reader.Features(spec)
    geometry, visible, bodies = _geometry(identity, placed, analytic, points, weights)
    streams = dict(CATProdCont=product.product(identity, product_id=ident+1), CATPrtCont=spec, CGMGeom=geometry,
                   CATSeeBodyCont=visible, CATMFBRP=_history(identity, placed, bodies, surfaces),
                   CATBRepModeContainer=_modes(features, placed + surfaces), CATStdCont=results.layers())
    data = _archive(identity, filename, features, streams)
    doc = _check(data, skeleton, analytic, with_sheet)
    if points is not None:
        from independent_sheet_geometry import check_sheet
        body = doc.history.by_feature[surfaces[0].serial].body
        check_sheet(doc.geometry, body, points, weights=weights)
    kind = analytic['kind'] if analytic is not None else 'experimental_spline' if points is not None else None
    return data, dict(solids=0, sheets=int(with_sheet), sheet_kind=kind, catia_verified=False,
                      sheet_parametric=False, sheet_follows_datums=False,
                      base_release=doc.spec.release, datums=part.describe(sets, placed))
