"""Experimental R21 reference section, one centered XY profile and one Pad."""
from .construct import frame, byte, integer, pad_offset
from .foundation import compact as ref

# Common opaque descriptor for the corner constraints in the development examples.
CORNER_TYPE = bytes.fromhex(
    'e52e000000110309dc64110000011e35dc47a100000001070000000500092200000000'
    '0c0000000000000000000004a947dc3585')


OFFSET_TYPE = CORNER_TYPE[:30]+(33).to_bytes(4,'little')+CORNER_TYPE[34:]


def vector(*serials):
    return ref(len(serials))+b'\x81'+b''.join(ref(i)+b'\x81' for i in serials)


def indexed(items):
    return ref(len(items))+b'\x81'+b''.join(ref(i)+integer(uid) for i,uid in items)


def offset_links(sketch,axis,point,length,oid):
    pair=vector(axis,point)
    return [('_FtrList',vector(length)),('ftype',OFFSET_TYPE),('elts',pair),('blocs',pair),
            ('values',indexed([(length,oid)])),('father',sketch)]


def references(ctx, root, members=None, *, circle=False, centered_base=False):
    """Emit framed object references. Optional full body membership for comparison only."""
    if members is None:
        members = [(15, ctx.ident+39), (25, ctx.ident+48)]
    def sn(n):
        return 21+pad_offset(n-21,circle)
    def link(n):
        return ref(sn(n))
    members = [(sn(n),uid) for n,uid in members]
    last = members[root.current][0]
    planes = [(9+2*i,root.plane_base+2*i) for i in range(3)]
    result = []
    W = ctx.ref
    def add(kind, parents=(), attrs=()):
        if circle and kind==28:
            kind=26
        code = (4,20,84)[len(parents)]
        header = bytes((code,1))+ref(kind)+b''.join(map(link,parents))
        if not result:
            header = b'\x01'+W('CATCatalogManager')
        data = b''.join(W(k)+(ref(v) if isinstance(v,int) else v) for k,v in attrs)
        result.append(frame(9, header+frame(10,data+b'\xfe')))
    add(0)
    add(1,(),[('_PartProperties',5),
              ('_FtrList',indexed(planes+[(3,root.result+1),(5,root.result+2)])),
              ('_DefaultValuesObject',4),('_ReferencePlanes',vector(9,11,13)),
              ('CurrentFeature',last),('MainTool',3)])
    add(2,(2,2),[('_FtrList',indexed(members)),('ResultOUT',b'\xfd'+ref(last)+W('ResultOUT'))])
    add(3)
    add(4,(2,),[('_FtrList',vector(6,8,7)),('WetArea',7),
                ('ResultIN',b'\xfd'+ref(3)+W('ResultOUT')),('Volume',6),('Mass',8)])
    for kind in (5,6,7):
        add(kind,(5,))
    for i in range(3):
        add(8,(2,),[('TypeObject',10+2*i)])
        add(9,(9+2*i,))
    return result+profile_links(ctx,circle=circle,shared=centered_base,axis_constraints=centered_base,
                                 dimensions=centered_base,centered=centered_base)


def profile_links(ctx,*,circle=False,previous=None,op_type=29,face=None,shared=False,axis_constraints=False,dimensions=False,centered=False):
    """Reuse the local feature layout while preserving document and plane serials."""
    if centered and not dimensions:
        raise ValueError('centering requires both dimensions')
    if dimensions and not axis_constraints:
        raise ValueError('line dimensions require axis constraints')
    if axis_constraints and not shared:
        raise ValueError('axis constraints require shared points')
    if shared and (circle or (previous is None and not centered) or face is not None):
        raise ValueError('shared layout requires a rectangular pocket')
    if circle and previous is not None:
        raise ValueError('circular pocket uses its own reduced type table')
    result=[]
    W=ctx.ref
    added=2 if centered else 0
    def sn(n):
        if shared and n>=49:
            return ctx.serial+n-21-(0 if dimensions else 4 if axis_constraints else 8)
        return ctx.serial+pad_offset(n-21,circle) if n>=15 else n
    def link(n):
        return ref(sn(n))
    def seq(*items):
        return vector(*(sn(x) for x in items))
    def table(items):
        return indexed([(sn(k),v) for k,v in items])
    def add(kind,parents,attrs=()):
        if circle and kind==28:
            kind=26
        header=bytes(((4,20,84)[len(parents)],1))+ref(kind)+b''.join(map(link,parents))
        data=b''.join(W(k)+(link(v) if isinstance(v,int) else v) for k,v in attrs)
        result.append(frame(9,header+frame(10,data+b'\xfe')))
    if circle:
        add(10,(3,2),[('_FtrList',seq(16,17,21)),('SolveManager',16),('AbsoluteAxis',17),
                      ('Geometries',b'\xfd'+link(16)+W('OutputGeoms'))])
        add(11,(15,15),[('OutputGeoms',table([(18+i,ctx.ident+36+i) for i in range(3)])),
                        ('AbsoluteAxis',17)])
    elif axis_constraints:
        extra=[(45+j,ctx.ident+24+j) for j in range(added)]
        if dimensions:
            extra.extend([(46+added,ctx.ident+28),(48+added,ctx.ident+29)])
        # First use order of each line or axis in the four H,H,V,V bindings.
        add(10,(3,2),[('_FtrList',seq(16,17,*range(21,25),*range(37,45),*(k for k,_ in extra))),
                      ('SolveManager',16),('bloc_children',seq(21,19,23,22,20,24,*([18] if centered else []))),
                      ('AbsoluteAxis',17),('Geometries',b'\xfd'+link(16)+W('OutputGeoms'))])
        add(11,(15,15),[('Constraints',table([(41+i,ctx.ident+30+i) for i in range(4)]+extra)),
                        ('OutputGeoms',table([(18+i,ctx.ident+36+i) for i in range(3)])),
                        ('AbsoluteAxis',17)])
    elif shared:
        add(10,(3,2),[('_FtrList',seq(16,17,*range(21,25),*range(37,41))),('SolveManager',16),
                      ('AbsoluteAxis',17),('Geometries',b'\xfd'+link(16)+W('OutputGeoms'))])
        add(11,(15,15),[('OutputGeoms',table([(18+i,ctx.ident+36+i) for i in range(3)])),
                        ('AbsoluteAxis',17)])
    else:
        add(10,(3,2),[('_FtrList',seq(16,17,*range(21,25),*range(37,49))),
                   ('SolveManager',16),('bloc_children',seq(37,44,*range(38,44))),
                   ('AbsoluteAxis',17),('Geometries',b'\xfd'+link(16)+W('OutputGeoms'))])
        add(11,(15,15),[('Constraints',table([(45+i,ctx.ident+30+i) for i in range(4)])),
                     ('OutputGeoms',table([(18+i,ctx.ident+36+i) for i in range(3)])),
                     ('AbsoluteAxis',17)])
    support=seq(18,19,20) if face is None else vector(sn(18),sn(19),sn(20),face)
    add(12,(15,15),[('_FtrList',support),('GenerElts',9 if face is None else ref(face))])
    for kind in (13,14,15):
        add(kind,(17,17),[('PlanarSupport',17)])
    if circle:
        add(16,(15,15))
    for i in range(0 if circle else 4):
        start,end=(37+i,37+(i+1)%4) if shared else (37+2*i,38+2*i)
        add(16,(15,15),[('StartPoint',start),('EndPoint',end)])
    tail=49+added
    prior=[] if previous is None else [('ResultIN',b'\xfd'+ref(previous)+W('ResultOUT'))]
    add(17 if previous is None else op_type,(3,2),[('Direction',34),('_FtrList',seq(26,34,27,30,35,33,*range(tail,tail+4))),
                  ('EndLimit',27),('ResultOUT',26),*prior,('Profile',33),('StartLimit',30),
                  ('SymRel',35),('ThickThin1',tail),('ThickThin2',tail+1)])
    add(18,(25,))
    for n in (27,30):
        add(19,(25,2),[('_FtrList',seq(n+1,n+2)),('Length',n+2),('Type',n+1)])
        add(20,(n,))
        add(21,(n,))
    add(22,(25,2),[('ProfileList',table([(15,ctx.ident+39)]))])
    add(23,(25,2),[('Direction',33)])
    def parameter(i):
        return b'\x82\x81\x05'+link(i)+b'\x81'
    add(24,(25,),[('paramin',parameter(29)),('active',36),('Components',seq(36)),
                  ('paramout',parameter(32))])
    add(25,(35,))
    for _ in range(0 if circle else 4 if shared else 8):
        add(26,(15,15))
    if axis_constraints:
        for a,b,code in ((21,19,49),(23,19,49),(22,20,50),(24,20,50)):
            descriptor=CORNER_TYPE[:30]+code.to_bytes(4,'little')+CORNER_TYPE[34:]
            add(27,(15,2),[('ftype',descriptor),('elts',seq(a,b)),('blocs',seq(a,b)),('father',15)])
    if centered:
        descriptor=CORNER_TYPE[:30]+(46).to_bytes(4,'little')+CORNER_TYPE[34:]
        for j in range(2):
            triple=seq(21+j,23+j,18)
            add(27,(15,2),[('ftype',descriptor),('elts',triple),('blocs',triple),('father',15)])
    if dimensions:
        descriptor=CORNER_TYPE[:30]+(37).to_bytes(4,'little')+CORNER_TYPE[34:]
        for j,line in enumerate((21,22)):
            value=45+added+2*j
            add(21,(value+1,))
            add(27,(15,2),[('_FtrList',seq(value)),('ftype',descriptor),
                           ('elts',seq(line)),('blocs',seq(line)),
                           ('values',table([(value,ctx.ident+26+j)])),('father',line)])
    for a,b in (() if circle or shared else ((37,44),(38,39),(40,41),(42,43))):
        add(27,(15,2),[('ftype',CORNER_TYPE),('elts',seq(a,b)),('blocs',seq(a,b)),('father',15)])
    for _ in range(2):
        add(21,(25,))
    for n in (29,32):
        add(28,(25,2),[('MAvalue',n)])
    return result
