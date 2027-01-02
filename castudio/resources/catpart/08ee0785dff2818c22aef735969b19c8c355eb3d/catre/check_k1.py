"""Read back the narrow two-feature case. Check topology before reconstructing."""
from collections import Counter
from hashlib import sha256
from struct import pack
from .pocket import read_plate,modes
from .body_modes import modes as roster_modes
from .graph import decode
from .scope import read_graph,need,named_stream,allocations,first_pad
from .cgm_check import objects,payload,counted,face_cycles,check_solid
from .circle_check import read_cylinder
from .check_document import read_regions
from .results import roster
from .spec_stream import parse
from .assembly import indexed
from .axis_constraints import axis_link
from .block_check import line_points
from .centering import local_point
from .lineage import serial_fields,solid_id
from .position import owner
from .sections import direct


def _pad_endpoints(data,stream,*,shared):
    """Verify the serial incidence of the generated first Pad, including coincident points."""
    rows={r.serial:r for r in stream.rows}
    words=stream.words
    need({15,16,*range(21,25),*range(37,41 if shared else 49)}<=rows.keys(),
         'missing Pad members')
    owner(data,stream,rows[15],(3,2))
    owner(data,stream,rows[16],(15,15))
    for j in range(4):
        line=rows[21+j]
        start=37+(j if shared else 2*j)
        end=37+(j+1)%4 if shared else start+1
        need(line.kind=='2DLine' and direct(line.data,words)==
             {'StartPoint':start,'EndPoint':end},'Pad endpoint links')
        owner(data,stream,line,(15,15))
        ends=line_points(data[line.offset:line.end])
        for i,xy in zip((start,end),ends,strict=True):
            point=rows[i]
            need(point.kind=='2DPoint' and not point.data and
                 local_point(data,point)==xy,'Pad endpoint coordinates')
            owner(data,stream,point,(15,15))
    if shared:
        # read_centered_pad already checks the four-point sketch and dimensions.
        return
    # Eight distinct point records become four corners by these specific joins.
    # The point table alone can remain correct after a crossed serial link.
    pairs=[(37,44),(38,39),(40,41),(42,43)]
    sketch=serial_fields(rows[15],words)
    need(sketch.get('_FtrList')==[16,17,21,22,23,24,*range(37,49)] and
         sketch.get('bloc_children')==[i for pair in pairs for i in pair] and
         sketch.get('SolveManager')==16,'Pad sketch membership')
    expected=[]
    for i,pair in enumerate(pairs,45):
        corner=rows[i]
        owner(data,stream,corner,(15,2))
        need(axis_link(corner,words)==(34,pair,15),'Pad corner incidence')
        expected.append((i,solid_id(data,corner,words)))
    need(rows[16].kind=='SolveManager' and
         indexed(rows[16].data,words,'Constraints')[0]==expected,'Pad corner solver')


def _short_operands(data,stream,sk):
    """Fixed operands in this synthetic family. Some targets have no object ID."""
    expected={}
    for operation in (25,sk+7):
        expected[operation]={'ThickThin2':1}
        expected[operation+2]={'Type':1}
        expected[operation+5]={'Length':1,'Type':1}
    if len(stream.rows)==sk+26:
        expected[sk+24]={'Activity':926,'CstAttr_DimensionAxis':940}
    for serial,fields in expected.items():
        row=stream.rows[serial-1]
        node=decode(data,row.offset,row.end,stream.words)
        need(node and node.short==fields.keys() and
             all(node.refs[key]==value for key,value in fields.items()),
             f'unexpected short operands at {serial}')


def verify_k1(buf,*,blind=False,centered_base=False,mode_builder=modes):
    need(mode_builder is modes or mode_builder is roster_modes,'unsupported mode rule')
    regions=read_regions(buf)
    from .display import validate_cache
    cached=validate_cache(buf,regions)
    slots={}
    for i in (11,15,19,22,25,29,32):
        uid=b''.join(int(el,16).to_bytes(4,'big') for el in regions[i].name.split('_'))
        need(len(uid)==16 and regions[7].payload.count(uid)==1,'directory UID')
        slots[i],_=named_stream(buf,uid)
        need(slots[i]==regions[i+1].payload and uid in regions[i+2].payload,'registration')
    data,cgm,g=slots[15],slots[19],slots[22]
    part=read_plate(data,blind=blind,centered_base=centered_base)
    sk=55 if centered_base else 53
    s=parse(data)
    need(mode_builder is modes or len(s.rows)==79,'roster rule requires the K5.9 family')
    _pad_endpoints(data,s,shared=centered_base)
    _short_operands(data,s,sk)
    ss,cc,_=read_graph(g)
    need(len(ss)==17 and len(cc)==57-int(blind),'scope count')
    features={r.serial:r.kind for r in s.rows}
    pad=first_pad(cgm,g,features)
    w,d,h=pad['stored_mm']
    need((w,d,h)==(part.base.width,part.base.depth,part.base.height),'base size')
    visible=[s.body for s in ss.values() if s.flag]
    need([s.feature for s in ss.values() if s.flag]==[9,11,13,sk+8] and
         slots[25]==roster(visible) and slots[29]==mode_builder(data),'visible objects')
    original,*others=list(ss.values())[9:]
    sketch,pocket,final=others[-3:]
    need([s.feature for s in others]==[sk+2,sk+3,sk+4,sk+5,sk,sk+7,sk+8] and
         pocket.inputs==(original.serial,sketch.serial) and
         final.inputs==(pocket.serial,original.serial),'feature dependency')
    def tags(scope):
        return [int.from_bytes(cc[n].details[-5:-1],'little') for n in scope.nodes]
    remaining=(pocket.nodes[1:]+original.nodes[:1] if blind else pocket.nodes[1:3])+original.nodes[2:]
    trimmed=original.nodes[1::-1][:1 if blind else 2]
    need([cc[i].parents for i in pocket.nodes]==[(),(sketch.nodes[1],),(sketch.nodes[0],),()] and
         final.nodes[len(trimmed):]==remaining and
         [cc[i].parents for i in final.nodes[:len(trimmed)]]==[(i,) for i in trimmed],'ancestry')
    polys=check_solid(cgm,original.body)
    expected={(a,b,c) for a in (-w/2,w/2) for b in (-d/2,d/2) for c in (0.,h)}
    need({p for poly in polys for p in poly}==expected,'base corners')
    tool=tags(pocket)
    cyl=read_cylinder(cgm,sketch.body,pocket.body,None,tags(sketch),[tool[i] for i in (3,0,1,2)])
    need(cyl['radius']==part.radius and cyl['height']==part.tool().height,'tool dimensions')
    need(cyl['center']==(part.x,part.y),'sketch and tool center mismatch')
    book=objects(cgm)
    root=final.body
    for typ in (91,101,96):
        (root,),extra=counted(root,payload(book,root,typ))
        if typ==91:
            need(extra[5:29]==pack('<6f',-w/2-.1,w/2+.1,-d/2-.1,d/2+.1,-.1,h+.1),'bounds')
    faces,sense=counted(root,payload(book,root,97))
    selected=tags(final)
    order=(2,4,1,8,7,6,5,0,3) if blind else (3,1,2,7,6,5,4,0)
    need(faces==[selected[i] for i in order] and len(set(faces))==len(order) and
         sense==(b'\x51\x18\xff\xff' if blind else b'\x51\x08\xff\xff'),'shell or orientation')
    # Both caps reuse the rectangular outer perimeter. The circle must be
    # precisely the cutter rim, traversed in the opposite direction.
    for fresh,old,cap in zip(selected[:len(trimmed)],tags(original)[1::-1],tool[::3]):
        outer,inner=face_cycles(book,fresh)
        rim,=face_cycles(book,cap)
        need([outer]==face_cycles(book,old) and inner[0]==rim[0] and
             inner[1]==[(e,v,u,c,2) for e,u,v,c,_ in rim[1]],'trimmed face')
    dirs=Counter()
    vertices=set()
    loops=0
    for i,face in enumerate(faces):
        reverse=(int.from_bytes(sense[:-2],'little')>>(4+i))&1
        for _,loop in face_cycles(book,face):
            loops+=1
            for edge,a,b,_,_ in loop:
                vertices.update((a,b))
                dirs[(edge,b,a) if reverse else (edge,a,b)]+=1
    edges={e for e,a,b in dirs}
    need((len(vertices),len(edges),loops)==(12,18,10) and len(dirs)==36
         and all(dirs[(e,b,a)]==count==1 for (e,a,b),count in dirs.items()),'nonmanifold shell')
    chi=len(vertices)-len(edges)+2*len(faces)-loops
    need(chi==2*int(blind),'Euler characteristic')
    return dict(sha256=sha256(buf).hexdigest(),bytes=len(buf),spec_objects=len(s.rows),
                cgm_records=len(book),scopes=len(ss),cells=len(cc),regions=len(regions),
                ranges={i:[s.offset,s.offset+len(s.payload)] for i,s in regions.items()
                        if i in (12,16,20,23,26,30,33)},
                topology=dict(faces=len(faces),loops=loops,edges=len(edges),vertices=len(vertices),euler=chi),
                dimensions_mm=[w,d,h,2*cyl['radius']],center_mm=list(cyl["center"]),depth_mm=cyl['height'],polygons=polys,
                rings=cyl['rings_top_bottom'],catia_tested=False,display_cache=cached)
