"""Experimental single centered cylinder, R21. No preview or CATIA validation."""
from hashlib import sha256
from math import tau
from struct import unpack_from
from .construct import Cylinder
from .assembly import indexed
from .spec_stream import parse,descriptor,attributes
from .graph import decode,word
from .sections import direct,compact_at
from .document import project
from .q2 import pack_result
from .cgm_circle import cylinder_journal
from .scope import read_graph,need,named_stream,allocations
from .results import modes,roster
from .check_document import read_regions


def circle_radius(data,row):
    need(row.kind=='2DCircle' and row.role=='Circle','circle expected')
    blob=data[row.offset:row.end]
    marker=bytes.fromhex('d53de8e407378881e8e8e8e6')
    need(blob.count(marker)==1,'centered full circle required')
    i=blob.index(marker)+len(marker)
    r,zero,tag,angle,sign=unpack_from('<dBBdB',blob,i)
    need((zero,tag,angle,sign)==(232,230,tau,231),'angular range')
    return r


def read_spec(data):
    s=parse(data)
    need(s.start==0 and s.end==len(data) and [r.serial for r in s.rows]==list(range(1,38)),
         'cylinder family')
    need(s.types==list(map(descriptor,s.kinds)) and len(s.types)==26,'type descriptors')
    need(s.attrs==[attributes(e.kind,s.words) for e in s.rows],'visual attributes')
    rows={r.serial:r for r in s.rows}
    nodes={i:decode(data,r.offset,r.end,s.words) for i,r in rows.items()}
    for i,r in list(rows.items())[1:]:
        sub=compact_at(data,r.offset+7+int.from_bytes(data[r.offset+9:r.offset+13],'little')-1)[0]
        need(sub==s.kinds.index(r.kind)+1,'object type differs from link')
    ids=[n.ident for n in nodes.values() if n]
    need(len(ids)==len(set(ids)),'reused ID')
    for src,key,dst,kind in [(3,'ResultOUT',23,'Solid'),(5,'ResultIN',23,'Solid'),
          (22,'ResultOUT',23,'Solid'),(22,'EndLimit',24,'Limit'),(24,'Length',26,'LENGTH'),
          (22,'Profile',30,'Profile'),(30,'ProfileList',15,'PRTSketch'),
          (15,'SolveManager',16,'SolveManager'),(16,'AbsoluteAxis',17,'SketchSupport'),
          (17,'GenerElts',9,'GSMPlane')]:
        need(nodes[src] and nodes[dst] and nodes[dst].kind==kind and
             nodes[src].refs.get(key)==nodes[dst].ident,'feature path '+key)
    need(nodes[22].kind=='Pad' and nodes[22].alias=='Pad_Cylinder' and
         nodes[15].alias=='Sketch_Circle','object labels')
    for i,key,targets in [(3,'_FtrList',[15,22]),(30,'ProfileList',[15]),(16,'OutputGeoms',[18,19,20])]:
        pairs,_=indexed(rows[i].data,s.words,key)
        need(pairs==[(n,nodes[n].ident) for n in targets],'indexed links')
    links=rows[15].data
    label,i=word(links,0,s.words)
    count,i=compact_at(links,i)
    need(label=='_FtrList' and count==3 and links[i]==129,'sketch list')
    for member in (16,17,21):
        n,i=compact_at(links,i+1)
        need(n==member and links[i]==129,'sketch membership')
    need(direct(rows[24].data[-4:],s.words)=={'Length':26,'Type':25},'limit references')
    return Cylinder(circle_radius(data,rows[21]),nodes[26].value)


def create_z1(part,identity):
    need(isinstance(part,Cylinder),'cylinder required')
    entries=project(identity,'Z1.CATPart',part,check=read_spec)
    return pack_result(identity,entries,cylinder_journal(part))


def verify_z1(data):
    from .circle_check import read_cylinder
    regions=read_regions(data)
    from .display import validate_cache
    cached=validate_cache(data,regions)
    slots={}
    for n in (11,15,19,22,25,29,32):
        uid=b''.join(int(el,16).to_bytes(4,'big') for el in regions[n].name.split('_'))
        need(len(uid)==16 and regions[7].payload.count(uid)==1,'directory UID')
        slots[n],_=named_stream(data,uid)
        need(slots[n]==regions[n+1].payload and uid in regions[n+2].payload,'registration')
    spec=slots[15]
    part=read_spec(spec)
    cgm=slots[19]
    ss,cc,_=read_graph(slots[22])
    need(len(ss)==10 and len(cc)==33,'scope size')
    sk,pad,solid=list(ss.values())[-3:]
    need([sk.feature,pad.feature,solid.feature]==[15,22,23] and pad.nodes==solid.nodes and
         pad.inputs==(sk.serial,) and solid.inputs==(pad.serial,),'scope links')
    visible=[s.body for s in ss.values() if s.flag]
    need(len(visible)==4 and visible[-1]==solid.body and slots[25]==roster(visible)
         and slots[29]==modes(spec),'parallel lists')
    def tags(scope):
        return [int.from_bytes(cc[n].details[-5:-1],'little') for n in scope.nodes]
    need([cc[n].parents for n in pad.nodes]==[(),(),(sk.nodes[1],),(sk.nodes[0],)],'lineage')
    physical=read_cylinder(cgm,sk.body,pad.body,solid.body,tags(sk),tags(pad))
    need(part.radius==physical['radius'] and part.height==physical['height'],'spec/shape mismatch')
    return dict(sha256=sha256(data).hexdigest(),bytes=len(data),regions=len(regions),
                spec_objects=len(parse(spec).rows),scopes=len(ss),cells=len(cc),
                records=len(list(allocations(cgm))),physical_mm=physical,
                catia_tested=False,display_cache=cached)
