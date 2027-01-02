"""Experimental R21 rectangular plate with two disjoint XY circle pockets."""
from collections import Counter
from hashlib import sha256
from struct import pack
from .pocket import Pair,Plate,make_spec,modes,read_profile
from .k1 import journal,graph
from .document import project
from .q2 import pack_result
from .spec_stream import parse,descriptor,attributes,ref
from .assembly import indexed
from .graph import decode
from .sections import compact_at
from .foundation import compact
from .r21_trial import dimensions
from .check_document import read_regions
from .lineage import confirmed,serial_fields
from .scope import read_graph,need,named_stream,first_pad
from .results import roster
from .cgm_check import objects,payload,counted,face_cycles,check_solid
from .circle_check import read_cylinder


def read_pair(data):
    s=parse(data)
    need(s.start==0 and s.end==len(data) and [r.serial for r in s.rows]==list(range(1,99)),
         'K4 spec extent')
    need(len(s.kinds)==30 and [descriptor(k) for k in s.kinds]==s.types and
         s.attrs==[attributes(r.kind,s.words) for r in s.rows],'descriptors')
    rows={r.serial:r for r in s.rows}
    nodes={i:decode(data,r.offset,r.end,s.words) for i,r in rows.items()}
    ids=[v.ident for v in nodes.values() if v]
    need(len(ids)==len(set(ids)),'ID collision')
    for i,r in list(rows.items())[1:]:
        end=r.offset+7+int.from_bytes(data[r.offset+9:r.offset+13],'little')
        need(compact_at(data,end-1)[0]==s.kinds.index(r.kind)+1,'type index')
    def edge(src,key,dst,kind):
        need(nodes[src] and nodes[dst] and nodes[dst].kind==kind and
             nodes[src].refs.get(key)==nodes[dst].ident,f'bad {key} at {src}')
    base=dimensions(data,s)
    edge(25,'ResultOUT',26,'Solid')
    edge(25,'Profile',33,'Profile')
    edge(33,'ProfileList',15,'PRTSketch')
    edge(25,'EndLimit',27,'Limit')
    edge(27,'Length',29,'LENGTH')
    edge(17,'GenerElts',9,'GSMPlane')
    prior=25
    cuts=[]
    ops=[i for i,r in rows.items() if r.kind=='Pocket']
    need(len(ops)==2 and len([r for r in rows.values() if r.kind=='PRTSketch'])==3,'pair count')
    sketches=[]
    for index,op in enumerate(ops):
        f=serial_fields(rows[op],s.words)
        sk=op-7
        sketches.append(sk)
        need(f.get('ResultIN')==(prior,'ResultOUT') and f.get('ResultOUT')==op+1 and
             f.get('Profile')==op+8 and f.get('EndLimit')==op+2,'indirect references')
        edge(op,'ResultIN',prior+1,'Solid')
        edge(op,'ResultOUT',op+1,'Solid')
        edge(op,'Profile',op+8,'Profile')
        edge(op+8,'ProfileList',sk,'PRTSketch')
        edge(op,'EndLimit',op+2,'Limit')
        edge(op+2,'Length',op+4,'LENGTH')
        edge(sk,'SolveManager',sk+1,'SolveManager')
        edge(sk+1,'AbsoluteAxis',sk+2,'SketchSupport')
        edge(sk+2,'GenerElts',9,'GSMPlane')
        members,tail=indexed(rows[op+8].data,s.words,'ProfileList')
        need(members==[(sk,nodes[sk].ident)] and not tail,'sketch link')
        need(serial_fields(rows[sk],s.words)['_FtrList']==[sk+1,sk+2,sk+6],'circle ownership')
        suffix='' if not index else '_2'
        need(nodes[sk].alias=='Sketch_Circle'+suffix and nodes[op].alias=='Pocket_Circle'+suffix,
             'aliases')
        length=nodes[op+4]
        need(length.role=='Depth' and length.value is not None,'missing pocket length')
        r,x,y=read_profile(data,rows[sk+6])
        cuts.append(Plate(base,r,length.value,x,y))
        prior=op
    edge(3,'ResultOUT',prior+1,'Solid')
    edge(5,'ResultIN',prior+1,'Solid')
    members,tail=indexed(rows[3].data,s.words,'_FtrList')
    key=ref(s.words,'ResultOUT')
    need(members==[(i,nodes[i].ident) for i in [15,25,*ops,*sketches[::-1]]]
         and tail==key+b'\xfd'+compact(prior)+key,'body links')
    need(rows[2].data.endswith(ref(s.words,'CurrentFeature')+compact(prior)+ref(s.words,'MainTool')+compact(3)),
         'current operation')
    return Pair(tuple(cuts))


def create_k4(pair,identity):
    need(isinstance(pair,Pair),'two tools required')
    entries=project(identity,'K4.CATPart',pair,check=read_pair,make=make_spec,
                    product_id=identity.line_id+87+27*(len(pair.cuts)-1))
    j=journal(pair)
    return pack_result(identity,entries,j,graph_builder=lambda c,s,a:graph(c,s,a,j),mode_builder=modes)


def shell_check(book,body,base,expected,through,count,*,sides=2):
    root=body
    for kind in (91,101,96):
        (root,),tail=counted(root,payload(book,root,kind))
        if kind==91:
            x,y=base.width/2,base.depth/2
            need(tail[5:29]==pack('<6f',-x-.1,x+.1,-y-.1,y+.1,-.1,base.height+.1),'body extent')
    faces,control=counted(root,payload(book,root,97))
    need(len(faces)==len(expected) and set(faces)==set(expected),'shell set')
    width=(len(faces)+11)//8
    need(len(control)==width+2 and control[width:]==b'\xff\xff','shell trailer')
    mask=int.from_bytes(control[:width],'little')
    need(mask&15==1 and not mask>>(4+len(faces)),'member bits')
    dirs=Counter()
    vertices=set()
    loops=0
    for i,face in enumerate(faces):
        reverse=(mask>>(4+i))&1
        need(reverse==expected[face],'face direction')
        for _,loop in face_cycles(book,face):
            loops+=1
            for edge,a,b,_,_ in loop:
                vertices.update((a,b))
                dirs[(edge,b,a) if reverse else (edge,a,b)]+=1
    edges={e for e,a,b in dirs}
    need(len(dirs)==2*len(edges) and all(dirs[(e,b,a)]==k==1 for (e,a,b),k in dirs.items()),
         'unpaired edges')
    chi=len(vertices)-len(edges)+2*len(faces)-loops
    # Each straight or circular segment contributes a pair of vertices,
    # three edges and one side. A blind cut also contributes an end face.
    segments=(sides,)*count if isinstance(sides,int) else tuple(sides)
    need(len(segments)==count and all(x in (2,4) for x in segments),'cutter profiles')
    total=sum(segments)
    need((len(vertices),len(edges),loops,len(faces),chi)==
         (8+2*total,12+3*total,6+total+2*count,6+total+count-through,2-2*through),'Euler or cardinality')
    return dict(vertices=len(vertices),edges=len(edges),loops=loops,faces=len(faces),euler=chi)


def verify_k4(buf):
    regions=read_regions(buf)
    from .display import validate_cache
    cached=validate_cache(buf,regions)
    for i in (11,15,19,22,25,29,32):
        uid=b''.join(int(el,16).to_bytes(4,'big') for el in regions[i].name.split('_'))
        need(len(uid)==16 and regions[7].payload.count(uid)==1 and
             named_stream(buf,uid)[0]==regions[i+1].payload and uid in regions[i+2].payload,'registration')
    data,cgm,g=(regions[i].payload for i in (16,20,23))
    pair=read_pair(data)
    s=parse(data)
    chain=confirmed(data,g)
    need([(t.kind,t.sketch) for t in chain]==[('Pad',15),('Pocket',53),('Pocket',76)],'history')
    scopes,cells,_=read_graph(g)
    by_feature={v.feature:v for v in scopes.values()}
    need(len(scopes)==len(by_feature)==24 and len(cells)==75+sum(p.through for p in pair.cuts),
         'scope counts')
    visible=[v for v in scopes.values() if v.flag]
    need([v.feature for v in visible]==[9,11,13,chain[-1].result] and
         regions[26].payload==roster([v.body for v in visible]) and regions[30].payload==modes(data),
         'visible result')
    base=pair.base
    pad=first_pad(cgm,g,{r.serial:r.kind for r in s.rows})
    need(pad['stored_mm']==[base.width,base.depth,base.height],'base dimensions')
    prev=by_feature[chain[0].result]
    polys=check_solid(cgm,prev.body)
    book=objects(cgm)
    def tag(i):
        return int.from_bytes(cells[i].details[-5:-1],'little')
    def tags(scope):
        return list(map(tag,scope.nodes))
    top,bottom=prev.nodes[:2]
    faces={tag(i):int(i==bottom) for i in prev.nodes}
    stages=[]
    through=0
    for n,(cut,step) in enumerate(zip(pair.cuts,chain[1:],strict=True),1):
        sk,tool,result=(by_feature[k] for k in (step.sketch,step.operation,step.result))
        need(tool.inputs==(prev.serial,sk.serial) and result.inputs==(tool.serial,prev.serial),
             'scope ancestry')
        need([cells[i].parents for i in tool.nodes]==[(),(sk.nodes[1],),(sk.nodes[0],),()],
             'profile ancestry')
        b,w1,w0,t=tags(tool)
        shape=read_cylinder(cgm,sk.body,tool.body,None,tags(sk),[t,b,w1,w0])
        need((shape['radius'],shape['height'],*shape['center'])==(cut.radius,cut.depth,cut.x,cut.y),
             'tool placement or depth')
        changed=[bottom,top] if cut.through else [bottom]
        for old,new,rim in zip(changed,result.nodes[:len(changed)],[b,t][:len(changed)],strict=True):
            need(cells[new].parents==(old,) and cells[new].owner==result.serial,'trim lineage')
            contours=face_cycles(book,tag(new))
            (surface,loop),=face_cycles(book,rim)
            need(contours[:-1]==face_cycles(book,tag(old)) and
                 contours[-1]==(surface,[(e,v,u,c,2) for e,u,v,c,_ in loop]),'rim inheritance')
            faces[tag(new)]=faces.pop(tag(old))
        bottom=result.nodes[0]
        if cut.through:
            top=result.nodes[1]
            through+=1
        else:
            faces[t]=1
        faces[w1]=faces[w0]=1
        inherited=(set(prev.nodes)-set(changed))|set(tool.nodes[1:3 if cut.through else 4])
        need(set(result.nodes[len(changed):])==inherited and len(result.nodes)==len(faces)
             and set(tags(result))==set(faces),'inherited cells')
        topology=shell_check(book,result.body,base,faces,through,n)
        stages.append(dict(operation=step.operation,solid=step.result,center_mm=[cut.x,cut.y],
                           diameter_mm=2*cut.radius,depth_mm=cut.depth,through=cut.through,
                           topology=topology,rings=shape['rings_top_bottom']))
        prev=result
    return dict(sha256=sha256(buf).hexdigest(),bytes=len(buf),spec_objects=len(s.rows),
                cgm_records=len(book),scopes=len(scopes),cells=len(cells),regions=len(regions),
                ranges={i:[s.offset,s.offset+len(s.payload)] for i,s in regions.items()
                        if i in (12,16,20,23,26,30,33)},
                dimensions_mm=pad['stored_mm'],stages=stages,polygons=polys,
                catia_tested=False,display_cache=cached)
