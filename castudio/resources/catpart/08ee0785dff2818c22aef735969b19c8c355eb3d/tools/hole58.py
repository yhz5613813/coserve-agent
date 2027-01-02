"""Owner-closure audit for the bounded H-055 R21 family. No CAD output."""
from hashlib import sha256
import json
from pathlib import Path
import sys

from catre.assembly import indexed
from catre.scope import need
from catre.sections import direct
from tools.mixed55 import Experiment
from tools.roster48 import DEV


def closure(e,root):
    seen = set()
    todo = [root]
    while todo:
        n = todo.pop()
        need(n in e.rows and n not in seen,'ambiguous ownership')
        seen.add(n)
        children = e.groups[n]
        need(all(e.owners.get(i)==n for i in children),'owner disagreement')
        todo.extend(children)
    return sorted(seen)


def solver(e,i):
    sk = e.owners[i]
    support = e.fields(sk)['AbsoluteAxis']
    pairs,tail = indexed(e.rows[i].data,e.w,'OutputGeoms')
    axes = e.fields(support)['_FtrList']
    kinds = ['2DAxis_Origin','2DAxis_HDirection','2DAxis_VDirection']
    need(
         e.link(sk,'SolveManager','SolveManager')==i and
         e.nodes[i].refs['AbsoluteAxis']==e.node(support,'SketchSupport').ident and
         e.owners[support]==sk and direct(tail,e.w)=={'AbsoluteAxis':support},
         'solver chart mismatch')
    need(pairs==[(n,e.node(n,k).ident) for n,k in zip(axes,kinds,strict=True)] and
         all(e.fields(n)=={'PlanarSupport':support} and
             e.nodes[n].refs['PlanarSupport']==e.nodes[support].ident for n in axes),
         'solver axis mismatch')
    return {'OutputGeoms':axes,'AbsoluteAxis':support}


def outline(e,op):
    owned = closure(e,op)
    slot = {n:j for j,n in enumerate(owned)}
    normalized = []
    def target(n):
        need(n in e.rows,'unresolved edge')
        return slot[n] if n in slot else 'external:'+e.rows[n].kind

    def edge(v):
        if type(v) is list:
            return [target(n) for n in v]
        if type(v) is tuple:
            return [target(v[0]),v[1]]
        return target(v)

    spans = []
    for i in owned:
        r = e.rows[i]
        fields = solver(e,i) if r.kind=='SolveManager' else e.fields(i)
        need(sorted(fields.get('_FtrList',[]))==sorted(e.groups[i]),'incomplete roster')
        normalized.append([r.kind,r.role,target(e.owners[i]),
                           {k:edge(v) for k,v in fields.items()}])
        spans.append([i,e.base+r.offset,e.base+r.end,e.base+r.link,e.base+r.link_end])
    f = e.fields(op)
    bindings = [e.fields(i)['MAvalue'] for i in f['_FtrList'] if e.rows[i].kind=='MFparameter']
    expected = [f['Diameter'],e.fields(f['StartLimit'])['Length']]
    if 'StandardTable' in f:
        expected.extend([f['ThreadDepth'],f['DiameterThread']])
    if 'TypeObject' in f:
        head = e.fields(f['TypeObject'])
        expected.extend([head['Depth'],head['Diameter']])
    need(bindings==expected and all(n in slot for n in bindings),'parameter binding mismatch')
    # Preserve the external input type separately. First vs later operations
    # differ in the kind of predecessor even when the local structure agrees.
    p = normalized[slot[op]][3]['ResultIN']
    need(p[1]=='ResultOUT' and str(p[0]).startswith('external:'),'unexpected input')
    previous = p[0]
    p[0] = 'external:prior-result'
    signature = sha256(json.dumps(normalized,sort_keys=True).encode()).hexdigest()
    return dict(operation=op, count=len(owned), previous=previous, signature=signature,
                dimensions=bindings, ranges=spans),normalized


def inspect(raw):
    e = Experiment(raw)
    e.run()
    holes = []
    layouts = {}
    taken = set()
    for i in sorted(e.group('Hole')):
        row,layout = outline(e,i)
        ids = {v[0] for v in row['ranges']}
        need(not taken.intersection(ids),'shared ownership')
        taken.update(ids)
        holes.append(row)
        layouts[row['signature']] = layout
    need(holes,'no hole in this sample')
    detached = []
    for i in sorted(e.group('HoleLimit')):
        if i in taken:
            continue
        members = closure(e,i)
        need(e.owners.get(i) is None and not taken.intersection(members)
             and sorted(e.fields(i)['_FtrList'])==members[1:] and
             [e.rows[n].kind for n in members]==['HoleLimit','HoleLimitType','LENGTH','ANGLE'],
             'unexpected detached group')
        detached.append(members)
    return dict(holes=holes,detached=detached),layouts


def audit(directory):
    samples,layouts = {},{}
    for digest,_,_ in DEV[3:5]:
        raw = (directory/digest).read_bytes()
        need(sha256(raw).hexdigest()==digest,'input hash')
        samples[digest],found = inspect(raw)
        layouts.update(found)
    return dict(schema='catre-owner-v1', release='V5R21', samples=samples, layouts=layouts)


if __name__=='__main__':
    print(json.dumps(audit(Path(sys.argv[1])),indent=2,allow_nan=False))
