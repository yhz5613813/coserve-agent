"""One R21 Up To Last candidate. The section span and stock height are independent."""
from dataclasses import dataclass
from functools import partial
from struct import pack

from .bore56 import Blind, normalize_center
from .cgm_pad import body, incidence, doubles
from .construct import integer as I, scalar
from .foundation import compact as C
from .hole_fields import ROWS, programs
from .links import vector

X = bytes.fromhex


@dataclass(frozen=True)
class Through:
    x: float
    y: float
    diameter: float

    def __post_init__(self):
        normalize_center(self)

    def section(self):
        # The observed line ends at local u=12 even on the 25 mm source stock.
        return Blind(self.x,self.y,self.diameter,12)


def through_programs(W,oid,packets,*,bind_mode=False):
    fields,links = programs(W,oid,packets,bind_mode=bind_mode)
    rows = {i:v for i,v in ROWS.items() if i<=85}
    for i in (86,87):
        rows[i] = ROWS[i+2]
        fields[i] = fields.pop(i+2)
        links[i] = links.pop(i+2)
    links[64] = (W('_FtrList')+vector(65,66,70,53,72,73,74,75,76,77,86,87),*links[64][1:])
    fields[66] = (fields[66][0],W('Init')+X('82e8d41737fe'),
                  W('Length')+X('83e8c01737fe'),*fields[66][3:7],
                  W('Type')+I(oid(67))+X('e8d41737fe'))
    fields[77] = (W('_FtrList')+X('86e8e01a37fe'),*fields[77][1:3],
                  W('HoleLimitType')+X('82e8c01c3783'),fields[77][4],
                  W('LastReportName')+X('d36ee8c01c3784'),*fields[77][6:])
    links[77] = (W('_FtrList')+vector(78,79,83,84,85),*links[77][1:])
    fields[83] = (*fields[83][:2],W('DataBloc')+X('d53d')+packets['wall'],*fields[83][3:])
    fields[84] = (*fields[84],fields[85][1])
    fields[85] = (W('DataBloc')+X('d53d')+packets['entry'],
                  W('ReportName')+X('d593e8e01c37828184'))
    links[83] = (W('StartPoint')+C(84),W('EndPoint')+C(85))
    return rows,fields,links


def active_literal(i,oid,group,W,height):
    ids = I(oid(i))+I(group)
    if i==67:
        return ids+X('803651544b'),X('819282')+W('HoleLimitType')+X('848149')
    return ids+b'\x81',X('969682')+W('LENGTH')+scalar(height)+X('8149')


def wall_wire(j,x,y,r,d):
    j.add('wall',24,['sec_supportplane'],pack('<H6d',0,d/2,r,-1,0,-d/2,d/2))
    t = .001
    box = pack('<6f',x+r-t,x+r+t,y-t,y+t,-t,d+t)
    body(j,'section','sec_wire',bbox=box,terminal=b'\xff\xff')
    j.add('sec_wire',92,['edge0'],b'\x81'+pack('<4H',1,1,1,3),counted=True)
    j.add('map0',36,['wall'],b'\x0f'+doubles(-d/2,d/2),counted=True)
    for label,value in [('start0',-d/2),('end0',d/2)]:
        incidence(j,label,'map0','wall',value)
    for k,label in enumerate(('start0','end0')):
        j.add(f'point{k}',5,[label],counted=True)
    for k in range(2):
        j.add(f'vtx{k}',93,[f'point{k}'],b'\0')
    j.add('edge0',94,['vtx0','vtx1','start0','end0'],b'\1')


def cap_history(scope,cell):
    scope(100,77,'section',[101,102,103])
    for n,name in enumerate(('edge0','vtx0','vtx1')):
        cell(101+n,100,name,n+1)
    scope(104,64,'cut_pad',range(105,109),[54,100])
    cell(105,104,'cut_tface',parents=[48])
    cell(106,104,'cut_bface',parents=[49])
    cell(107,104,'cut_face1',0,[101],used=True)
    cell(108,104,'cut_face0',0,[101],used=True)
    scope(109,65,'solid',[110,111,107,108,50,51,52,53],[104,54])
    cell(110,109,'ttrim',parents=[48],modified=True,used=True)
    cell(111,109,'btrim',parents=[49],modified=True)


def create(block,hole,identity):
    from . import k13
    from .hole_spec import make_spec,modes
    from .scope import need
    need(type(block) is k13.Block and type(hole) is Through,'expected Block and Through')
    section = hole.section()
    section.packets()
    j = k13.journal(block,section,through=True)
    entries = k13.project(identity,'K14.CATPart',(block,section),check=k13.parse,
                          make=partial(make_spec,through=True),product_id=identity.line_id+106)
    raw = k13.pack_result(identity,entries,j,graph_builder=lambda c,s,a:k13.history(c,s,a,j),
                          mode_builder=modes)
    return k13.with_display(raw,variant='curved')
