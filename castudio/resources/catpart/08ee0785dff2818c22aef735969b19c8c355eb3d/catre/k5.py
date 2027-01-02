"""Planar R21 test writer. Two centered rectangular sketches, one pad and one cut."""
from functools import partial
from hashlib import sha256
from struct import pack
from .pocket import Window,make_spec,modes
from .construct import Block
from .k1 import journal,graph
from .k4 import shell_check
from .document import project
from .q2 import pack_result
from .spec_stream import parse,descriptor,attributes,ref
from .assembly import indexed
from .graph import decode
from .sections import compact_at,direct
from .foundation import compact
from .block_check import line_points
from .check_document import read_regions
from .lineage import confirmed,serial_fields
from .scope import read_graph,need,named_stream,first_pad
from .results import roster
from .cgm_check import objects,payload,counted,face_cycles,check_solid,lift,decode_targets


def has_centered_base(s):
    return len(s.rows)==94 and s.rows[54].kind=='PRTSketch'


def has_centering(s):
    return has_centered_base(s) or (len(s.rows)==92 and s.rows[84].kind=='LENGTH')


def has_dimensions(s):
    # The earlier eight-point layout also has 90 objects.
    return has_centering(s) or (len(s.rows)==90 and s.rows[82].kind=='LENGTH')


def read_window(data):
    return _rectangle_layout(data, pad_only=False)


def read_centered_pad(data):
    """Check the same constrained Pad prefix when the next sketch is circular."""
    return _rectangle_layout(data, pad_only=True)


def read_mounting_prefix(data, *, radial_chain=False, positioned=False):
    """Check both dimensioned rectangles before the round cuts."""
    return _rectangle_layout(data, pad_only=False, mounting=True, radial_chain=radial_chain, positioned=positioned)


def _rectangle_layout(data, *, pad_only, mounting=False, radial_chain=False, positioned=False):
    s=parse(data)
    if pad_only:
        need(len(s.rows)==81 and s.rows[54].kind=='PRTSketch' and
             s.rows[60].kind=='2DCircle','expected centered radial part')
    if positioned:
        starts=[i for i,r in enumerate(s.rows[94:],94) if r.kind=='PRTSketch']
        need(mounting and radial_chain and 1<=len(starts)<=6 and starts[0]==94 and
             all(b-a in (30,31,32) for a,b in zip(starts,starts[1:]+[len(s.rows)])),
             'expected positioned circle fragments')
    elif mounting:
        stride=27 if radial_chain else 23
        need(len(s.rows)-94 in range(stride,7*stride,stride)
             and all(r.kind=='PRTSketch' for r in s.rows[94::stride]),
             'expected mounting plate layout')
    base_center=mounting or pad_only or has_centered_base(s)
    cut=55 if base_center else 53
    centered=mounting or pad_only or has_centering(s)
    measured=mounting or pad_only or has_dimensions(s)
    shared=len(s.rows) in (82,86) or measured
    aligned=len(s.rows)==86 or measured
    need(s.start==0 and s.end==len(data) and (mounting or pad_only or len(s.rows) in (82,86,90,92,94))
         and [r.serial for r in s.rows]==list(range(1,len(s.rows)+1)),
         'K5 spec extent')
    need(len(s.kinds)==(32 if pad_only or radial_chain else 30 if mounting else 29) and [descriptor(k) for k in s.kinds]==s.types and
         s.attrs==[attributes(r.kind,s.words) for r in s.rows],'descriptors')
    rows={r.serial:r for r in s.rows}
    nodes={i:decode(data,r.offset,r.end,s.words) for i,r in rows.items()}
    ids=[v.ident for v in nodes.values() if v]
    need(len(ids)==len(set(ids)),'ID collision')
    for r in s.rows[1:]:
        end=r.offset+7+int.from_bytes(data[r.offset+9:r.offset+13],'little')
        need(compact_at(data,end-1)[0]==s.kinds.index(r.kind)+1,'type index')
    def edge(src,key,dst,kind):
        need(nodes[src] and nodes[dst] and nodes[dst].kind==kind and
             nodes[src].refs.get(key)==nodes[dst].ident,f'bad {key} at {src}')
    def rectangle(sk,kind,role):
        op=sk+10
        need(rows[op].kind==kind and nodes[op+4] and nodes[op+4].role==role,'operation')
        edge(op,'Profile',op+8,'Profile')
        edge(op+8,'ProfileList',sk,'PRTSketch')
        edge(sk,'SolveManager',sk+1,'SolveManager')
        edge(sk+1,'AbsoluteAxis',sk+2,'SketchSupport')
        edge(sk+2,'GenerElts',9,'GSMPlane')
        edge(op,'EndLimit',op+2,'Limit')
        edge(op+2,'Length',op+4,'LENGTH')
        edge(op,'ResultOUT',op+1,'Solid')
        members,tail=indexed(rows[op+8].data,s.words,'ProfileList')
        need(members==[(sk,nodes[sk].ident)] and not tail,'sketch link')
        fields=serial_fields(rows[op],s.words)
        need(fields.get('ResultOUT')==op+1 and fields.get('Profile')==op+8 and
             fields.get('EndLimit')==op+2 and fields.get('ResultIN')==
             ((25,'ResultOUT') if kind=='Pocket' else None),'serial chain')
        joined=base_center or (shared and kind=='Pocket')
        if joined:
            n=4+2*int(centered) if aligned else 0
            cids=list(range(sk+26,sk+26+n))
            expected={'_FtrList':[sk+1,sk+2,*range(sk+6,sk+10),*range(sk+22,sk+26),*cids],
                      'SolveManager':sk+1, 'AbsoluteAxis':sk+2, 'Geometries':(sk+1,'OutputGeoms')}
            solver=rows[sk+1].data
            if aligned:
                from .axis_constraints import verify_axes
                bindings=verify_axes(data,rows,s.words,sk,cids[:4])
                if centered:
                    from .centering import verify_centering
                    verify_centering(data,rows,s.words,sk,cids[4:])
                if measured:
                    from .sketch_dimension import verify_dimensions
                    dimensions=verify_dimensions(data,rows,s.words,sk,centered=centered)
                    cids.extend(dimensions)
                    expected['_FtrList'].extend(dimensions)
                expected['bloc_children']=list(dict.fromkeys(x for pair in bindings for x in pair))
                if centered:
                    expected['bloc_children'].append(sk+3)
                cs,solver=indexed(solver,s.words,'Constraints')
                need(cs==[(i,nodes[i].ident) for i in cids] and
                     nodes[sk+1].refs.get('Constraints')==nodes[cids[-1]].ident,'axis solver references')
            else:
                need('Constraints' not in nodes[sk+1].refs,'unexpected constraint target')
            need(serial_fields(rows[sk],s.words)==expected,'shared sketch membership')
            outputs,rest=indexed(solver,s.words,'OutputGeoms')
            need(outputs==[(i,nodes[i].ident) for i in range(sk+3,sk+6)] and
                 rest==ref(s.words,'AbsoluteAxis')+compact(sk+2),'shared solver links')
            need([r.kind for r in s.rows[sk+21:cut-1 if sk==15 else 94 if mounting else None]]==['2DPoint']*4+['ConstraintDYS']*n+['LENGTH','ConstraintDYS']*(2 if measured else 0)+
                 ['LENGTH']*2+['MFparameter']*2,'unexpected point or constraint count')
            tail_base=op+16+n+4*int(measured)
            need(fields['_FtrList']==[op+j for j in (1,9,2,5,10,8)]+list(range(tail_base,tail_base+4))
                 and (fields['ThickThin1'],fields['ThickThin2'])==(tail_base,tail_base+1),
                 'shared feature tail')
            for j in (0,1):
                need(direct(rows[tail_base+2+j].data,s.words)=={'MAvalue':op+4+3*j},'measure links')
        vertices=[]
        for i in range(4):
            line=rows[sk+6+i]
            start=sk+22+(i if joined else 2*i)
            end=sk+22+(i+1)%4 if joined else start+1
            need(line.kind=='2DLine' and direct(line.data,s.words)==
                 {'StartPoint':start,'EndPoint':end},'endpoint links')
            ends=line_points(data[line.offset:line.end])
            need(all(nodes[n] and nodes[n].xy==xy for n,xy in zip((start,end),ends,strict=True)),'line coordinates')
            vertices.append(tuple(ends))
        depth=nodes[op+4].value
        need(depth is not None,'missing dimension')
        block=Block(-2*vertices[0][0][0],-2*vertices[0][0][1],depth)
        need(block.edges()==vertices,'inconsistent outline')
        if joined:return block
        constraints,_=indexed(rows[sk+1].data,s.words,'Constraints')
        need(constraints==[(i,nodes[i].ident) for i in range(sk+30,sk+34)],'corner references')
        for index,(serial,_) in enumerate(constraints):
            q=rows[serial]
            first=sk+22
            pair=[first,first+7] if index==0 else [first+2*index-1,first+2*index]
            i=q.data.index(ref(s.words,'elts'),1)
            for key in ('elts','blocs'):
                token=ref(s.words,key)+compact(2)+b'\x81'+b''.join(compact(v)+b'\x81' for v in pair)
                need(q.data[i:i+len(token)]==token,'corner binding')
                i+=len(token)
            need(q.data[i:]==ref(s.words,'father')+compact(sk),'corner owner')
        return block
    if pad_only:
        return rectangle(15,'Pad','Length')
    edge(cut+10,'ResultIN',26,'Solid')
    if mounting:
        return Window(rectangle(15,'Pad','Length'),rectangle(cut,'Pocket','Depth'))
    edge(3,'ResultOUT',cut+11,'Solid')
    edge(5,'ResultIN',cut+11,'Solid')
    body,tail=indexed(rows[3].data,s.words,'_FtrList')
    key=ref(s.words,'ResultOUT')
    need(body==[(i,nodes[i].ident) for i in (15,25,cut+10,cut)] and
         tail==key+b'\xfd'+compact(cut+10)+key,'body links')
    need(rows[2].data.endswith(ref(s.words,'CurrentFeature')+compact(cut+10)+ref(s.words,'MainTool')+compact(3)),
         'current operation')
    return Window(rectangle(15,'Pad','Length'),rectangle(cut,'Pocket','Depth'))


def create_k5(window,identity,*,local_plane=False,shared=False,axis_constraints=False,dimensions=False,centered=False,centered_base=False):
    need(not shared or local_plane,'shared profile requires its own plane')
    need(isinstance(window,Window),'expected rectangular cut')
    entries=project(identity,'K5.CATPart',window,check=read_window,make=partial(make_spec,shared=shared,axis_constraints=axis_constraints,dimensions=dimensions,centered=centered,centered_base=centered_base),
                    product_id=identity.line_id+103)
    j=journal(window)
    if local_plane:
        from .sketch_plane import separate_profile
        j=separate_profile(j,window.cutter)
    return pack_result(identity,entries,j,graph_builder=lambda c,s,a:graph(c,s,a,j),mode_builder=modes)


def verify_k5(buf,*,require_local_plane=False,require_shared=False,require_axes=False,require_dimensions=False,require_centering=False,require_centered_base=False):
    regions=read_regions(buf)
    from .display import validate_cache
    cached=validate_cache(buf,regions)
    for i in (11,15,19,22,25,29,32):
        uid=b''.join(int(el,16).to_bytes(4,'big') for el in regions[i].name.split('_'))
        need(len(uid)==16 and regions[7].payload.count(uid)==1 and
             named_stream(buf,uid)[0]==regions[i+1].payload and uid in regions[i+2].payload,'registration')
    data,cgm,g=(regions[i].payload for i in (16,20,23))
    part=read_window(data)
    s=parse(data)
    cut=55 if has_centered_base(s) else 53
    if require_centered_base:
        need(has_centered_base(s),'centered base required')
    if require_centering:
        need(has_centering(s),'centering required')
    if require_dimensions:
        need(has_dimensions(s),'sketch dimensions required')
    if require_axes:
        need(len(s.rows)==86 or has_dimensions(s),'axis constraints required')
    if require_shared:
        need(len(s.rows) in (82,86) or has_dimensions(s),'shared pocket required')
    chain=confirmed(data,g)
    need([(t.kind,t.sketch) for t in chain]==[('Pad',15),('Pocket',cut)],'history')
    scopes,cells,_=read_graph(g)
    by={v.feature:v for v in scopes.values()}
    need(len(scopes)==len(by)==17 and len(cells)==60+int(part.through),'scope counts')
    visible=[v for v in scopes.values() if v.flag]
    need([v.feature for v in visible]==[9,11,13,cut+11] and
         regions[26].payload==roster([v.body for v in visible]) and regions[30].payload==modes(data),
         'visible result')
    base=part.base
    pad=first_pad(cgm,g,{r.serial:r.kind for r in s.rows})
    need(pad['stored_mm']==[base.width,base.depth,base.height],'base dimensions')
    book=objects(cgm)
    def tag(i):
        return int.from_bytes(cells[i].details[-5:-1],'little')
    def tags(scope):
        return list(map(tag,scope.nodes))
    def box(sk,body,b):
        polys=check_solid(cgm,body.body)
        corners={(x,y,z) for x in (-b.width/2,b.width/2) for y in (-b.depth/2,b.depth/2)
                 for z in (0.,b.height)}
        need({pt for poly in polys for pt in poly}==corners,'prism dimensions')
        (wire,),_=counted(sk.body,payload(book,sk.body,91))
        edges,_=counted(wire,payload(book,wire,92))
        need(edges==tags(sk) and len(edges)==4,'wire links')
        for edge,(a,b2) in zip(edges,b.edges(),strict=True):
            ends,_=decode_targets(edge,payload(book,edge,94),4)
            ((_,curve),_)=counted(ends[2],payload(book,ends[2],6))
            (surface,),_=decode_targets(curve,payload(book,curve,24),1)
            need(lift(book,surface,curve)==((*a,0.),(*b2,0.)),'profile mismatch')
    prev,tool,result=by[26],by[cut+10],by[cut+11]
    box(by[15],prev,part.base)
    box(by[cut],tool,part.cutter)
    if require_local_plane or len(s.rows) in (82,86) or has_dimensions(s):
        from .sketch_plane import require_local
        for sk in (15,cut):require_local(book,by[sk+2].body,by[sk].body)
    need(tool.inputs==(prev.serial,by[cut].serial) and result.inputs==(tool.serial,prev.serial),
         'scope ancestry')
    need([cells[i].parents for i in tool.nodes]==[()]+[(n,) for n in reversed(by[cut].nodes)]+[()],
         'profile ancestry')
    top,bottom=prev.nodes[:2]
    faces={tag(i):int(i==bottom) for i in prev.nodes}
    changed=[bottom,top] if part.through else [bottom]
    for old,new,rim in zip(changed,result.nodes,tool.nodes[::5]):
        need(cells[new].parents==(old,) and cells[new].owner==result.serial,'trim lineage')
        outer,inner=face_cycles(book,tag(new))
        (surface,loop),=face_cycles(book,tag(rim))
        need([outer]==face_cycles(book,tag(old)) and
             inner==(surface,[(e,v,u,c,2) for e,u,v,c,_ in reversed(loop)]),'rim inheritance')
        faces[tag(new)]=faces.pop(tag(old))
    added=tool.nodes[1:5 if part.through else 6]
    for i in added:faces[tag(i)]=1
    inherited=(set(prev.nodes)-set(changed))|set(added)
    need(set(result.nodes[len(changed):])==inherited and len(result.nodes)==len(faces)
         and set(tags(result))==set(faces),'inherited cells')
    topo=shell_check(book,result.body,base,faces,int(part.through),1,sides=4)
    loops=[]
    for face,reverse in faces.items():
        contours=[]
        for surface,cycle in face_cycles(book,face):
            points=[]
            for _,_,_,curve,sense in cycle:
                a,b=lift(book,surface,curve)
                points.append(a if sense==7 else b)
            contours.append(points[::-1] if reverse else points)
        loops.append(contours)
    b=part.cutter
    return dict(sha256=sha256(buf).hexdigest(),bytes=len(buf),spec_objects=len(s.rows),
                cgm_records=len(book),scopes=len(scopes),cells=len(cells),regions=len(regions),
                ranges={i:[s.offset,s.offset+len(s.payload)] for i,s in regions.items()
                        if i in (12,16,20,23,26,30,33)},
                dimensions_mm=pad['stored_mm'],cut_mm=[b.width,b.depth,b.height],through=part.through,
                topology=topo,face_loops=loops,catia_tested=False,display_cache=cached)
