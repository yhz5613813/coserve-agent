"""Bounded resolution of the constant-radius branch in R21 edge references."""
import re
from math import isfinite
from struct import unpack_from
from .scope import need
from .graph import word,uint
from .sections import compact_at
from .lineage import serial_fields

def fields(row,words):
    raw=row.data
    at=0
    out={}
    while at<len(raw):
        name,at=word(raw,at,words)
        need(name not in out,'duplicate edge field')
        if raw[at]==253:
            value,at=compact_at(raw,at+1)
            via,at=word(raw,at,words)
            out[name]=(value,via)
        elif name in ('_FtrList','ObjectList','FirstOperand','SecondOperand','_SpecList','_Limits','_BeginLimits','_EndLimits','LocationsInit','ToutesLesAretes'):
            n,at=compact_at(raw,at)
            if n==0 and at==len(raw):
                out[name]=[]
                continue
            need(n<=len(raw)//2 and raw[at]==129,'edge list')
            at+=1
            out[name]=[]
            for _ in range(n):
                item,at=compact_at(raw,at)
                _,at=compact_at(raw,at)
                out[name].append(item)
        else:
            out[name],at=compact_at(raw,at)
    return out

def radius(p,row,words):
    need((row.kind,row.role)==('LENGTH','Radius'),'no radius')
    a=row.offset+7+uint(p,row.offset+9)
    b=a+uint(p,a+2)
    need(p[a:a+2]==b'|\x07' and b+5<=row.end and p[b:b+3]==b'\x84\x96\x82','radius encoding')
    key,start=word(p,b+3,words)
    need(key=='LENGTH' and p[start]==230 and start+9<=row.end,'no explicit float64')
    value=unpack_from('<d',p,start+1)[0]
    need(isfinite(value) and value>0,'radius range')
    return value,[start+1,start+9]

def edge_path(p,rows,w,operation,ribbon):
    def get(i,kind):
        r=rows[i]
        need(r.kind==kind,'expected '+kind)
        return fields(r,w)
    r=get(ribbon,'CstEdgeRibbon')
    obj,=r['ObjectList']
    if rows[obj].kind=='FeatureREDGE':
        i=get(obj,'FeatureREDGE')
        init=obj
    else:
        i=get(obj,'FeatureIntersectionEdge')
        init=i['AreteInit']
    edge=get(init,'FeatureREDGE')
    need(edge['Support']==i['Support']==(operation,'ResultIN'),'edge context')
    label=edge['Label']
    sides=get(label,'BrpIRedge')
    ids=[ribbon,obj,init,label]
    result=[]
    for key in ('_LeftSupport','_RightSupport'):
        surface=sides[key]
        loc=get(surface,'BrpRsur')['_Support']
        ids.extend((surface,loc))
        specs=get(loc,'ShortBrpLocation')['_SpecList']
        pos=rows[loc]
        text,=re.findall(rb'2\([0-9E#S(),]+\)',p[pos.offset:pos.end])
        result.append((text.decode(),specs))
    return dict(ids=ids,faces=result,first=i.get('FirstOperand'),radius=r.get('Radius'),
                ranges=[[rows[j].offset,rows[j].end,rows[j].link,rows[j].link_end] for j in ids])
