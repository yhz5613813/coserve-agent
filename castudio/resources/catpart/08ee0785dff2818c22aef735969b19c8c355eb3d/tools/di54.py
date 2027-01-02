"""Read-only DI-17 comparison. A boundary reference never authorizes a profile."""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re
from struct import error, pack

from catre.assembly import indexed
from catre.graph import tables
from catre.lineage import serial_fields, solid_id
from catre.scope import named_stream, need
from catre.sections import compact_at, end_of, section
from catre.spec_stream import ref
from tools.bridge49 import paths

UNSUPPORTED = (ValueError, KeyError, IndexError, error, OverflowError, TypeError)
TOOLS = {'HybridBody', 'MechanicalTool', 'GSMTool'}
KINDS = ('Pad', 'Pocket', 'Profile', 'PRTSketch', 'Solid', 'GSMFill')


def graph(spec):
    """Only one catalog and one paired run. Preserve sparse EA identities."""
    (lo, stop, words), = tables(spec)
    start, = (m.start() for m in re.finditer(rb'\x7c\x04....\x7c\x05', spec[:stop], re.S))
    rows, end = section(spec, start, stop, words)
    need(lo == 0 and rows and len(set(words)) == len(words), 'catalog or section')
    need(rows[0].serial > 0 and all(a.serial < b.serial for a, b in zip(rows, rows[1:])),
         'non-increasing EA identities')
    groups = defaultdict(list)
    parents = {}
    for r in rows:
        h = spec[r.link+6:r.link_end]
        if h[0] not in (0x14, 0x54):
            need(h[0] in (0, 1, 4, 0x10, 0x1c), 'unsupported field head')
            continue
        need(h[1] == 1, 'separator')
        _, j = compact_at(h, 2)
        owner, j = compact_at(h, j)
        if h[0] == 0x54:
            _, j = compact_at(h, j)
        need(end_of(h, j, len(h), 10) == len(h), 'field head extent')
        groups[owner].append(r.serial)
        parents[r.serial] = owner
    return {r.serial: r for r in rows}, words, groups, parents, start, end


def fill_boundary(spec, rows, w, fill, base):
    """One indexed Boundary item, independently repeated in the value frame."""
    items, tail = indexed(fill.data, w, 'Boundary')
    (target, oid), = items
    sketch = rows[target]
    need(sketch.kind == 'PRTSketch' and solid_id(spec, sketch, w) == oid
         and sum(solid_id(spec, r, w) == oid for r in rows.values()
                 if r.kind == 'PRTSketch') == 1,
         'boundary target disagreement')
    value = end_of(spec, fill.offset+7, fill.end, 6)
    stop = end_of(spec, value, fill.end, 7)
    need(w.count('Boundary') == 1, 'ambiguous Boundary label')
    packet = ref(w, 'Boundary') + b'\x80' + pack('<I', oid) + b'\xe8\xf4\x17\x37\xfe\xfe'
    body = spec[value+6:stop]
    need(body.startswith(packet) and body.count(ref(w, 'Boundary')) == 1,
         'boundary value disagreement')
    a = base + value + 6
    b = base + fill.link_end - 1 - len(fill.data)
    return dict(relation='Boundary', target_ea=target, target_oid=oid,
                value_packet=[a, a+len(packet)], indexed_prefix=[b, b+len(fill.data)-len(tail)],
                unread_tail_bytes=len(tail))


def inspect_graph(spec, base, accepted):
    rows, w, groups, parents, start, end = graph(spec)
    counts = Counter(r.kind for r in rows.values())
    members = {}
    for r in rows.values():
        if r.kind in TOOLS:
            entries, _ = indexed(r.data, w, '_FtrList')
            for i, oid in entries:
                need(i not in members and solid_id(spec, rows[i], w) == oid,
                     'ambiguous roster or member ID')
                need(parents.get(i) == r.serial, 'roster and owner disagree')
                members[i] = r.serial

    def key(i):
        r = rows[i]
        first = base + rows[groups[i][0]].link if groups.get(i) else None
        return dict(kind=r.kind, ea=i, oid=solid_id(spec, r, w),
                    entity=base+r.offset, field=base+r.link, field_owner=parents.get(i),
                    first_field=first)

    triples = []
    for path in accepted:
        triple = {}
        for role in ('feature', 'profile', 'sketch'):
            evidence = path[role]
            node = key(evidence['serial'])
            need(node['oid'] == evidence['oid'] and node['entity'] == base+evidence['record'][0]
                 and node['field'] == base+evidence['link'][0], 'H-049 key mismatch')
            triple[role] = node
        op, profile, sketch = (triple[k]['ea'] for k in ('feature', 'profile', 'sketch'))
        need(parents.get(profile) == op and op in members and members[op] == members.get(sketch),
             'profile owner or sketch body disagreement')
        triples.append(triple)
    passed = {t['feature']['ea'] for t in triples}
    sketches, candidates = [], []
    for i, r in rows.items():
        if r.kind == 'PRTSketch':
            roster = serial_fields(r, w)['_FtrList']
            need(roster and roster == groups.get(i), 'sketch roster/owner disagreement')
            sketches.append(dict(**key(i), roster_parent=members.get(i), members=len(roster),
                                 ordered_group_match=True))
        elif i in members or r.kind in ('Pad', 'Pocket', 'GSMFill', 'Hole'):
            entry = dict(**key(i), roster_parent=members.get(i))
            if i in passed:
                entry['profile'] = 'see triples'
            elif r.kind in ('Pad', 'Pocket'):
                entry['abstain'] = 'H-049 did not accept this document'
            else:
                entry['abstain'] = 'outside Pad/Pocket'
            if r.kind == 'GSMFill':
                entry['boundary'] = fill_boundary(spec, rows, w, r, base)
            candidates.append(entry)
    return dict(section=[base+start, base+end], graph=base+rows[next(iter(rows))].link-6,
                pairs=len(rows), separator_fields=len(parents),
                counts={k: counts[k] for k in KINDS}, triples=triples,
                candidates=candidates, sketches=sketches)


def observe(raw):
    result = dict(schema='catre-di17-v1', sha256=sha256(raw).hexdigest(), bytes=len(raw))
    try:
        guarded = paths(raw)
    except UNSUPPORTED as exc:
        result['h049'] = dict(abstain=str(exc))
        guarded = None
    try:
        if guarded is None:
            try:
                from catpart.containers import parse_container_table
            except ImportError as exc:
                raise ValueError('diagnostic needs catpart-parser') from exc
            entry, = [c for c in parse_container_table(raw) if c.name == 'CATPrtCont']
            spec, regions = named_stream(raw, bytes.fromhex(entry.guid))
            (base, stop), = regions
        else:
            base, stop = guarded['spec_file_span']
            spec = raw[base:stop]
            result['h049'] = dict(accepted=len(guarded['paths']))
        need(raw[base:stop] == spec, 'non-contiguous specification')
        result['spec'] = [base, stop]
        result['comparison'] = inspect_graph(spec, base, guarded['paths'] if guarded else [])
    except UNSUPPORTED as exc:
        result['diagnostic_abstain'] = str(exc)
    return result


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('file', type=Path)
    report = observe(cli.parse_args().file.read_bytes())
    print(json.dumps(report, indent=2, allow_nan=False))
    raise SystemExit(0 if report.get('comparison', {}).get('triples') else 2)
