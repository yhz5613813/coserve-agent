"""Read-only topology and chart checks. Does not import the generating journal.

The compact reference forms and three-bit edge sense follow cadmpeg §6.
Unsupported records are rejected, without guessing by coordinates.
"""
from collections import Counter
from math import dist, isfinite
import struct
from .scope import allocations, need, unpack


def decode_targets(position,data,n):
    targets=[]
    i=0
    for _ in range(n):
        need(i<len(data),'truncated reference')
        f=data[i]
        i+=1
        if f&1:
            val=f>>2
        else:
            width=f>>2
            need(1<=width<=3 and i+width<=len(data),'reference width')
            val=int.from_bytes(data[i:i+width],'little')
            i+=width
        targets.append(position+1+val if f&2 else position-val)
    return targets,data[i:]


def counted(a,data):
    need(data and data[0]>=128,'compact count')
    return decode_targets(a,data[1:],data[0]-128)


def objects(cgm):
    out={}
    for f in allocations(cgm):
        h=cgm[f.start]
        head=(4+h-0xb1 if h>=0xb2 else 7+h-0xa4)
        need(f.tag not in out,'ambiguous allocation')
        out[f.tag]=(f.kind,cgm[f.start+head:f.end])
    return out


def payload(book,ref,want):
    need(ref in book and book[ref][0]==want,'wrong target class')
    return book[ref][1]


def edge_cycle(book,face,loop,surface):
    refs,tail=counted(loop,payload(book,loop,0x62))
    n=len(refs)//2
    need(len(refs)==2*n+1 and n and refs[-1]==surface,'loop support')
    length=(3*n+7)//8
    need(len(tail)>=length+2 and tail[0]==128+n and tail[1] in (65,193,80,208),'loop flag')
    senses=int.from_bytes(tail[2:length+2],'little')
    cycle=[]
    for j in range(n):
        curve,edge=refs[2*j:2*j+2]
        need(curve in book,'curve missing')
        row=payload(book,edge,0x5e)
        ends,rest=decode_targets(edge,row,4)
        need(len(rest)==1,'edge trailer')
        a,b,left,right=ends
        for v,k in ((a,left),(b,right)):
            vertex=payload(book,v,0x5d)
            (point,),_=decode_targets(v,vertex,1)
            uses,_=counted(point,payload(book,point,5))
            need(k in uses,'vertex incidence')
            payload(book,k,6)
        direction=(senses>>(3*j))&7
        need(direction in (2,4,7),'unknown traversal')
        u,v=(a,b) if direction==7 else (b,a)
        cycle.append((edge,u,v,curve,direction))
    need(all(x[2]==y[1] for x,y in zip(cycle,cycle[1:]+cycle[:1])),'open loop')
    return cycle


def face_cycles(book,face):
    refs,_=counted(face,payload(book,face,0x5f))
    need(len(refs)>=2 and refs[0] in book and len(set(refs[1:]))==len(refs)-1,'face links')
    return [(refs[0],edge_cycle(book,face,loop,refs[0])) for loop in refs[1:]]


def lift(book,surface,curve):
    plane=payload(book,surface,0x27)
    x,y,z,kind,su,sv=unpack(plane,0,'3dB2d')
    (support,),line=decode_targets(curve,payload(book,curve,0x18),1)
    need(support==surface,'curve on wrong plane')
    mode=unpack(line,0,'H')[0]
    if mode==0:
        u,v,du,dv,start,end=unpack(line,2,'6d')
    else:
        need(mode in (1,2),'line mode')
        value,start,end=unpack(line,2,'3d')
        u,v,du,dv=(value,0,0,1) if mode==1 else (0,value,1,0)
    need(start<end and all(isfinite(a) for a in (start,end,u,v,du,dv)),'line domain')
    def xyz(t):
        a,b=su*(u+du*t),sv*(v+dv*t)
        if kind==0xee:
            return (x+a,y+b,z)
        need(kind in (0x5d,0x5e),'plane orientation')
        return (x+a,y,z+b) if kind==0x5e else (x,y+a,z+b)
    return xyz(start),xyz(end)


def check_solid(cgm,solid):
    """Lift every oriented edge from both surfaces; derive closed face polygons."""
    book=objects(cgm)
    def single(a,kind):
        links,_=counted(a,payload(book,a,kind))
        need(len(links)==1,'expected one result')
        return links[0]
    domain=single(solid,0x5b)
    region=single(domain,0x65)
    roster=single(region,0x60)
    faces,_=counted(roster,payload(book,roster,0x61))
    need(len(set(faces))==len(faces)==6,'face roster')
    usage=Counter()
    points={}
    cycles=[]
    for face in faces:
        boundaries=face_cycles(book,face)
        need(len(boundaries)==1,'single face boundary required')
        surface,loop=boundaries[0]
        need(len(loop)==4 and len(set(e[1] for e in loop))==4,'nonrectangular face')
        cycles.append([e[1] for e in loop])
        for edge,a,b,curve,sense in loop:
            xyz=lift(book,surface,curve)
            for k,pt in zip((a,b),xyz if sense==7 else xyz[::-1]):
                need(dist(points.setdefault(k,pt),pt)<1e-8,'chart mismatch')
            usage[edge]+=1
    need(len(points)==8 and len(usage)==12 and set(usage.values())=={2},'not a closed box')
    axes=[sorted(set(c)) for c in zip(*points.values())]
    need(all(len(a)==2 for a in axes) and len(set(points.values()))==8,'not eight corners')
    polygons=[]
    seen=set()
    for chain in cycles:
        verts=[points[k] for k in chain]
        const=[(i,x[0]) for i,x in enumerate(zip(*verts)) if len(set(x))==1]
        need(len(const)==1 and const[0] not in seen,'face plane set')
        seen.add(const[0])
        i,value=const[0]
        a,b,c=verts[:3]
        j,k=(i+1)%3,(i+2)%3
        sign=(b[j]-a[j])*(c[k]-a[k])-(b[k]-a[k])*(c[j]-a[j])
        # Normalize outward winding geometrically. Raw shell sense remains unknown.
        if (sign>0)!=(value==axes[i][-1]):
            verts.reverse()
        polygons.append(verts)
    dirs=Counter((a,b) for poly in polygons for a,b in zip(poly,poly[1:]+poly[:1]))
    need(len(dirs)==24 and all(dirs[(b,a)]==1 for a,b in dirs),'nonmanifold winding')
    return polygons
