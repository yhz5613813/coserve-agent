"""Experimental native record writer. No CATPart input. No document container yet."""
from dataclasses import dataclass, asdict
from pathlib import Path
import math
import struct
import json

WORDS = ('_FtrList','DataBloc','2DLine','Line','StartPoint','EndPoint','Sense',
         'ReportName','2DPoint','Point','LENGTH','Length')

def byte(n):
    return struct.pack('B', n)

def u32(n):
    return struct.pack('<I', n)

def integer(n):
    return b'\x80'+u32(n)

def scalar(x):
    return b'\xe6'+struct.pack('<d', x)

def frame(code, data):
    return b'|'+byte(code)+u32(len(data)+6)+data

@dataclass(frozen=True)
class Block:
    width:float
    depth:float
    height:float

    def __post_init__(self):
        if not all(type(v) in (float,int) and .01<=v<=100000 and math.isfinite(v)
                   for v in (self.width,self.depth,self.height)):
            raise ValueError('dimensions must be finite mm between 0.01 and 100000')

    def edges(self):
        x,y=self.width/2,self.depth/2
        corners=((-x,-y),(x,-y),(x,y),(-x,y))
        return list(zip(corners,corners[1:]+corners[:1]))

@dataclass(frozen=True)
class Cylinder:
    radius:float
    height:float

    def __post_init__(self):
        if not all(type(v) in (float,int) and math.isfinite(v) and .01<=v<=100000
                   for v in (self.radius,self.height)):
            raise ValueError('invalid cylinder dimensions in mm')


@dataclass(frozen=True)
class Context:
    # IDs for the first of four consecutive sketch lines. Fixed layout family only.
    serial:int
    stamp:int
    ident:int
    group:int
    words:dict

    def ref(self, name):
        n=self.words[name]
        if not 0x34<=n<=0xfd: raise ValueError('short dictionary reference required')
        return byte(n)

def vocabulary(circle):
    if not circle:
        return WORDS+LINK_WORDS
    primitives=('_FtrList','DataBloc','2DCircle','Circle','Sense','ReportName','LENGTH','Length')
    return (primitives+LINK_WORDS[:LINK_WORDS.index('ConstraintDYS')]
            +LINK_WORDS[LINK_WORDS.index('MFparameter'):])


def records(block,ctx,*,pocket=False,center=(0.,0.),swap=False,shared=False,radial=False):
    """Emit complete framed records. The output is a subset of a specification stream."""
    words=vocabulary(isinstance(block,Cylinder))[:8] if isinstance(block,Cylinder) else WORDS
    if len({ctx.ref(w) for w in words})!=len(words): raise ValueError('duplicate references')
    W=ctx.ref
    def header(kind,role,serial,stamp):
        flags=0 if kind=='LENGTH' else 12
        return bytes((0,flags))+W(kind)+W(role)+b'\xea'+u32(serial)+b'\x80'+stamp.to_bytes(5,'little')
    def shape(kind,role,order,delta,attrs):
        stamp=ctx.stamp+2*(delta-(2 if kind=="2DPoint" else 0))
        h=header(kind,role,ctx.serial+delta,stamp)+byte(0x82+order)
        h+=integer(ctx.ident+delta+(23 if pocket and circle else 0)-(2 if kind=="2DPoint" else 0))+integer(ctx.group)*2
        h+=bytes((3,(0x9f if swap else 0x9e) if pocket and circle else 0x9b if kind=='2DPoint' else 0x91))
        return frame(5,b'\0'+frame(6,h)+frame(7,attrs)+b'\x80'+(stamp-1).to_bytes(5,'little'))
    circle=isinstance(block,Cylinder)
    h=header('LENGTH','Depth' if pocket else 'Length',ctx.serial+(5 if circle else 8),ctx.stamp+15)
    h+=integer(ctx.ident+41)+integer(ctx.group)+bytes.fromhex('81 03 96')
    tail=bytes.fromhex('84 96 82')+W('LENGTH')+scalar(block.height)+b'\x81\x49'
    length=frame(5,b'\x02'+frame(6,h)+frame(7,b'\xfe')+tail)
    if circle:
        X=bytes.fromhex
        x,y=center
        if not pocket and (x or y):
            raise ValueError('only a pocket may have a center offset')
        def coordinate(v):
            return b'\xe8' if v==0 else scalar(v)
        attrs=[W('_FtrList')+X('81e8e01a37fe'),
               W('DataBloc')+X('d53de8e407378881')+coordinate(x)+coordinate(y)+X('e8')+scalar(block.radius)
               +X('e8')+scalar(math.tau)+X('e7'),
               W('Sense')+X('d368e8c01c3782'),W('ReportName')+X('d593e8e01c37828182')]
        if radial:
            attrs.insert(1,W('Center')+X('d547e8c01737fe'))
        return {'circle':shape('2DCircle','Circle',0,0,b'\xfe'.join(attrs)+b'\xfe\xfe'),
                'length':length}
    x,y=block.width/2,block.depth/2
    # In this layout each oriented line stores direction and sorted interval.
    operands=[b'\xe8'+scalar(-y)+b'\xe7\xe8'+scalar(-x)+scalar(x),
              scalar(x)+b'\xe8\xe8\xe7'+scalar(-y)+scalar(y),
              b'\xe8'+scalar(y)+b'\xe9\xe8'+scalar(-x)+scalar(x),
              scalar(-x)+b'\xe8\xe8\xe9'+scalar(-y)+scalar(y)]
    result={}
    for i,op in enumerate(operands):
        parts=[W('_FtrList')+bytes.fromhex('81 e8 e0 1a 37 fe'),
               W('StartPoint')+bytes.fromhex('d5 43 e8 c0 17 37 fe'),
               W('DataBloc')+bytes.fromhex('d5 3d e8 e4 07 37 88 81')+op+b'\xe7',
               W('EndPoint')+bytes.fromhex('d5 45 e8 c0 17 37 fe'),
               W('Sense')+bytes.fromhex('d3 68 e8 c0 1c 37 82'),
               W('ReportName')+bytes.fromhex('d5 93 e8 e0 1c 37 82 81')+byte(130+i)]
        result[f'line_{i}']=shape('2DLine','Line',i,i,b'\xfe'.join(parts)+b'\xfe\xfe')
    result['length']=length
    # Point serials advance by 16, object IDs by 14.
    points = [a for a,_ in block.edges()] if shared else [p for edge in block.edges() for p in edge]
    for i,pt in enumerate(points):
        attrs=W('DataBloc')+bytes.fromhex('d5 3d e8 e4 07 37 83 81')
        attrs+=scalar(pt[0])+scalar(pt[1])+b'\xfe\xfe'
        result[f'point_{i}']=shape('2DPoint','Point',i,16+i,attrs)
    return result

# H-011: the first Pad in the observed R21 layout only.
LINK_WORDS = tuple("""PRTSketch Sketch SolveManager bloc_children AbsoluteAxis MMAlias
LastReportName ContourList Geometries Version OutputManager OutputGeometries
Pad _AlgorithmConfiguration Direction Activity NewActivity FromExternalSpecification
EndLimit ResultOUT ResultIN MergeThin NeutralFiber NewThickThin1 FeatureKeep NewThickThin2
Profile StartLimit Sym SymRel ThickThin1 ThickThin2 Thin Solid Limit Init NewType
NewLength Type FirstLimit SecondLimit ProfileList
Constraints OutputGeoms ImportedGeometries OperBReps SolveUnits SolveUnitBase SketchSupport
GenerElts GenerSense PlanarSupport SupportElts SupportMode OriginElts OriginMode OrientElts
OrientMode OrientDirection InvOrientElts 2DAxis_Origin Origin 2DAxis_HDirection HDirection
2DAxis_VDirection VDirection PrismLimitType Axis1 OX OY OZ Rev RelationSymetric paramin a
Rrights active b Components synchrone paramout comment Boolean ConstraintDYS ftype elts
mode blocs values father mode_integer CstAttr_Mode activity_boolean pos_rotx ANGLE pos_roty
pos_rotz pos_x pos_y pos_z MFparameter MAvalue display_parameter_mode""".split())

# Opaque, common algorithm version vector in both observed R21 Pad records.
# It is not a feature ID. Compatibility with other builds is unknown.
CONFIG=bytes.fromhex(
    '83e8e00a37d151814e29422759f4cb1b4fbe76af2c10df908404000000'
    'e6d657ee0666d5119f1900d0b75123110a0000000b26e6dd5de5d311a7870004ac5bfa4cea0f0000'
    '4061b48317afd411a74b0004acb7147006000000')

def pad_offset(delta,circle):
    # Relative to the first sketch element. Skip three lines and twelve
    # endpoint/constraint records when allocating a single full circle.
    if not circle or delta<=0:
        return delta
    if 4<=delta<=15:
        return delta-3
    if 28<=delta<=31:
        return delta-15
    raise ValueError('reference to absent rectangular entity')


def specification(block,ctx,sketch_name,pad_name,sketch_stamp,sketch_group,*,previous=None,center=(0.,0.),plane_id=None,ordinal=1,swap=False,rect_second=False,boss_z=None,shared=False,axis_constraints=False,dimensions=False,centered=False,radial=False,free_center=False,positioned=False,radial_ordinal=5):
    """Build the R21 feature records for a rectangular or circular pad or pocket."""
    W=ctx.ref
    X=bytes.fromhex
    required=vocabulary(isinstance(block,Cylinder))+(sketch_name,pad_name)
    if len(set(required))!=len(required) or not set(required).issubset(ctx.words):
        raise ValueError('incomplete or conflicting name dictionary')
    if len(set(ctx.words.values()))!=len(ctx.words): raise ValueError('duplicate index')
    circle=isinstance(block,Cylinder)
    boss=boss_z is not None
    pocket=previous is not None and not boss
    if positioned and not free_center:
        raise ValueError("position dimensions require a displaced radial sketch")
    if free_center and not (radial and swap and pocket and circle):
        raise ValueError('free radial center requires a mounting circle')
    if radial and not free_center and (not circle or not pocket or any(center) or swap):
        raise ValueError('only one central circle supported')
    if centered and not dimensions:
        raise ValueError('centering requires both dimensions')
    if dimensions and not axis_constraints:
        raise ValueError('line dimensions require axis constraints')
    if axis_constraints and not shared:
        raise ValueError('axis constraints require shared points')
    if shared and (circle or (not pocket and not (centered and previous is None))):
        raise ValueError('shared corners only supported for rectangular pockets')
    if not circle and any(center):
        raise ValueError('rectangle must be centered')
    added=2 if centered else 0
    def sn(delta):
        if radial and delta>=32:return ctx.serial+delta-15
        if shared and delta >= 28:
            return ctx.serial+delta-(0 if dimensions else 4 if axis_constraints else 8)
        return ctx.serial+pad_offset(delta,circle)
    def target(delta,tag='d4'):
        return integer(ctx.ident+delta)+X('e8'+tag+'1737fe')
    def alias(name):
        return X('d4c9e8c01237')+W(name)
    def obj(kind,serial,stamp,oid,sub,tail,fields,number=0,role=None,flags=8):
        sketch=serial<0
        if pocket or boss:
            number+=ordinal*{'PRTSketch':1,'Limit':2,'Profile':1,'Axis1':1,'MFparameter':2}.get(kind,0)
            if boss and kind=='Pad':number+=1
            if kind=='Pocket':
                number+=ordinal-1
        if centered and pocket and kind=='ConstraintDYS':
            number+=8 if ctx.serial==61 else 4
        h=bytes((0,flags))+W(kind)+W(role or kind)+b'\xea'+u32(sn(serial))
        h+=b'\x80'+(sketch_stamp+2*(serial+6) if sketch else ctx.stamp+stamp).to_bytes(5,'little')
        h+=(byte(130+number) if flags!=4 else b"")+integer(ctx.ident+oid)+integer(ctx.group)
        h+=integer(sketch_group if sketch else ctx.group)+bytes((3,sub))
        attrs=b'\xfe'.join(W(key)+(X(arg) if isinstance(arg,str) else arg) for key,arg in fields)+b'\xfe\xfe'
        body=b'\x00'+frame(6,h)+frame(7,attrs)+b'\x80'+(ctx.stamp+tail).to_bytes(5,'little')
        return frame(5,body)
    out=records(block,ctx,pocket=pocket,center=center,swap=swap,shared=shared,radial=radial and (positioned or not free_center))
    members=7 if positioned else 4 if radial else 3 if circle else (16+added if dimensions else 14 if axis_constraints else 10) if shared else 18
    children=4 if positioned else 1 if radial else 6+int(centered) if axis_constraints else 0 if circle or shared else 8
    sketch_attrs=[('_FtrList',byte(129+members)+X('e8e01a37fe')),('SolveManager',target(35))]
    if children:
        sketch_attrs.append(('bloc_children',byte(129+children)+X('e8e01737fe')))
    out['sketch']=obj('PRTSketch',-6,None,39,0x8b,65,sketch_attrs+[
        ('AbsoluteAxis','82e8c01737fe'),('MMAlias',alias(sketch_name)),('LastReportName','d36ce8c01c3782' if circle else 'd36fe8c01c3785'),
        ('ContourList','81e9f4170437fe'),('Geometries',target(38,'f4')),('Version','d36ee8d41c37d934'),
        ('OutputManager','dd45e9d4170437fe'),('OutputGeometries','dd47e9f4170437fe')],role='Sketch')
    inactive='81e9d41c0437fe'
    new_length=X('81e9d40704')+W('LENGTH')+b'\xfe'
    out['pad']=obj('Pocket' if pocket else 'Pad',4,8,48,(0x9f if (circle and not swap) or (not circle and rect_second) else 0x9e) if pocket else 0x92,76,[
        ('_AlgorithmConfiguration',CONFIG),('Direction',target(43)),('_FtrList','8be8e01a37fe'),
        ('Activity','81e9d4170437fe'),('NewActivity','d4fce8d4083782'),
        ('FromExternalSpecification','d4cae9d41a0437fe'),('EndLimit',target(44)),
        ('ResultOUT',target(49,'d8')),('ResultIN',integer(previous.ident+49)+X('e8d41737fe') if previous else '81e9d4170437fe'),
        ('MergeThin',inactive),('NeutralFiber',inactive),('MMAlias',alias(pad_name)),
        ('NewThickThin1',new_length),('FeatureKeep','dff8e8c01c3785'),('NewThickThin2',new_length),
        ('Profile',target(42)),('Sketch','81e9d4170437fe'),('StartLimit',target(45)),
        ('Sym','88e9d41c043781'),('SymRel','82e8c01737fe'),('ThickThin1',target(40)),
        ('ThickThin2','82e8d41737fe'),('Thin',inactive)])
    out['solid']=obj('Solid',5,10,49,0x93,77,[
        ('Activity','d4cce9d4170437fe'),('NewActivity','d4fbe9d4080437fe'),
        ('FromExternalSpecification','d4cae9d41a0437fe')])
    for n,key in enumerate(('FirstLimit','SecondLimit')):
        out[key]=obj('Limit',6+3*n,13+4*n,44+n,0x94,70+n,[
            ('_FtrList','83e8e01a37fe'),('Init','81e9d4170437fe'),
            ('Length',target(41) if n==0 else '82e8d41737fe'),('NewType',inactive),
            ('NewLength',new_length),('Type','82e8d41737fe'),('MMAlias',alias(key))],number=n)
    out['profile']=obj('Profile',12,21,42,0x97,68,[('ProfileList',target(39,'f4'))])
    solver_config=CONFIG[:-20]+X('8872885c4bef024d8f9d8d130155d5850c000000')
    version=('Version','d764e8c01c37d934')
    out['solver']=obj('SolveManager',-5,0,35,0x8c,60,[
        ('_AlgorithmConfiguration',solver_config),('Constraints',target(31 if positioned else 25,'f4') if radial else '81e9f4170437fe' if circle or (shared and not axis_constraints) else target(29 if dimensions else 33,'f4')),
        ('OutputGeoms',target(38,'f8')),('ImportedGeometries','81e9f4170437fe'),version,
        ('AbsoluteAxis',target(34)),('OperBReps','d574e9f4170437fe'),
        ('SolveUnits','81e8f41a37fe'),('SolveUnitBase','81e9d41a0437fe')])
    # Reference to the document XY plane, outside this fragment.
    out['support']=obj('SketchSupport',-4,0,34,0x8d,59,[
        ('_FtrList','85e8e01a37fe' if boss else '84e8e01a37fe'),('GenerElts',integer(previous.ident-16 if plane_id is None else plane_id)+X('e8d41737fe') if previous else target(-16)),
        ('DataBloc',X('d540e8e007378a81e7e8e8e8e7e8e8e8')+(scalar(boss_z) if boss else b'\xe8')),('GenerSense','d447e8d41c3782'),
        version,('PlanarSupport','d540e9d4170437fe'),('SupportElts','d58ae9e0170437fe'),
        ('SupportMode','d58ee8d41c3785'),('OriginElts','d58ee9e0170437fe'),
        ('OriginMode','d591e8c01c3780ffffffff'),('OrientElts','d592e9e0170437fe'),
        ('OrientMode','d595e8c01c3780ffffffff'),('OrientDirection','d596e9c01c0437fe'),
        ('InvOrientElts','d774e9e01c0437fe')])
    for n,key in enumerate(('Origin','HDirection','VDirection')):
        fields=[('_FtrList','81e8e01a37fe')] if n==1 else []
        fields.extend([('DataBloc','d53ce9f4070437fe'),('PlanarSupport',target(34))])
        out[key]=obj('2DAxis_'+key,n-3,0,36+n,0x8e+n,61+n,fields,role=key)
    out['axis']=obj('Axis1',13,23,43,0x98,69,[
        ('Direction',target(42)),('OX','89e8d40737e8'),('OY','89e8d40737e8'),
        ('OZ','89e8d40737e8'),('MMAlias',alias('Direction')),('Rev','8be8d41c3781' if pocket else '89e8d41c3781')])
    out['relation']=obj('RelationSymetric',14,25,32 if pocket and circle else 12,0x99,24,[
        ('paramin','c4e8e40b37fe'),('a','d1efe8c00737e7'),('Rrights','82e8c01c3781'),
        ('active','bce8c01737fe'),('b','d1f0e8c00737e8'),('Components','82e8e01a37fe'),
        ('synchrone','d1ede8c01c3782'),('paramout','c8e8e80b37fe'),
        ('comment',X('d1ece8c01237')+W('comment'))],role='SymRel',flags=4)
    def parameter(kind,role,serial,stamp,ids,sub,tags,value):
        h=b'\0\0'+W(kind)+W(role)+b'\xea'+u32(sn(serial))
        h+=b'\x80'+(ctx.stamp+stamp).to_bytes(5,'little')+ids+bytes((3,sub))
        tail=X(tags)+W(kind)+X(value+'8149')
        return frame(5,b'\x02'+frame(6,h)+frame(7,b'\xfe')+tail)
    for n in range(2):
        # Shared opaque default descriptor. No interpretation as an instance ID.
        out[f'prism_{n}']=parameter('PrismLimitType','PrismLimitType',7+3*n,14+4*n,
            X('81803651544b803651544b'),0x95,'819281','81')
    out['zero']=parameter('LENGTH','Depth' if pocket else 'Length',11,19,X('818181'),0x96,'849681','e8')
    def owner(delta):
        return integer(ctx.ident+delta)+integer(ctx.group)+byte(129)
    out['active']=parameter('Boolean','Activity',15,26,owner(33 if pocket and circle else 13),0x9a,'819282','82')
    out['thin_1']=parameter('LENGTH','ThickThin1',28+added,66,owner(40),0x96,'849682','e7')
    out['thin_2']=parameter('LENGTH','ThickThin2',29+added,67,X('818181'),0x96,'849681','e8')
    if not circle and (not shared or axis_constraints):
        common=add_constraints(out,W,X,obj,first=20 if shared else 24)
    if radial:
        mode='display_parameter_mode'
        common=constraint_fields(W,X)
        attrs=[('_FtrList','85e8e01a37fe'),common[1],('elts','84e8e01737fe'),common[3],
               ('blocs','82e8e01737fe'),('values',target(24,'f4')),
               (mode,X('d7d4e9c008013781888181818180feffffff37')+W(mode)+X('82e881')),
               common[6],('Activity','d49ee8d41737fe'),('CstAttr_Dimension',target(26)),
               ('CstAttr_DimensionAxis','d4ace8d41737fe'),*common[8:]]
        out['radius']=parameter('LENGTH','Radius',32,36,owner(24),0x96,'849682',scalar(block.radius).hex())
        out['radial']=obj('ConstraintDYS',33,38,25,0x9c,41,attrs,radial_ordinal-1)
        for j,k in enumerate(('CstAttr_Dimension','CstAttr_DimensionAxis')):
            out[k]=parameter(k,k,34+j,39+j,owner(26) if not j else X('818181'),
                             0xa0+j,'819281' if j else '819282','81' if j else '82')
    if positioned:
        # Keep the circle in the contour. Its point is a separate construction element.
        xy=b''.join(scalar(v) if v else b'\xe8' for v in center)
        out['point']=obj('2DPoint',36,44,27,0x9b,43,
                         [('DataBloc',X('d53de8e407378381')+xy)],role='Point',flags=12)
        serial=37
        for j,value in enumerate(center):
            oid=28+2*j
            if value:
                out[f'offset_{j}']=parameter('LENGTH','Offset',serial,48+6*j,owner(oid),
                                               0x96,'849682',scalar(abs(value)).hex())
                serial+=1
                fields=offset_fields(W,ctx.ident+oid)
            else:
                fields=common
            out[f'position_{j}']=obj('ConstraintDYS',serial,50+6*j,oid+1,0x9c,49+6*j,fields,5+j)
            serial+=1
    if centered:
        triple=common.copy()
        triple[2]=('elts','86e8e01737fe')
        triple[4]=('blocs','84e8e01737fe')
        for j in range(2):
            out[f'center_{j}']=obj('ConstraintDYS',24+j,36+3*j,24+j,0x9c,35+3*j,triple,4+j)
    if dimensions:
        mode='display_parameter_mode'
        for j,value in enumerate((block.width,block.depth)):
            out[f'measure_{j}']=parameter('LENGTH','Length',24+added+2*j,59+3*j,owner(26+j),
                0x96,'849682','e6'+struct.pack('<d',value).hex())
            attrs=[('_FtrList','83e8e01a37fe'),common[1],('elts','84e8e01737fe'),
                   common[3],('blocs','82e8e01737fe'),('values',target(26+j,'f4')),
                   (mode,X('d7d4e9c008013781888181818180feffffff37')+W(mode)+X('82e881')),
                   common[6],('Activity','d4a0e8d41737fe'),*common[8:]]
            out[f'dimension_{j}']=obj('ConstraintDYS',25+added+2*j,61+3*j,28+j,0x9c,60+3*j,attrs,4+added+j)
    for n in range(2):
        mode='display_parameter_mode'
        out[f'mf_{n}']=obj('MFparameter',30+added+n,73+2*n,46+n,0x9b if circle and not pocket else 0x9d,72+2*n,[
            ('_FtrList','81e8e01a37fe'),('MAvalue','82e8c01737fe'),
            (mode,X('d845e9c008013781888181818180feffffff37')+W(mode)+X('82e881'))],n,flags=12)
    return dict(sorted(out.items(),key=lambda item:struct.unpack_from('<I',item[1],18)[0]))


def constraint_fields(W,X):
    def binding(code,key):
        return X(code+'82888181818180feffffff37')+W(key)+X('8181')
    constraints=[('_FtrList','82e8e01a37fe'),('ftype','82e8c01737fe'),('elts','85e8e01737fe'),
        ('mode','82e9d4170437fe'),('blocs','83e8e01737fe'),('values','82e9f4170437fe'),
        ('father','82e8c01737fe'),('Activity','d49ce9d4170437fe'),
        ('mode_integer',X('d506e9d41c01')+W('CstAttr_Mode')+binding('','mode')),
        ('activity_boolean',binding('d508e9d4080137','Activity'))]
    for i,axis in enumerate(('rotx','roty','rotz','x','y','z')):
        unit=W('ANGLE' if i<3 else 'LENGTH')
        constraints.append(('pos_'+axis,bytes((0xd2,0x86+4*i))+X('e9d40704')+unit+byte(254)))
    return constraints


def offset_fields(W,length_id):
    X=bytes.fromhex
    common=constraint_fields(W,X)
    mode='display_parameter_mode'
    return [('_FtrList','83e8e01a37fe'),common[1],('elts','85e8e01737fe'),
            common[3],('blocs','83e8e01737fe'),('values',integer(length_id)+X('e8f41737fe')),
            (mode,X('d7d4e9c008013781888181818180feffffff37')+W(mode)+X('82e881')),
            common[6],('Activity','d4a2e8d41737fe'),*common[8:]]


def add_constraints(out,W,X,obj,*,first=24):
    constraints=constraint_fields(W,X)
    for n in range(4):
        out[f'constraint_{n}']=obj('ConstraintDYS',first+n,44+3*n,30+n,0x9c,55+n,constraints,n)
    return constraints

def synthesize(block):
    """No template. Local IDs are only meaningful inside this experimental fragment."""
    names=('Sketch_Block','Pad_Block','Block','')+WORDS+LINK_WORDS
    ctx=Context(7,16,17,1,{s:52+i for i,s in enumerate(names)})
    parts=specification(block,ctx,*names[:2],3,1)
    directory=frame(2,bytes((209,len(names)))+b''.join(byte(1+len(s))+s.encode('ascii') for s in names))
    return parts,directory


def main():
    import argparse
    from .block_check import read_block, step_check
    p=argparse.ArgumentParser(description=__doc__)
    for name in ('width','depth','height'):
        p.add_argument('--'+name, type=float, required=True, help='mm')
    p.add_argument('--out',type=Path,required=True,help='new output directory')
    p.add_argument('--step',action='store_true',help='optional CadQuery reconstruction')
    args=p.parse_args()
    if args.out.suffix.lower()=='.catpart':
        p.error('Only experimental fragments can be generated.')
    block=Block(args.width,args.depth,args.height)
    frames,directory=synthesize(block)
    data=b''.join(frames.values())+directory
    report=read_block(data)
    if report['dimensions_mm']!=asdict(block):
        raise ValueError('failed dimension round trip')
    args.out.mkdir(parents=True,exist_ok=False)
    (args.out/'specification.bin').write_bytes(data)
    if args.step:
        report['step_check']=step_check(report,args.out/'Block.step')
    summary=json.dumps(report,indent=2)+'\n'
    (args.out/'design.json').write_text(summary,encoding='utf-8')
    print(summary,end='')


if __name__=='__main__':
    main()
