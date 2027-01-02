"""Bounded R21 single-line dimensions. Read IDs from both relationship and object."""
from math import hypot, isclose
from .axis_constraints import line_operands
from .graph import word
from .spec_stream import ref
from struct import unpack_from
from .sections import compact_at, end_of
from .scope import need

TYPE37 = bytes.fromhex('e52e000000110309dc64110000011e35dc47a10000000107000000050009'
                       '25000000000c0000000000000000000004a947dc3585')


def bindings(row, words):
    need(row.kind=='ConstraintDYS','expected dimension')
    d=row.data
    pos=0
    values={}
    while pos<len(d):
        key,pos=word(d,pos,words)
        need(key not in values,'duplicate field')
        if key=='ftype':
            need(d[pos:pos+52]==TYPE37,'expected type 37')
            pos+=52
            values[key]=37
        elif key=='father':
            values[key],pos=compact_at(d,pos)
        else:
            need(key in ('elts','blocs','values','_FtrList') and
                 d[pos:pos+2]==b'\x82\x81','expected one item')
            serial,pos=compact_at(d,pos+2)
            tag,pos=compact_at(d,pos)
            if key=='values':
                values['uid']=tag
            else:
                need(tag==0,'list separator')
            values[key]=serial
    need(set(values)=={'father','ftype','elts','blocs','values','_FtrList','uid'},'dimension fields')
    need(values['father']==values['elts']==values['blocs'],'line ownership')
    need(values['values']==values['_FtrList'],'measure membership')
    return values['elts'],values['values'],values['uid']


def inspect_dimension(p,rows,w,serial):
    row=rows[serial]
    line,param,uid=bindings(row,w)
    r=rows[param]
    need(r.kind=='LENGTH' and r.role=='Length','length parameter')
    # Resolve compact and long IDs without relying on fixed timestamp width.
    header=end_of(p,r.offset+7,r.end,6)
    tail=end_of(p,header,r.end,7)
    pos=r.offset+15
    for _ in range(2):
        _,pos=word(p,pos,w)
    pos+=5
    need(p[pos] in (128,254),'stamp')
    pos+=6 if p[pos]==128 else 18
    start=pos
    ident,pos=compact_at(p,pos)
    token=ref(w,'values')+p[start:pos]+bytes.fromhex('e8f41737fe')
    h=end_of(p,row.offset+7,row.end,6)
    attrs=p[h+6:end_of(p,h,row.end,7)]
    need(ident==uid and pos<header and attrs.count(token)==1,'measure ID')
    need(p[tail:tail+3]==bytes.fromhex('849682'),'measure tags')
    kind,pos=word(p,tail+3,w)
    need(kind=='LENGTH','measure unit')
    if p[pos]==230:
        site=pos+1
        stop=site+8
        value=unpack_from('<d',p,site)[0]
    else:
        need(p[pos] in (231,232,233),'scalar')
        site,stop=pos,pos+1
        value=232-p[pos]
    need(stop+2==r.end and p[stop]==129,'measure end')
    _,_,dx,dy,a,b=line_operands(p,rows[line],6)
    span=hypot(dx,dy)*abs(b-a)
    return dict(constraint=serial,line=line,parameter=param,uid=uid,mm=value,
                span_mm=span,match=isclose(value,span,rel_tol=1.e-8,abs_tol=1.e-7),
                value_bytes=[site,stop],link=[row.link,row.link_end],
                record=[row.offset,row.end],line_bytes=[rows[line].offset,rows[line].end])


def verify_dimensions(p,rows,w,sk,*,centered=False):
    ids=[]
    for j in range(2):
        serial=sk+31+2*int(centered)+2*j
        item=inspect_dimension(p,rows,w,serial)
        need(item['line']==sk+6+j and item['parameter']==serial-1,'dimension targets')
        need(item['match'] and item['mm']==item['span_mm'] and item['mm']>0,'dimension disagreement')
        for k,parents in ((serial-1,[serial]),(serial,[sk,2])):
            r=rows[k]
            pos=r.link+6
            need(p[pos:pos+2]==bytes((20 if len(parents)==1 else 84,1)),'header')
            kind,pos=compact_at(p,pos+2)
            need(kind==(21 if k<serial else 27),'measure type')
            for expected in parents:
                owner,pos=compact_at(p,pos)
                need(owner==expected,'measure owner')
            need(end_of(p,pos,r.link_end,10)==r.link_end,'measure link extent')
        need(not rows[serial-1].data,'unexpected parameter relation')
        ids.append(serial)
    return ids
