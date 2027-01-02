"""K6 mixed through profiles and K7 upper-face pad, R21 experiments."""
from hashlib import sha256
from struct import pack,unpack_from
from .construct import Block,integer,scalar
from .pocket import Mixed,Boss,Window,Plate,make_spec,read_profile,modes
from .face_support import make_boss,boss_journal
from .k1 import journal,graph
from .q2 import pack_result
from .document import project
from .check_document import read_regions
from .graph import decode
from .lineage import confirmed,serial_fields
from .links import vector
from .assembly import indexed
from .foundation import compact
from .spec_stream import parse,ref,descriptor,attributes
from .sections import compact_at,direct
from .block_check import line_points
from .r21_trial import dimensions
from .scope import read_graph,need
from .cgm_check import objects,payload,check_solid,face_cycles,counted
from .circle_check import read_cylinder
from .display_mesh import shell
from .display import with_display,validate_cache
from .results import roster

def read_spec(data):
    s=parse(data)
    kinds=s.kinds
    need(s.start==0 and s.end==len(data) and [descriptor(k) for k in kinds]==s.types and
         s.attrs==[attributes(r.kind,s.words) for r in s.rows],'descriptor table')
    rows={r.serial:r for r in s.rows}
    nodes={i:decode(data,r.offset,r.end,s.words) for i,r in rows.items()}
    ids=[v.ident for v in nodes.values() if v]
    need(len(ids)==len(set(ids)) and list(rows)==list(range(1,len(s.rows)+1)),'IDs')
    for r in s.rows[1:]:
        end=r.offset+7+int.from_bytes(data[r.offset+9:r.offset+13],'little')
        need(compact_at(data,end-1)[0]==kinds.index(r.kind)+1,'type index')
    def edge(a,key,b):
        need(nodes[a] and nodes[b] and nodes[a].refs.get(key)==nodes[b].ident,'wrong '+key)
    def line(r):
        return data[r.offset:r.end]
    def rect(sk,z):
        pairs=[]
        for i in range(4):
            r=rows[sk+6+i]
            x=sk+22+2*i
            need(direct(r.data,s.words)=={'StartPoint':x,'EndPoint':x+1},'endpoints')
            pair=tuple(line_points(line(r)))
            need(pair==(nodes[x].xy,nodes[x+1].xy),'sketch point mismatch')
            pairs.append(pair)
        b=Block(-2*pairs[0][0][0],-2*pairs[0][0][1],z)
        need(b.edges()==pairs,'rectangle')
        return b
    base=dimensions(data,s)
    ops=[i for i,r in rows.items() if r.kind in ('Pad','Pocket')]
    sks=[i for i,r in rows.items() if r.kind=='PRTSketch']
    need(ops[0]==25 and sks[0]==15 and len(ops)==len(sks),'history')
    boss=len(ops)==2
    need((boss and len(rows)==93 and ops==[25,63]) or
         (not boss and len(rows)==113 and ops in ([25,63,98],[25,60,86])),'layout')
    tools=[]
    for i,(op,sk) in enumerate(zip(ops,sks)):
        f=serial_fields(rows[op],s.words)
        need(f.get('Profile')==op+8 and f.get('EndLimit')==op+2 and f.get('ResultOUT')==op+1,'links')
        for src,key,dst in [(op,'ResultOUT',op+1),(op,'Profile',op+8),(op+8,'ProfileList',sk),
                           (op,'EndLimit',op+2),(op+2,'Length',op+4),(sk,'SolveManager',sk+1),
                           (sk+1,'AbsoluteAxis',sk+2),(sk+2,'GenerElts',91 if i and boss else 9)]:
            edge(src,key,dst)
        length=nodes[op+4]
        need(length.role==('Depth' if i and not boss else 'Length') and length.value is not None,'length')
        if not i:continue
        edge(op,'ResultIN',ops[i-1]+1)
        need(f.get('ResultIN')==(ops[i-1],'ResultOUT') and
             rows[op].kind==('Pad' if boss else 'Pocket'),'operation input')
        if op-sk==10:
            b=rect(sk,length.value)
            tools.append(Boss(base,b) if boss else Window(base,b))
        else:
            rad,x,y=read_profile(data,rows[sk+6])
            tools.append(Plate(base,rad,length.value,x,y))
    edge(3,'ResultOUT',ops[-1]+1)
    edge(5,'ResultIN',ops[-1]+1)
    members,tail=indexed(rows[3].data,s.words,'_FtrList')
    key=ref(s.words,'ResultOUT')
    need(members==[(i,nodes[i].ident) for i in [15,*ops,*sks[:0:-1]]] and
         tail==key+b'\xfd'+compact(ops[-1])+key,'body')
    if not boss:return Mixed(tuple(tools))
    edge(91,'Support',25)
    W=lambda k:ref(s.words,k)
    need(serial_fields(rows[55],s.words)=={'_FtrList':[56,57,58,91],'GenerElts':91} and
         serial_fields(rows[91],s.words)=={'Label':92,'Support':25} and
         serial_fields(rows[92],s.words)=={'_Support':93} and
         rows[93].data==W('_SpecList')+vector(25),'support path')
    need(W('Label')+integer(nodes[92].ident) in line(rows[91]) and
         W('CurrentResolveScopeInfo')+bytes.fromhex('d4b8e8c01c37')+compact(47)+b'\xfe' in line(rows[91])
         and W('_Label')+bytes.fromhex('a3e8e00a378781')+b'2(E,2)\xfe' in line(rows[93]),'face naming')
    need(W('DataBloc')+bytes.fromhex('d540e8e007378a81e7e8e8e8e7e8e8e8')+scalar(base.height)
         in line(rows[55]),'support offset')
    return tools[0]

def create(model,identity):
    boss=isinstance(model,Boss)
    label='K7' if boss else ('K6A' if isinstance(model.cuts[0],Window) else 'K6B')
    entries=project(identity,label+'.CATPart',model,check=read_spec,make=make_boss if boss else make_spec,
                    product_id=identity.line_id+160)
    j=(boss_journal if boss else journal)(model)
    data=pack_result(identity,entries,j,graph_builder=lambda c,s,a:graph(c,s,a,j),mode_builder=modes)
    return with_display(data)

def verify(buf):
    r=read_regions(buf)
    p,cgm,g=(r[i].payload for i in (16,20,23))
    model=read_spec(p)
    boss=isinstance(model,Boss)
    hist=confirmed(p,g)
    sc,cc,_=read_graph(g)
    by={s.feature:s for s in sc.values()}
    need(len(by)==len(sc)==(18 if boss else 24),'scope count')
    visible=[s for s in sc.values() if s.flag]
    need([s.feature for s in visible]==[9,11,13,hist[-1].result] and
         r[26].payload==roster([s.body for s in visible]) and r[30].payload==modes(p),'result')
    book=objects(cgm)
    def tag(i):
        return int.from_bytes(cc[i].details[-5:-1],'little')
    def box(scope,b,z):
        polys=check_solid(cgm,scope.body)
        need({pt for poly in polys for pt in poly}==
             {(x,y,h) for x in (-b.width/2,b.width/2) for y in (-b.depth/2,b.depth/2)
              for h in (z,z+b.height)},'tool position')
    base=model.base
    box(by[26],base,0.)
    top=by[26].nodes[0]
    if boss:
        anchor=by[91]
        need(by[25].serial==47 and by[25].nodes[0]==anchor.nodes[0]==top and
             cc[top].details[3:8]==b'\1\0\0\x002','wrong pad face')
        (sh,),_=counted(anchor.body,payload(book,anchor.body,91))
        need(counted(sh,payload(book,sh,97))[0]==[tag(top)],'sheet')
        need(set(map(tag,anchor.nodes[1:]))=={e[0] for e in face_cycles(book,tag(top))[0][1]},'face edges')
        plane=face_cycles(book,tag(by[55].nodes[0]))[0][0]
        need(unpack_from('<3d',payload(book,plane,39))==(0.,0.,base.height),'support plane')
    for step,tool in zip(hist[1:],(model,) if boss else model.cuts,strict=True):
        sk,op,previous,result=(by[v] for v in (step.sketch,step.operation,step.prior,step.result))
        need(op.inputs==(previous.serial,sk.serial) and result.inputs==(op.serial,previous.serial),'ancestry')
        if isinstance(tool,Plate):
            tags=list(map(tag,op.nodes))
            info=read_cylinder(cgm,sk.body,op.body,None,list(map(tag,sk.nodes)),[tags[i] for i in (3,0,1,2)])
            need((info['radius'],info['height'],*info['center'])==(tool.radius,tool.depth,tool.x,tool.y),'cutter')
        else:box(op,tool.cutter,base.height if boss else 0.)
        need([cc[q].parents for q in op.nodes[1:-1]]==[(i,) for i in reversed(sk.nodes)],'sides')
        replaced=[top] if boss else list(previous.nodes[:2][::-1] if step.prior==26 else previous.nodes[:2])
        for new,old in zip(result.nodes,replaced):
            need(cc[new].parents==(old,),'trim origin')
        inherited=set(previous.nodes)-set(replaced)
        need(set(result.nodes[len(replaced):])==inherited|set(op.nodes[1:] if boss else op.nodes[1:-1]),'faces')
        root=result.body
        for kind in (91,101,96):(root,),_=counted(root,payload(book,root,kind))
        need(set(counted(root,payload(book,root,97))[0])==set(map(tag,result.nodes)),'shell membership')
    need(validate_cache(buf,r),'graphics required')
    return dict(model=model,sha256=sha256(buf).hexdigest(),catia_tested=False)
