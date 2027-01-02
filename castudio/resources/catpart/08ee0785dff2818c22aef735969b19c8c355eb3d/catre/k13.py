"""Experimental, offline K13. A single +Z flat blind bore in a centered block."""
from struct import pack

from . import k1
from .archive import SHORT, LE
from .bore56 import Blind
from .cgm_pad import Journal, axes, support, body, incidence, doubles, LIMIT
from .construct import Block
from .display import with_display
from .document import project
from .hole_spec import make_spec, modes
from .pocket import Plate
from .properties import blob
from .q2 import pack_result
from .scope import allocations, rect_links, need
from .spec_stream import parse


def section(j, bore, *, through=False):
    """Second support in the ZX plane, open wire foot → corner → entry."""
    x,y,r,d = bore.x,bore.y,bore.diameter/2,bore.depth
    plane = Journal()
    support(plane,'support',0xf3)
    axes(plane)
    origin = doubles(x,y,0.)
    for row in plane.items:
        data = row.data
        if row.name in ('supportplane','origin'):
            data = origin+data[24:]
        if row.name in ('u','v'):
            direction = (0,0,1) if row.name=='u' else (1,0,0)
            data = origin+doubles(*direction,1,-LIMIT,LIMIT)
        j.add('sec_'+row.name,row.kind,['sec_'+n for n in row.refs],data,
              counted=row.counted,flags=row.flags)
    from .counterbore import Counterbore, wire
    if isinstance(bore, Counterbore):
        return wire(j,bore)
    if through:
        from .through63 import wall_wire
        return wall_wire(j,x,y,r,d)
    j.add('bottom',24,['sec_supportplane'],pack('<H3d',1,d,0,r))
    j.add('wall',24,['sec_supportplane'],pack('<H6d',0,d/2,r,-1,0,-d/2,d/2))
    t = .001
    box = pack('<6f',x-t,x+r+t,y-t,y+t,-t,d+t)
    body(j,'section','sec_wire',bbox=box,terminal=b'\xff\xff')
    j.add('sec_wire',92,['edge0','edge1'],b'\x82'+pack('<6H',1,1,1,1,1,3),counted=True)
    for k,refs in enumerate([['start0'],['end0','start1'],['end1']]):
        j.add(f'vtx{k}',93,[f'point{k}'],b'\0')
        j.add(f'point{k}',5,refs,counted=True)
        if k==2:
            break
        curve,lo,hi = [('bottom',0,r),('wall',-d/2,d/2)][k]
        j.add(f'edge{k}',94,[f'vtx{k}',f'vtx{k+1}',f'start{k}',f'end{k}'],b'\1')
        j.add(f'map{k}',36,[curve],b'\x0f'+doubles(lo,hi),counted=True)
        for label,value in [('start',lo),('end',hi)]:
            incidence(j,label+str(k),f'map{k}',curve,value)


def journal(block,bore,*,through=False):
    tool = Plate(block,bore.diameter/2,None if through else bore.depth,bore.x,bore.y)
    need(through==tool.through,'K13 requires positive roof thickness')
    # Reuse the analytic cylinder and trimmed stock. Replace the entire circular
    # sketch subgraph before assigning distances. No circle sketch survives.
    j = Journal()
    skip = False
    prev = 0
    for row in k1.journal(tool).items:
        if row.name=='cut_circle':
            section(j,bore,through=through)
            skip = True
        if row.name=='cut_pad':
            skip = False
        if not skip:
            j.add(row.name,row.kind,row.refs,row.data,counted=row.counted,
                  flags=row.flags,step=row.tag-prev)
        prev = row.tag
    need('section' in j.ids and 'cut_circle' not in j.ids,'unexpected cutter layout')
    return j


def history(cgm,spec,identity,j):
    frames = list(allocations(cgm))
    ids = j.ids
    need(frames[-1].tag==ids['solid'],'allocation mismatch')
    features = {e.serial:e.kind for e in parse(spec).rows}
    paired = 'cut2_pad' in ids
    stamps = [(identity.epoch+int(i>=3),10000+1000*i) for i in range(32 if paired else 21)]
    scopes,cells = rect_links(frames,features,stamps[:10])
    count = 37
    pending = iter(stamps[10:])

    def wrap(kind,key,data):
        return pack('<HII',kind,key,len(data))+data

    def numbers(ns):
        return pack('<%dI'%len(ns),*ns)

    def scope(key,feature,name,links,parents=()):
        nonlocal scopes
        raw = pack('<BIIHIBI',0,*next(pending),4,feature,int(feature==(102 if paired else 65)),len(links))+numbers(links)
        raw += pack('<HHHIH',0,1,4,ids[name],len(parents))+numbers(parents)+bytes(4)
        scopes += wrap(2,key,raw)

    def cell(key,owner,name,label=None,parents=(),*,modified=False,used=False):
        nonlocal cells,count
        detail = b'' if label is None else pack('<IB',1,48+label)
        raw = pack('<IH',owner,len(parents))+numbers(parents)
        raw += pack('<BH',int(modified),len(detail))+detail
        raw += pack('<HBHHHIB',0,int(used),0,1,4,ids[name],0)
        cells += wrap(3,key,raw)
        count += 1

    stepped = 'shoulder' in ids
    def sketch_support(key,ea,p):
        scope(key,ea,p+'supportbody',range(key+1,key+6))
        cell(key+1,key,p+'supportface')
        for n in range(4):
            cell(key+2+n,key,p+'supporte'+str(n),2+n)
        scope(key+6,ea+1,p+'origin_body',[key+7])
        cell(key+7,key+6,p+'origin_vertex')
        for n,axis in enumerate(('u','v')):
            a = key+8+4*n
            scope(a,ea+2+n,p+axis+'body',range(a+1,a+4))
            cell(a+1,a,p+axis+'edge')
            cell(a+2,a,p+axis+'vertexa',2)
            cell(a+3,a,p+axis+'vertexb',3)
    sketch_support(61,55,'cut_')
    sketch_support(84,82 if stepped else 79,'sec_')
    if stepped:
        from .counterbore import history as counter_history
        counter_history(scope,cell)
    elif 'ttrim' in ids:
        from .through63 import cap_history
        cap_history(scope,cell)
    else:
        scope(100,77,'section',range(101,105))
        for k,name in enumerate(('edge0','vtx0','edge1','vtx2')):
            cell(101+k,100,name,1+k)
        scope(105,64,'cut_pad',range(106,110),[54,100])
        cell(106,105,'cut_bface',parents=[49])
        cell(107,105,'cut_face1',0,[103],used=True)
        cell(108,105,'cut_face0',0,[103],used=True)
        cell(109,105,'cut_tface',0,[101],used=True)
        scope(110,65,'cut_result' if paired else 'solid',[111,107,108,109,48,50,51,52,53],[105,54])
        cell(111,110,'btrim',parents=[49],modified=True)
    if paired:
        from .k18 import through_history
        sketch_support(118,92,'cut2_')
        sketch_support(141,116,'second_sec_')
        through_history(scope,cell)
    group = SHORT(1)+SHORT(4)+LE(14)+LE(1)+SHORT(1)+b'0'
    suffix = LE(0)+LE(1)+SHORT(5)+LE(1)+blob(group)+SHORT(1)+LE(1)+LE(0)
    return SHORT(13)+b'\1'+LE(168 if paired else 116 if stepped else 111)+LE(len(stamps))+scopes+LE(count)+cells+suffix


def create(block,bore,identity):
    need(type(block) is Block and type(bore) is Blind,'expected Block and Blind')
    bore.packets()
    j = journal(block,bore)
    entries = project(identity,'K13.CATPart',(block,bore),check=parse,make=make_spec,
                      product_id=identity.line_id+106)
    raw = pack_result(identity,entries,j,graph_builder=lambda c,s,a:history(c,s,a,j),
                      mode_builder=modes)
    return with_display(raw,variant='curved')
