"""Experimental, opt-in R21 display store. Only for our own single-solid series."""
from math import dist
from struct import pack as binary,unpack
from .archive import Entry,LE,pack
from .check_document import read_regions
from .document import Container,records,tolerances
from .properties import storage
from .q2 import BASE,EXTRA
from .scope import need
from .product import Identity
from .display_mesh import shell,normal,triangles

X=bytes.fromhex
WRAP=X('102404ffff000000')
SAG=.1

def count(n):
    return bytes([n]) if n<255 else b'\xff'+LE(n)

def floats(*args):
    return binary('<%df'%len(args),*args)

def box(points):
    lo=tuple(map(min,zip(*points)))
    hi=tuple(map(max,zip(*points)))
    mid=tuple((a+b)/2 for a,b in zip(lo,hi))
    return lo,hi,mid,tuple(b-m for b,m in zip(hi,mid)),max(dist(mid,p) for p in points)

def compressed(points,radials):
    """Two-bit LCP, little-endian float words, optional XY normal band."""
    table=bytearray((len(points)+3)//4)
    words=[]
    prev=(0.,0.,0.)
    for i,p in enumerate(points):
        first=next(j for j in range(3) if p[j]!=prev[j]) if p!=prev else 0
        table[i//4]|=(0,3,2)[first]<<(2*(i%4))
        words.extend(p[first:])
        prev=p
    n=len(points) if radials else 0
    data=X('ffff020001')+count(len(points))+count(n)+bytes(4)+table+count(len(words))+floats(*words)
    if n:
        # Planar faces use explicit normals. Only wall points need a radial normal.
        vals=bytearray()
        masks=bytearray((n+1)//2)
        for i,p in enumerate(points):
            dx,dy=radials.get(p,(0.,1.))
            vals.extend(binary('<hh',round(dx*32767),0))
            masks[i//2]|=(2+int(dy<0))<<(4*(i%2))
        data+=count(n*2)+vals+masks
    return data

def as_fans(tris,limit=4):
    """Factor cap triangles into a bounded number of contiguous native fans."""
    remaining={i:t for i,t in enumerate(tris)}
    fans=[]
    while remaining and len(fans)<limit:
        chains={}
        for i,t in remaining.items():
            for k,base in enumerate(t):
                chains.setdefault(base,{})[t[k-2]]=(t[k-1],i)
        best=[]
        for base,links in chains.items():
            for start in links:
                path=[base,start]
                used=set()
                while path[-1] in links:
                    point,i=links[path[-1]]
                    if i in used:break
                    used.add(i)
                    path.append(point)
                if len(path)>len(best):
                    best,chosen=path,used
        fans.append(best)
        for i in chosen:del remaining[i]
    return [] if remaining else fans


def join(strips):
    if len(strips)==1:return strips[0]
    # Duplicate last and first elements to reset the strip at disconnected triangles.
    out=[]
    for tri in strips:
        if out:
            out.extend((out[-1],tri[0]))
            if len(out)%2:out.append(tri[0])
        out.extend(tri)
    need(list(triangles(out))==[tuple(t) for t in strips],'bad strip join')
    return out

def representations(mesh,*,split=False):
    solid,vertices,edges,uses,faces,radials,walls=mesh
    points=sorted({p for line in edges.values() for p in line})
    need(0<len(points)<255,'8-bit display rank limit')
    indices={p:i for i,p in enumerate(points)}
    ranks=lambda path:bytes(indices[p] for p in path)
    lo,hi,mid,_,radius=box(points)
    attr=X('300404ffffb2d6e6')
    reps=bytearray(X('db0f493fa5d46853'))
    # Split the two planar patches into batches of up to four fans. Every
    # patch keeps the underlying CGM tag. Resolve edges to the batch that
    # actually contains the first boundary segment of that edge.
    batches=[]
    owners={}
    for tag,strips in faces.items():
        runs=strips
        if split and len(strips)==1 and len(strips[0])>4 and tag not in walls:
            actual=list(triangles(strips[0]))
            if len(actual)<len(strips[0])-2:runs=actual
        fans=as_fans(runs,limit=16 if split else 4) if len(runs)>1 else []
        if split and len(runs)>1:need(fans,'unable to factor face into fans')
        groups=[fans[i:i+4] for i in range(0,len(fans),4)] if fans else [[join(strips)]]
        for group in groups:
            if len(groups)>1:
                for fan in group:
                    for p,q in zip(fan,fan[1:]+fan[:1]):
                        owners[tag,frozenset((p,q))]=len(batches)
            else:owners[tag,None]=len(batches)
            batches.append((tag,group,bool(fans)))
    need(len(batches)<255,'too many display batches')
    faces_data=bytearray(floats(SAG)+X('0003020a')+count(len(batches)))
    for i,(tag,group,fans) in enumerate(batches):
        strip=sum(group,[])
        lengths=list(map(len,group))
        _,_,ctr,half,r=box(strip)
        reps.extend(bytes([int(i>0)])+LE(tag))
        if tag in walls:
            x,y,rad=walls[tag]
            reps.extend(X('1a003333')+binary('>6f',x,y,ctr[2],0,0,rad))
            prefix=X('014201ff')+LE(len(strip))
        else:
            reps.extend(X('02003332'))
            prefix=bytes([1,76 if fans else 74,len(lengths),255])+LE(len(strip))+floats(*normal(*strip[:3]))
        reps.extend(floats(*ctr,*half,*ctr,r))
        faces_data.extend(prefix+b''.join(map(count,lengths))+ranks(strip))
    faces_data.extend(attr*len(batches)+X('0101')+count(len(edges)))
    reps.append(255)
    for tag,line in sorted(edges.items()):
        faces_data.extend(b'\x02'+count(len(line))+ranks(line))
        indexes=[]
        for f in uses[tag]:
            if (f,None) in owners:
                indexes.append(owners[f,None])
            else:
                ids={owners[f,frozenset((a,b))] for a,b in zip(line,line[1:])}
                need(len(ids)==1,'display edge crosses batches')
                indexes.extend(ids)
        pair=sorted(indexes,reverse=True)
        reps.extend(b'\x60'+LE(tag)+X('02003336')+bytes(pair))
    faces_data.extend(WRAP+X('0106')+count(len(points)))
    for tag,p in sorted(vertices.items()):
        reps.extend(b'\x54'+LE(tag)+bytes(2))
    # For planar solids the pool follows CGM vertex ID order. Here the circle
    # subdivision points follow the topological vertices in the flat export path.
    order=[p for _,p in sorted(vertices.items())]
    order.extend(sorted(set(points)-set(order)))
    faces_data.extend(b''.join(X('050801')+floats(*p) for p in order))
    faces_data.extend(WRAP+b'\x00')
    def node(tag,style=48):
        return bytes([style])+X('0404fdff0000000100')+floats(radius,0,*mid)+LE(tag)
    def group(tag,style):
        return node(tag,style)+X('ff03010000ff')+LE(1)+X('006200')
    def framed(code,data):
        return bytes([code,255])+LE(len(data)+4)+data
    inner=node(solid.body)+compressed(points,radials)+faces_data
    scene=framed(0xa3,b'\0'+group(2,0)+group(3,48)+node(solid.feature)+
                 X('ff03010000ff')+LE(1)+b'\0'+framed(0x95,b'\0'+inner)+floats(1.))
    return (lo,hi),scene,b'\xff'+LE(len(reps)+5)+reps

def nested(mesh,identity,ticks,*,split=False):
    return pack_components(representations(mesh,split=split),identity,ticks)


def pack_components(streams,identity,ticks):
    (lo,hi),scene,reps=streams
    epoch=identity.epoch+identity.elapsed
    root='.'+''.join(LE(i).hex() for i in (0x56c00008,identity.nonce,epoch,0xc1))
    header=LE(epoch)+X('0001')+floats(SAG,1)+b'\x01'+floats(.01)+X('000101')+floats(*lo,*hi)
    header+=X('000000ff00000000')+floats(1)
    version=X('56d01000')
    entries=[Entry(root,1),Entry('MAIN',2,b'\1'+version+LE(1))]
    for name,payload in [('Describe',version+LE(54)+LE(7)+X('b1010b0108024f')),
                         ('Header',b'\xff'+LE(len(header)+4)+header),('SceneGraph',scene)]:
        parent=len(entries)+2
        entries.extend([Entry(name,2),Entry(name,parent,b'\1'+version+LE(0)),
                        Entry('MainDataStream',parent,payload)])
    entries.append(Entry('SurfacicReps',10,reps))
    return pack(entries,root,ticks,nested=True)

def with_display(raw,*,variant="original"):
    """Add a cache only after byte-identical reconstruction of a known layout."""
    r=read_regions(raw)
    need(len(r)==37 and r[3].name=='CATIA1','expected uncached catre part')
    host,nonce,epoch,slot=unpack('<4I',bytes.fromhex(r[2].name[1:]))
    need((host,slot)==(0x56c00008,0x3b),'not a catre root')
    low,high=unpack('>II',r[2].times[:8])
    ticks=low+(high<<32)
    a=Identity(epoch,nonce,elapsed=ticks//10_000_000-11644473600-epoch)
    entries=[Entry(v.name,v.parent,v.payload if v.kind==2 else None,v.marker) for v in r.values()]
    need(pack(entries,r[2].name,ticks)==raw,'unknown packing')
    defs=BASE+[(name,'CATContainer',slot) for name,slot in EXTRA]
    ct=[Container(n,p,a.uid(k)) for n,p,k in defs]
    need(records(ct)==(r[6].payload,r[7].payload),'unknown container table')
    need(variant in ('original','fans','compact','curved'),'unknown graphics encoding')
    resolution = 16 if variant=='compact' else 24
    sag = None
    minimum = 0
    if variant=='curved':
        from .spec_stream import parse
        kinds = [row.kind for row in parse(r[16].payload).rows]
        if 'Hole' in kinds:
            # Preserve the 48-point reference rims. Large bores need more
            # segments to meet the declared chord deviation.
            sag,minimum = SAG,resolution
        elif kinds.count('2DCircle')>2:
            sag = SAG
    mesh=shell(r[20].payload,r[23].payload,half_steps=resolution,sag=sag,min_steps=minimum)
    if variant=='curved':
        from .curved_display import components
        data=pack_components(components(mesh),a,ticks)
    else:
        data=nested(mesh,a,ticks,split=variant!='original')
    uid=Identity(epoch+a.elapsed,nonce)
    guid,label=uid.uid(0xc0),uid.label(0xc0)
    name='CATCGRCont'
    idx,table=records(ct+[Container(name,'CATContainer',guid)])
    for i,p in enumerate((tolerances(idx,table),idx,table),3):
        entries[i]=Entry(entries[i].name,3,p)
    entries[-4:-4]=[Entry(label,3),Entry('Cont_'+label,35,data),
                    Entry('CATStorageProperty',35,storage(name,name,[guid]),3)]
    result=pack(entries,r[2].name,ticks)
    new=read_regions(result)
    need(all(r[i].payload==new[i].payload for i in range(8,35)),'changed model stream')
    return result

def reencode(raw,variant):
    """Only for our own documents. Keep all non-display payloads identical."""
    r=read_regions(raw)
    need(len(r)==40 and validate_cache(raw,r),'missing source display')
    out=with_display(uncached(r),variant=variant)
    check=read_regions(out)
    need(all(check[i].payload==e.payload for i,e in r.items() if i!=36),'model stream changed')
    return out


def uncached(regions):
    need(len(regions)==40 and regions[35].parent==3,'unknown display extension')
    entries=[Entry(v.name,v.parent,v.payload if v.kind==2 else None,v.marker) for v in regions.values()]
    del entries[33:36]
    host,nonce,epoch,slot=unpack('<4I',bytes.fromhex(regions[2].name[1:]))
    a=Identity(epoch,nonce)
    defs=BASE+[(name,'CATContainer',slot) for name,slot in EXTRA]
    idx,table=records([Container(n,p,a.uid(k)) for n,p,k in defs])
    for i,p in enumerate((tolerances(idx,table),idx,table),3):
        entries[i]=Entry(entries[i].name,3,p)
    low,high=unpack('>II',regions[2].times[:8])
    return pack(entries,regions[2].name,low+(high<<32))


def validate_cache(raw,regions):
    if len(regions)==37:return False
    original=uncached(regions)
    variants = ['original','curved','fans','compact']
    for variant in variants:
        try:
            candidate = with_display(original,variant=variant)
        except ValueError:
            # Some meshes cannot be encoded with every legacy batching strategy.
            continue
        if candidate==raw:return True
    raise ValueError('stale or invalid display cache')
