"""Experimental, read-only decoding of a subset of CATIA indexed object records."""
from dataclasses import dataclass
import math
import re
import struct
from .indexed import TABLE


def uint(b, p):
    return struct.unpack_from('<I', b, p)[0]


def compact_at(b, i):
    if not 0 <= i < len(b):
        raise ValueError('missing compact integer')
    if b[i] == 128:
        if i+5 > len(b):
            raise ValueError('truncated compact integer')
        return uint(b, i+1), i+5
    if 129 <= b[i] <= 208:
        return b[i]-129, i+1
    if 209 <= b[i] <= 228:
        if i+2 > len(b):
            raise ValueError('truncated compact integer')
        return (b[i]-209)*256+b[i+1], i+2
    raise ValueError('unsupported compact integer')


# One compact integer as a pattern. Same ranges as compact_at.
COMPACT = rb'\x80.{4}|[\x81-\xd0]|[\xd1-\xe4].'


def tables(b):
    start=0
    for m in TABLE.finditer(b):
        i=m.end()
        end=m.start()+uint(b,m.start()+2)
        if not start<=m.start() or not i<end<=len(b): continue
        lead=b[i]
        if 129<=lead<=207:
            n=lead-129
            i+=1
        elif 209<=lead<=223 and i+1<end:
            n=(lead-209)*256+b[i+1]
            i+=2
        else: continue
        words=[]
        while i<end and len(words)<n:
            if b[i]: pos,j=i+1,i+b[i]
            elif i+5<=end: pos,j=i+5,i+5+uint(b,i+1)
            else: break
            if j<pos or j>end: break
            words.append(b[pos:j].decode('utf8','replace'))
            i=j
        if i==end and len(words)==n:
            yield start,m.start(),words
            start=end


def word(b,i,words):
    if b[i]==0x32:
        k=uint(b,i+1)-1
        i+=5
    else:
        k=b[i]-0x34
        i+=1
    if not 0<=k<len(words): raise ValueError('dictionary index')
    return words[k],i


@dataclass
class Node:
    offset:int
    kind:str
    role:str
    ident:int
    alias:str
    refs:dict
    value:float|None
    payload:int|None
    xy:tuple|None
    # Width alone does not distinguish an identifier from a field marker.
    short:frozenset=frozenset()


REFERENCE=re.compile(rb'(?:^|\xfe)(?P<tag>\x32....|[\x34-\xfd])(?P<id>'+COMPACT+
                     rb')\xe8[\xd4\xd8\xf4]\x17[\x36\x37](?=\xfe|$)',re.S)


def _header(h,words,*,extended=False,long_only=False):
    """Consume the entire header before trusting an identifier of any width."""
    kind,p=word(h,2,words)
    role,p=word(h,p,words)
    if (h[0]!=0 or h[1] not in (0,4,8,12) or h[p]!=0xea or
            uint(h,p+1) in (0,0xffffffff)):
        raise ValueError('object header')
    p+=5
    long_stamp=h[p:p+2]==b'\xfe\xf6'
    if h[p]==0x80:
        p+=6
    elif extended and long_stamp:
        p+=18  # R29 long stamp. Do not locate the ID by searching backwards.
    else:
        raise ValueError('object stamp')
    if h[1] in (8,12):
        if long_only and (h[p]==0xd0 or h[p]>=0xe0):
            raise ValueError('unsupported edit ordinal')
        _,p=compact_at(h,p)
    if long_stamp and (h[p:p+15:5]!=b'\x80'*3 or h[p+15:p+16]!=b'\x03'):
        raise ValueError('unsupported long-stamp identifiers')
    long_id=h[p]==0x80
    if long_only and not long_id:
        raise ValueError('short object identifier')
    ident,p=compact_at(h,p)
    for _ in range(2): _,p=compact_at(h,p)
    # H-048 includes a long-ID family with a 00 separator before the class.
    if (p+2!=len(h) or not 0x81<=h[p+1]<=0xd0 or
            not (h[p]==3 or (long_id and h[p]==0))):
        raise ValueError('object header extent')
    return kind,role,ident


def header_id(h,words,*,extended=False):
    """Object identifier of a complete record header."""
    try:
        return _header(h,words,extended=extended)[2]
    except (IndexError,struct.error) as exc:
        raise ValueError('truncated object header') from exc


def decode(b,i,stop,words,*,long_only=False):
    if (not 0<=i<=stop-19 or stop>len(b) or b[i:i+2]!=b'|\x05' or
            b[i+6] not in (0,2) or b[i+7:i+9]!=b'|\x06'):
        return
    end=i+uint(b,i+2)
    if not i+19<=end<=stop: return
    j=i+7+uint(b,i+9)
    if j<i+18 or j+6>end or b[j:j+2]!=b'|\x07': return
    k=j+uint(b,j+2)
    if not j+6<=k<=end: return
    h=b[i+13:j]
    if h[1] not in (0,8,12): return
    try:
        kind,role,ident=_header(h,words,long_only=long_only)
    except (ValueError,IndexError,struct.error): return
    if ident in (0,0xffffffff): return
    refs={}
    short=set()
    alias=''
    attr=b[j+6:k]
    for m in REFERENCE.finditer(attr):
        if long_only and m['id'][0]!=0x80: continue
        try: key,_=word(attr,m.start('tag'),words)
        except (ValueError,IndexError,struct.error): continue
        refs[key]=None if key in refs else compact_at(m['id'],0)[0]
        if m['id'][0]!=0x80: short.add(key)
    for m in re.finditer(rb'(?:^|\xfe)(\x32....|[\x34-\xfd])..\xe8\xc0\x12[\x36\x37]',attr,re.S):
        try:
            if word(attr,m.start(1),words)[0]=='MMAlias':
                alias,_=word(attr,m.end(),words)
        except (ValueError,IndexError,struct.error): continue
    val=site=xy=None
    if kind=='LENGTH' and b[k-1:k]==b'\xfe' and end-k in (13,15) and b[k+4]==0xe6:
        site=k+5
        val=struct.unpack_from('<d',b,site)[0]
        if not math.isfinite(val) or abs(val)>1e8: return
    if kind=='2DPoint':
        pairs=re.findall(rb'\xe8\xe4\x07[\x36\x37]\x83\x81\xe6(.{8})\xe6(.{8})',attr,re.S)
        if len(pairs)==1:
            xy=struct.unpack('<dd',b''.join(pairs[0]))
            if not all(math.isfinite(z) and abs(z)<1e8 for z in xy): xy=None
    return Node(i,kind,role,ident,alias,refs,val,site,xy,frozenset(short))


REC=re.compile(rb'\x7c\x05.....\x7c\x06',re.S)
def groups(b,*,long_only=False):
    if not b.startswith(b'V5_CFV2'): return
    for lo,hi,words in tables(b):
        if not {'Pad','Hole','Pocket'}.intersection(words): continue
        nodes=[]
        for m in REC.finditer(b,lo,hi):
            try: node=decode(b,m.start(),hi,words,long_only=long_only)
            except (ValueError,IndexError,struct.error): continue
            if node: nodes.append(node)
        yield hi,nodes

def resolve(nodes,table):
    ids={}
    for n in nodes:
        ids[n.ident]=None if n.ident in ids else n

    def follow(n,key,kind):
        if not n: return
        target=ids.get(n.refs.get(key))
        if target and target.kind==kind: return target

    for idx,n in enumerate(nodes):
        if n.kind not in ('Hole','Pad','Pocket') or ids[n.ident] is not n: continue
        row=dict(table=table,kind=n.kind,name=n.alias,id=n.ident,record=n.offset,dimensions={},confidence='candidate')
        def link(label,parent,key,role):
            d=follow(parent,key,'LENGTH')
            if d and d.role==role and d.payload is not None:
                row['dimensions'][label]=dict(value=d.value,offset=d.payload,id=d.ident,via=parent.ident)
        if n.kind=='Hole':
            link('diameter',n,'Diameter','Diameter')
            link('depth',follow(n,'StartLimit','HoleLimit'),'Length','Depth')
            head=follow(n,'TypeObject','HoleCounterBoredType')
            link('counterbore_diameter',head,'Diameter','Diameter')
            link('counterbore_depth',head,'Depth','Depth')
            sketch=follow(n,'Sketch','PRTSketch')
            if sketch:
                row['sketch']=sketch.alias
                # Local XY hypothesis only. Never assume a world-coordinate transform.
                earlier=nodes[:idx]
                window=[]
                for prev in reversed(earlier):
                    if prev.kind in ('PRTSketch','Pad','Pocket','Hole'): break
                    if prev.kind=='2DPoint': window.append(prev)
                if earlier and prev is sketch and len(window)==1 and window[0].xy is not None:
                    row['local_xy_candidate']=window[0].xy
                    row['point_record']=window[0].offset
        elif n.kind=='Pocket':
            link('depth',follow(n,'EndLimit','Limit'),'Length','Depth')
        else:
            link('length',follow(n,'EndLimit','Limit'),'Length','Length')
        yield row


def features(data):
    return [f for table,nodes in groups(data) for f in resolve(nodes,table)]


if __name__=='__main__':
    import sys,json
    from pathlib import Path
    print(json.dumps(features(Path(sys.argv[1]).read_bytes()),indent=2,ensure_ascii=False))
