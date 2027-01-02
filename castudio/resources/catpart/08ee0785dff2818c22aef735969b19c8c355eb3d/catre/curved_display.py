"""Offline R21 candidate for an isolated Z cylinder or vertical edge blend.
No viewer approval. Do not feed the experimental stream to production CAD software.
"""
from math import hypot
from struct import pack
from .display import X,WRAP,SAG,box,count,floats,as_fans
from .display_mesh import normal,triangles
from .archive import LE
from .scope import need


def positions(points,radials):
    """Table over tessellation samples, first the subset carrying smooth normals."""
    table=bytearray((len(points)+3)//4)
    words=[]
    last=(0.,0.,0.)
    for i,pt in enumerate(points):
        first=next((k for k in range(3) if pt[k]!=last[k]),0)
        table[i//4]|=(0,3,2)[first]<<(2*(i%4))
        words.extend(pt[first:])
        last=pt
    n=len(radials)
    need(set(points[:n])==set(radials),'normal prefix')
    raw=X('ffff020001')+count(len(points))+count(n)+bytes(4)+table+count(len(words))+floats(*words)
    codes=bytearray((n+1)//2)
    values=bytearray()
    for i,p in enumerate(points[:n]):
        x,y=radials[p]
        need(abs(hypot(x,y)-1)<1e-6,'non-unit normal')
        axis=int(abs(y)>abs(x))
        sign=bool((x,y)[axis]<0)
        codes[i//2]|=(2*axis+sign)<<(4*(i%2))
        values+=pack('<hh',round((x,y)[1-axis]*32767),0)
    return raw+count(2*n)+values+codes


def components(mesh):
    solid,vertices,edges,uses,faces,radials,walls=mesh
    need(walls and radials,'requires curved surface')
    need(len(faces)<255,'small models only')
    pts={v for edge in edges.values() for v in edge}
    points=sorted(radials)+sorted(pts-set(radials))
    need(set(points)==pts and len(points)<255,'unsupported points')
    rank={v:i for i,v in enumerate(points)}
    def ids(seq):return bytes(rank[v] for v in seq)
    lo,hi,mid,_,radius=box(points)
    signs={}
    for tag,(cx,cy,r) in walls.items():
        p=faces[tag][0][0]
        dx,dy=radials[p]
        signs[tag]=1 if (p[0]-cx)*dx+(p[1]-cy)*dy>0 else -1
    # Distinguish the two regular rims from the smooth longitudinal seams.
    sharp=[]
    smooth=[]
    arcs={}
    for e,line in sorted(edges.items()):
        pair=uses[e]
        need(len(pair)==2,'incidence')
        near=[f for f in pair if f in walls]
        if len(line)>2:
            tag,=near
            x,y,r=walls[tag]
            z=line[0][2]
            need(all(v[2]==z and abs(hypot(v[0]-x,v[1]-y)-r)<1e-4 for v in line),'arc data')
            arcs[e]=(x,y,z,r)
        (smooth if near and len(line)==2 else sharp).append(e)
    need(smooth and sharp,'expected smooth and sharp boundaries')
    geo=bytearray(floats(SAG)+X('0004020a')+count(len(faces)))
    reps=bytearray(X('db0f493fa5d46853')+b'\0')
    tags=list(faces)
    for tag,runs in faces.items():
        planar=tag not in walls
        if planar and len(runs)==1 and len(runs[0])>4:
            actual=list(triangles(runs[0]))
            if len(actual)<len(runs[0])-2:runs=actual
        fans=as_fans(runs,limit=64) if len(runs)>1 else []
        need(fans or len(runs)==1,'cap representation')
        groups=fans or runs
        strip=[p for seq in groups for p in seq]
        _,_,ctr,half,r=box(strip)
        reps.extend(LE(tag))
        if planar:
            reps.extend(X('02003332'))
            prefix=bytes((1,76 if fans else 74,len(groups),255))+LE(len(strip))+floats(*normal(*strip[:3]))
        else:
            x,y,rad=walls[tag]
            reps.extend(X('1a003333')+pack('>6f',x,y,ctr[2],0.,0.,signs[tag]*rad))
            prefix=X('014201ff')+LE(len(strip))
        if planar:
            direction=-1 if normal(*strip[:3])==(0.,0.,-1.) else 1
        else:direction=signs[tag]
        reps.extend(floats(*ctr,*half,*ctr,r)+bytes((direction&255,)))
        geo.extend(prefix+b''.join(count(len(group)) for group in groups)+ids(strip))
    geo.extend(X('300404ffffb2d6e6')*len(tags))
    for which,keys in enumerate((sharp,smooth),1):
        if which==2:geo.extend(WRAP)
        geo.extend(bytes([1,which])+count(len(keys)))
        for tag in keys:
            line=edges[tag]
            geo.extend(b'\x02'+count(len(line))+ids(line))
            pair=sorted((tags.index(f) for f in uses[tag]),reverse=True)
            data=X('12003337')+pack('>4f',*arcs[tag]) if tag in arcs else X('02003336')
            reps.extend(b'\x60'+LE(tag)+data+bytes(pair))
    geo.extend(WRAP+X('0106')+count(len(vertices)))
    for tag,p in sorted(vertices.items()):
        reps.extend(b'\x54'+LE(tag)+bytes(2))
        geo.extend(X('050801')+floats(*p))
    geo.extend(WRAP+b'\x00')
    def node(tag,style=48):
        return bytes([style])+X('0404fdff0000000100')+floats(radius,0,*mid)+LE(tag)
    def group(tag,style):
        return node(tag,style)+X('ff03010000ff')+LE(1)+X('006200')
    def framed(code,data):
        return bytes([code,255])+LE(len(data)+4)+data
    inner=node(solid.body)+positions(points,radials)+geo
    scene=framed(0xa3,b'\0'+group(2,0)+group(3,48)+node(solid.feature)+
                 X('ff03010000ff')+LE(1)+b'\0'+framed(0x95,b'\0'+inner)+floats(1.))
    return (lo,hi),scene,b'\xff'+LE(len(reps)+5)+reps
