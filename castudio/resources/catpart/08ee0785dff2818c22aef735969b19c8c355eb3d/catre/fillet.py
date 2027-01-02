"""Experimental native R21 K8 writer and limited reader for its own family."""
from hashlib import sha256
from struct import unpack,unpack_from
from math import pi,isclose
from .fillet_spec import Round,make,inspect
from .fillet_geom import graph,journal,modes
from .scope import read_graph,need
from .q2 import pack_result
from .document import project
from .check_document import read_regions
from .display import with_display,validate_cache
from .cgm_check import objects,payload,counted,face_cycles,lift,check_solid,decode_targets
from .results import roster
from .display_mesh import shell
from .lineage import confirmed
from .spec_stream import parse,ref
from .foundation import compact
from .graph import decode

def create(part,identity):
    entries=project(identity,'K8.CATPart',part,make=make,check=inspect,product_id=identity.line_id+144)
    j=journal(part)
    return with_display(pack_result(identity,entries,j,
        graph_builder=lambda c,s,a:graph(c,s,a,j,part),mode_builder=modes))

def verify(buf):
    regions=read_regions(buf)
    p,cgm,g=(regions[i].payload for i in (16,20,23))
    part=inspect(p)
    r=part.radius
    b=part.base
    plan=parse(p)
    nodes=[decode(p,e.offset,e.end,plan.words) for e in plan.rows[52:]]
    need(all(nodes) and len({n.ident for n in nodes})==13,'duplicate or invalid fillet id')
    need(nodes[2].refs.get('Radius')==nodes[3].ident and nodes[0].alias=='Round_Edge','radius ID')
    hist=confirmed(p,g)
    need([(s.operation,s.result) for s in hist]==[(25,26),(53,54)] and hist[-1].layout=='contextual','history')
    scopes,cells,_=read_graph(g)
    by={s.feature:s for s in scopes.values()}
    need(len(scopes)==len(by)==13 and len(cells)==46,'graph size')
    seen=[s for s in by.values() if s.flag]
    need([s.feature for s in seen]==[9,11,13,54] and regions[26].payload==roster([s.body for s in seen])
         and regions[30].payload==modes(p),'result links')
    for i in (58,59):
        e=plan.rows[i-1]
        key=b'\xfe'+ref(plan.words,'CurrentResolveScopeInfo')+bytes.fromhex('d4b8e8c01c37')
        need(p[e.offset:e.end].count(key+compact(by[26].serial)+b'\xfe')==1,'wrong resolve scope')
    book=objects(cgm)
    def tag(i):
        return int.from_bytes(cells[i].details[-5:-1],'little')
    def edge_refs(s):
        return {v[0] for _,path in face_cycles(book,tag(s)) for v in path}
    points={v for f in check_solid(cgm,by[26].body) for v in f}
    need(points=={(x,y,z) for x in (-b.width/2,b.width/2) for y in (-b.depth/2,b.depth/2)
                  for z in (0.,b.height)},'pad dimensions')
    pair=cells[by[58].nodes[0]].parents
    need(len(pair)==2 and all(k in by[25].nodes for k in pair),'edge parents')
    need([cells[k].parents for k in pair]==[(by[15].nodes[n],) for n in part.sides],'side labels')
    common,=edge_refs(pair[0])&edge_refs(pair[1])
    for s in (by[58],by[59]):
        (wire,),_=counted(s.body,payload(book,s.body,91))
        need(counted(wire,payload(book,wire,92))[0]==[common]==list(map(tag,s.nodes)),'selected edge')
    result=by[54]
    root=result.body
    for kind in (91,101,96):(root,),_=counted(root,payload(book,root,kind))
    faces,_=counted(root,payload(book,root,97))
    need(len(faces)==7 and set(faces)==set(map(tag,result.nodes)),'result boundary')
    blend,=[tag(k) for k in result.nodes if cells[k].parents==pair]
    (surface,path),=face_cycles(book,blend)
    (chart,prev,nxt,line1,line2),raw=counted(surface,payload(book,surface,55))
    need([prev,nxt]==[face_cycles(book,tag(q))[0][0] for q in reversed(pair)],'wrong wall supports')
    x,y,z,axis,sx,sy,rad,start,end,lo,hi,flag,phase=unpack('<3dB7dBd',payload(book,chart,40))
    need(rad==r==unpack_from('<d',raw,4)[0] and isclose(start,part.index*pi*r/2)
         and isclose(end,(part.index+1)*pi*r/2) and (z+lo,z+hi)==(0,b.height),'arc domain')
    signs=tuple(1 if v=='+' else -1 for v in part.corner[::2])
    need((x,y)==(signs[0]*(b.width/2-r),signs[1]*(b.depth/2-r)),'corner position')
    for k,(plane,curve) in enumerate(((prev,line1),(nxt,line2))):
        pt1,pt2=lift(book,plane,curve)
        a,b1=((1,0),(0,1),(-1,0),(0,-1))[(part.index+k)%4]
        need(all(isclose(pt[0],x+r*a,abs_tol=1e-8) and isclose(pt[1],y+r*b1,abs_tol=1e-8)
                 for pt in (pt1,pt2)) and (pt1[2],pt2[2])==(0,b.height),'tangent line')
    arcs=0
    for f in faces:
        for plane,loop in face_cycles(book,f):
            for _,_,_,c,_ in loop:
                if book[c][0]!=25:continue
                (su,),row=decode_targets(c,payload(book,c,25),1)
                need(su==plane and unpack('<5dBd',row)==(x,y,r,start,end,1,0.),'arc on cap')
                arcs+=1
    need(arcs==2 and len(shell(cgm,g)[1])==10 and validate_cache(buf,regions),'graphic or arc count')
    return dict(model=part,sha256=sha256(buf).hexdigest(),center=(x,y),radius=rad,
                selected_edge=common,blend_surface=surface,chart=chart,parents=pair)
