"""Experimental R21 K15. One smooth blind counterbore from the XY plane."""
from dataclasses import dataclass
from math import isfinite
from struct import pack

from .bore56 import Blind, LINE, POINT, encoded
from .construct import Block, integer as I
from .foundation import compact as C
from .hole_fields import ROWS, programs
from .links import indexed, vector
from .scope import need

X = bytes.fromhex


@dataclass(frozen=True)
class Counterbore(Blind):
    head_diameter: float
    head_depth: float

    def __post_init__(self):
        super().__post_init__()
        need(all(type(v) in (float, int) and abs(v) <= 1e5 and isfinite(v)
                 for v in vars(self).values()), 'invalid counterbore dimensions')
        need(0.1 <= self.diameter < self.head_diameter and
             self.head_diameter - self.diameter >= .1 and
             .1 <= self.head_depth < self.depth and self.depth - self.head_depth >= .1,
             'counterbore requires two distinct walls')

    def packets(self):
        p = super().packets()
        r, R, h = map(encoded, (self.diameter/2, self.head_diameter/2, self.head_depth))
        z, one, neg = b'\xe8', b'\xe7', b'\xe9'
        return dict(p, wall=LINE+z+r+neg+z+encoded(-self.depth)+encoded(-self.head_depth)+one+b'\xfe',
                    inner=POINT+h+r+b'\xfe', outer=POINT+h+R+b'\xfe', entry=POINT+z+R+b'\xfe',
                    shoulder=LINE+h+z+z+one+r+R+one+b'\xfe',
                    head=LINE+z+R+neg+z+encoded(-self.head_depth)+z+one+b'\xfe')


def counter_programs(W, oid, packets):
    # Insert TypeObject and two lengths before the internal section sketch.
    def shift(i):
        return i+3 if i >= 77 else i

    fields, links = programs(W, lambda i: oid(shift(i)), packets)
    rows = {i: row for i, row in ROWS.items() if i < 77}
    rows[77] = ('HoleCounterBoredType', 'HoleCounterBoredType', 8, 1, 64, 2)
    rows[78] = ('LENGTH', 'Diameter', 0, None, 77, None)
    rows[79] = ('LENGTH', 'Depth', 0, None, 77, None)
    for i in range(77, 87):
        kind, role, flags, ordinal, owner, storage = ROWS[i]
        rows[shift(i)] = (kind, role, flags, ordinal, shift(owner), shift(storage))
    for i, ordinal in [(90,3), (91,3), (92,4), (93,4), (94,5)]:
        kind, role = ('2DPoint','Point') if i%2 == 0 else ('2DLine','Line')
        rows[i] = (kind, role, 12, ordinal, 80, 80)
    for i in range(95,99):
        rows[i] = ('MFparameter','MFparameter',12,i-92,64,2)

    f = {shift(i): v for i,v in fields.items() if i < 87}
    l = {i: v for i,v in links.items() if i < 77}
    f[64] = (*fields[64][:2], W('_FtrList')+X('90e8e01a37fe'), *fields[64][3:-2],
             W('Type')+X('83e8d41c3783'), W('TypeObject')+I(oid(77))+X('e8d41737fe'))
    l[64] = (W('_FtrList')+vector(65,66,70,53,72,73,74,75,76,77,80,95,96,97,98),
             *links[64][1:7], W('Profile')+C(80), *links[64][8:], W('TypeObject')+C(77))
    f[66] = (fields[66][0], W('Init')+X('83e8d41737fe'), *fields[66][2:-1],
             W('Type')+I(oid(67))+X('e8d41737fe'))
    f[77] = (W('_FtrList')+X('83e8e01a37fe'), W('Depth')+I(oid(79))+X('e8d41737fe'),
             W('Diameter')+I(oid(78))+X('e8d41737fe'),
             W('NewDepth')+X('81e9d40704')+W('LENGTH')+b'\xfe', fields[64][16])
    l[77] = (W('_FtrList')+vector(78,79), W('Depth')+C(79), W('Diameter')+C(78))
    f[80] = (W('_FtrList')+X('8ce8e01a37fe'), W('HoleType')+X('82e8c01c3783'),
             *fields[77][2:5], W('LastReportName')+X('d371e8c01c3787'), *fields[77][6:])
    l[80] = (W('_FtrList')+vector(81,82,*range(86,95)), W('SolveManager')+C(81),
             W('AbsoluteAxis')+C(82), W('Geometries')+b'\xfd'+C(81)+W('OutputGeoms'))
    l[81] = (W('OutputGeoms')+indexed([(i, oid(i)) for i in range(83,86)])+
             W('AbsoluteAxis')+C(82),)
    l[82] = (W('_FtrList')+vector(83,84,85),)
    for i in range(83,86):
        l[i] = (W('PlanarSupport')+C(82),)
    for i, a, b in [(86,88,87), (89,87,90), (91,90,92), (93,92,94)]:
        l[i] = (W('StartPoint')+C(a), W('EndPoint')+C(b))
    def data(key):
        return W('DataBloc')+X('d53d')+packets[key]
    def report(n):
        return W('ReportName')+X('d593e8e01c378281')+C(n)
    f[90], f[92], f[94] = (data('inner'),), (data('outer'),), (data('entry'),report(6))
    for i, name, n in [(91,'shoulder',4), (93,'head',5)]:
        f[i] = (*fields[83][:2], data(name), fields[83][3], report(n))
    for i, target in enumerate((72,68,79,78),95):
        f[i] = fields[88]
        l[i] = (W('MAvalue')+C(target),)
    return rows, f, l


def wire(j, bore):
    from .cgm_pad import body, incidence, doubles
    x, y = bore.x, bore.y
    r, R, d, h = bore.diameter/2, bore.head_diameter/2, bore.depth, bore.head_depth
    # In the ZX support chart u is axial, v is radial.
    curves = [(pack('<H3d',1,d,0,r),0,r),
              (pack('<H6d',0,(d+h)/2,r,-1,0,(h-d)/2,(d-h)/2),(h-d)/2,(d-h)/2),
              (pack('<H3d',1,h,r,R),r,R),
              (pack('<H6d',0,h/2,R,-1,0,-h/2,h/2),-h/2,h/2)]
    for i, (line, _, _) in enumerate(curves):
        j.add(f'curve{i}',24,['sec_supportplane'],line)
    t = .001
    box = pack('<6f',x-t,x+R+t,y-t,y+t,-t,d+t)
    body(j,'section','sec_wire',bbox=box,terminal=b'\xff\xff')
    j.add('sec_wire',92,[f'edge{i}' for i in range(4)],
          b'\x84'+pack('<10H',*([1]*9),3),counted=True)
    for i in range(5):
        uses = ([f'end{i-1}'] if i else []) + ([f'start{i}'] if i<4 else [])
        j.add(f'vtx{i}',93,[f'point{i}'],b'\0')
        j.add(f'point{i}',5,uses,counted=True)
        if i==4:
            break
        _, lo, hi = curves[i]
        curve, mapping = f'curve{i}', f'map{i}'
        j.add(f'edge{i}',94,[f'vtx{i}',f'vtx{i+1}',f'start{i}',f'end{i}'],
              b'!' if i<2 else b'\1')
        j.add(mapping,36,[curve],b'\x0f'+doubles(lo,hi),counted=True)
        for label, value in [('start',lo),('end',hi)]:
            incidence(j,label+str(i),mapping,curve,value)


def journal(block, bore):
    from dataclasses import replace
    from .cgm_circle import cylinder_shell
    from .cgm_pad import Journal, axes, body, bounds, pad_journal, support
    from .k13 import section
    j = pad_journal(block)
    j.ids['base_result'] = j.ids.pop('solid')
    j.items[-1] = replace(j.items[-1],name='base_result')
    position = Journal()
    support(position,'support',0xee,step=34)
    axes(position)
    previous = 0
    for row in position.items:
        j.add('cut_'+row.name,row.kind,['cut_'+n for n in row.refs],row.data,
              counted=row.counted,flags=row.flags,step=row.tag-previous)
        previous = row.tag
    section(j,bore)
    x,y,h,d = bore.x,bore.y,bore.head_depth,bore.depth
    # Share the shoulder plane. Only the two walls, roof, annulus and
    # entry disk bound the cutter. There are no overlapping cutter solids.
    for prefix,r,lo,hi,plane in [('head_',bore.head_diameter/2,0,h,'supportplane'),
                                 ('pilot_',bore.diameter/2,h,d,'head_top')]:
        cylinder = Journal()
        cylinder_shell(cylinder,r,hi-lo,x,y)
        for row in cylinder.items:
            if row.name in ('pad','domain','region','shell','tface'):
                continue
            if prefix=='pilot_' and row.name in ('bface','bloop'):
                continue
            refs = [plane if n=='supportplane' else prefix+n for n in row.refs]
            data = row.data
            if row.name=='mantle':
                data = data[:16]+pack('<d',(lo+hi)/2)+data[24:]
            if row.name=='top':
                data = data[:16]+pack('<d',hi)+data[24:]
            j.add(prefix+row.name,row.kind,refs,data,counted=row.counted,flags=row.flags)
    def inner(name,prefix,plane):
        j.add(name,98,[prefix+'bcap',prefix+'be0',prefix+'bcap',prefix+'be1',plane],
              X('8250120000'),counted=True)
    inner('shoulder_inner','pilot_','head_top')
    inner('entry_inner','head_','supportplane')
    j.add('shoulder',95,['head_top','head_tloop','shoulder_inner'],b'\1\0',counted=True)
    j.add('roof',95,['pilot_top','pilot_tloop'],b'\1\0',counted=True)
    j.add('btrim',95,['supportplane','loop4','entry_inner'],b'\1\0',counted=True)
    cut = ['head_face1','head_face0','shoulder','roof','pilot_face1','pilot_face0']
    for name, faces, reverse in [('cut',cut+['head_bface'],['head_bface']),
                                 ('result',cut+['btrim','face5','face0','face1','face2','face3'],
                                  cut+['btrim'])]:
        mask = 1+sum(1<<(4+i) for i,f in enumerate(faces) if f in reverse)
        j.add(name+'_shell',97,faces,pack('<HH',mask,65535),counted=True)
        j.add(name+'_region',96,[name+'_shell'],counted=True)
        j.add(name+'_domain',101,[name+'_region'],pack('<IH',1,3),counted=True)
    body(j,'cut_pad','cut_domain')
    body(j,'solid','result_domain',bbox=bounds(block.width/2,block.depth/2,block.height,.1))
    return j


def history(scope,cell):
    scope(100,80,'section',range(101,107))
    for k,name in enumerate(('edge0','vtx0','edge1','edge2','edge3','vtx4')):
        cell(101+k,100,name,k+1)
    scope(107,64,'cut_pad',range(108,115),[54,100])
    cell(108,107,'head_bface',parents=[49])
    for n,(name,parent) in enumerate([('head_face1',105),('head_face0',105),('shoulder',104),
                                       ('roof',101),('pilot_face1',103),('pilot_face0',103)],109):
        cell(n,107,name,0,[parent],used=True)
    scope(115,65,'solid',[116,*range(109,115),48,50,51,52,53],[107,54])
    cell(116,115,'btrim',parents=[49],modified=True)


def create(block,bore,identity):
    from . import k13
    need(type(block) is Block and type(bore) is Counterbore,'expected Block and Counterbore')
    need(bore.depth+.1 <= block.height and
         abs(bore.x)+bore.head_diameter/2+.1 <= block.width/2 and
         abs(bore.y)+bore.head_diameter/2+.1 <= block.depth/2,'insufficient stock')
    j = journal(block,bore)
    entries = k13.project(identity,'K15.CATPart',(block,bore),check=k13.parse,make=k13.make_spec,
                          product_id=identity.line_id+106)
    raw = k13.pack_result(identity,entries,j,graph_builder=lambda c,s,a:k13.history(c,s,a,j),
                          mode_builder=k13.modes)
    return k13.with_display(raw,variant='curved')
