"""Experimental, narrow R21 streams for the synthetic first block."""
from struct import pack
from .archive import LE, SHORT
from .properties import blob,short
from .scope import allocations, rect_links, need
from .spec_stream import parse
from .graph import decode


def compact(n):
    if n<128:
        return bytes([128+n])
    if n<256:
        return bytes([8,n])
    return b'\x18'+SHORT(n)


def cgm_stream(journal,epoch,uid):
    """Single visible solid and three standard planes. Header flags are fitted."""
    visible=[journal.ids[n] for n in ('xybody','yzbody','zxbody','solid')]
    version=blob(b'2011Spring@3ds.com')
    records=journal.encode()
    last=journal.items[-1].tag
    # Fields observed on R21 files with 16-bit maximum allocation.
    need(256<=last<65536,'allocation band')
    footer=b'\x80'+compact(last)+LE(epoch)
    footer+=pack('<6d',.001,1e6,.001,1e7,.0087266463,.0001)
    # Administrative fields and two counted lists, semantics unconfirmed.
    footer+=b'\x95\x95'+uid+compact(4074)+SHORT(0)+(b'\1'+LE(1)+b'\x80')*2
    head=version*2+b'\xb5\x77'+compact(len(journal.items))+compact(len(visible))
    head+=b''.join(map(compact,visible))+bytes.fromhex('1700a8067a')
    head+=LE(len(footer)-12)+LE(len(records))
    return b'\1'+blob(head+records+footer)


def roster(visible):
    return LE(len(visible))+b''.join(map(LE,visible))+bytes(16)


def scope_stream(cgm,spec,identity):
    features={e.serial:e.kind for e in parse(spec).rows}
    frames=list(allocations(cgm))
    stamps=[(identity.epoch+int(i>=3),10000+1000*i) for i in range(10)]
    circular=features.get(21)=='2DCircle'
    scopes,nodes=rect_links(frames,features,stamps,final=True,circular=circular)
    cells=33 if circular else 37
    # Two remaining groups and the terminal counter use the narrow R21 layout.
    group=SHORT(1)+SHORT(4)+LE(14)+LE(1)+SHORT(1)+b'0'
    suffix=LE(0)+LE(1)+SHORT(5)+LE(1)+blob(group)+SHORT(1)+LE(1)+LE(0)
    return SHORT(13)+b'\1'+LE(cells+17)+LE(10)+scopes+LE(cells)+nodes+suffix


def modes(spec):
    """Single-body, one visible solid. Adapt parallel ID lists from R21 trials."""
    s=parse(spec)
    def ident(n):
        entry=s.rows[n-1]
        node=decode(spec,entry.offset,entry.end,s.words)
        need(node is not None and entry.serial==n,'mode lookup')
        return node.ident
    def vect(values):
        return LE(len(values))+pack('<%di'%len(values),*values)
    pad=next(row.serial for row in s.rows if row.kind=='Pad')
    solid=next(row.serial for row in s.rows if row.kind=='Solid')
    serials=[9,11,13,-1,-1,15,-1,solid,-1,pad,-1]
    objects=[ident(n) if n>0 else -1 for n in [2,3]+serials]
    rows=[[2,2,0,pad],[2,3],[-1,solid],[-1,-1],[-1,-1],
          objects,serials,[-1]*5+[3,3,-1,-1,3,3]]
    lines=list(range(21,pad))
    sketch=[[15],[ident(17)],[17],[len(lines)],list(range(1,len(lines)+1)),list(map(ident,lines)),lines]
    return b''.join(map(vect,rows))+LE(len(sketch))+b''.join(map(vect,sketch))


def see_flags():
    base=bytes.fromhex('ac3600272d0b1d3a2c011a5476636763')
    prefix=b'\x01\x01\0'+LE(1)+short(b'CATProjectFlags')+LE(1)+short(b'ProjectFlags')
    return prefix+LE(12)+LE(2)+b''.join(LE(13)+blob(base+bytes([i])) for i in (1,6))


def layers(*,alternate=False):
    root=b'CATStdLayersAndFilters'
    layer=b'CATLayer'
    filt=b'CATLayersFilter'
    def path(name):
        return blob(root+(b'.'+name if name else b''))
    def item(name,code,value,n=1):
        return b'\1'+blob(name)+LE(1)+bytes([0,code])+LE(n)+value
    def text(name,s):
        return item(name,18,blob(s))
    def row(typ,attrs,decl=False):
        return path(typ)+(LE(1) if decl else b'')+LE(len(attrs))+b''.join(attrs)
    def collection(label,typ,rows):
        return path(label)+item(typ,78,b''.join(rows),len(rows))
    data=b'_STD'+LE(1)*2+blob(root)+blob(b'CATLayersAndFilters')+b'_ENM'+LE(0)
    data+=b'_TYP'+LE(2)
    name=text(b'Name',b'NoNameDefined')
    layer_decl=row(layer,[item(b'Number',131,LE(0)+LE(3)+b'\0'+LE(999)),name,text(b'Comment',b'NoComment')],True)
    filter_decl=row(filt,[name,text(b'Value',b'Layer = 0')],True)
    data+=filter_decl+layer_decl if alternate else layer_decl+filter_decl
    data+=b'_VAL'+LE(6)+path(b'Current.Filter')+b'\0'+LE(1)+bytes([0,18])+LE(1)+blob(b'All')
    names=collection(b'Layers',layer,[row(layer,[item(b'Number',3,LE(i)),text(b'Name',v)])
                                      for i,v in enumerate((b'General',b'Basic geometry'))])
    value=path(b'Current.Layer')+b'\0'+LE(1)+bytes([0,3])+LE(1)+LE(0xffffffff)
    root_field,current=(path(k)+b'\0'+LE(1)+bytes(6) for k in (b'',b'Current'))
    filters=collection(b'LayersFilters',filt,[row(filt,[text(b'Name',n),text(b'Value',v)])
                                            for n,v in [(b'All',b'*'),(b'Current',b'$')]])
    order=(root_field,value,names,filters,current) if alternate else (names,value,root_field,current,filters)
    return data+b''.join(order)+b'_END'
