"""Tessellate the final shell of the small R21 XY series. No sketch replay."""
from collections import Counter, defaultdict
from math import cos, sin, tau, sqrt
from struct import pack, unpack
from .scope import read_graph, need
from .cgm_check import objects, payload, counted, face_cycles, lift, decode_targets
from .circle_check import cylinder

def f32(p):
    return unpack('<3f',pack('<3f',*p))

def normal(a,b,c):
    x,y,z=(v-w for v,w in zip(b,a))
    i,j,k=(v-w for v,w in zip(c,a))
    n=(y*k-z*j,z*i-x*k,x*j-y*i)
    l=sqrt(sum(v*v for v in n))
    need(l>0,'degenerate face')
    return tuple(v/l for v in n)

def enforce_edges(points,tris,rings):
    """Recover missing polygon segments by convex flips, keeping all existing constraints."""
    def side(i,j,k):
        a,b,c=points[i],points[j],points[k]
        return (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])
    def crosses(a,b,u,v):
        return side(a,b,u)*side(a,b,v)<0 and side(u,v,a)*side(u,v,b)<0
    def oriented(a,b,c):
        return (a,b,c) if side(a,b,c)>0 else (b,a,c)
    ix={p:i for i,p in enumerate(points)}
    fixed={tuple(sorted((ix[a],ix[b]))) for loop in rings for a,b in zip(loop,loop[1:]+loop[:1])}
    for _ in range(4*len(points)):
        pairs=defaultdict(list)
        for k,t in enumerate(tris):
            for i,v in enumerate(t):
                pairs[tuple(sorted((t[i-1],t[i-2])))].append((k,v))
        missing=fixed-pairs.keys()
        if not missing:return tris
        candidates=[]
        for a,b in sorted(missing):
            for (u,v),adj in pairs.items():
                if len(adj)!=2 or (u,v) in fixed or not crosses(a,b,u,v):continue
                (i,x),(j,y)=adj
                if crosses(u,v,x,y) and not crosses(a,b,x,y):
                    candidates.append((i,j,x,y,u,v))
        need(candidates,'no safe edge flip for aperture')
        i,j,x,y,u,v=min(candidates)
        tris[i]=oriented(x,y,u)
        tris[j]=oriented(x,y,v)
    raise ValueError('triangulation budget exceeded')


def circular_cap(contours):
    """Disjoint convex openings inside a rectangle, with mandatory perimeter edges."""
    from scipy.spatial import Delaunay
    outer,*holes=contours
    if len(holes)>1 and any(len(h)==4 for h in holes):holes.sort(key=len)
    points=sum([outer,*holes],[])
    trs=[]
    sets=[set(h) for h in holes]
    triangles=Delaunay([p[:2] for p in points]).simplices.tolist()
    for ids in enforce_edges(points,triangles,contours):
        tri=[points[i] for i in ids]
        if not any(set(tri)<=h for h in sets):
            trs.append(tri)
    if normal(*outer[:3])[2]<0:
        trs=[tri[::-1] for tri in trs]
    return trs

def combined_strip(tris):
    """Turn a planar triangulation into short runs around each fan center.
    A repeated index joins runs without adding a surface across a hole."""
    pending={i:t for i,t in enumerate(tris)}
    out=[]
    while pending:
        links=defaultdict(dict)
        for i,t in pending.items():
            for j,point in enumerate(t):
                links[point][t[j-2]]=(t[j-1],i)
        longest=[]
        for base,chain in links.items():
            for start in chain:
                path=[start]
                seen=set()
                while path[-1] in chain:
                    point,i=chain[path[-1]]
                    if i in seen:break
                    path.append(point)
                    seen.add(i)
                if len(path)>len(longest):
                    longest,center,selected=path,base,seen
        for i in selected:del pending[i]
        run=longest[:2]+[center]
        for j,pt in enumerate(longest[2:]):
            if j:run.append(center)
            run.append(pt)
        if out:
            out.extend((out[-1],run[0]))
            if len(out)%2:out.append(run[0])
        out+=run
    def key(t):
        return min(tuple(t[i:]+t[:i]) for i in range(3))
    need(Counter(map(key,tris))==Counter(map(key,triangles(out))),'strip surface changed')
    return out


def flat(contours):
    outer,*holes=contours
    if not holes and len(outer)==4:
        return [[outer[i] for i in (0,1,3,2)]]
    if len(holes)==1 and len(holes[0])==len(outer)==4:
        ring={tuple(v>0 for v in p[:2]):p for p in holes[0]}
        return [[v for p in outer+outer[:1] for v in (ring[tuple(x>0 for x in p[:2])],p)]]
    if not holes:
        strip=[outer[0]]
        for k in range(1,len(outer)):
            strip.append(outer[(k+1)//2 if k%2 else -k//2])
        return [strip]
    cap=circular_cap(contours)
    if len(holes)>1 and any(len(h)==4 for h in holes):
        return [combined_strip(cap)]
    return cap

def triangles(strip):
    for i,c in enumerate(strip[2:]):
        a,b=strip[i:i+2]
        if len({a,b,c})==3:
            yield (b,a,c) if i%2 else (a,b,c)

def steps_for_sag(radius, sag):
    # Even segment counts per half circle preserve all four extrema.
    for n in range(8,61,2):
        if radius*(1-cos(tau/(4*n))) <= sag-1e-5:
            return n
    raise ValueError('radius exceeds the bounded display resolution')


def shell(cgm,graph,*,half_steps=24,sag=None,min_steps=0):
    book=objects(cgm)
    ss,_,_=read_graph(graph)
    visible=[s for s in ss.values() if s.flag]
    result=visible[-1]
    root=result.body
    for kind in (91,101,96):
        (root,),_=counted(root,payload(book,root,kind))
    roster,bits=counted(root,payload(book,root,97))
    need(bits[-2:]==b'\xff\xff' and len(roster)<=26 and
         len(bits)==(len(roster)+11)//8+2, 'unsupported shell')
    mask=int.from_bytes(bits[:-2],'little')
    need(mask & 15 == 1 and not mask >> (len(roster)+4), 'invalid shell orientation')
    flip={tag:(mask>>(4+i))&1 for i,tag in enumerate(roster)}
    nodes={f:face_cycles(book,f) for f in sorted(roster)}
    coords,edges,faces,radials,walls={},{},{},{},{}
    uses=defaultdict(list)
    def edge(e,u,v,dr,pts):
        for tag,p in ((u,pts[0]),(v,pts[-1])):
            need(coords.setdefault(tag,p)==p,'vertex mismatch')
        line=pts if dr==7 else pts[::-1]
        need(edges.setdefault(e,line)==line,'inconsistent edge samples')
    for f,paths in nodes.items():
        surface,loop=paths[0]
        blend=book[surface][0]==55
        if blend:
            links,desc=counted(surface,payload(book,surface,55))
            chart,pa,pb,ca,cb=links
            x,y,z,axis,sx,sy,r,u0,u1,lo,hi,flag,phase=unpack('<3dB7dBd',payload(book,chart,40))
            need((axis,sx,sy,flag)==(46,1,1,3) and r>0 and abs(u1-u0-tau*r/4)<1e-8
                 and unpack('<HHdhhdHH',desc)[2]==r,'blend cylinder')
            for plane,c in ((pa,ca),(pb,cb)):lift(book,plane,c)
        elif book[surface][0]==40:
            x,y,z,r,lo,hi=cylinder(book,surface)
        else:continue
        need(len(loop)==4 and len(paths)==1,'unsupported wall')
        start=payload(book,loop[0][3],24)
        (su,),line=decode_targets(loop[0][3],start,1)
        mode,u,_,_=unpack('<H3d',line)
        if blend:
            need(abs(u-u0)<1e-8,'blend seam')
            half=round(4*u/(tau*r))
            need(0<=half<4,'quadrant')
        else:
            half=round(u/(tau*r/2))
        need(mode==1 and su==surface and (blend or half in (0,1)),'wall seam')
        need(half_steps in (16,24),'display resolution')
        n=max(min_steps,steps_for_sag(r,sag)) if sag is not None else half_steps
        def row(h):
            out=[]
            for j in range(n+1):
                t=(half*n+j)%((4 if blend else 2)*n)
                a=t*tau/((4 if blend else 2)*n)
                dx,dy=(cos(a),sin(a)) if t%n else (round(cos(a)),round(sin(a)))
                p=f32((x+r*dx,y+r*dy,z+h))
                sign=-1 if flip[f] else 1
                radials[p]=(sign*dx,sign*dy)
                out.append(p)
            return out
        bottom,top=row(lo),row(hi)
        lines=([top[0],bottom[0]],bottom,[bottom[-1],top[-1]],top[::-1])
        for (e,u,v,c,dr),pts in zip(loop,lines,strict=True):
            edge(e,u,v,dr,pts)
        strip=[v for pair in zip(bottom,top) for v in (pair if flip[f] else pair[::-1])]
        walls[f]=(x,y,r)
        faces[f]=[strip]
    for f,paths in nodes.items():
        contours=[]
        for su,loop in paths:
            points=[]
            for e,u,v,c,dr in loop:
                uses[e].append(f)
                if book[su][0]==39 and book[c][0]==24:
                    line=list(map(f32,lift(book,su,c)))
                    edge(e,u,v,dr,line if dr==7 else line[::-1])
                line=edges[e] if dr==7 else edges[e][::-1]
                need(coords[u]==line[0] and coords[v]==line[-1],'edge winding')
                points.extend(line[:-1])
            contours.append(points[::-1] if flip[f] else points)
        if f not in walls:faces[f]=flat(contours)
        expected=Counter()
        for loop in contours:
            expected.update(zip(loop,loop[1:]+loop[:1]))
        directed=Counter()
        for strip in faces[f]:
            for a,b,c in triangles(strip):
                directed.update([(a,b),(b,c),(c,a)])
        boundary=directed-Counter({(b,a):n for (a,b),n in directed.items()})
        need(boundary==expected,'triangulation does not match model boundary')
    need(all(len(v)==2 for v in uses.values()),'open shell')
    need(len(set(coords.values()))==len(coords),'vertex collapse in float32')
    return result,coords,edges,uses,dict(sorted(faces.items())),radials,walls
