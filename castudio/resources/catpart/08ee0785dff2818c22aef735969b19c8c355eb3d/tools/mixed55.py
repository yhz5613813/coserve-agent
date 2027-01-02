"""Read-only R21 experiment. Separate hole-owned sketches from Pad/Pocket paths."""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
import re
from math import isfinite
from pathlib import Path
from struct import error, unpack_from

from catre.assembly import indexed
from catre.check_document import read_regions
from catre.graph import decode
from catre.incidence import Path as Use, guard
from catre.lineage import attribute, confirmed, serial_fields
from catre.scope import need, read_graph
from catre.sections import end_of
from catre.spec_stream import parse, ref
from tools.di54 import graph

UNSUPPORTED = (ValueError, KeyError, IndexError, TypeError, AttributeError, OverflowError, error)


def numbers(data, count):
    values = []
    pos = 0
    for _ in range(count):
        tag = data[pos]
        pos += 1
        if tag == 0xe6:
            value, = unpack_from('<d', data, pos)
            need(isfinite(value), 'nonfinite scalar')
            pos += 8
        else:
            need(tag == 0xe8, 'unknown scalar')
            value = 0.0
        values.append(value)
    return values, pos


def partition(body, operations, profiles, sketches, paths, holes, nested):
    """Exclude exactly two proven children per Hole. Do not ignore arbitrary extras."""
    need(len(body) == len(set(body)) and holes <= set(body), 'body membership')
    need(set(nested) == holes and not holes & (operations | profiles | sketches),
         'hole coverage')
    private = [k for pair in nested.values() for k in pair]
    need(all(len(pair) == 2 for pair in nested.values()) and
         len(private) == len(set(private)) and set(private) <= sketches and
         not set(private).intersection(body), 'hole sketch reuse or membership')
    guard([k for k in body if k not in holes], operations, profiles, sketches-set(private), paths)


class Experiment:
    def __init__(self, raw):
        regions = read_regions(raw)
        spec, history = regions[16], regions[23]
        self.base, self.hbase = spec.offset, history.offset
        self.s = spec.payload
        stream = parse(self.s)
        need(stream.start == 0 and stream.end == len(self.s) and
             self.s[83:88] == b'V5R21', 'unsupported specification')
        rows, w, groups, owners, start, end = graph(self.s)
        need((stream.first, stream.last) == (start, end) and
             list(rows.values()) == list(stream.rows), 'section disagreement')
        self.rows, self.w, self.groups, self.owners = rows, w, groups, owners
        self.nodes = {i: decode(self.s, r.offset, r.end, w) for i, r in rows.items()}
        self.ids = Counter(n.ident for n in self.nodes.values() if n)
        self.chain = confirmed(self.s, history.payload)
        self.scopes = defaultdict(list)
        self.consumers = defaultdict(list)
        scopes, _, _ = read_graph(history.payload)
        for q in scopes.values():
            inputs = [scopes[t].feature for t in q.inputs]
            self.scopes[q.feature].append((inputs, q.offset))
            for i in inputs:
                self.consumers[i].append(q.feature)

    def group(self, *kinds):
        return {i for i, row in self.rows.items() if row.kind in kinds}

    def node(self, i, kind):
        n = self.nodes[i]
        need(n and n.kind == self.rows[i].kind == kind and self.ids[n.ident] == 1,
             'unknown or duplicate object ID')
        return n

    def key(self, i):
        row = self.rows[i]
        n = self.node(i, row.kind)
        group = self.groups.get(i)
        return dict(ea=i, oid=n.ident, entity=self.base+row.offset,
                    field=self.base+row.link, owner=self.owners[i],
                    first_field=self.base+self.rows[group[0]].link if group else None)

    def value(self, i):
        row = self.rows[i]
        k = end_of(self.s, row.offset+7, row.end, 6)
        end = end_of(self.s, k, row.end, 7)
        return self.s[k+6:end], self.base+k+6

    def fields(self, i):
        return serial_fields(self.rows[i], self.w)

    def link(self, i, label, kind):
        target = self.fields(i)[label]
        parent = self.node(i, self.rows[i].kind)
        need(parent.refs[label] == self.node(target, kind).ident and
             self.owners[target] == i, 'typed link disagreement: '+label)
        return target

    def length(self, i, label, role):
        target = self.link(i, label, 'LENGTH')
        n = self.nodes[target]
        need(n.role == role and n.payload is not None and n.value > 0, 'length role')
        return dict(mm=n.value, offset=self.base+n.payload)

    def point(self, i):
        self.node(i, '2DPoint')
        data, base = self.value(i)
        need(data[1:9] == bytes.fromhex('d53de8e407378381'), 'point encoding')
        xy, size = numbers(data[9:], 2)
        need(data[9+size] == 0xfe, 'point tail')
        return dict(ea=i, xy=xy, span=[base+9, base+9+size])

    def segment_chain(self, i):
        group = self.groups[i]
        points = {k: self.point(k) for k in group if self.rows[k].kind == '2DPoint'}
        edges = {}
        for k in group:
            kind = self.rows[k].kind
            if kind in ('SolveManager', 'SketchSupport', '2DPoint'):
                continue
            need(kind == '2DLine', 'unknown section member')
            fields = self.fields(k)
            a, b = fields['StartPoint'], fields['EndPoint']
            need(a in points and b in points and a != b and a not in edges, 'invalid segment')
            edges[a] = b
        need(len(points) in (2, 3, 5) and len(edges) == len(points)-1, 'section cardinality')
        first, = set(points)-set(edges.values())
        path = [first]
        while path[-1] in edges:
            path.append(edges.pop(path[-1]))
        need(not edges and 2 <= len(path) == len(points), 'disconnected section')
        return [points[k] for k in path]

    def hole(self, i, sk):
        position = self.link(i, 'Sketch', 'PRTSketch')
        need(position != sk and self.owners[sk] == i and self.rows[sk].kind == 'PRTSketch'
             and self.fields(i)['Profile'] == sk and not self.scopes.get(position),
             'ambiguous hole roles')
        need({j for j in self.groups[i] if self.rows[j].kind == 'PRTSketch'} == {position, sk},
             'unexpected hole child')
        data, base = self.value(i)
        token = ref(self.w, 'Profile') + bytes.fromhex('82e8c01737fefe')
        prefix = re.escape(ref(self.w, 'Profile'))
        need(len(re.findall(rb'(?:^|\xfe)'+prefix, data)) == 1 and
             re.search(rb'(?:^|\xfe)'+re.escape(token), data) is not None
             and 'Profile' not in self.nodes[i].refs, 'hole profile encoding')
        marker = base+data.index(token)
        members = [j for j in self.groups[position] if self.rows[j].kind not in ('SolveManager','SketchSupport')]
        extra = {}
        if len(members)==3:
            from catre.position import owner
            from tools.solver77 import Sketches
            need((i,position,sk)==(93,82,106) and members==[88,118,120],'unexpected position roster')
            k = members[0]
            self.node(k,'2DPoint')
            trace = Sketches(self.s,self.base).inspect(position)
            need(trace['indexed'] and trace['constraints']==members[1:] and
                 trace['types']==[33,33] and trace['children']==[87,88,86],'Hole position bindings')
            stream = parse(self.s)
            owner(self.s,stream,self.rows[k],(position,position))
            for d,coord in zip(trace['dimensions'],self.point(k)['xy'],strict=True):
                key,val = d['constraint'],d['length']
                owner(self.s,stream,self.rows[key],(position,2))
                owner(self.s,stream,self.rows[val],(key,))
                need(key==val+1 and not self.rows[val].data and d['mm']==abs(coord)>=.01,
                     'expected exact free Offset')
            extra['offsets'] = trace
        else:
            k, = members
        section = self.segment_chain(sk)
        diameter = self.length(i, 'Diameter', 'Diameter')
        limit = self.link(i, 'StartLimit', 'HoleLimit')
        if len(section) == 2:
            # One observed open section. Its Length slot lacks a full OID.
            key = self.fields(limit)['Length']
            packet, _ = self.value(limit)
            label = re.escape(ref(self.w, 'Length'))
            need(len(re.findall(rb'(?:^|\xfe)'+label+rb'\x83\xe8\xc0\x17\x37\xfe\xfe', packet)) == 1
                 and 'Length' not in self.nodes[limit].refs and self.owners[key] == limit
                 and self.fields(limit)['_FtrList'].count(key) == 1, 'open limit')
            n = self.node(key, 'LENGTH')
            need(n.role == 'Depth' and n.payload is not None and n.value > 0, 'open length')
            depth = dict(mm=n.value, offset=self.base+n.payload, evidence='roster only')
        else:
            depth = self.length(limit, 'Length', 'Depth')
        pts = [p['xy'] for p in section]
        radius = diameter['mm']/2
        # Observed local axial/radial sections. A single line does not encode cut depth.
        x = pts[0][0]
        need(x > 0, 'nonpositive section')
        if 'TypeObject' in self.fields(i):
            head = self.link(i, 'TypeObject', 'HoleCounterBoredType')
            outer = self.length(head, 'Diameter', 'Diameter')
            shoulder = self.length(head, 'Depth', 'Depth')
            y, r = shoulder['mm'], outer['mm']/2
            need(y < x and r > radius, 'counterbore bounds')
            expected = [[x, 0], [x, radius], [y, radius], [y, r], [0, r]]
            extra = dict(counterbore_diameter=outer, counterbore_depth=shoulder)
        elif len(pts) == 2:
            expected = [[x, radius], [0, radius]]
        else:
            expected = [[x, 0], [x, radius], [0, radius]]
        need(pts == expected, 'radial section disagreement')
        need(len(pts) == 2 or x == depth['mm'], 'section depth disagreement')
        return (position, sk), dict(position=self.key(position), point=self.point(k),
            section=self.key(sk), section_points=section, diameter=diameter, length=depth,
            axial_matches_length=x == depth['mm'], profile_packet=marker,
            abstain='direct sketch with no independent Profile OID', **extra)

    def run(self):
        body, = self.group('MechanicalTool')
        ops, holes = self.group('Pad', 'Pocket'), self.group('Hole')
        sketches, profiles = self.group('PRTSketch'), self.group('Profile')
        need({s.operation for s in self.chain} == ops | holes and ops, 'operation coverage')
        roster, _ = indexed(self.rows[body].data, self.w, '_FtrList')
        members = [k for k, _ in roster]
        need(set(members) == set(self.groups[body]) and all(self.key(k)['oid'] == oid
             for k, oid in roster), 'body roster disagreement')
        need(self.node(body, 'MechanicalTool') and self.fields(body)['ResultOUT'] == (self.chain[-1].operation, 'ResultOUT') and
             attribute(self.s, self.rows[body], self.w, 'ResultOUT')[0] ==
             self.node(self.chain[-1].result, 'Solid').ident, 'final result')
        for k in sketches:
            need(self.fields(k)['_FtrList'] == self.groups[k], 'sketch owner disagreement')
        paths, nested, records = [], {}, []
        for step in self.chain:
            i, sk = step.operation, step.sketch
            fields = self.fields(i)
            roster = fields['_FtrList']
            need(len(roster) == len(set(roster)) and set(roster) == set(self.groups[i])
                 and self.owners[i] == body, 'operation roster disagreement')
            (inputs, offset), = self.scopes[i]
            prior = [] if step.prior is None else [step.prior]
            need(sk in sketches and inputs == prior+[sk] and len(self.scopes[sk]) == 1
                 and self.consumers[sk] == [i], 'scope conflict')
            record = dict(kind=step.kind, operation=self.key(i), scope=self.hbase+offset,
                          result_tag=step.markers[1])
            if i in holes:
                nested[i], details = self.hole(i, sk)
                record.update(details)
            else:
                p = self.link(i, 'Profile', 'Profile')
                need(p in roster and not self.groups.get(p), 'profile membership')
                entries, tail = indexed(self.rows[p].data, self.w, 'ProfileList')
                (target, oid), = entries
                need(self.nodes[p].refs['ProfileList'] == oid == self.node(target,'PRTSketch').ident
                     and self.owners[target] == body, 'sketch ID disagreement')
                paths.append(Use(i, p, (target,), sk, tail))
                record.update(profile=self.key(p), sketch=self.key(target))
            records.append(record)
        partition(members, ops, profiles, sketches, paths, holes, nested)
        return dict(paths=len(paths), hole_pairs=len(nested), records=records)


def observe(raw):
    result = dict(sha256=sha256(raw).hexdigest())
    try:
        result.update(Experiment(raw).run())
    except UNSUPPORTED as exc:
        result['abstain'] = str(exc)
    return result


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('file', type=Path)
    report = observe(cli.parse_args().file.read_bytes())
    print(json.dumps(report, indent=2, allow_nan=False))
    raise SystemExit(2 if 'abstain' in report else 0)
