"""Experimental formula writer for fresh independent_writer output, with optional datums.

Import after selecting the isolated catre checkout. attach returns candidate bytes
and an independently decoded graph. No native open, update or save is implied.
"""
from decimal import Decimal
import math
import struct

from catre import spec_stream
from catre.check_document import read_regions

import b33_datums_part as part
import b33_datums_reader as reader
from b33_datums import (LITERAL_DATE, compact, definition, definition_links, field_bytes, frame, integer, listing, need,
                        reference, scalar, stamp, text, u32)
from b33_datums_layout import FAMILIES, TYPES
from independent_relations import _terms, read
from independent_revision import MAX_OFFSET_MM, MIN_OFFSET_MM


# Literals catalog type codes, shared by documents. The catalog position, type
# index, dictionary, serials, object identifiers and creation stamps are local.
_TYPES = {'ParameterSet': 0x56, 'Formula': 0x2d, 'RelationExpFct': 0x30, 'RelationSet': 0x35}


def _declare(spec):
    catalog, date = FAMILIES['literal']
    prefix = bytes.fromhex(TYPES['LENGTH'][1])[:-1]
    place = spec.place('literal')
    for kind, code in _TYPES.items():
        need(kind not in spec.kinds, f'existing {kind} type')
        locator = b'\x12\0\x02\x10' + prefix + bytes([code])
        body = b'\x11\x03' + bytes.fromhex(catalog) + u32(len(locator)) + locator
        body += b'\0\x0c' + bytes(10) + b'\x04' + bytes.fromhex(date) + b'\xe6\x81'
        spec.kinds.append(kind)
        spec.descriptors.append(place + b'\xe5' + u32(len(body)-2) + body)


def _append(spec, kind, name, serial, ident, parents, values, links, literal=None):
    ref = spec.ref
    index = compact(spec.kinds.index(kind)+1)
    mode = {'ParameterSet': 8, 'RelationSet': 8, 'Formula': 12}.get(kind, 0)
    tick = spec.take('tick', 1 if literal else 2)
    head = bytes([0, mode]) + ref(kind) + ref(name) + b'\xea' + u32(serial)
    head += stamp(tick + (kind == 'Formula'))
    if literal:
        head += integer(ident) + integer(spec.group) + LITERAL_DATE
        end = literal + bytes([0x81, spec.mark])
    else:
        head += spec.owner(ident, 1 if mode else None)
        end = stamp(tick + (kind != 'Formula'))
    head += b'\x03' + index
    item = part.join_object(b'\x02' if literal else b'\0', head, values, end)
    link = bytes([0x54 if len(parents) == 2 else 0x14, 1]) + index + b''.join(map(compact, parents))
    shown = b'\x82' + ref('CATCkeRelationVersion') + b'\x84\x82' if kind == 'RelationExpFct' else b'\x81'
    need(serial == len(spec.objects)+1, 'non-consecutive relation records')
    spec.add([(item, frame(9, link + frame(10, links + b'\xfe')), shown)])


def _group(spec, kind, root, parent, members):
    field = compact(len(members)+1) + field_bytes('e8e11a37')
    links = spec.ref('Components') + listing([(i, 0) for i in members])
    _append(spec, kind, kind, *root, (parent, parent), spec.fields([('Components', field)]), links)


def _bind(spec, target, sources, relation, parent, name, body):
    """Write both ends of the connection without changing the existing LENGTH identity."""
    n, ident = relation
    ref = spec.ref
    item, link = spec.objects[target-1], spec.links[target-1]
    lead, head, values, end = part.split_object(item)
    need(lead == b'\x02' and values == b'\xfe' and link.endswith(frame(10, b'\xfe')),
         f'{target}: expected an unbound length')
    spec.objects[target-1] = part.join_object(lead, head, spec.fields([('Valby', reference(ident))]), end)
    spec.links[target-1] = frame(9, link[6:-7] + frame(10, ref('Valby') + compact(n) + b'\xfe'))

    signature = ','.join(f'#{i}_ :  #In LENGTH' for i in range(1, len(sources)+1))
    expression = spec.fields([
        ('comment', field_bytes('d1ece8c01237', ref(''))),
        ('body', field_bytes('d1ede8c01237', ref(body))),
        ('ParserVersion', field_bytes('82e8c01c37', b'\x85')),
        ('param', field_bytes('d1efe8c01237', ref(f'({signature}) : LENGTH\n')))])
    _append(spec, 'Formula', 'Formula', n-1, spec.take('ident'), (n,), expression, b'')
    # V5 stores the largest identifier in the field. Only the vector defines argument order.
    source_id = max(ident for _, ident in sources)
    inputs = b''.join(b'\x05' + compact(serial) + integer(ident) for serial, ident in sources)
    fields = spec.fields([
        ('intermede', field_bytes('82e8e01a37')),
        ('paramin', integer(source_id) + field_bytes('e8f40b37')),
        ('_AlgorithmConfiguration', field_bytes('81e8e00a37')),
        ('expression', field_bytes('82e8c01a37')),
        ('active', field_bytes('bce8c01737')),
        ('Components', field_bytes('82e8e01a37')),
        ('synchrone', field_bytes('d1f1e8c01c37', b'\x82')),
        ('paramout', field_bytes('83e8e80b37')),
        ('comment', field_bytes('d1f0e8c01237', ref('')))])
    links = (ref('paramin') + compact(len(sources)) + b'\x81' + inputs
             + ref('expression') + compact(n-1) + ref('active') + compact(n+1)
             + ref('Components') + listing([(n+1, 0)])
             + ref('paramout') + b'\x82\x81\x05' + compact(target) + b'\x81')
    _append(spec, 'RelationExpFct', name, n, ident, (parent,), fields, links)
    _append(spec, 'Boolean', 'Activity', n+1, spec.take('ident'), (n,), b'\xfe', b'',
            b'\x84\x92\x82' + ref('Boolean') + b'\x83')


def _body(terms, offset):
    parts = []
    for i, term in enumerate(terms, 1):
        scale = term['scale']
        parts.append(f'#{i}_' if scale == 1 else f'(#{i}_) * ({Decimal(str(scale)):f})')
    body = ' + '.join(parts)
    if offset:
        sign = '+' if offset > 0 else '-'
        body = f'({body}) {sign} ({Decimal(str(abs(offset))):f}mm)'
    return body


def _point_lengths(spec, source, bindings):
    """Give a driven zero coordinate its own LENGTH instead of the catalog default."""
    groups = {}
    for n in bindings:
        row = source.target(n)
        if row.ident:
            continue
        owner = source.target(row.parents[0])
        need(owner.kind == 'GSMPointCoord' and source.number(row) == (0, False)
             and row.end[2] == 0x81, 'expected an implicit point coordinate')
        groups.setdefault(owner.serial, set()).add(n)
    for serial, targets in groups.items():
        owner = source.target(serial)
        old = source.links(owner)['Values']
        new = []
        for n, ident in old:
            if n in targets:
                row = source.target(n)
                ident = spec.take('ident')
                ids = integer(ident) + integer(spec.group) + LITERAL_DATE
                end = b'\x84\x96\x82' + spec.ref('LENGTH') + scalar(0) + bytes([0x81, spec.mark])
                item, link, _ = spec.row('LENGTH', row.role, (serial,), n, row.tick, ids, b'\xfe', end)
                need(link == spec.links[n-1], 'unexpected point length owner')
                spec.objects[n-1] = item
            new.append((n, ident))
        lead, head, values, end = part.split_object(spec.objects[serial-1])
        before, after = (spec.fields(definition('coordinates', (), params, spec))[:-1] for params in (old, new))
        values = part.replace_once(values, before, after, 'point coordinate identifiers')
        spec.objects[serial-1] = part.join_object(lead, head, values, end)
        before, after = (frame(10, definition_links(spec, (), (), params) + b'\xfe') for params in (old, new))
        links = part.replace_once(spec.links[serial-1][6:], before, after, 'point coordinate links')
        spec.links[serial-1] = frame(9, links)


def attach(base, parameters_mm, bindings):
    """Bind existing LENGTH serials from read(base)['lengths'] to named user lengths.

    parameters_mm maps names to millimetres. bindings maps each target serial
    to {name, scale=1, offset_mm=0} or {terms: [{name, scale}, ...], offset_mm}
    for 2..16 distinct inputs. The caller resolves units before binding.
    Reject unsupported layouts, unused parameters and any mismatch with the
    existing dimensions. No file is written on success or failure.
    """
    return _attach(base, parameters_mm, bindings, read(base))


def _attach(base, parameters_mm, bindings, graph, *, sheet=None):
    """Write checked serial bindings. Only the spline caller supplies an inspected sheet."""
    need(not graph['parameters'] and type(parameters_mm) is dict and parameters_mm and type(bindings) is dict and bindings,
         'expected a fresh part and nonempty bindings')
    need(all(type(i) is int and i in graph['lengths'] for i in bindings), 'unknown target length')
    terms = {i: _terms(b) for i, b in bindings.items()}
    bodies = {i: _body(terms[i], b.get('offset_mm', 0)) for i, b in bindings.items()}
    need({t['name'] for ts in terms.values() for t in ts} == parameters_mm.keys(), 'unknown or unused parameter')
    need(len({name.casefold() for name in parameters_mm}) == len(parameters_mm), 'ambiguous user length')
    for name, value in parameters_mm.items():
        text(name, 'user length')
        need(type(value) in (float, int) and math.isfinite(value), 'expected a finite length')

    regions = read_regions(base)
    need(part.rebuild(base, {}) == base, 'unsupported generated container')
    streams = reader.streams(base)
    index = part.locate(regions, streams)
    source = sheet.spec if sheet is not None else reader.Features(streams['spec'])
    need(not source.modern and source.words[3:4] == [''], 'expected fresh generated dimensions')
    spec, old_part, product, _ = part.lift(streams['spec'], streams['product'])
    need(spec.dump() == streams['spec'], 'unsupported specification layout')
    if sheet is not None and 'Boolean' not in spec.kinds:
        # The empty main body has no Boolean operation to declare the activity type.
        descriptor = spec_stream.descriptor('Boolean')
        need(descriptor.startswith(spec.place('literal') + b'\xe5'), 'unexpected Boolean catalog')
        spec.kinds.append('Boolean')
        spec.descriptors.append(descriptor)
    need('Boolean' in spec.kinds, 'missing formula activity type')
    _point_lengths(spec, source, bindings)
    _declare(spec)
    root, = (x.serial for x in source.rows.values() if x.kind == 'MechanicalPart')
    users = {name: (spec.take('serial'), spec.take('ident')) for name in parameters_mm}
    pset = spec.take('serial'), spec.take('ident')
    rset = spec.take('serial'), spec.take('ident')
    for name, (serial, ident) in users.items():
        literal = b'\x85\x96\x82' + spec.ref('LENGTH') + scalar(parameters_mm[name])
        _append(spec, 'LENGTH', name, serial, ident, (pset[0],), b'\xfe', b'', literal)
    _group(spec, 'ParameterSet', pset, root, [s for s, _ in users.values()])
    relations = {i: (spec.take('serial', 3)+1, spec.take('ident')) for i in bindings}
    _group(spec, 'RelationSet', rset, root, [s for s, _ in relations.values()])
    for i, relation in relations.items():
        sources = [users[t['name']] for t in terms[i]]
        label = terms[i][0]['name'] if len(sources) == 1 else 'combination'
        _bind(spec, i, sources, relation, rset[0], f'Drive {label} {i}', bodies[i])

    new_part = part.register(spec, old_part, [pset, rset])
    modes = bytearray(streams['modes'])
    table = part.vectors(modes)
    need(len(table) == 16 and table[1][0] == root and table[5][0] == old_part, 'unsupported part modes')
    # Parameter and relation sets are part children without geometry or BRep modes.
    struct.pack_into('<I', modes, 4*(1+sum(1+len(v) for v in table[:5])), new_part)
    properties, = (i for i, region in regions.items() if region.name == 'CATDocumentProperty')
    added = len(spec.objects) - len(source.rows)
    output = part.rebuild(base, {
        index['product']: part.replace_once(streams['product'], integer(product), integer(new_part+1), 'product'),
        index['spec']: spec.dump(), index['modes']: bytes(modes),
        properties: part.add_references(regions[properties].payload, {'literal': added})})
    decoded = read(output)
    doc = reader.read(output)
    datums = {i for i in bindings if graph['lengths'][i]['owner_kind'] in ('GSMPointCoord', 'GSMPlaneOffset')}
    need(set(doc.driven) == datums, 'datum references differ from the length graph')
    if sheet is None:
        need(not doc.unsupported, 'unsupported datum in generated solid')
    else:
        need(doc.unsupported == sheet.unsupported and doc.sets == sheet.sets and not doc.hidden,
             'sheet or control net changed during formula attachment')
        written = reader.streams(output)
        need(all(written[key] == streams[key] for key in ('geometry', 'history', 'visible')),
             'sheet geometry, history or visibility changed')
        for row in source.rows.values():
            if row.kind in ('GSMTool', 'GSMPoint', 'GSMLine', 'GSMLinePtPt', 'GSMBiDim'):
                need(doc.spec.target(row.serial).raw == row.raw, f'{row.serial}: changed sheet feature')
    need(decoded['parameters'] == {k: s for k, (s, _) in users.items()}
         and decoded['formulas'].keys() == bindings.keys(), 'written length graph differs')
    for name, (serial, _) in users.items():
        need(decoded['lengths'][serial]['value_mm'] == parameters_mm[name], f'{name}: written user value differs')
    for i, formula in decoded['formulas'].items():
        need(formula['inputs'] == [users[t['name']][0] for t in terms[i]] and formula['body'] == bodies[i]
             and decoded['lengths'][i] == graph['lengths'][i], f'{i}: written length binding differs')
    return output, decoded


def attach_design(data, features, provenance, *, parameter_names=None):
    """Attach confirmed length equations from compile_design after optional skeleton creation.

    Returns (bytes, report). No eligible driver returns the input unchanged with
    native_constraints false and per-parameter reasons. A mismatched document or
    unsupported layout raises ValueError. Source values are converted to mm once.
    Conditional cutter reach makes linkage partial even when every driver has a
    native target. The equations describe the current cut entry and through state.
    Pass the returned report as link_report to revise_design to check sketch travel.
    Workbench aliases apply only to the written graph. Report keys, limits and
    binding terms stay in source names, with source_parameters for native lookup.
    """
    from independent_relations_design import plan

    try:
        uses, unavailable = plan(data, features, provenance, read(data))
    except (KeyError, IndexError, struct.error) as exc:
        raise ValueError(f'unsupported design relationship layout: {exc}') from exc
    names = {t['name'] for b in uses.values() for t in b.get('terms', [b])}
    parameters = {p['name']: p['value']*p.get('unit_scale', 1) for p in provenance['parameters'] if p['name'] in names}
    datum_names = {t['name'] for b in uses.values() if b['datum'] for t in b.get('terms', [b])}
    partial = bool(unavailable) or provenance['bindings_partial']
    limits = list(provenance['semantic_limits'])
    for use in uses.values():
        if use['datum'] or use['fields'][0] not in ('x', 'y'):
            continue
        # CATIA sketch offsets are unsigned and only valid on the original side of the axis.
        field = use['fields'][0] if len(use['fields']) == 1 else 'corner_' + use['fields'][0]
        limit = dict(kind='sketch_offset', feature_index=use['feature_index'], field=field,
                     axis_origin_mm=use['axis_origin_mm'], axis_side=use['axis_side'],
                     min_exclusive_mm=MIN_OFFSET_MM, max_inclusive_mm=MAX_OFFSET_MM)
        if 'terms' in use:
            limits.append(dict(limit,
                               terms=use['terms'], offset_mm=use['offset_mm'], comparison='>', threshold_mm=0))
            continue
        scale = use['scale']
        threshold = -use['offset_mm']/scale
        if not math.isfinite(threshold):
            raise ValueError('Nonfinite sketch position range')
        limits.append(dict(limit,
                           parameter=use['name'], comparison='>' if scale > 0 else '<', threshold_mm=threshold))
    report = dict(native_constraints=bool(uses), parameters_mm=parameters, unavailable=unavailable,
                  bindings_partial=partial, linkage='none' if not uses else 'partial' if partial else 'complete',
                  semantic_limits=limits, limits_enforced_in_catia=False, formula_count=len(uses),
                  combined_formula_count=sum('terms' in b for b in uses.values()),
                  limits_scope='Axial intervals vary one source parameter at a time. Sketch thresholds mark zero. '
                               'Keep each driven distance within its stated range on the original side of the axis. '
                               'Rebuild to validate cutter reach, joint edits, interference and topology.',
                  joint_edits_verified=False, stored_values_verified=False,
                  bindings=[], skeleton_parameters=sorted(datum_names),
                  skeleton_linkage='none' if not datum_names else 'partial' if partial or datum_names != names else 'complete',
                  catia_verified=False)
    if parameter_names is not None:
        aliases = parameter_names(parameters)
        need(aliases.keys() == parameters.keys(), 'incomplete workbench length names')
        for name in parameters:
            text(name, 'source length')
        need(len({v.casefold() for v in aliases.values()}) == len(parameters),
             'ambiguous workbench length names')
        report['source_parameters'] = aliases
    if not uses:
        return data, report
    bindings = {i: {k: b[k] for k in ('name', 'scale', 'terms', 'offset_mm') if k in b} for i, b in uses.items()}
    if parameter_names is not None:
        parameters = {aliases[k]: v for k, v in parameters.items()}
        for target, binding in bindings.items():
            if 'terms' in binding:
                binding['terms'] = [dict(t, name=aliases[t['name']]) for t in binding['terms']]
            else:
                binding['name'] = aliases[binding['name']]
                text(f"Drive {binding['name']} {target}", 'formula')
    output, graph = attach(data, parameters, bindings)
    report['stored_values_verified'] = True
    report['bindings'] = [dict(b, target=i, relation=graph['formulas'][i]['serial']) for i, b in uses.items()]
    return output, report
