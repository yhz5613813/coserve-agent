"""Read the bounded R21 circle/arc dimension graph and verify single-circle experiments."""
from math import isclose,isfinite
import re,struct
from .graph import word
from .sections import compact_at,end_of,direct
from .centering import attrs
from .scope import need
from .lineage import serial_fields
from .assembly import indexed
from .spec_stream import ref

TYPE44=bytes.fromhex('e52e000000110309dc64110000011e35dc47a10000000107000000050009'
                     '2c000000000c0000000000000000000004a947dc3585')
DIM='CstAttr_Dimension'
AXIS=DIM+'Axis'


def numbers(p,pos,n):
    out=[]
    for _ in range(n):
        code=p[pos]
        pos+=1
        if code==230:
            out.append(struct.unpack_from('<d',p,pos)[0])
            pos+=8
        else:
            need(code in (231,232,233),'unknown scalar')
            out.append(232-code)
    need(all(map(isfinite,out)),'nonfinite scalar')
    return out,pos


def parse_radius(p,rows,w,key):
    r=rows[key]
    raw=r.data
    pos=0
    f={}
    while pos<len(raw):
        name,pos=word(raw,pos,w)
        need(name not in f,'duplicate dimension field')
        if name=='ftype':
            need(raw[pos:pos+52]==TYPE44,'not type 44')
            pos+=52
            f[name]=44
        elif name in ('_FtrList','elts','blocs','values'):
            n,pos=compact_at(raw,pos)
            need(n==(3 if name=='_FtrList' else 1) and raw[pos]==129,'dimension arity')
            pos+=1
            f[name]=[]
            for _ in range(n):
                index,pos=compact_at(raw,pos)
                uid,pos=compact_at(raw,pos)
                if name=='values':f['uid']=uid
                else:need(uid==0,'list separator')
                f[name].append(index)
        else:
            need(name in (DIM,AXIS,'father'),'unsupported field')
            f[name],pos=compact_at(raw,pos)
    need(f.get('ftype')==44 and f['elts']==f['blocs']==[f['father']],'circle target')
    circle=rows[f['father']]
    length=rows[f['values'][0]]
    dim,axis=rows[f[DIM]],rows[f[AXIS]]
    need(circle.kind=='2DCircle' and length.kind=='LENGTH' and length.role=='Radius','radius role')
    need((dim.kind,axis.kind)==(DIM,AXIS) and f['_FtrList']==[dim.serial,axis.serial,length.serial],
         'auxiliary records')
    data=attrs(p,circle)
    marker=list(re.finditer(rb'\xe8\xe4\x07[\x36\x37]\x88\x81',data))
    need(len(marker)==1,'circle marker')
    vals,_=numbers(data,marker[0].end(),7)
    _,radius_pos=numbers(data,marker[0].end(),3)
    _,radius_end=numbers(data,radius_pos,1)
    attr_base=end_of(p,circle.offset+7,circle.end,6)+6
    a=end_of(p,length.offset+7,length.end,6)
    b=end_of(p,a,length.end,7)
    kind,start=word(p,b+3,w)
    need(kind=='LENGTH','unit')
    value,stop=numbers(p,start,1)
    need(stop+2==length.end,'length suffix')
    return dict(circle=circle.serial,dimension=dim.serial,axis=axis.serial,uid=f['uid'],length=length.serial,
        numeric_code=p[dim.end-3],constraint=key,radius=vals[3],stored=value[0],
        matches=isclose(vals[3],value[0],abs_tol=1e-7,rel_tol=1e-9),center=vals[:2],
        link=[r.link,r.link_end],profile=[circle.offset,circle.end],value_span=[start,stop],
        circle_value_span=[attr_base+radius_pos,attr_base+radius_end])


def verify_radius(data,s,n,*,sk=53,free_center=False,position=None):
    from .pocket import read_profile
    rows={r.serial:r for r in s.rows}
    w=s.words
    for r in s.rows[1:]:
        header=end_of(data,r.offset+7,r.end,6)
        need(compact_at(data,header-1)[0]==s.kinds.index(r.kind)+1,'object type mismatch')
    from .foundation import compact
    solver,support,origin,circle=sk+1,sk+2,sk+3,sk+6
    length,key,dim,axis=sk+23,sk+24,sk+25,sk+26
    info=parse_radius(data,rows,w,key)
    need((info['circle'],info['length'],info['dimension'],info['axis'])==
         (circle,length,dim,axis),'radius links')
    center=info['center'] if free_center else (0.,0.)
    need(read_profile(data,rows[circle])==(info['stored'],*center) and info['matches'],'circle value')
    expected={} if free_center else {'Center':origin}
    members,children,keys=[solver,support,circle,key],[circle],[key]
    if position:
        point=position['point']
        expected={'Center':point}
        members.append(point)
        children.extend([sk+5,point,sk+4])
        for item in position['axes']:
            members.append(item['constraint'])
            keys.append(item['constraint'])
    need(direct(rows[circle].data,w)==expected and rows[origin].kind=='2DAxis_Origin' and
         direct(rows[origin].data,w)=={'PlanarSupport':support},'origin')
    need(serial_fields(rows[sk],w)==dict(_FtrList=members,SolveManager=solver,
         bloc_children=children,AbsoluteAxis=support,Geometries=(solver,'OutputGeoms')),'circle members')
    cs,rest=indexed(rows[solver].data,w,'Constraints')
    outs,last=indexed(rest,w,'OutputGeoms')
    need(cs==[(i,n[i].ident) for i in keys] and n[solver].refs.get('Constraints')==n[keys[-1]].ident and
         outs==[(i,n[i].ident) for i in range(origin,origin+3)] and
         last==ref(w,'AbsoluteAxis')+compact(support),'solver')
    need(n[key].refs['values']==n[length].ident==info['uid'] and
         n[key].refs[DIM]==n[dim].ident,'radius IDs')
    for i,code,parents in [(circle,84,[sk,sk]),(length,20,[key]),(key,84,[sk,2]),
                           (dim,28,[0xffffffff,key]),(axis,28,[0xffffffff,key])]:
        row=rows[i]
        pos=row.link+6
        need(data[pos:pos+2]==bytes((code,1)),'relationship format')
        pos+=2
        for expected in [s.kinds.index(row.kind)+1,*parents]:
            value,pos=compact_at(data,pos)
            need(value==expected,'relationship owner')
        need(end_of(data,pos,row.link_end,10)==row.link_end,'relationship extent')
        if i in (length,dim,axis):need(not row.data,'unexpected parameter links')
    for i,typ,value in ((dim,DIM,130),(axis,AXIS,129)):
        row=rows[i]
        need(data[row.end-4:row.end-2]==ref(w,typ)+bytes([value]),'parameter mode')
    return info


def observations(spec, base=0):
    """Read both tagged scalars independently, even on a disagreement. No write permission."""
    from .graph import decode
    from .spec_stream import parse
    s = parse(spec)
    rows = {r.serial:r for r in s.rows}
    need(s.start==0 and s.end==len(spec) and len(rows)==len(s.rows),'ambiguous specification')
    result = []
    used = set()
    for row in s.rows:
        if row.kind!='ConstraintDYS' or TYPE44 not in row.data:
            continue
        data = parse_radius(spec,rows,s.words,row.serial)
        length = rows[data['length']]
        dim = rows[data['dimension']]
        owner = decode(spec,row.offset,row.end,s.words)
        target = decode(spec,length.offset,length.end,s.words)
        mode = decode(spec,dim.offset,dim.end,s.words)
        need(owner and target and mode and owner.refs.get('values')==target.ident==data['uid']
             and owner.refs.get(DIM)==mode.ident,'radius IDs')
        references = {data[k] for k in ('circle','length','dimension','axis')}
        need(not used.intersection(references),'reused radius binding')
        used.update(references)
        for key in ('link','profile','value_span','circle_value_span'):
            data[key] = [base+offset for offset in data[key]]
        result.append(data)
    return result
