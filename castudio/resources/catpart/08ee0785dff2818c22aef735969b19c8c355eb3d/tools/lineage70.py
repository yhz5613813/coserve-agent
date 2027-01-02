"""Trace R21 Hole result faces by history cells and boundary edges, without spatial matching."""
from hashlib import sha256
import json
from math import dist
from pathlib import Path
from struct import pack
import sys

from catre.cgm_check import objects, counted, payload, face_cycles
from catre.check_document import read_regions
from catre.scope import need, read_graph
from tools.bore56 import trims
from tools.mixed55 import Experiment
from tools.roster48 import DEV


def interfaces(book,rows,replacements):
    """Cancel the two seams of each split wall, then join adjacent section rims."""
    rims = []
    for row in rows:
        halves = [{edge for _,cycle in face_cycles(book,face) for edge,*_ in cycle}
                  for face in row['faces']]
        if row['role']=='wall':
            a,b = halves
            need(len(a)==len(b)==4 and len(a & b)==2,'wall seam mismatch')
            rims.append(a ^ b)
        else:
            ring, = halves
            need(len(ring)==(2 if row['role']=='floor' else 4),'planar rim count')
            rims.append(ring)
    joints = []
    for left,right in zip(rims,rims[1:]):
        shared = left & right
        need(len(shared)==2,'section rim mismatch')
        joints.append(sorted(shared))
        left -= shared
        right -= shared
    openings = [set(r['edges']) for r in replacements]
    need(all(len(r)==2 and r<=rims[-1] for r in openings) and
         sum(map(len,openings))==len(rims[-1]) and set.union(*openings)==rims[-1]
         and not any(rims[:-1]),'external rim mismatch')
    return joints


def trace(raw, *, after_pocket=False):
    regions = read_regions(raw)
    book = objects(regions[20].payload)
    history = regions[23]
    scopes,cells,_ = read_graph(history.payload)
    by_feature = {s.feature:s for s in scopes.values()}
    need(len(scopes)==len(by_feature),'ambiguous history')
    e = Experiment(raw)
    records = e.run()['records']
    need(e.chain[0].kind=='Pad' and len(e.chain)>1,'expected stock and cuts')
    walls = {w['tag']:w for w in trims(raw)}

    def tag(i):
        d = cells[i].details
        need(len(d)>=9 and d[-9:-5]==bytes.fromhex('01000400') and d[-1]==0,
             'unsupported cell target')
        return int.from_bytes(d[-5:-1],'little')

    def children(t,kind):
        return counted(t,payload(book,t,kind))[0]

    def shell(scope):
        t = scope.body
        for kind in (91,101,96):
            t, = children(t,kind)
        faces = children(t,97)
        need(len(faces)==len(set(faces)) and sorted(faces)==sorted(map(tag,scope.nodes)),
             'history to shell mismatch')
        return set(scope.nodes)

    def loops(i):
        face = tag(i)
        surface,*ids = children(face,95)
        cycles = face_cycles(book,face)
        return surface,{k:frozenset(rows)
                        for k,(_,rows) in zip(ids,cycles,strict=True)}

    def parent(i):
        p, = cells[i].parents
        return p

    def span(i):
        pos = history.offset+cells[i].offset+16
        return [pos,pos+4]

    stages = []
    start = 1
    if after_pocket:
        need([v.kind for v in e.chain]==['Pad','Pocket','Hole'],'expected mixed chain')
        start = 2
    previous = by_feature[e.chain[start-1].result]
    old = shell(previous)
    survivors = set()
    for step,rec in zip(e.chain[start:],records[start:],strict=True):
        sec,tool,result = (by_feature[k] for k in (step.sketch,step.operation,step.result))
        need(tool.inputs==(previous.serial,sec.serial) and
             result.inputs==(tool.serial,previous.serial),'scope predecessors')
        cutter,new = shell(tool),shell(result)
        need(survivors<=new,'earlier Hole face lost')
        if step.kind=='Pocket':
            need(step==e.chain[-1] and stages,'only a terminal Pocket is supported')
            break
        need(step.kind=='Hole','expected Hole')
        wire, = children(sec.body,91)
        edges = children(wire,92)
        generators = [i for i in sec.nodes if book[tag(i)][0]==94]
        need(list(map(tag,generators))==edges and len(edges)==len(rec['section_points'])-1
             and len(set(edges))==len(edges),'section edge order')
        # Partition by the immediate parent before using any dimensions.
        created = {i for i in cutter if parent(i) in generators}
        caps = cutter-created
        changed = new-old-created
        need(all(cells[i].owner==tool.serial for i in cutter) and not caps & new
             and created<=new and not old & cutter and len(caps)==len(changed)==len(old-new)
             and len(caps) in (1,2) and {parent(i) for i in caps}==old-new
             and {parent(i) for i in changed}==old-new,'cap lineage')
        replacements = []
        for i in sorted(changed):
            ancestor = parent(i)
            lid, = [j for j in caps if parent(j)==ancestor]
            surface,prior = loops(ancestor)
            target,after = loops(i)
            cap,rim = loops(lid)
            need(cells[i].owner==result.serial and cells[i].details[0]==1
                 and surface==target==cap and book[surface][0]==39
                 and prior.keys()<after.keys() and len(after)==len(prior)+1,'trim ancestry')
            extra, = after.keys()-prior.keys()
            border, = rim.values()
            reverse = {(edge,b,a,curve,2) for edge,a,b,curve,sense in border if sense==7}
            need(len(border)==len(reverse)==2 and after[extra]==reverse,'cap edge disagreement')
            replacements.append(dict(old=ancestor,new=i,cap=lid,added_loop=extra,
                                     edges=sorted(v[0] for v in border),parent_span=span(i)))
        rows = []
        points = [p['xy'] for p in rec['section_points']]
        for j,g in enumerate(generators):
            group = sorted(i for i in created if parent(i)==g)
            surfaces = {loops(i)[0] for i in group}
            need(len(surfaces)==1,'section face family')
            surface, = surfaces
            a,b = points[j:j+2]
            if a[1]==b[1]:
                need(len(group)==2 and surface in walls,'missing pair of half walls')
                wall = walls[surface]
                need(sorted(f['tag'] for f in wall['faces'])==sorted(map(tag,group)),
                     'wrong half walls')
                limits = [0,rec['length']['mm']] if len(edges)==1 else sorted([a[0],b[0]])
                need(dist(wall['xy'],rec['point']['xy'])<1e-8 and
                     abs(wall['radius']-a[1])<1e-8 and dist(wall['trim_z'],limits)<1e-8,
                     'wall dimensions')
                role = 'wall'
            else:
                role = 'floor' if min(a[1],b[1])==0 else 'shoulder'
                need(len(group)==1 and a[0]==b[0] and book[surface][0]==39 and
                     len(loops(group[0])[1])==(1 if role=='floor' else 2),'radial face')
            rows.append(dict(role=role,generator=g,edge=tag(g),cells=group,
                             faces=list(map(tag,group)),surface=surface,
                             parent_spans=list(map(span,group))))
        need(len(caps)==(2 if len(edges)==1 else 1),'unexpected opening count')
        survivors.update(created)
        stages.append(dict(hole=step.operation,position=rec['position']['ea'],section=step.sketch,
                           prior=step.prior,result=step.result,scope=result.serial,
                           carried=sorted(old & new),faces=rows,replacements=replacements,
                           internal_rims=interfaces(book,rows,replacements),
                           shell_faces=len(new)))
        previous,old = result,new
    need(stages,'no Hole')
    return dict(stages=stages,surviving=sorted(survivors),final_result=e.chain[-1].result)


def controls(raw,report):
    first,second = report['stages'][:2]
    base = first['faces'][-1]
    wall = second['faces'][0]
    entry = next(v for v in second['replacements'] if v['old']==first['replacements'][0]['new'])
    edits = {'prior_wall':(wall['parent_spans'][0],base['generator']),
             'skipped_trim':(entry['parent_span'],first['replacements'][0]['old']),
             'floor_to_wall':(first['faces'][0]['parent_spans'][0],base['generator'])}
    rejected = {}
    for key,((a,b),target) in edits.items():
        bad = raw[:a]+pack('<I',target)+raw[b:]
        # Confirm the existing operation-level checks still accept each control.
        Experiment(bad).run()
        try:
            trace(bad)
        except ValueError as err:
            rejected[key] = dict(span=[a,b],reason=str(err))
        else:
            raise ValueError('missed '+key)
    return rejected


def audit(folder):
    samples = {}
    for digest,_,_ in DEV[3:5]:
        raw = (folder/digest).read_bytes()
        need(sha256(raw).hexdigest()==digest,'input hash')
        report = trace(raw)
        book = objects(read_regions(raw)[20].payload)
        crossed = []
        for stage in report['stages']:
            first,*rest = stage['faces']
            if first['role']!='floor':
                continue
            for other in report['stages']:
                alt = other['faces'][0]
                if alt is first or alt['role']!='floor' or alt['surface']!=first['surface']:
                    continue
                try:
                    interfaces(book,[alt,*rest],stage['replacements'])
                except ValueError as err:
                    need(str(err)=='section rim mismatch','unrelated floor failure')
                    crossed.append([stage['hole'],other['hole']])
                else:
                    raise ValueError('accepted another floor on same plane')
        samples[digest] = dict(report,controls=controls(raw,report),rejected_floors=crossed)
    return samples


if __name__=='__main__':
    print(json.dumps(audit(Path(sys.argv[1])),indent=2))
