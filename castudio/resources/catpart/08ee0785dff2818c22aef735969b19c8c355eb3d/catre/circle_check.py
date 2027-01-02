"""Read-only, narrow consistency checks for a two-arc R21 cylinder."""
from math import tau,pi,cos,sin,dist,isclose,isfinite
from struct import pack
from collections import Counter
from .cgm_check import objects,payload,counted,decode_targets,face_cycles
from .scope import unpack,need


def circle(book,c):
    (plane,),raw=decode_targets(c,payload(book,c,0x19),1)
    x,y,r,u,v,sign,phase=unpack(raw,0,'5dBd')
    need(len(raw)==49 and r>0 and isfinite(r) and isclose(v,r*tau,abs_tol=1e-10)
         and (u,sign,phase)==(0,1,0),'circle domain')
    return plane,x,y,r


def cylinder(book,s):
    raw=payload(book,s,0x28)
    x,y,z,d,a,b,r,l,u,v,w,f=unpack(raw,0,'3dB7dB')
    need(len(raw)==82 and (d,a,b,l,f)==(46,1,1,0,7) and isfinite(r)
         and r>0 and isclose(u,tau*r,abs_tol=1e-10) and v<w,'cylindrical chart')
    return x,y,z,r,v,w


def read_cylinder(cgm,sketch,pad,solid,skedges,faces):
    book=objects(cgm)
    def refs(a,t):
        return counted(a,payload(book,a,t))[0]
    def single(a,t):
        links=refs(a,t)
        need(len(links)==1,'one link required')
        return links[0]
    domain=single(pad,91)
    if solid is not None:
        need(single(solid,91)==domain,'pad result')
    shell=single(single(domain,101),96)
    roster,senses=counted(shell,payload(book,shell,97))
    need(len(set(roster))==len(roster)==4 and faces==[roster[2],roster[3],roster[1],roster[0]]
         and senses==b'\x81\xff\xff','shell roster')
    paths=[]
    for f in roster:
        boundaries=face_cycles(book,f)
        need(len(boundaries)==1,'one boundary')
        paths.append(boundaries[0])
    wall=paths[0][0]
    x,y,z,r,lo,hi=cylinder(book,wall)
    cx,cy=x,y
    need(paths[1][0]==wall and z+lo==0 and z==hi and isfinite(cx) and isfinite(cy)
         and (solid is None or (cx,cy)==(0,0)),'axis +Z')
    height=hi-lo
    def box(a,h,t):
        _,data=counted(a,payload(book,a,91))
        need(data[5:29]==pack('<6f',cx-r-t,cx+r+t,cy-r-t,cy+r+t,-t,h+t),'bounds')
    box(sketch,0,.001)
    if solid is not None:
        box(solid,height,.1)
    need(len(skedges)==2 and skedges==refs(single(sketch,91),92),'wire')
    def edge(e):
        return decode_targets(e,payload(book,e,94),4)[0]
    def use(i):
        (mapping,curve),raw=counted(i,payload(book,i,6))
        val,mode=unpack(raw,0,'dI')
        need(mode==1 and raw[12:]==raw[:12] and curve in refs(mapping,36),'point mapping')
        return curve,val
    def arc(e,i):
        a,b,left,right=edge(e)
        c,u=use(left)
        other,v=use(right)
        need(c==other and u==i*pi*r and v==(i+1)*pi*r,'half arc')
        return c
    e0,e1=map(edge,skedges)
    need(e0[:2]==e1[1::-1] and e0[3]==e1[2] and e0[0]!=e0[1],'sketch closure')
    skc=arc(skedges[0],0)
    base=paths[3][0]
    support,x,y,radius=circle(book,skc)
    need(arc(skedges[1],1)==skc and (x,y,radius)==(cx,cy,r) and
         (support==base or (solid is None and payload(book,support,39)==payload(book,base,39))),
         'sketch chart')
    points={}
    edges=Counter()
    def point(u,h):
        return (cx+r*cos(u/r),cy+r*sin(u/r),h)
    def check(v,p):
        need(dist(points.setdefault(v,p),p)<1e-8,'vertex position')
    rings=[]
    for pos,(plane,cycle) in enumerate(paths[2:]):
        h=height if pos==0 else 0.
        need(unpack(payload(book,plane,39),0,'3dB2d')==(0.,0.,h,238,1.,1.),'cap plane')
        need(len(cycle)==2,'ring size')
        ring=[]
        for i,(e,a,b,c,sense) in enumerate(cycle):
            need(sense==7 and c==arc(e,i) and circle(book,c)==(plane,cx,cy,r),'cap circle')
            edges[e]+=1
            tri=[point((i+k)*pi*r,h) for k in (0.,.5,1.)]
            check(a,tri[0]); check(b,tri[2])
            ring.append(tri)
        rings.append(ring)
    for i,(_,cycle) in enumerate(paths[:2]):
        need(len(cycle)==4,'wall size')
        for k,(e,a,b,c,sense) in enumerate(cycle):
            edges[e]+=1
            (surface,),data=decode_targets(c,payload(book,c,24),1)
            mode,value,first,last=unpack(data,0,'H3d')
            need(surface==wall and len(data)==26,'wall support')
            if k%2:
                level=lo if k==1 else hi
                need((mode,value,first,last)==(2,level,0.,pi*r),'ring isoparameter')
                cap=paths[3 if k==1 else 2][1][i]
                need(cap[0]==e,'shared cap edge')
                a0,b0=point(i*pi*r,z+level),point((i+1)*pi*r,z+level)
            else:
                need((mode,value,first,last)==(1,(i+k//2)*pi*r,lo,hi),'seam')
                for num,target in zip(edge(e)[2:],(lo,hi)):
                    axis,val=use(num)
                    need(val==target and decode_targets(axis,payload(book,axis,24),1)[0]==[wall],
                         'seam incidence')
                a0,b0=point(value,z+first),point(value,z+last)
            need(sense==(7 if k in (1,2) else 2),'direction')
            if sense!=7:
                a0,b0=b0,a0
            check(a,a0); check(b,b0)
    need(len(edges)==6 and set(edges.values())=={2} and len(points)==4,'closed cylinder')
    return dict(center=(cx,cy),radius=r,height=height,rings_top_bottom=rings,faces=4,edges=6,vertices=4)
