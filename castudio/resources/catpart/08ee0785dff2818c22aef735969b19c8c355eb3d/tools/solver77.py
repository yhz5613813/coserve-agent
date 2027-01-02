"""Read-only R21 sketch solver audit. No evaluation of document code."""
from collections import Counter
from hashlib import sha256
import json
from math import dist, hypot, isclose
from pathlib import Path
from struct import pack
import sys

from catre.axis_constraints import line_operands
from catre.centering import attrs, distances, local_point
from catre.check_document import read_regions
from catre.construct import integer
from catre.foundation import compact
from catre.graph import decode, word
from catre.lineage import serial_fields
from catre.position import distance
from catre.radius import parse_radius
from catre.scope import named_stream, need
from catre.sections import compact_at, end_of
from catre.sketch_dimension import TYPE37
from catre.spec_stream import ref
from tools.di54 import graph
from tools.roster48 import DEV

X = bytes.fromhex
AXES = ['2DAxis_Origin', '2DAxis_HDirection', '2DAxis_VDirection']


def vector(data, pos, tagged=False):
    """Read serial and object ID pairs, retaining explicit zero separators."""
    count, pos = compact_at(data, pos)
    need(0 < count <= len(data)//2 and data[pos] == 129, 'vector header')
    pairs = []
    pos += 1
    for _ in range(count):
        if tagged:
            need(data[pos] == 5, 'relation argument')
            pos += 1
        ea, pos = compact_at(data, pos)
        oid, pos = compact_at(data, pos)
        pairs.append((ea, oid))
    return pairs, pos


def constraint(data, words):
    """Bounded descriptors for point, line, circle and axis bindings."""
    pos, links = 0, {}
    while pos < len(data):
        name, pos = word(data, pos, words)
        need(name not in links, 'duplicate constraint field')
        if name == 'ftype':
            d = data[pos:pos+52]
            need(len(d) == 52 and d[:30] == TYPE37[:30] and d[34:51] == TYPE37[34:51]
                 and d[51] in (133, 135), 'constraint descriptor')
            links[name] = int.from_bytes(d[30:34], 'little')
            links['suffix'] = d[51]
            pos += 52
        elif name in ('_FtrList', 'values', 'elts', 'blocs'):
            links[name], pos = vector(data, pos)
            need(name == 'values' or all(oid == 0 for _, oid in links[name]), 'list separators')
        else:
            need(name in ('father', 'CstAttr_Dimension', 'CstAttr_DimensionAxis'), 'constraint field')
            links[name], pos = compact_at(data, pos)
    need(links['elts'] == links['blocs'], 'constraint targets')
    return links


class Sketches:
    def __init__(self, spec, base):
        self.data, self.base = spec, base
        self.rows, self.w, self.groups, self.owners, _, _ = graph(spec)
        self.nodes = {i: decode(spec, r.offset, r.end, self.w) for i, r in self.rows.items()}
        self.ids = Counter(n.ident for n in self.nodes.values() if n)

    def oid(self, i, kind):
        n = self.nodes[i]
        need(n and n.kind == self.rows[i].kind == kind and self.ids[n.ident] == 1, 'target ID')
        return n.ident

    def link(self, i):
        r = self.rows[i]
        return [self.base+r.link_end-1-len(r.data), self.base+r.link_end-1]

    def packet(self, i, name, suffix):
        r = self.rows[i]
        data = attrs(self.data, r)
        term = ref(self.w, name) + suffix
        need(data.count(term) == 1, name + ' value')
        pos = data.index(term)
        need(pos == 0 or data[pos-1] == 254, 'value boundary')
        start = self.base + end_of(self.data, r.offset+7, r.end, 6) + 6 + pos
        return [start, start+len(term)]

    def terminal(self, solver, label, oid, suffix):
        """Require one verified terminal, whether the ID is compact or five bytes."""
        data = attrs(self.data, self.rows[solver])
        forms = {compact(oid), integer(oid)}
        matches = [form for form in forms if ref(self.w, label)+form+suffix in data]
        need(len(matches) == 1, label + ' value')
        return self.packet(solver, label, matches[0]+suffix)

    def line_endpoints(self, sketch, origin, i):
        """Resolve local point serials independently of the line's parametric interval."""
        links = serial_fields(self.rows[i], self.w)
        need(set(links) == {'StartPoint', 'EndPoint'}, 'line endpoint links')
        a, b = links['StartPoint'], links['EndPoint']
        need(a != b, 'identical endpoints')
        x, y, u, v, lo, hi = line_operands(self.data, self.rows[i], 6)
        need(lo < hi and isclose(hypot(u, v), 1, abs_tol=1e-10), 'line direction or interval')
        for key, t in ((a, lo), (b, hi)):
            need(key == origin or (self.owners.get(key) == sketch and self.rows[key].kind == '2DPoint'),
                 'line endpoint ownership')
            point = local_point(self.data, self.rows[key])
            need(dist(point, (x+u*t, y+v*t)) < 1e-8, 'line endpoint disagreement')
        return a, b

    def formula(self, i):
        """One observed RelationExpFct layout. Accept only three known arithmetic templates."""
        nodes, rows, w = self.nodes, self.rows, self.w
        relation = serial_fields(rows[i], w)['Valby']
        need(nodes[i].refs.get('Valby') == self.oid(relation, 'RelationExpFct'), 'Valby target')
        data = rows[relation].data
        name, pos = word(data, 0, w)
        need(name == 'paramin', 'input vector')
        source, pos = vector(data, pos, tagged=True)
        args = [n for n, _ in source]
        need(all(rows[k].kind == 'LENGTH' and oid == 0 for k, oid in source), 'input type')
        self.packet(relation, 'paramin', b'\x80' + pack('<I', self.oid(args[-1], 'LENGTH')) +
                    X('e8f40b37fefe'))
        name, pos = word(data, pos, w)
        active, pos = compact_at(data, pos)
        key, pos = word(data, pos, w)
        body, pos = compact_at(data, pos)
        need((name, key) == ('active', 'expression') and self.groups[relation] == [body, active]
             and rows[active].kind == 'Boolean' and rows[body].kind == 'Formula', 'relation owners')
        key, pos = word(data, pos, w)
        children, pos = vector(data, pos)
        need(key == 'Components' and children == [(active, 0)], 'relation activity')
        key, pos = word(data, pos, w)
        output, pos = vector(data, pos, tagged=True)
        need(key == 'paramout' and output == [(i, 0)] and pos == len(data), 'relation output')
        packet = attrs(self.data, rows[body])
        marker = ref(w, 'body') + b'\x80'
        need(packet.count(marker) == 1, 'formula body')
        start = packet.index(marker) + len(marker) + 4
        need(packet[start:start+4] == X('e8c01237'), 'formula expression')
        token, stop = word(packet, start+4, w)
        need(packet[stop] == 254, 'formula terminator')
        vals = [nodes[k].value for k in args]
        if token == '#1_ ':
            answer, = vals
        elif token == '#1_ / 2':
            a, = vals
            answer = a/2
        else:
            need(token == '((2 * #1_) + #2_) / 6', 'unknown formula')
            a, b = vals
            answer = (2*a+b)/6
        need(isclose(answer, nodes[i].value, abs_tol=1e-8, rel_tol=1e-10), 'formula result')
        return dict(relation=relation, expression=body, inputs=args, inputs_mm=vals,
                    calculated_mm=answer, link=self.link(relation))

    def dimension(self, key, fields, targets, sketch):
        rows, n = self.rows, self.nodes
        code = fields['ftype']
        (i, oid), = fields['values']
        target = self.oid(i, 'LENGTH')
        need((oid == target or (fields['suffix'] == 135 and oid == 0))
             and n[key].refs.get('values') == target and self.groups[key] == [i]
             and i in [k for k, _ in fields['_FtrList']], 'length references')
        val = n[i].value
        need(n[i].payload is not None and val > 0 and self.data[n[i].payload-1] == 230,
             'length scalar')
        start = self.base + n[i].payload
        out = dict(constraint=key, type=code, targets=targets, length=i, mm=val,
                   span=[start, start+8], link=self.link(key))
        if code == 33:
            d = distance(self.data, rows, self.w, n, key)
            need(d['matches'] and d['sketch'] == sketch, 'offset disagreement')
        elif code == 37:
            line, = targets
            _, _, u, v, lo, hi = line_operands(self.data, rows[line], 6)
            need(fields['father'] == line and rows[i].role == 'Length'
                 and isclose(hypot(u, v)*abs(hi-lo), val, abs_tol=1e-8), 'line length')
        else:
            need(code == 44, 'unknown dimension')
            info = parse_radius(self.data, rows, self.w, key)
            need(info['matches'] and info['stored'] == val, 'radius length')
        if rows[i].data:
            out['formula'] = self.formula(i)
        return out

    def support_axes(self, sketch, axis):
        """The ordinary layout owns exactly the full axis roster."""
        axes = self.groups[axis]
        need(serial_fields(self.rows[axis], self.w)['_FtrList'] == axes, 'axis support')
        return axes

    def inspect(self, sketch):
        rows, n, w = self.rows, self.nodes, self.w
        f = serial_fields(rows[sketch], w)
        solver, axis = f['SolveManager'], f['AbsoluteAxis']
        axes = self.support_axes(sketch, axis)
        need(f['_FtrList'] == self.groups[sketch] and solver in f['_FtrList'] and axis in f['_FtrList']
             and n[sketch].refs.get('SolveManager') == self.oid(solver, 'SolveManager')
             and n[solver].refs.get('AbsoluteAxis') == self.oid(axis, 'SketchSupport')
             and f['Geometries'] == (solver, 'OutputGeoms'), 'sketch ownership')
        need([rows[k].kind for k in axes] == AXES
             and all(serial_fields(rows[k], w) == {'PlanarSupport': axis}
                     and n[k].refs.get('PlanarSupport') == n[axis].ident for k in axes), 'axis support')
        keys = [k for k in f['_FtrList'] if rows[k].kind == 'ConstraintDYS']
        data = rows[solver].data
        pos = 0
        lists = [('OutputGeoms', axes)]
        if keys:
            lists.insert(0, ('Constraints', keys))
            summary = self.terminal(solver, 'Constraints', n[keys[-1]].ident, X('e8f41737fefe'))
        else:
            summary = self.packet(solver, 'Constraints', X('81e9f4170437fefe'))
        last = n[axes[-1]].ident
        self.terminal(solver, 'OutputGeoms', last, X('e8f81737fefe'))
        need(n[sketch].refs.get('Geometries') == last, 'sketch endpoint')
        modes = set()
        for label, serials in lists:
            name, pos = word(data, pos, w)
            pairs, pos = vector(data, pos)
            need(name == label and [i for i, _ in pairs] == serials, 'solver membership')
            for i, oid in pairs:
                need(oid in (0, self.oid(i, rows[i].kind)), 'solver object ID')
                modes.add(bool(oid))
        need(len(modes) == 1 and data[pos:] == ref(w, 'AbsoluteAxis') + compact(axis), 'solver layout')
        indexed = modes.pop()
        members, types, dims, offsets = [], [], [], []
        for key in keys:
            rel = constraint(rows[key].data, w)
            code = rel['ftype']
            types.append(code)
            need(rel['suffix'] == (133 if indexed else 135), 'solver list form')
            targets = [i for i, _ in rel['elts']]
            need(all(i in f['_FtrList'] or i in axes for i in targets), 'nonlocal targets')
            members.extend(targets)
            if code in (33, 37, 44):
                dims.append(self.dimension(key, rel, targets, sketch))
                if code == 33 and targets[0] in axes:
                    offsets.append(targets)
                continue
            need(rel['father'] == sketch and 'values' not in rel, 'geometric owner')
            if code in (49, 50):
                line, direction = targets
                u, v = line_operands(self.data, rows[line], 4)[2:]
                need(direction == axes[code-48] and (abs(u), abs(v)) == ((1, 0) if code == 49 else (0, 1)),
                     'axis alignment')
            elif code == 46:
                need(distances(self.data, rows, targets)['centered'], 'line symmetry')
            else:
                need(code == 34, 'unsupported constraint')
                a, b = targets
                if b in axes:
                    need(distance(self.data, rows, w, n, key)['matches'], 'axis coincidence')
                else:
                    need(dist(local_point(self.data, rows[a]), local_point(self.data, rows[b])) < 1e-8,
                         'point coincidence')
        if len(offsets) == 2:
            need([a for a, _ in offsets] == axes[:0:-1] and offsets[0][1] == offsets[1][1],
                 'ordered position axes')
        for i in f['_FtrList']:
            if rows[i].kind == '2DLine':
                self.line_endpoints(sketch, axes[0], i)
        children = list(dict.fromkeys(members))
        need(f.get('bloc_children', []) == children, 'constraint target order')
        return dict(sketch=sketch, solver=solver, support=axis, axes=axes, indexed=indexed,
                    constraints=keys, types=types, children=children, dimensions=dims,
                    terminal=summary, link=self.link(solver))

    def roles(self):
        uses = {}
        for op, row in self.rows.items():
            if row.kind == 'Hole':
                fields = serial_fields(row, self.w)
                point_sk, section = fields['Sketch'], fields['Profile']
                need(self.nodes[op].refs.get('Sketch') == self.oid(point_sk, 'PRTSketch'),
                     'Hole positioning sketch')
                for i, role in [(point_sk, 'position'), (section, 'section')]:
                    need(i not in uses and self.owners[i] == op, 'private sketch')
                    uses[i] = dict(operation=op, role=role)
                point, = [j for j in self.groups[point_sk] if self.rows[j].kind == '2DPoint']
                uses[point_sk].update(point=point, xy=list(local_point(self.data, self.rows[point])))
            elif row.kind == 'Profile':
                key, pos = word(row.data, 0, self.w)
                ((sk, uid),), stop = vector(row.data, pos)
                operation = self.owners[op]
                need(key == 'ProfileList' and sk not in uses and stop == len(row.data)
                     and uid in (0, self.oid(sk, 'PRTSketch'))
                     and serial_fields(self.rows[operation], self.w)['Profile'] == op, 'profile sketch')
                uses[sk] = dict(operation=operation, role=self.rows[operation].kind)
        return uses

    def all(self):
        uses = self.roles()
        results = [dict(**self.inspect(i), **uses[i]) for i, r in self.rows.items() if r.kind == 'PRTSketch']
        for field, kind in [('solver', 'SolveManager'), ('constraints', 'ConstraintDYS')]:
            used = [i for r in results for i in ([r[field]] if field == 'solver' else r[field])]
            need(sorted(used) == sorted(i for i, r in self.rows.items() if r.kind == kind), 'solver coverage')
        return results


def trace(raw):
    region = read_regions(raw)[16]
    return Sketches(region.payload, region.offset).all()


def ordinals(e):
    result = []
    for i,r in e.rows.items():
        if r.kind=='ConstraintDYS':
            pos = r.offset+15
            name = ref(e.w,r.kind)+ref(e.w,r.role)+b'\xea'+pack('<I',i)+b'\x80'
            need(e.s.startswith(name,pos),'constraint header')
            start = pos+len(name)+5
            ordinal,end = compact_at(e.s,start)
            need(e.s.startswith(integer(e.node(i,r.kind).ident),end),'constraint identity')
            result.append([i,ordinal,e.base+start,e.base+end])
    return result


def controls(g, sketch, name):
    """Fixed-width changes to specification bytes only. No documents are emitted."""
    rejected = {}

    def reject(label, changes, reason):
        bad = g.data
        spans = []
        for start, replacement in changes:
            lo = start-g.base
            hi = lo+len(replacement)
            need(0 <= lo < hi <= len(bad) and bad[lo:hi] != replacement, 'invalid control')
            bad = bad[:lo] + replacement + bad[hi:]
            spans.append([start, start+len(replacement)])
        try:
            Sketches(bad, g.base).all()
        except ValueError as exc:
            need(str(exc) == reason, 'unrelated control failure ' + str(exc))
            rejected[label] = dict(spans=spans, reason=reason)
        else:
            raise ValueError('accepted ' + label)

    def changed_id(start, old, new):
        pos = start-g.base
        value, end = compact_at(g.data, pos)
        wide = g.data[pos] == 128
        data = (integer if wide else compact)(g.nodes[new].ident)
        need(value == g.nodes[old].ident and len(data) == end-pos, 'control ID width')
        return start+int(wide), data[int(wide):]

    if sketch['indexed']:
        a, b = sketch['link']
        h, v = sketch['axes'][1:]
        body = g.data[a-g.base:b-g.base]
        label, pos = word(body, 0, g.w)
        if label == 'Constraints':
            _, pos = vector(body, pos)
            label, pos = word(body, pos, g.w)
        need(label == 'OutputGeoms', 'axis control')
        _, pos = compact_at(body, pos)
        _, pos = compact_at(body, pos+1)  # separator then origin serial
        _, pos = compact_at(body, pos)    # origin ID
        key, pos = compact_at(body, pos)  # horizontal serial
        need(key == h, 'horizontal axis control')
        reject('wrong_axis_id', [changed_id(a+pos, h, v)], 'solver object ID')
    if len(sketch['constraints']) >= 2:
        first, last = sketch['constraints'][0], sketch['constraints'][-1]
        a = sketch['terminal'][0] + len(ref(g.w, 'Constraints'))
        reject('first_instead_of_last', [changed_id(a, last, first)], 'Constraints value')
    if name == 'K12_equal':
        first, second = [d for d in sketch['dimensions'] if d['type'] == 33]
        need(first['mm'] == second['mm'], 'equal distances required')
        exchanges = []
        for dim, other in [(first, second), (second, first)]:
            link = g.rows[dim['constraint']].data
            for key in ('elts', 'blocs'):
                prefix = ref(g.w, key) + X('8381')
                need(link.count(prefix) == 1, 'ambiguous offset target')
                pos = link.index(prefix) + len(prefix)
                old, end = compact_at(link, pos)
                new = compact(other['targets'][0])
                need(old == dim['targets'][0] and len(new) == end-pos, 'axis operand')
                exchanges.append((dim['link'][0]+pos, new))
        reject('exchanged_axes', exchanges, 'ordered position axes')
        reject('stale_offset', [(first['span'][0], pack('<d', first['mm']+1))], 'offset disagreement')
    if name == 'shaft':
        dims = [d for d in sketch['dimensions'] if d['mm'] == sketch['dimensions'][-1]['mm']]
        a, b = dims
        changes = []
        for dim, other in [(a, b), (b, a)]:
            pos = dim['formula']['link'][1]-2
            need(g.data[pos] == compact(dim['length'])[0], 'paramout position')
            changes.append((pos, compact(other['length'])))
        reject('equal_outputs', changes, 'relation output')
        i = b['formula']['inputs'][0]
        source = g.nodes[i]
        reject('stale_input', [(source.payload, pack('<d', source.value+1))], 'formula result')
    return rejected


def sample(raw, name):
    if name == 'shaft':
        from catpart.containers import parse_container_table
        entry, = [c for c in parse_container_table(raw) if c.name == 'CATPrtCont']
        spec, _ = named_stream(raw, bytes.fromhex(entry.guid))
        g = Sketches(spec, 0)
    else:
        region = read_regions(raw)[16]
        g = Sketches(region.payload, region.offset)
    sketches = g.all()
    # Probe the Hole position where present, and the most constrained sketch otherwise.
    positions = [s for s in sketches if s['role'] == 'position']
    control = positions[0] if positions else max(sketches, key=lambda s: len(s['constraints']))
    if name == 'K12_equal':
        control, = [s for s in sketches if 33 in s['types']]
    return dict(sha256=sha256(raw).hexdigest(), base='CATPrtCont' if name == 'shaft' else 'file',
                constraints=sum(len(s['constraints']) for s in sketches),
                dimensions=sum(len(s['dimensions']) for s in sketches),
                sketches=sketches, controls=controls(g, control, name))


def generated(include_axis=False):
    from tools import audit52, k19
    yield 'K19', k19.build('base')
    for i, (name, doc, _) in enumerate(audit52.cases()):
        if name in ('K12', 'K12_equal') or include_axis and name in ('K12_Xzero', 'K12_Yzero'):
            design = audit52.parse_design(json.dumps(doc))
            uid = audit52.Identity(1797760000+i, 45000+i)
            yield name, audit52.compile_design(design, uid, positioned=True)[0]
        if name == 'K12_equal':
            break


def axis_probe(raw):
    """Report where first-use order disagrees with K12 at a zero coordinate."""
    spec = read_regions(raw)[16]
    g = Sketches(spec.payload, spec.offset)
    sketch, = [i for i in g.rows if g.rows[i].kind == 'PRTSketch' and
               any(g.rows[k].kind == '2DCircle' for k in g.groups[i])]
    stored = serial_fields(g.rows[sketch], g.w)['bloc_children']
    order = [j for i in g.groups[sketch] if g.rows[i].kind == 'ConstraintDYS'
             for j, _ in constraint(g.rows[i].data, g.w)['elts']]
    predicted = list(dict.fromkeys(order))
    try:
        g.all()
    except ValueError as exc:
        need(str(exc) == 'constraint target order' and stored != predicted, 'unrelated axis rejection')
    else:
        need(stored == predicted, 'missed order difference')
    return dict(sha256=sha256(raw).hexdigest(), sketch=sketch, link=g.link(sketch),
                stored=stored, first_use=predicted, matches=stored == predicted)


def audit(folder):
    native = {}
    for name, (digest, release, _) in zip(('shaft', 'pads', 'older', 'updated'), DEV[1:5], strict=True):
        raw = (folder/digest).read_bytes()
        need(sha256(raw).hexdigest() == digest, 'input digest')
        native[name] = dict(release=release, **sample(raw, name))
    samples, axes = {}, {}
    for name, raw in generated(include_axis=True):
        if name.endswith('zero'):
            axes[name] = axis_probe(raw)
        else:
            samples[name] = sample(raw, name)
    return dict(native=native, generated=samples, axis_controls=axes)


if __name__ == '__main__':
    print(json.dumps(audit(Path(sys.argv[1])), indent=2, allow_nan=False))
