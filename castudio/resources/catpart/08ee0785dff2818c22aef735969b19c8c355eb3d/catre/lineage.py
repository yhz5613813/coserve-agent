"""Experimental R21 solid history. All offsets are logical CATPrtCont offsets.
Resolve on-disk object IDs, serial references and CATMFBRP inputs independently.
"""
from collections import defaultdict
from dataclasses import dataclass,asdict
import re
from struct import error
from .graph import tables,uint,word,header_id,COMPACT
from .spec_stream import ref
from .sections import section,compact_at
from .scope import read_graph,need


def records(p):
    for lo,stop,words in tables(p):
        for m in re.finditer(rb'\x7c\x04....\x7c\x05',p[lo:stop],re.S):
            try:
                rows,_=section(p,m.start()+lo,stop,words)
            except (ValueError,IndexError,error):
                continue
            if len({r.serial for r in rows})==len(rows) and 'Solid' in words:
                return {r.serial:r for r in rows},words
    raise ValueError('no bounded solid section')


@dataclass(frozen=True)
class Step:
    operation:int
    kind:str
    prior:int|None
    result:int
    sketch:int|None
    serial_ok:bool
    scope_ok:bool
    layout:str
    record:tuple
    links:tuple
    markers:tuple

    def summary(self):
        return asdict(self)


def attribute(data,row,words,key):
    """Match only bounded, unambiguous scalar reference fields."""
    start=row.offset+7+uint(data,row.offset+9)
    need(data[start:start+2]==b'|\x07','unsupported attributes')
    end=start+uint(data,start+2)
    need(end<=row.end,'attribute extent')
    code=re.escape(ref(words,key))
    pattern=rb'(?:^|\xfe)'+code+rb'('+COMPACT+rb')\xe8([\xc4\xc8\xd4\xd8])\x17[\x36\x37](?=\xfe)'
    raw=data[start+6:end]
    matches=re.findall(pattern,raw,re.S)
    if not matches and key=='ResultIN':
        need(len(re.findall(rb'(?:^|\xfe)'+code+rb'\x81\xe9\xd4\x17\x04[\x36\x37]\xfe',raw))==1,
             'unknown initial input')
        return None,None
    need(len(matches)==1,'ambiguous or missing '+key)
    value,tag=matches[0]
    return compact_at(value,0)[0],tag.hex()


def serial_fields(row,words):
    """Only decode scalar, indirect and simple member-vector relationships."""
    raw=row.data
    i=0
    fields={}
    while i<len(raw):
        name,i=word(raw,i,words)
        need(name not in fields,'duplicate key')
        # Serial and identifier pairs. Short identifiers can imitate further fields.
        need(name not in ('ProfileList','Constraints','OutputGeoms','values'),'indexed list')
        if raw[i]==253:
            value,i=compact_at(raw,i+1)
            via,i=word(raw,i,words)
            fields[name]=(value,via)
        elif name in ('_FtrList','RibbonList','ListSpec','FaceList','bloc_children'):
            length,i=compact_at(raw,i)
            need(length<=len(raw)//2 and raw[i]==129,'membership count')
            i+=1
            members=[]
            for _ in range(length):
                value,i=compact_at(raw,i)
                _,i=compact_at(raw,i)
                members.append(value)
            fields[name]=members
        else:
            fields[name],i=compact_at(raw,i)
    return fields


def solid_id(data,r,w):
    start=r.offset+13
    need(0<=r.offset<start<=r.end<=len(data) and data[r.offset:r.offset+2]==b'|\x05'
         and r.offset+uint(data,r.offset+2)==r.end and data[r.offset+6] in (0,2),'object frame')
    end=r.offset+7+uint(data,r.offset+9)
    need(data[r.offset+7:r.offset+9]==b'|\x06' and start<end<=r.end,'header')
    ident=header_id(data[start:end],w,extended=True)
    need(ident not in (0,0xffffffff),'object without identifier')
    return ident


def history(data,graph):
    rows,w=records(data)
    scopes,_,_=read_graph(graph)
    by_feature=defaultdict(list)
    for s in scopes.values():
        by_feature[s.feature].append(s)
    ids=defaultdict(list)
    for r in rows.values():
        if r.kind=='Solid':
            try:
                oid=solid_id(data,r,w)
            except (IndexError,error,ValueError):
                continue
            ids[oid].append(r.serial)
    def solid(oid):
        need(len(ids[oid])==1,'unknown or duplicate solid ID')
        return ids[oid][0]
    # Resolve the aggregate parent of each Solid independently of the
    # position of the operation, including contextual features with no scope.
    parents={}
    for r in rows.values():
        if r.kind!='Solid' or data[r.link+6]!=20:
            continue
        try:
            _,j=compact_at(data,r.link+8)
            parent,j=compact_at(data,j)
            if j+6<=r.link_end and data[j:j+2]==b'|\x0a' and parent in rows:
                parents[r.serial]=parent
        except (IndexError,error,ValueError):
            continue
    candidates={r.serial for r in rows.values() if r.kind in ('Pad','Hole','Pocket')}
    candidates.update(i for i in parents.values() if rows[i].kind not in
                      ('Solid','MechanicalShapeFeature','HybridBody'))
    failed={}
    parsed={}
    producers=defaultdict(list)
    for i in sorted(candidates):
        r=rows[i]
        try:
            oid,ot=attribute(data,r,w,'ResultOUT')
            out=solid(oid)
            prev,it=attribute(data,r,w,'ResultIN')
            prev=solid(prev) if prev is not None else None
            need(out!=prev,'self cycle')
            parsed[i]=(prev,out,it,ot)
            producers[out].append(i)
        except (ValueError,IndexError,error) as ex:
            failed[i]=(r.kind,str(ex))
    steps=[]
    for i,(prev,out,it,ot) in parsed.items():
        r=rows[i]
        expected=producers.get(prev,[])
        fields={}
        try:
            fields=serial_fields(r,w)
            serial_ok=(fields.get('ResultOUT')==out and
                       ('ResultIN' not in fields if prev is None else len(expected)==1 and
                        fields.get('ResultIN')==(expected[0],'ResultOUT')))
        except (ValueError,IndexError,error):
            serial_ok=False
        # Treat corroboration by the Solid parent as mandatory. Do not
        # resolve ambiguous scope versions by their position or visibility.
        serial_ok=serial_ok and parents.get(out)==i
        sketch=None
        base=[] if prev is None else [prev]
        arrows=set()
        for target in by_feature[out]:
            links=tuple(scopes[t].feature for t in target.inputs)
            if not links or links[0]!=i:
                arrows.add((links,()))
                continue
            op=scopes[target.inputs[0]]
            inputs=tuple(scopes[t].feature for t in op.inputs)
            arrows.add((links,inputs))
        valid=False
        if len(arrows)==1:
            links,inputs=next(iter(arrows))
            sketches=[k for k in inputs if k in rows and rows[k].kind=='PRTSketch']
            if len(sketches)==1:
                sketch=sketches[0]
            solid_inputs=[k for k in inputs if k in rows and rows[k].kind=='Solid']
            valid=(list(links)==[i]+base and solid_inputs==base)
        layout='operation' if valid else 'unresolved'
        if (r.kind in ('EdgeFillet','Chamfer','Shell','TritangentFillet') and
                prev is not None and not by_feature[i] and arrows=={((prev,),())}):
            valid=True
            layout='contextual'
        if r.kind in ('RectPattern','CircPattern'):
            # Test the repeated item's result, its sketch and its own input.
            # A different layout links the result directly to the repeated item.
            valid=False
            layout='unresolved'
            seed=fields.get('Item')
            if isinstance(seed,int) and seed in parsed and parsed[seed][1]==prev:
                before=parsed[seed][0]
                if not by_feature[i] and arrows=={((seed,prev),())}:
                    valid=True
                    layout='item'
                elif sketch is not None and before is not None:
                    seed_inputs={tuple(scopes[t].feature for t in s.inputs) for s in by_feature[seed]}
                    if (seed_inputs=={(before,sketch)} and
                            arrows=={((i,prev),(prev,sketch,before))}):
                        valid=True
                        layout='pattern'
        steps.append(Step(i,r.kind,prev,out,sketch,serial_ok,valid,layout,
                          (r.offset,r.end),(r.link,r.link_end),(it,ot)))
    return steps,failed


def ordered(steps):
    """Require one linear chain. Never guess by storage order."""
    need(bool(steps),'empty history')
    by_input={s.prior:s for s in steps}
    need(len(by_input)==len({s.result for s in steps})==len({s.operation for s in steps})==len(steps),
         'branched or duplicate history')
    result=[]
    prev=None
    while prev in by_input:
        step=by_input.pop(prev)
        result.append(step)
        prev=step.result
    need(not by_input,'cycle, disconnected history or missing producer')
    return result


def confirmed(data,graph):
    steps,failed=history(data,graph)
    need(not failed and all(x.serial_ok and x.scope_ok for x in steps),'unconfirmed history')
    return ordered(steps)
