"""H-052. Inspect local sketch distances, separately from any solution in CATIA."""
from math import hypot, isclose
from .axis_constraints import line_operands
from .centering import local_point
from .graph import decode, word
from .pocket import read_profile
from .scope import need
from .sections import compact_at, direct, end_of
from .sketch_dimension import TYPE37
from .spec_stream import parse


def relationship(data, w):
    """Bounded two-entity Offset or Coincidence. Keep the two descriptor tails distinct."""
    i = 0
    fields = {}
    while i<len(data):
        name,i = word(data,i,w)
        need(name not in fields,'duplicate relationship field')
        if name=='ftype':
            d = data[i:i+52]
            need(len(d)==52 and d[:30]==TYPE37[:30] and d[34:51]==TYPE37[34:51]
                 and d[-1] in (133,135),'unknown descriptor')
            fields[name] = int.from_bytes(d[30:34],'little')
            fields['tail'] = d[51]
            i += 52
        elif name=='father':
            fields[name],i = compact_at(data,i)
        else:
            need(name in ('_FtrList','blocs','elts','values'),'unsupported relationship')
            count,i = compact_at(data,i)
            need(count==(2 if name in ('blocs','elts') else 1) and data[i]==129,'arity')
            i += 1
            group = []
            for _ in range(count):
                serial,i = compact_at(data,i)
                oid,i = compact_at(data,i)
                if name=='values':
                    fields['oid'] = oid
                else:
                    need(oid==0,'list separator')
                group.append(serial)
            fields[name] = group
    need(fields.get('ftype') in (33,34) and fields['elts']==fields['blocs'],'offset references')
    expected = {'ftype','tail','elts','blocs','father'}
    if fields['ftype']==33:
        expected.update(('_FtrList','values','oid'))
        need(fields.get('values')==fields.get('_FtrList'),'missing value member')
    need(set(fields)==expected,'incomplete constraint')
    return fields


def distance(p,rows,w,n,key):
    """Return magnitude and sketch coordinates. The distance alone never encodes the side."""
    r = rows[key]
    need(r.kind=='ConstraintDYS','expected position constraint')
    f = relationship(r.data,w)
    a,b = f['elts']
    if f['ftype']==34:
        a,b = b,a
    x,y = local_point(p,rows[b])
    direction = rows[a].kind
    if direction=='2DLine':
        u,v,dx,dy,_,_ = line_operands(p,rows[a],6)
    else:
        need(direction in ('2DAxis_HDirection','2DAxis_VDirection'),'unsupported reference')
        u,v = 0.,0.
        dx,dy = (1.,0.) if direction=='2DAxis_HDirection' else (0.,1.)
    norm = hypot(dx,dy)
    need(norm>0,'zero direction')
    measured = abs((x-u)*dy-(y-v)*dx)/norm
    info = dict(constraint=key,kind=f['ftype'],descriptor_tail=f['tail'],sketch=f['father'],
                reference=a,reference_kind=direction,point=b,xy_mm=[x,y],distance_mm=measured,
                link=[r.link,r.link_end])
    need(rows[f['father']].kind=='PRTSketch','invalid distance owner')
    target = 0.
    if f['ftype']==33:
        val, = f['values']
        row = rows[val]
        need(row.kind=='LENGTH' and row.role=='Offset' and n[key] and n[val]
             and n[key].refs.get('values')==n[val].ident,'offset object ID')
        # The public suffix-87 control uses a zero list separator. Its object record
        # still identifies the length. Require a second ID for the suffix-85 writer.
        need(f['oid']==n[val].ident or (f['tail']==135 and f['oid']==0),'offset list ID')
        target = n[val].value
        need(target is not None and target>0 and p[row.end-11]==230,'expected positive Offset')
        info.update(length=val,uid=n[val].ident,list_id=f['oid'],value_span=[row.end-11,row.end-2])
    info.update(stored_mm=target,matches=isclose(target,measured,abs_tol=1e-8,rel_tol=1e-10))
    return info


def owner(p,s,r,parents):
    i = r.link+6
    need(p[i:i+2]==bytes((84 if len(parents)==2 else 20,1)),'position header')
    i += 2
    for target in (s.kinds.index(r.kind)+1,*parents):
        item,i = compact_at(p,i)
        need(item==target,'position parent')
    need(end_of(p,i,r.link_end,10)==r.link_end,'position link extent')


def verify_position(p,s,n,sk):
    """Strict generated layout. Require two different local axes and a single shared center."""
    rows = {r.serial:r for r in s.rows}
    w = s.words
    point = sk+27
    circle = rows[sk+6]
    need(direct(circle.data,w)=={'Center':point},'circle point link')
    pt = rows[point]
    owner(p,s,pt,(sk,sk))
    need(pt.kind=='2DPoint' and pt.role=='Point' and not pt.data,'expected local center')
    center = local_point(p,pt)
    need(read_profile(p,circle)[1:]==center,'circle and point disagree')
    axes = []
    pos = point
    for i,axis in enumerate((sk+5,sk+4)):
        need(rows[axis].kind==('2DAxis_VDirection','2DAxis_HDirection')[i] and
             direct(rows[axis].data,w)=={'PlanarSupport':sk+2},'local position axis')
        pos += 1
        val = rows[pos] if rows[pos].kind=='LENGTH' else None
        if val:
            pos += 1
            owner(p,s,val,(pos,))
            need(not val.data,'unexpected offset relation')
        owner(p,s,rows[pos],(sk,2))
        d = distance(p,rows,w,n,pos)
        need(d['descriptor_tail']==133 and (d['sketch'],d['point'],d['reference'])==(sk,point,axis),
             'wrong position target')
        need((d['kind'],d.get('length'))==((33,val.serial) if val else (34,None)) and
             d['matches'] and d['stored_mm']==abs(center[i]),'position value')
        axes.append(d)
    need(pos==len(rows) or rows[pos+1].kind=='PRTSketch','unexpected position tail')
    return dict(sketch=sk,circle=sk+6,point=point,point_span=[pt.offset,pt.end],
                center_mm=list(center),axes=axes)


def offsets(p,base=0):
    s = parse(p)
    n = {r.serial:decode(p,r.offset,r.end,s.words) for r in s.rows}
    items = []
    for r in s.rows:
        if r.kind=='PRTSketch' and r.serial>55:
            item = verify_position(p,s,n,r.serial)
            for record in [item,*item['axes']]:
                for field in ('point_span','link','value_span'):
                    if field in record:
                        record[field] = [base+i for i in record[field]]
            items.append(item)
    return items
