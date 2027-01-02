"""Experimental indexed parameters. Only a subset of compact IDs. No implicit writes."""

import math
import re
import struct
from dataclasses import dataclass
from pathlib import Path

TABLE = re.compile(rb'\x7c\x02(.{4})',re.S)
VALUE = re.compile(rb'\xfe([\x34-\x7f])(?:\x80....|[\x81-\xbf])\xe8\xc0\x07[\x36\x37]\xe6(.{8})',re.S)
DIMS={'Prism_EndLimit_Length','EdgeFillet_Radius','Hole_Diameter','BIWHoleDiameter','Chamfer_Length1','Chamfer_Length2'}

@dataclass(frozen=True)
class Candidate:
    name:str
    value:float
    offset:int
    table:int
    name_offset:int
    ref:int

def scan(data):
    """Original H-001 behavior, also used to authorize lab patches."""
    return _scan(data,False)

def scan_extended(data):
    """H-003. Read-only research candidates including extended string frames."""
    return _scan(data,True)

def _scan(data,extended):
    if not data.startswith(b'V5_CFV2'): return []
    start=0
    out=[]
    for m in TABLE.finditer(data):
        end=m.start()+int.from_bytes(m[1],'little')
        i=m.end()
        if m.start()<start or not i<end<=len(data): continue
        lo=start
        start=end
        # Narrow subset only. Require exact table consumption and count.
        lead=data[i]
        if 129<=lead<=207:
            count=lead-129
            i+=1
        elif 209<=lead<=223 and i+1<end:
            count=(lead-209)*256+data[i+1]
            i+=2
        else: continue
        names=[]
        while i<end and len(names)<count:
            if data[i]:
                pos,stop=i+1,i+data[i]
            elif extended and i+5<=end:
                pos=i+5
                stop=pos+int.from_bytes(data[i+1:pos],'little')
                if stop==pos: break
            else:
                break
            if stop>end: break
            names.append((pos,data[pos:stop]))
            i=stop
        if i!=end or len(names)!=count: continue
        for v in VALUE.finditer(data,lo,m.start()):
            idx=v[1][0]-0x34
            if idx>=len(names): continue
            pos,raw=names[idx]
            if not re.fullmatch(rb'[A-Za-z_][A-Za-z_0-9.]{1,63}',raw): continue
            value=struct.unpack('<d',v[2])[0]
            if math.isfinite(value) and 1e-9<abs(value)<1e7:
                out.append(Candidate(raw.decode(),value,v.start(2),m.start(),pos,v[1][0]))
    return out

def patch_copy(source,dest,offset,expected,new):
    """Lab copies only. Never replace existing output or silently change other slots."""
    raw=Path(source).read_bytes()
    before=scan(raw)
    hits=[c for c in before if c.offset==offset and c.value==expected and c.name in DIMS]
    if len(hits)!=1 or not 0<new<1e7 or new==expected: raise ValueError('invalid slot or value')
    buf=raw[:offset]+struct.pack('<d',new)+raw[offset+8:]
    from dataclasses import replace
    if scan(buf)!=[replace(c,value=new) if c in hits else c for c in before]:
        raise ValueError('candidate list changed')
    with Path(dest).open('xb') as f: f.write(buf)
