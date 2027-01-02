"""Experimental single constant-radius EdgeFillet on a rectangular R21 Pad."""
from dataclasses import dataclass,replace
from .construct import Block,integer,scalar,frame,byte,u32,CONFIG,vocabulary,specification
from .foundation import compact,stamp,prefix,PREFIX
from .links import references,vector,indexed
from .spec_stream import assemble,dictionary,ref,parse
from .edge_ref import radius,edge_path
from .lineage import serial_fields
from .scope import need
from .r21_trial import dimensions

X=bytes.fromhex
CORNERS=('+X+Y','-X+Y','-X-Y','+X-Y')
@dataclass(frozen=True)
class Round:
    base:Block
    corner:str
    radius:float
    def __post_init__(self):
        need(self.corner in CORNERS and type(self.radius) in (float,int)
             and 0.1<=self.radius<min(self.base.width,self.base.depth)/2,'corner or radius')
    @property
    def index(self):
        return CORNERS.index(self.corner)
    @property
    def sides(self):
        return ((self.index+2)%4,(self.index+1)%4)

WORDS=tuple(dict.fromkeys(PREFIX+vocabulary(False)+tuple("""
Sketch_Block Pad_Block Real Radius EdgeFillet Round_Edge CstEdgeRibbon ConicRatio
BitangencyType BlendVertexList BlendVertex TransitionalCornerMode BoundariesRelimitationMode
BrepIntersection FilletLimitingElementList LimitingElement ChordalMode FilletVisuGraph
CliffEdgeMode FilletWorkShop ConicMode FeatureKeep LimitingList OrientationList TrimSupportMode
Parting RibbonList SharpEdgeRemoval TrimRibbonMode FilletType KeepEdgeList NewRadius Mode
ObjectList Propagation RibbonSpine FeatureIntersectionEdge Label Resolution Support AppliRes
BRepType FirstOperand CurrentResolveScopeInfo SecondOperand SuperBRep AreteInit
IntersectionBRepShape1 Numerobis IntersectionBRepShape2 LocationsInit FeatureResInit InfoInit
ToutesLesAretes FeatureREDGE BrpIRedge _Algo _LeftSupport _RightSupport _Strategy None
_BeginLimits _EndLimits BrpRsur _Support _Limits ShortBrpLocation _Label _SpecList
""".split())))

def make(part,*,identity):
    W=lambda name:ref(WORDS,name)
    ctx,root=identity({k:52+i for i,k in enumerate(WORDS)})
    ctx=replace(ctx,stamp=ctx.stamp-40)
    root=replace(root,result=ctx.ident+81,feature_count=2)
    items=list(prefix(ctx,root).values())
    items.extend(specification(part.base,ctx,'Sketch_Block','Pad_Block',ctx.stamp-13,ctx.group).values())
    links=references(ctx,root,[(15,ctx.ident+39),(25,ctx.ident+48),(53,ctx.ident+80)])
    def oid(delta):return integer(ctx.ident+delta)
    def target(delta,tag='d417'):return oid(delta)+X('e8'+tag+'37fe')
    def add(kind,ty,delta,parents,attrs,refs=(),*,flags=8,index=1,role=None,tail=None):
        n=len(items)+1
        head=bytes([0,flags])+W(kind)+W(role or kind)+b'\xea'+u32(n)
        tick=ctx.stamp+78+2*(n-53)
        head+=stamp(tick)+(compact(index) if flags else b'')+oid(delta)+integer(ctx.group)
        head+=(integer(ctx.group) if flags else b'\x81')+b'\x03'+compact(ty)
        attr=b'\xfe'.join(W(k)+(X(v) if isinstance(v,str) else v) for k,v in attrs)+b'\xfe'
        if attrs:attr+=b'\xfe'
        items.append(frame(5,byte(2 if tail else 0)+frame(6,head)+frame(7,attr)+(tail or stamp(tick+1))))
        h=bytes(((4,20,84)[len(parents)],1))+compact(ty)+b''.join(map(compact,parents))
        fields=b''.join(W(k)+(compact(v) if isinstance(v,int) else v) for k,v in refs)
        links.append(frame(9,h+frame(10,fields+b'\xfe')))
    config=CONFIG[:5]+X('d165')+CONFIG[7:-20]+X('b840123198b9d511a45f00d0b7ac5e7317000000255f6c68bac17f4cba67c5421031028c01000000')
    mode='88e9d41c043781'
    empty='81e9d4170437fe'
    add('EdgeFillet',29,80,(3,2),[
        ('_AlgorithmConfiguration',config),('_FtrList','86e8e01a37fe'),('BitangencyType',mode),
        ('BlendVertexList',X('81e9f41704')+W('BlendVertex')+b'\xfe'),('TransitionalCornerMode','82e8d41c3782'),
        ('Activity',empty),('NewActivity','d4fce8d4083782'),('FromExternalSpecification','d4cae9d41a0437fe'),
        ('BoundariesRelimitationMode',mode),('BrepIntersection',empty),('ResultIN',target(49)),
        ('FilletLimitingElementList',X('81e9f41704')+W('LimitingElement')+b'\xfe'),
        ('ChordalMode',mode),('ResultOUT',target(81,'d817')),('FilletVisuGraph','89e8c01c3781'),
        ('CliffEdgeMode','82e8d41c3782'),('MMAlias',X('d4c9e8c01237')+W('Round_Edge')),
        ('FilletWorkShop','89e8c01c3781'),('ConicMode','89e8d41c3781'),('FeatureKeep','dff8e8c01c3785'),
        ('LimitingList','81e9f4170437fe'),('ConicRatio',target(61)),('OrientationList','81e9f41c0437fe'),
        ('TrimSupportMode',mode),('Parting',empty),('RibbonList',target(79,'f417')),
        ('SharpEdgeRemoval',empty),('TrimRibbonMode',mode)],
        [('_FtrList',vector(54,55,57,65)),('ResultIN',b'\xfd'+compact(25)+W('ResultOUT')),
         ('ResultOUT',54),('ConicRatio',57),('RibbonList',indexed([(55,ctx.ident+79)]))])
    add('Solid',18,81,(53,),[('Activity','d4cce9d4170437fe'),('NewActivity','d4fbe9d4080437fe'),
         ('FromExternalSpecification','d4cae9d41a0437fe')],index=2)
    add('CstEdgeRibbon',30,79,(53,2),[('_FtrList','83e8e01a37fe'),('FilletType',mode),
         ('KeepEdgeList','81e9f4170437fe'),('NewRadius',X('81e9d40704')+W('LENGTH')+b'\xfe'),
         ('Mode',mode),('Radius',target(60)),('ObjectList',target(78,'f417')),
         ('Propagation','8be8d41c3781'),('RibbonSpine',empty)],
         [('_FtrList',vector(56,58)),('Radius',56),('ObjectList',indexed([(58,ctx.ident+78)]))])
    add('LENGTH',21,60,(55,),[],flags=0,role='Radius',tail=X('849682')+W('LENGTH')+scalar(part.radius)+b'\x81\x49')
    add('Real',31,61,(53,),[],flags=0,role='ConicRatio',tail=X('818882')+W('Real')+scalar(.5)+b'\x81\x49')
    via=b'\xfd'+compact(53)+W('ResultIN')
    add('FeatureIntersectionEdge',32,78,(55,2),[('Label','81e9d41a0437fe'),('Resolution','e2f8e8d41c3780c1d40100'),
         ('Support',target(49)),('AppliRes','e2f8e9d4170437fe'),('BRepType','d4b3e8c01c378040220001'),
         ('FirstOperand',target(76,'f417')),('CurrentResolveScopeInfo',X('d4b8e8c01c37')+compact(54)),
         ('SecondOperand','e2fee9f4170437fe'),('SuperBRep','d4b6e9d4170437fe'),('AreteInit',target(77,'d41a')),
         ('IntersectionBRepShape1','d4b8e9d4170437fe'),('Numerobis','d2bfe8d41c37d8d0'),
         ('IntersectionBRepShape2','d4bae9d4170437fe'),('LocationsInit','82e8e01a37fe'),
         ('FeatureResInit','82e8c01737fe'),('InfoInit','86e8c01c3781'),('ToutesLesAretes','81e8f41a37fe')],
         [('Support',via),('FirstOperand',indexed([(25,ctx.ident+76)])),('AreteInit',59)])
    add('FeatureREDGE',33,77,(58,),[('_AlgorithmConfiguration',CONFIG[:-20]+X('6c7f7aba6aded511804a001083ff913c06000000')),
        ('Label',target(66,'d41a')),('Support',target(49)),('BRepType','d4b3e8c01c378040222000'),
        ('CurrentResolveScopeInfo',X('d4b8e8c01c37')+compact(54)),('SuperBRep','d4b6e9d4170437fe'),
        ('IntersectionBRepShape1','d4b8e9d4170437fe'),('IntersectionBRepShape2','d4bae9d4170437fe')],
        [('Label',60),('Support',via)])
    strategy=('_Strategy',X('82e8c01237')+W('None'))
    add('BrpIRedge',34,66,(59,),[('_Algo','82e8c01c378c'),('_LeftSupport','82e8c01a37fe'),
        ('_RightSupport','82e8c01a37fe'),strategy,('_BeginLimits','81e8e01a37fe'),('_EndLimits','81e8e01a37fe')],
        [('_LeftSupport',61),('_RightSupport',63)])
    for k,side in enumerate(part.sides):
        n=61+2*k
        add('BrpRsur',35,n+1,(60,),[('_Algo','82e8c01c378c'),('_Support','82e8c01a37fe'),strategy,
            ('_Limits','81e8e01a37fe')],[('_Support',n+1)],flags=12,index=k+1)
        label=f'2(E,0(E,{side+1}))'.encode()
        add('ShortBrpLocation',36,n+2,(n,),[('_Label',X('a3e8e00a37')+compact(len(label))+byte(129)+label),
            ('_SpecList','83e9e0170837fe')],[('_SpecList',vector(25,15))],flags=12)
    add('MFparameter',28,67,(53,2),[('_FtrList','81e8e01a37fe'),('MAvalue','82e8c01737fe'),
        ('display_parameter_mode',X('d845e9c008013781888181818180feffffff37')+W('display_parameter_mode')+X('82e881fe'))],
        [('MAvalue',56)],flags=12,index=3)
    return assemble(frame(4,b''.join(items)+b'\xde')+frame(8,b''.join(links))+dictionary(WORDS))

def inspect(p):
    s=parse(p)
    rows={r.serial:r for r in s.rows}
    need(len(rows)==65 and rows[53].kind=='EdgeFillet','expected K8')
    f=serial_fields(rows[53],s.words)
    need(f['RibbonList']==[55] and f['ResultIN']==(25,'ResultOUT') and f['ResultOUT']==54,'fillet links')
    path=edge_path(p,rows,s.words,53,55)
    need(path['first']==[25] and path['radius']==56,'edge links')
    rad,_=radius(p,rows[56],s.words)
    for corner in CORNERS:
        part=Round(dimensions(p,s),corner,rad)
        if path['faces']==[(f'2(E,0(E,{i+1}))',[25,15]) for i in part.sides]:
            return part
    raise ValueError('unsupported edge name')
