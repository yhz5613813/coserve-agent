"""Read the R21 line-line-point subset. Coordinates are in the local sketch frame."""
import math
import re
import struct
from .axis_constraints import line_operands
from .sections import compact_at, end_of, direct
from .graph import word
from .spec_stream import ref
from .scope import need

TYPE46=bytes.fromhex('e52e000000110309dc64110000011e35dc47a10000000107000000050009'
                     '2e000000000c0000000000000000000004a947dc3585')


def relationship(row,w):
    d=row.data
    need(row.kind=='ConstraintDYS','constraint expected')
    key,pos=word(d,0,w)
    need(key=='ftype' and d[pos:pos+52]==TYPE46,'centering descriptor')
    pos+=52
    result={}
    while pos<len(d):
        key,pos=word(d,pos,w)
        need(key not in result,'duplicate centering field')
        if key=='father':
            result[key],pos=compact_at(d,pos)
            continue
        need(key in ('elts','blocs') and d[pos:pos+2]==b'\x84\x81','three members required')
        pos+=2
        triple=[]
        for _ in range(3):
            serial,pos=compact_at(d,pos)
            need(pos<len(d) and d[pos]==129,'centering separator')
            pos+=1
            triple.append(serial)
        result[key]=tuple(triple)
    need(set(result)=={'father','elts','blocs'} and result['elts']==result['blocs'],'centering links')
    need(len(set(result['elts']))==3,'repeated entity')
    return result['father'],result['elts']


def attrs(p,r):
    start=end_of(p,r.offset+7,r.end,6)
    return p[start+6:end_of(p,start,r.end,7)]


def local_point(p,r):
    if r.kind=='2DAxis_Origin':
        return (0.,0.)
    need(r.kind=='2DPoint','unsupported center')
    data=attrs(p,r)
    hits=list(re.finditer(rb'\xe8\xe4\x07[\x36\x37]\x83\x81',data))
    need(len(hits)==1,'point marker')
    pos=hits[0].end()
    point=[]
    for _ in range(2):
        tag=data[pos]
        pos+=1
        if tag==230:
            point.append(struct.unpack_from('<d',data,pos)[0])
            pos+=8
        else:
            need(tag in (231,232,233),'point operand')
            point.append(232-tag)
    need(data[pos]==254 and all(map(math.isfinite,point)),'point data')
    return tuple(point)


def distances(p,rows,triple):
    a,b,c=triple
    x,y=local_point(p,rows[c])
    u,v,dx,dy,_,_=line_operands(p,rows[a],6)
    s,t,ex,ey,_,_=line_operands(p,rows[b],6)
    n,m=math.hypot(dx,dy),math.hypot(ex,ey)
    need(n>0 and m>0,'zero direction')
    cross=abs(dx*ey-dy*ex)/(n*m)
    # Both signed distances use the same normal, even for antiparallel directions.
    left=((u-x)*dy-(v-y)*dx)/n
    right=((s-x)*dy-(t-y)*dx)/n
    residual=abs(left+right)/2
    valid=cross<1e-9 and left*right<0 and residual<1e-7
    return dict(point=[x,y],signed_mm=[left,right],cross=cross,residual_mm=residual,centered=valid)


def verify_centering(p,rows,w,sk,ids):
    """Only accept the two specific opposite pairs of the bounded K5.6 sketch."""
    origin=sk+3
    r=rows[origin]
    need(r.kind=='2DAxis_Origin' and direct(r.data,w)=={'PlanarSupport':sk+2},'local origin')
    need(len(ids)==2,'two centering constraints required')
    details=[]
    for j,key in enumerate(ids):
        row=rows[key]
        owner,triple=relationship(row,w)
        need(owner==sk and triple==(sk+6+j,sk+8+j,origin),'centering targets')
        need(p[row.link+6:row.link+8]==b'\x54\x01','constraint header')
        pos=row.link+8
        for expected in [27,sk,2]:
            actual,pos=compact_at(p,pos)
            need(actual==expected,'centering parent')
        need(end_of(p,pos,row.link_end,10)==row.link_end,'centering extent')
        data=attrs(p,row)
        for label,count in [('elts',134),('blocs',132)]:
            pattern=ref(w,label)+bytes([count])+bytes.fromhex('e8e01737fefe')
            need(data.count(pattern)==1,'centering arity')
        info=distances(p,rows,triple)
        need(info['centered'],'asymmetric geometry')
        details.append(dict(serial=key,sketch=owner,targets=triple,record=[row.offset,row.end],
                            link=[row.link,row.link_end],**info))
    for label,count,tag in [('_FtrList',147,'e8e01a37'),('bloc_children',136,'e8e01737')]:
        need(attrs(p,rows[sk]).count(ref(w,label)+bytes([count])+bytes.fromhex(tag+'fefe'))==1,
             'sketch arity')
    return details
