"""Read back the narrow experimental CATPart without using the writer's directory code."""
from dataclasses import dataclass
from hashlib import sha256
import re
from .spec_stream import parse, validate
from .graph import tables, uint


def be(data):
    return int.from_bytes(data,'big')


def le(data):
    return int.from_bytes(data,'little')


def need(ok,msg):
    if not ok:
        raise ValueError(msg)


@dataclass
class Region:
    name: str
    marker: int
    parent: int
    kind: int
    offset: int
    payload: bytes
    times: bytes


def read_regions(data):
    need(data[:8]==b'V5_CFV2\x00' and data[-8:]==b'CB__END\0','document signature')
    off = be(data[8:12])
    tail = data[off:]
    need(len(tail)==be(data[12:16])==be(data[-12:-8]),'tail length')
    need(tail[:16]==b'CATIA_V5 CB0001\0' and be(tail[31:35])==len(data),'tail signature or size')
    total = be(tail[25:27])
    need(3<=total<=251 and total==be(tail[23:25])+1,'directory count')
    pointer = 64+be(tail[64:68])+87
    parent = 1
    items = {}
    ranges = []
    for seq in range(2,total+1):
        size = le(tail[pointer:pointer+2])
        field = tail[pointer+2:pointer+2+size]
        need(len(field)==size and size>=4 and size%2==0 and field[-2:]==bytes(2),'bad name')
        text = field[:-2].decode('utf-16le')
        marker = ord(text[0]) if ord(text[0]) in (3,5) else 0
        name = text[1:] if marker else text
        pointer += size+2
        record = tail[pointer:pointer+184]
        kind = be(record[7:9])
        x = be(record[85:89])
        y = be(record[89:93])
        need(record[:3]==b'\0\0j' and be(record[3:7])==seq and record[84:85]==b'\1','sequence')
        need(kind in (1,2) and be(record[9:13])==kind,'region kind')
        need(y==be(record[13:17])==be(record[93:97]) and y>0 and 64<=x<x+y<=off,'region bounds')
        items[seq] = Region(name,marker,parent,kind,x,data[x:x+y],record[21:45])
        ranges.append((x,x+y))
        if seq<total:
            parent = be(record[105:109])
            need(2<=parent<=seq and items[parent].kind==1,'unknown parent')
            pointer += 184
        else:
            need(pointer+117==len(tail),'trailer offset')
    cursor = 64
    for start,end in sorted(ranges):
        need(start==cursor,'gap or overlap')
        cursor = end
    need(cursor==off,'end of payload')
    need(sum(len(e.payload) for e in items.values() if e.kind==2)==be(tail[27:31]),'stream total')
    for seq,item in items.items():
        if item.kind!=1:
            continue
        d = item.payload
        children = {i for i,e in items.items() if e.parent==seq}
        need(be(d[:4])==len(d) and be(d[4:8])==seq and be(d[8:12])==len(children),'directory header')
        i = 12
        while i<len(d):
            n = be(d[i:i+4])
            target = be(d[i+4:i+8])
            need(n>=16 and i+n<=len(d) and target in children,'invalid directory child')
            children.remove(target)
            expected = items[target]
            name = d[i+14:i+n-2].decode('utf-16be')
            if expected.marker:
                name_marker,name = name[:1],name[1:]
                need(name_marker==chr(expected.marker),'name marker')
            need(be(d[i+8:i+10])==expected.kind and n==14+be(d[i+12:i+14])
                 and name==expected.name and d[i+n-2:i+n]==bytes(2),'directory and catalog disagree')
            i += n
        need(not children,'directory missing children')
    return items


def verify(data):
    entries = read_regions(data)
    need(entries[3].name=='CATIA1' and len(entries)==21,'unexpected probe layout')
    names = ['AppliCont','CATCompoundCont','CATProdCont','CATPrtCont']
    idx,records = entries[6].payload,entries[7].payload
    i = j = 0
    uids = []
    for k,name in enumerate(names,1):
        need(le(idx[i+16:i+20])==0x1000000+k and le(idx[i+20:i+24])==j//8+1,'index lookup')
        need(le(idx[i+24:i+28])==le(idx[i+28:i+32])==le(records[j:j+4])==i//8+1,'stream ID')
        need(records[j+40:].split(b'\0')[0]==name.encode(),'data name')
        uid_at = j+40+8*uint(records,j+36)
        uids.append(records[uid_at:uid_at+16])
        i += le(idx[i:i+2])*8
        j += le(records[j+4:j+8])*8
    need(i==len(idx) and j==len(records) and len(set(uids))==4,'table end')
    for seq,uid in zip((11,15),uids[2:]):
        tag = '_'.join(f'{be(uid[t:t+4]):x}' for t in range(0,16,4))
        need(entries[seq].name==tag and entries[seq+1].name=='Cont_'+tag,'storage ID')
        need(uid in entries[seq+2].payload and uid in entries[12].payload,'product reference')
    need(uids[0] in entries[19].payload,'application reference')
    s = parse(data)
    need(s.start==entries[16].offset and s.end==s.start+len(entries[16].payload),'specification range')
    report = validate(data[s.start:s.end])
    raw = entries[20].payload
    symbols = [m[0][2::3] for m in re.finditer(rb'(?:;\x01.){10,}',raw,re.S)]
    need(len(symbols)==16,'symbol count')
    for desc in s.types:
        slot = desc[0]-129
        need(slot<len(symbols) and symbols[slot][2:18]==desc[8:24],'type library reference')
    product = entries[12].payload
    (_,stop,words), = tables(product)
    need('ASMPRODUCT' in words and 'PRDREP' in words and stop+uint(product,stop+2)==len(product),
         'product model')
    return dict(sha256=sha256(data).hexdigest(),bytes=len(data),regions=len(entries),
                object_streams=2,part_objects=len(s.rows),part_types=len(s.types),
                pad=report['pad'],sketch=report['sketch'],dimensions_mm=report['dimensions_mm'],
                unsupported_objects=report['opaque_objects'],geometry_cache=False,catia_tested=False)
