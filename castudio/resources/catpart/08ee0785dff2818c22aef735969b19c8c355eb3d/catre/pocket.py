"""K1: two R21 sketch-based operations, common XY plane and fixed depths."""
from dataclasses import dataclass,replace
from struct import pack,unpack_from
from math import cos,pi,tau,isfinite
from fractions import Fraction
from .construct import Block,Cylinder,frame,byte,specification,vocabulary
from .foundation import compact as ref,prefix,PREFIX
from .links import references,indexed,vector,profile_links
from .spec_stream import assemble,parse,attributes,descriptor
from .graph import decode
from .assembly import indexed as index_list
from .scope import need
from .r21_trial import dimensions


def _mm(value):
    """Treat the round-trippable decimal representation as the nominal dimension."""
    return Fraction(str(value))


_WEB = Fraction(2,1000)
_EDGE = Fraction(1,1000)
_ROOF = Fraction(1,100)


def _clear_of_window(circle,window):
    dx=max(0,abs(_mm(circle.x))-_mm(window.cutter.width)/2)
    dy=max(0,abs(_mm(circle.y))-_mm(window.cutter.depth)/2)
    return dx*dx+dy*dy > (_mm(circle.radius)+_WEB)**2


@dataclass(frozen=True)
class Plate:
    base:Block
    radius:float
    depth:float|None=None
    x:float=0.
    y:float=0.

    @property
    def code(self):
        if self.x or self.y: return 'K3'
        return 'K1' if self.through else 'K2'

    @property
    def through(self):
        return self.depth is None or self.depth==self.base.height

    def __post_init__(self):
        tool=self.tool()
        need(self.through or _mm(self.base.height)-_mm(tool.height)>=_ROOF,'unsupported depth')
        for v,size in ((self.x,self.base.width),(self.y,self.base.depth)):
            need(type(v) in (float,int) and isfinite(v) and abs(_mm(v))+_mm(self.radius)+_EDGE<_mm(size)/2,
                 'pocket breaks perimeter')

    def tool(self):
        return Cylinder(self.radius,self.base.height if self.depth is None else self.depth)


@dataclass(frozen=True)
class Window:
    base:Block
    cutter:Block

    def __post_init__(self):
        a,b=self.base,self.cutter
        need(isinstance(a,Block) and isinstance(b,Block),'two rectangles required')
        need(_mm(b.width)+_WEB<_mm(a.width) and _mm(b.depth)+_WEB<_mm(a.depth),'opening reaches outer profile')
        need(self.through or _mm(a.height)-_mm(b.height)>=_ROOF,'unsupported depth')

    @property
    def through(self):
        return self.cutter.height==self.base.height


@dataclass(frozen=True)
class Pair:
    cuts:tuple

    def __post_init__(self):
        need(len(self.cuts)==2 and all(isinstance(c,Plate) for c in self.cuts),'two pockets required')
        a,b=self.cuts
        dx,dy=_mm(a.x)-_mm(b.x),_mm(a.y)-_mm(b.y)
        need(a.base==b.base and dx*dx+dy*dy>(_mm(a.radius)+_mm(b.radius)+_WEB)**2,
             'intersecting or tangent tools, or different plates')

    @property
    def base(self):
        return self.cuts[0].base


@dataclass(frozen=True)
class Mixed:
    cuts:tuple

    def __post_init__(self):
        need(len(self.cuts)==2 and {type(c) for c in self.cuts}=={Window,Plate},'mixed shapes')
        w,c=sorted(self.cuts,key=lambda c:isinstance(c,Plate))
        need(c.base==w.base and c.through and w.through and _clear_of_window(c,w),
             'only disjoint mixed through cuts')

    @property
    def base(self):return self.cuts[0].base


@dataclass(frozen=True)
class MountingPlate:
    """One blind window and one to six separate circular cuts within the H-048 bound."""
    cuts: tuple
    radial_chain: bool = False
    positioned: bool = False

    def __post_init__(self):
        need(type(self.positioned) is bool and (not self.positioned or self.radial_chain),
             'positioned sketches require radius constraints')
        need(type(self.radial_chain) is bool, 'invalid constraint mode')
        need(2<=len(self.cuts)<=7 and type(self.cuts[0]) is Window, 'one window and 1..6 circles')
        window,*circles=self.cuts
        need(not window.through and all(type(c) is Plate and c.base==window.base for c in circles),
             'one common pad and blind rectangle required')
        need(11+sum(2 if c.through else 3 for c in circles)<=26,'shell exceeds surveyed width')
        from .display_mesh import steps_for_sag
        # The curved display stores one-byte ranks. Budget both rims, both walls,
        # and sixteen vertices for the plate and recess before generating a document.
        steps = [steps_for_sag(c.radius,.1) if len(circles)>2 else 24 for c in circles]
        need(16+4*sum(steps)<255,'too many rim samples for one display')
        need(all(c.radius*(1-cos(pi/(2*n))) <= .1 for c,n in zip(circles,steps)),
             'circle exceeds the display tolerance')
        if self.positioned:
            need(all(v==0 or abs(v)>=.01 for c in circles for v in (c.x,c.y)),
                 'nonzero offsets use the 0.01 mm length floor')
        for i,circle in enumerate(circles):
            for other in circles[:i]:
                Pair((circle,other))
            need(_clear_of_window(circle,window),'circle intersects window')

    @property
    def base(self):
        return self.cuts[0].base


@dataclass(frozen=True)
class Boss:
    base:Block
    cutter:Block

    def __post_init__(self):
        need(self.cutter.width+.002<self.base.width and self.cutter.depth+.002<self.base.depth,
             'boss must be inside top face')


def pocket_rows(ctx,previous=25,*,swap=False,radial=False,free_center=False,xy=None):
    """Allocate local serials relative to the circle, keeping plane 9 global."""
    W=ctx.ref
    rows=[]
    def add(kind,parents,*attrs):
        header=bytes(((4,20,84)[len(parents)],1))+ref(kind)+b''.join(map(ref,parents))
        fields=b''.join(W(k)+(ref(v) if isinstance(v,int) else v) for k,v in attrs)
        rows.append(frame(9,header+frame(10,fields+b'\xfe')))
    sketch,solver,support=ctx.serial-6,ctx.serial-5,ctx.serial-4
    op=ctx.serial+1
    constraint=ctx.serial+18
    members=[solver,support,ctx.serial]
    entries=[]
    children=[]
    if radial:
        members.append(constraint)
        entries.append((constraint,ctx.ident+25))
        children.append(ctx.serial)
    if xy is not None:
        point=constraint+3
        k=point
        members.append(point)
        for j,value in enumerate(xy):
            k+=1+int(bool(value))
            entries.append((k,ctx.ident+29+2*j))
            members.append(k)
        children.extend((support+3,point,support+2))
    extras=[('bloc_children',vector(*children))] if children else []
    solve=[('Constraints',indexed(entries))] if entries else []
    add(10,(3,2),('_FtrList',vector(*members)),
        ('SolveManager',solver),*extras,
        ('AbsoluteAxis',support),('Geometries',b'\xfd'+ref(solver)+W('OutputGeoms')))
    add(11,(sketch,sketch),*solve,('OutputGeoms',indexed([(support+1+i,ctx.ident+36+i) for i in range(3)])),
        ('AbsoluteAxis',support))
    add(12,(sketch,sketch),('_FtrList',vector(support+1,support+2,support+3)),('GenerElts',9))
    for k in (13,14,15):
        add(k,(support,support),('PlanarSupport',support))
    target=point if xy is not None else support+1 if radial and not free_center else None
    add(30 if swap else 29,(sketch,sketch),*([('Center',target)] if target else []))
    add(29 if swap else 30,(3,2),('Direction',op+9),('_FtrList',vector(*(op+i for i in (1,9,2,5,10,8,12,13,14,15)))),
        ('EndLimit',op+2),('ResultOUT',op+1),('ResultIN',b'\xfd'+ref(previous)+W('ResultOUT')),
        ('Profile',op+8),('StartLimit',op+5),('SymRel',op+10),('ThickThin1',op+12),('ThickThin2',op+13))
    add(18,(op,))
    for n in (op+2,op+5):
        add(19,(op,2),('_FtrList',vector(n+1,n+2)),('Length',n+2),('Type',n+1))
        add(20,(n,))
        add(21,(n,))
    add(22,(op,2),('ProfileList',indexed([(sketch,ctx.ident+39)])))
    add(23,(op,2),('Direction',op+8))
    def literal(i):
        return b'\x82\x81\x05'+ref(i)+b'\x81'
    add(24,(op,),('paramin',literal(op+4)),('active',op+11),('Components',vector(op+11)),
        ('paramout',literal(op+7)))
    add(25,(op+10,))
    for _ in range(2):
        add(21,(op,))
    for i in (op+4,op+7):
        add(28,(op,2),('MAvalue',i))
    if radial:
        from .links import CORNER_TYPE
        descriptor=CORNER_TYPE[:30]+(44).to_bytes(4,'little')+CORNER_TYPE[34:]
        k=constraint
        add(21,(k,))
        add(27,(sketch,2),('_FtrList',vector(k+1,k+2,k-1)),('ftype',descriptor),
            ('elts',vector(ctx.serial)),('blocs',vector(ctx.serial)),
            ('values',indexed([(k-1,ctx.ident+24)])),('father',ctx.serial),
            ('CstAttr_Dimension',k+1),('CstAttr_DimensionAxis',k+2))
        for kind in (31,32):
            rows.append(frame(9,b'\x1c\x01'+ref(kind)+b'\x80'+b'\xff'*4+ref(k)+frame(10,b'\xfe')))
    if xy is not None:
        add(26,(sketch,sketch))
        for j,value in enumerate(xy):
            key=entries[j+1][0]
            axis=support+3-j
            if value:
                add(21,(key,))
                from .links import offset_links
                add(27,(sketch,2),*offset_links(sketch,axis,point,key-1,ctx.ident+28+2*j))
            else:
                pair=vector(point,axis)
                add(27,(sketch,2),('ftype',CORNER_TYPE),('elts',pair),('blocs',pair),('father',sketch))
    return rows


def make_spec(part,*,identity,shared=False,axis_constraints=False,dimensions=False,centered=False,centered_base=False,radial=False,bag=(),visual=False):
    multi=isinstance(part,MountingPlate)
    radial_chain=multi and part.radial_chain
    positioned=multi and part.positioned
    if multi:
        need(not radial, 'offset circles must not bind to sketch origin')
        shared=axis_constraints=dimensions=centered=centered_base=True
    need(not radial or (isinstance(part,Plate) and not part.x and not part.y),'central plate required')
    need(not centered_base or centered or radial,'centered base requires centered pocket')
    need(not centered or dimensions,'centering requires both dimensions')
    need(not axis_constraints or shared,"axis constraints require shared points")
    need(not shared or isinstance(part,(Window,MountingPlate)),'single rectangular cut required')
    cuts=part.cuts if isinstance(part,(Pair,Mixed,MountingPlate)) else (part,)
    rectangular=isinstance(part,Window)
    extra=(('Sketch_Rect','Pocket','Pocket_Rect','Depth') if rectangular else
           ('Sketch_Circle','2DCircle','Circle','Pocket','Pocket_Circle','Depth'))
    if radial:extra+=('Center','Radius','CstAttr_Dimension','CstAttr_DimensionAxis')
    if positioned:extra+=('Center','Offset')
    if radial_chain:extra+=('Radius','CstAttr_Dimension','CstAttr_DimensionAxis')
    head=PREFIX
    if bag:
        # Native dictionaries list a word at its first use. The bag entries come before CreationRelease.
        at=PREFIX.index('CreationRelease')
        head=PREFIX[:at]+tuple(name for name,_ in bag)+PREFIX[at:]
    words=tuple(dict.fromkeys(head+vocabulary(False)+('Sketch_Block','Pad_Block')+extra))
    if multi:
        words+=('Sketch_Rect','Pocket_Rect')
        for n in range(2,len(cuts)):
            words+=(f'Sketch_Circle_{n}',f'Pocket_Circle_{n}')
    elif isinstance(part,Mixed):
        words+=('Sketch_Rect','Pocket_Rect')
    elif len(cuts)>1:
        words+=('Sketch_Circle_2','Pocket_Circle_2')
    base,root=identity({w:52+i for i,w in enumerate(words)})
    base=replace(base,stamp=base.stamp-90*len(cuts))
    blocks=list(specification(part.base,base,'Sketch_Block','Pad_Block',
                              base.stamp-13,base.group,shared=centered_base,axis_constraints=centered_base,
                              dimensions=centered_base,centered=centered_base).values())
    previous=base
    operations=[(25,base.ident+48)]
    sketches=[]
    links=[]
    # Circular fragment uses ID deltas 23..49. Keep its interval disjoint.
    for i,cut in enumerate(cuts,1):
        rectangular=isinstance(cut,Window)
        mixed=isinstance(part,(Mixed,MountingPlate))
        rect_first=mixed and isinstance(cuts[0],Window)
        offset=(50 if rectangular else 34)+sum(50 if isinstance(c,Window) else 27 for c in cuts[:i-1])
        if mixed and rectangular and i==2:offset=84
        ctx=replace(base,serial=14+len(blocks)+7,ident=base.ident+offset,stamp=base.stamp+90*i)
        suffix='' if i==1 or mixed else '_'+str(i)
        if multi and i>2:suffix='_'+str(i-1)
        name='Rect' if rectangular else 'Circle'+suffix
        tool=cut.cutter if rectangular else cut.tool()
        free=radial_chain and not rectangular
        rows=specification(tool,ctx,'Sketch_'+name,'Pocket_'+name,
                           ctx.stamp-13,ctx.group,previous=previous,center=(0.,0.) if rectangular else (cut.x,cut.y),
                           plane_id=root.plane_base,ordinal=i,swap=rect_first,rect_second=mixed and not rect_first,
                           shared=shared and rectangular,axis_constraints=axis_constraints and rectangular,
                           dimensions=dimensions and rectangular,centered=centered and rectangular,
                           radial=radial or free,free_center=free,positioned=positioned and free)
        blocks.extend(rows.values())
        make_links=profile_links if rectangular else pocket_rows
        options={'op_type':30 if mixed and not rect_first else 29,'shared':shared,'axis_constraints':axis_constraints,'dimensions':dimensions,'centered':centered} if rectangular else {'swap':rect_first,'radial':radial or free,'free_center':free}
        if positioned and free:options['xy']=(cut.x,cut.y)
        links.extend(make_links(ctx,previous=operations[-1][0],**options))
        operations.append((ctx.serial+(4 if rectangular else 1),ctx.ident+48))
        sketches.append((ctx.serial-6,ctx.ident+39))
        previous=ctx
    root=replace(root,feature_count=len(operations),result=previous.ident+49)
    objects=list(prefix(base,root,bag=bag).values())+blocks
    members=[(15,base.ident+39)]+operations+sketches[::-1]
    links=references(base,root,members,centered_base=centered_base)+links
    need(len(links)==len(objects),'object count')
    directory=frame(2,ref(len(words))+b''.join(byte(len(w)+1)+w.encode('ascii') for w in words))
    return assemble(frame(4,b''.join(objects)+b'\xde')+frame(8,b''.join(links))+directory,visual=visual)


def read_profile(data,row):
    need(row.kind=='2DCircle' and row.role=='Circle','circle expected')
    blob=data[row.offset:row.end]
    key=bytes.fromhex('d53de8e407378881')
    need(blob.count(key)==1,'circle coordinates')
    pos=blob.index(key)+len(key)
    coords=[]
    for _ in range(2):
        need(pos<len(blob) and blob[pos] in (230,232),'unsupported coordinate')
        if blob[pos]==232:
            coords.append(0.)
            pos+=1
        else:
            need(pos+9<=len(blob),'missing coordinate')
            coords.append(unpack_from('<d',blob,pos+1)[0])
            pos+=9
    need(blob[pos:pos+2]==b'\xe8\xe6' and pos+21<=len(blob),'circle rotation')
    r,zero,tag,angle,sign=unpack_from('<dBBdB',blob,pos+2)
    need((zero,tag,angle,sign)==(232,230,tau,231),'angular range')
    return r,*coords


def _check_radial_links(s, op):
    """Check both limits and the auxiliary length references of the H-047 Pocket."""
    from .lineage import serial_fields

    def fields(i):
        return serial_fields(s.rows[i-1],s.words)

    expected = dict(Direction=op+9, EndLimit=op+2, StartLimit=op+5, ResultOUT=op+1,
                    ResultIN=(25,'ResultOUT'), Profile=op+8, SymRel=op+10,
                    ThickThin1=op+12, ThickThin2=op+13,
                    _FtrList=[op+i for i in (1,9,2,5,10,8,12,13,14,15)])
    need(fields(op)==expected, 'radial Pocket references')
    need(fields(op+9)==dict(Direction=op+8), 'radial direction')
    for j in (0,1):
        limit=op+2+3*j
        need(fields(limit)==dict(_FtrList=[limit+1,limit+2], Length=limit+2, Type=limit+1)
             and fields(op+14+j)==dict(MAvalue=limit+2), 'radial limit references')


def read_plate(data,*,blind=False,centered_base=False):
    s=parse(data)
    sk=55 if centered_base else 53
    op=sk+7
    radial=centered_base or len(s.rows)==79
    stop=op+(20 if radial else 16)
    need(s.start==0 and s.end==len(data) and [r.serial for r in s.rows]==list(range(1,stop)),
         'K1 specification')
    need(len(s.kinds)==(32 if radial else 30) and [descriptor(k) for k in s.kinds]==s.types and
         s.attrs==[attributes(r.kind,s.words) for r in s.rows],'descriptor table')
    n={r.serial:decode(data,r.offset,r.end,s.words) for r in s.rows}
    ids=[v.ident for v in n.values() if v]
    need(len(ids)==len(set(ids)),'ID collision')
    for src,key,dst,kind in [(3,'ResultOUT',op+1,'Solid'),(5,'ResultIN',op+1,'Solid'),
        (25,'ResultOUT',26,'Solid'),(op,'ResultIN',26,'Solid'),(op,'ResultOUT',op+1,'Solid'),
        (25,'Profile',33,'Profile'),(33,'ProfileList',15,'PRTSketch'),
        (25,'EndLimit',27,'Limit'),(27,'Length',29,'LENGTH'),
        (op,'EndLimit',op+2,'Limit'),(op+2,'Length',op+4,'LENGTH'),(op,'Profile',op+8,'Profile'),
        (op+8,'ProfileList',sk,'PRTSketch'),(sk,'SolveManager',sk+1,'SolveManager'),
        (sk+1,'AbsoluteAxis',sk+2,'SketchSupport'),(sk+2,'GenerElts',9,'GSMPlane')]:
        need(n[src] and n[dst] and n[dst].kind==kind and n[src].refs.get(key)==n[dst].ident,
             f'bad {key} at {src}')
    members,tail=index_list(s.rows[2].data,s.words,'_FtrList')
    need(members==[(i,n[i].ident) for i in (15,25,op,sk)] and n[25].kind=='Pad'
         and n[op].kind=='Pocket','body order')
    result=byte(52+s.words.index('ResultOUT'))
    need(tail==result+b'\xfd'+ref(op)+result and
         byte(52+s.words.index('ResultIN'))+b'\xfd'+ref(25)+result in s.rows[op-1].data,'history')
    if centered_base:
        _check_radial_links(s,op)
        current=byte(52+s.words.index('CurrentFeature'))+ref(op)
        main=byte(52+s.words.index('MainTool'))+ref(3)
        need(s.rows[1].data.endswith(current+main),'current operation')
    if radial:
        from .radius import verify_radius
        verify_radius(data,s,n,sk=sk)
    else:
        need(s.rows[52].data.startswith(byte(52+s.words.index('_FtrList'))+vector(54,55,59)),
             'circle membership')
    if centered_base:
        from .k5 import read_centered_pad
        base=read_centered_pad(data)
    else:
        base=dimensions(data,s)
    depth=n[op+4]
    need(depth.role=='Depth' and depth.value is not None and
         (depth.value<base.height if blind else depth.value==base.height),'pocket depth')
    r,x,y=read_profile(data,s.rows[sk+5])
    return Plate(base,r,depth.value if blind else None,x,y)


def modes(data):
    s=parse(data)
    def ident(i):
        if i<0:
            return -1
        e=s.rows[i-1]
        return decode(data,e.offset,e.end,s.words).ident
    def vec(a):
        return pack('<I%di'%len(a),len(a),*a)
    sk=[r.serial for r in s.rows if r.kind=='PRTSketch']
    ops=[r.serial for r in s.rows if r.kind in ('Pad','Pocket')]
    serials=[9,11,13,-1,-1,15,-1,26,-1,25,-1]
    for a,b in zip(sk[1:],ops[1:],strict=True):
        serials.extend([-1,-1,a,-1,b+1,-1,b,-1])
    groups=[[2,2,0,ops[-1]],[2,3],[-1,ops[-1]+1],[-1,-1],[-1,-1],list(map(ident,[2,3]+serials)),
            serials,[-1]*5+[3,3,-1,-1]*(2*len(ops)-1)+[3,3]]
    counts=[b-a-6 for a,b in zip(sk,ops,strict=True)]
    lines=[a+6+i for a,n in zip(sk,counts) for i in range(n)]
    supports=[a+2 for a in sk]
    sketches=[sk,list(map(ident,supports)),supports,counts,
              [i+1 for n in counts for i in range(n)],list(map(ident,lines)),lines]
    return b''.join(map(vec,groups))+pack('<I',len(sketches))+b''.join(map(vec,sketches))
