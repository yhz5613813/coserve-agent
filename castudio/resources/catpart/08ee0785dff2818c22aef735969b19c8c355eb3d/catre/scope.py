"""Experimental R21 CATMFBRP prefix and rectangular first-pad records.

All offsets are relative to the owning logical stream. Only the two first
tables are read. No full CATPart, no full CGM body and no file writes.
Allocation model inspired by cadmpeg docs/formats/catia.md, sections 3.1 and 6.
"""
from dataclasses import dataclass
import struct
from .construct import Block

def need(ok, reason):
    if not ok:
        raise ValueError(reason)


def unpack(blob, pos, fmt):
    fmt = '<'+fmt
    need(0 <= pos <= len(blob)-struct.calcsize(fmt), 'truncated record')
    return struct.unpack_from(fmt,blob,pos)


def count(blob,pos):
    return unpack(blob,pos,'I')[0]


def ids(blob,pos,n):
    need(0 <= n <= (len(blob)-pos)//4, 'list outside record')
    return unpack(blob,pos,f'{n}I')


@dataclass(frozen=True)
class Scope:
    offset: int
    serial: int
    marker: int
    stamp: tuple
    feature: int
    flag: int
    nodes: tuple
    body: int
    inputs: tuple
    extra: bytes


@dataclass(frozen=True)
class Cell:
    offset: int
    serial: int
    owner: int
    parents: tuple
    details: bytes


def read_graph(blob):
    """Require bounded, unique records. Leave non-standard extensions opaque."""
    need(blob[:3]==b'\x0d\x00\x01','scope version')
    pos=7
    scopes, cells = {}, {}
    for typ,store in ((2,scopes),(3,cells)):
        size=count(blob,pos)
        pos+=4
        need(size <= (len(blob)-pos)//10,'group count')
        for _ in range(size):
            start=pos
            tag,key,n=unpack(blob,pos,'HII')
            pos+=10
            need(typ==tag and pos+n<=len(blob),'record boundary')
            need(key and key not in scopes and key not in cells,'duplicate ID')
            r=blob[pos:pos+n]
            pos+=n
            if typ==2:
                lead,epoch,tick,code,feature,flag,num=unpack(r,0,'BIIHIBI')
                need(lead in (0,1) and code==4,'scope header')
                nodes=ids(r,20,num)
                q=20+4*num
                need(r[q:q+6]==b'\0\0\1\0\4\0','body link')
                body,links=unpack(r,q+6,'IH')
                inputs=ids(r,q+12,links)
                rest=r[q+12+4*links:]
                need(len(rest)>=4,'scope trailer')
                store[key]=Scope(start,key,lead,(epoch,tick),feature,flag,nodes,body,inputs,rest)
            else:
                owner,num=unpack(r,0,'IH')
                refs=ids(r,6,num)
                store[key]=Cell(start,key,owner,refs,r[6+4*num:])
    for s in scopes.values():
        need(all(p in scopes for p in s.inputs),'unresolved scope')
        need(all(k in cells for k in s.nodes),'unresolved cell')
    for cell in cells.values():
        need(cell.owner in scopes and cell.serial in scopes[cell.owner].nodes,'cell owner')
        need(all(k in cells for k in cell.parents),'unresolved ancestor')
    return scopes,cells,pos


@dataclass(frozen=True)
class Frame:
    start: int
    end: int
    tag: int
    kind: int


def allocations(cgm):
    """Walk a contiguous A/B sequence. Stop at first unknown framing."""
    need(cgm[:1]==b'\1' and count(cgm,1)==len(cgm)-5,'CGM length')
    pos=5
    for _ in range(2):
        pos+=4+count(cgm,pos)
        need(pos<=len(cgm),'CGM version')
    starts=[i for i in range(pos,min(pos+4096,len(cgm)-8))
            if cgm[i:i+3] in (b'\xb2\x03\x27', b'\xb2\x13\x27') and cgm[i-11:i-8]==bytes.fromhex('a8067a')]
    need(len(starts)==1,'CGM allocation start')
    pos=starts[0]
    tag=0
    while pos+5<=len(cgm):
        lead,flags,kind=cgm[pos:pos+3]
        if flags not in (3,19,131):
            break
        if 0xb2<=lead<=0xb5:
            width,base,size=lead-0xb1,pos+4,cgm[pos+3]
        elif 0xa5<=lead<=0xa8:
            width,base,size=lead-0xa4,pos+7,count(cgm,pos+3)
        else:
            break
        end=base+width+size
        need(end<=len(cgm),'truncated allocation')
        token=cgm[base:base+width]
        if width==1 and token[0]&3==1:
            step=token[0]>>2
        elif width>1 and token[0]==4*(width-1):
            step=int.from_bytes(token[1:],'little')
        else:
            break
        if not step:
            break
        tag+=step
        yield Frame(pos,end,tag,kind)
        pos=end


def plane_records(block):
    """Four bounded side planes followed by the top plane, first +Z pad."""
    out=[]
    for j,((x,y),(xx,yy)) in enumerate(block.edges()):
        direction=(xx-x) or (yy-y)
        payload=struct.pack('<3dB6d',x,y,0.,0x5d if j%2 else 0x5e,
                            1. if direction>0 else -1.,1.,0.,abs(direction),0.,block.height)
        out.append(payload)
    out.append(struct.pack('<3dB2d',0.,0.,block.height,0xee,1.,1.))
    return b''.join(struct.pack('<5B',0xb2,3,0x27,len(p),5)+p for p in out)


def read_planes(data):
    need(len(data)==358,'plane group size')
    x,y,z=unpack(data,5,'3d')
    h=unpack(data,4*78+5+16,'d')[0]
    block=Block(-2*x,-2*y,h)
    need(z==0 and plane_records(block)==data,'inconsistent planes')
    return block


def rect_links(frames, features, stamps, *, first=2, gap=6, final=False, circular=False):
    """Reconstruct scope and node records, given observed CGM allocations.

    Layout family: three reference planes, support, axes, sketch, pad,
    intermediate solid. The gap before the support is a fitted counter.
    Stamps are administrative inputs, one pair for each of the ten scopes.
    """
    bodies=[]
    for f in frames:
        if f.kind==0x5b:
            bodies.append((f.tag,{}))
            if len(bodies)==10:
                break
        elif bodies and f.kind in (0x5d,0x5e,0x5f):
            bodies[-1][1].setdefault(f.kind,[]).append(f.tag)
    need(len(bodies)==len(stamps)==10,'incomplete CGM body sequence')
    kinds=['GSMPlane']*3+['SketchSupport','2DAxis_Origin','2DAxis_HDirection',
             '2DAxis_VDirection','PRTSketch','Pad','Solid']
    ordered=sorted(features.items())
    planned=[]
    for kind in kinds:
        serial=next((k for k,v in ordered if v==kind and k not in planned),None)
        need(serial is not None,'missing '+kind)
        planned.append(serial)
    scopes, cells = [], []
    def add(typ,serial,data):
        return struct.pack('<HII',typ,serial,len(data))+data
    def numbers(v):
        return struct.pack(f'<{len(v)}I',*v)
    key=first
    ancestors=()
    for j,((body,index),stamp,feature) in enumerate(zip(bodies,stamps,planned,strict=True)):
        if j==3:
            key+=gap
        vertices,edges,faces=(index.get(k,[]) for k in (0x5d,0x5e,0x5f))
        if j<4:
            need(len(faces)==1 and len(edges)==4,'plane cells')
            tags=faces+edges
            labels=[None,2,3,4,5]
        elif j==4:
            tags,labels=vertices,[None]
        elif j<7:
            need(len(edges)==1 and len(vertices)==2,'axis cells')
            tags,labels=edges+vertices,[None,2,3]
        elif j==7:
            tags,labels=edges,([1,1] if circular else [1,2,3,4])
        elif j==8:
            tags,labels=faces[::-1],([2,1,0,0] if circular else [2,1,0,0,0,0])
        if j<9:
            need(len(tags)==len(labels),'cell count')
            links=tuple(range(key+1,key+1+len(tags)))
            for n,tag,label in zip(links,tags,labels,strict=True):
                parents=(sketch.pop(),) if j==8 and label==0 else ()
                detail=b'' if label is None else struct.pack('<IB',1,48+label)
                raw=struct.pack('<IH',key,len(parents))+numbers(parents)
                raw+=struct.pack('<BH',0,len(detail))+detail
                raw+=struct.pack('<HBHHHIB',0,int(j<3 or bool(parents)),0,1,4,tag,0)
                cells.append(add(3,n,raw))
            if j==7:
                sketch=list(links)
        raw=struct.pack('<BIIHIBI',0,*stamp,4,feature,int(j<3 or (j==9 and final)),len(links))+numbers(links)
        raw+=struct.pack('<HHHIH',0,1,4,body,len(ancestors))+numbers(ancestors)+bytes(4)
        scopes.append(add(2,key,raw))
        if j>=7:
            ancestors=(key,)
        key+=1+len(links)
    return b''.join(scopes),b''.join(cells)


def named_stream(data,guid):
    """Use a container UID from Data to join the catalog, including split streams."""
    need(len(guid)==16 and data[:8]==b'V5_CFV2\0','document identifier')
    off=int.from_bytes(data[8:12],'big')
    tail=data[off:]
    need(tail.startswith(b'CATIA_V5 CB0001\0') and len(tail)==int.from_bytes(data[12:16],'big'),'tail')
    name='Cont_'+'_'.join(f'{v:x}' for v in struct.unpack('>4I',guid))
    label=(name+'\0').encode('utf-16le')
    token=struct.pack('<H',len(label))+label
    need(tail.count(token)==1,'ambiguous stream locator')
    start=tail.index(token)+len(token)
    buf=tail[start:]
    need(len(buf)>=85 and buf[7:13]==bytes.fromhex('000200000002'),'stream kind')
    n=buf[84]
    need(n and int.from_bytes(buf[:3],'big')==86+20*n and len(buf)>=85+20*n,'extent count')
    total=int.from_bytes(buf[13:17],'big')
    regions=[]
    logical=0
    for j in range(n):
        pos,length,copy,rel,_=struct.unpack_from('>5I',buf,85+20*j)
        need(0<length==copy and rel==logical and 64<=pos<=off-length,'extent')
        need(all(pos+length<=a or b<=pos for a,b in regions),'overlap')
        regions.append((pos,pos+length))
        logical+=length
    need(logical==total,'logical size')
    return b''.join(data[a:b] for a,b in regions),regions


def first_pad(cgm,graph,features):
    """Compare local reconstruction with observed bytes, without editing the input."""
    ss,cc,_=read_graph(graph)
    scopes=list(ss.values())[:10]
    frames=[]
    bodies=0
    for f in allocations(cgm):
        frames.append(f)
        bodies+=int(f.kind==0x5b)
        if bodies==10:
            break
    need(bodies==10 and len(scopes)==10,'first pad not covered')
    scope_bytes,node_bytes=rect_links(frames,features,[s.stamp for s in scopes], final=bool(scopes[-1].flag))
    i,j=scopes[0].offset,next(iter(cc.values())).offset
    need(graph[i:i+len(scope_bytes)]==scope_bytes,'scope mismatch')
    need(graph[j:j+len(node_bytes)]==node_bytes,'cell mismatch')
    pad,solid=scopes[-2:]
    need(features[pad.feature]=='Pad' and features[solid.feature]=='Solid','feature order')
    faces=[f for f in frames if pad.body<f.tag<solid.body and f.kind==0x5f]
    start=faces[-1].end
    # In the fitted layout a loop follows the final face, then five planes.
    planes=[f for f in frames if f.start>=start and f.kind==0x27]
    need(len(planes)==5 and planes[-1].end-planes[0].start==358,'unsupported pad planes')
    k=planes[0].start
    block=read_planes(cgm[k:k+358])
    final=frames[-1]
    need(final.end-final.start==39,'missing stored bounds')
    vals=unpack(cgm,final.start+13,'6f')
    x,y,z=block.width/2,block.depth/2,block.height
    expected=(-x-.1,x+.1,-y-.1,y+.1,-.1,z+.1)
    need(struct.pack('<6f',*vals)==struct.pack('<6f',*expected),'bounds mismatch')
    return dict(stored_mm=[block.width,block.depth,block.height],
                scope_range=[i,i+len(scope_bytes)],node_range=[j,j+len(node_bytes)],
                planes_range=[k,k+358],bbox_range=[final.start+13,final.start+37],
                pairs=[[n, list(cc[n].parents)] for n in pad.nodes])
