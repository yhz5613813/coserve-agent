"""Research-only R21 template writer. The stored shape is intentionally unchanged."""
from dataclasses import asdict
from hashlib import sha256
import struct
from .construct import Context, Block, specification, frame
from .foundation import Root, prefix, compact
from .links import references
from .graph import decode, uint
from .block_check import line_points
from .spec_stream import parse, wrap, descriptor, attributes


def require(ok, message):
    if not ok:
        raise ValueError(message)


def node(b,s,i):
    e = s.rows[i-1]
    result = decode(b,e.offset,e.end,s.words)
    require(result is not None, 'expected a decoded node')
    return result


def dimensions(b,s):
    """Check local line equations against stored endpoints in the first rectangle."""
    require(len(s.rows)>=52 and [e.serial for e in s.rows[:52]]==list(range(1,53)),
            'unexpected prefix')
    lines = [line_points(b[e.offset:e.end]) for e in s.rows[20:24]]
    points = [node(b,s,i).xy for i in range(37,45)]
    require(points==[p for line in lines for p in line], 'point/line disagreement')
    height = node(b,s,29)
    require(height.kind=='LENGTH' and height.role=='Length' and height.value is not None,
            'expected a first limit length record')
    block = Block(-2*points[0][0],-2*points[0][1],height.value)
    require([tuple(line) for line in lines]==block.edges(), 'not a centered XY rectangle')
    return block


def anchors(b,s):
    def header(i):
        p = s.rows[i-1].offset
        return b[p+13:p+57]
    def tick(i):
        return int.from_bytes(header(i)[10:15],'little')
    def tail(i):
        p = s.rows[i-1].end
        return int.from_bytes(b[p-5:p],'little')
    ns = [(i,node(b,s,i)) for i,e in enumerate(s.rows,1)
          if e.kind in ('PRTSketch','Pad','Hole','Pocket','Profile')]
    features = [(sn,n.ident) for (sn,n) in ns if n.kind in ('Pad','Hole','Pocket')]
    ids = {n.refs['ProfileList'] for _,n in ns if n.kind=='Profile'}
    sketches = [(sn,n.ident) for (sn,n) in ns if n.kind=='PRTSketch' and n.ident in ids]
    require(features and sketches and sketches[0][0]==15 and features[0][0]==25,
            'unexpected body membership')
    members = sketches[:1]+features+sketches[:0:-1]
    xy = header(9)
    root = Root(uint(header(1),29),int.from_bytes(header(1)[17:19],'big'),uint(header(2),21),
                tick(2),tick(4),tail(3),uint(xy,21),uint(xy,26),uint(xy,16),
                tick(9),tail(9),uint(header(3),17)-1,len(features))
    ctx = Context(21,tick(21),uint(header(21),17),uint(header(21),22),
                  {name:52+i for i,name in enumerate(s.words)})
    args = node(b,s,15).alias,node(b,s,25).alias,tick(15),uint(header(15),27)
    return root,ctx,members,args


def container_bytes(data,stream,replacement):
    """Use upstream's lossless span plan, replacing exactly one measured catalog region."""
    from catpart.rewrite import plan_rewrite
    plan = plan_rewrite(data)
    require(not plan.gaps,'undocumented outer gaps')
    out = bytearray()
    replaced = 0
    for span in plan.spans:
        require(span.start==len(out),'bad span order')
        raw = data[span.start:span.end]
        if span.payload is not None:
            require(span.payload==raw,'upstream roundtrip mismatch')
            raw = span.payload
        if (span.start,span.end)==(stream.start,stream.end):
            require(span.kind=='catalog_region' and len(raw)==len(replacement),
                    'only equal-sized catalog regions supported')
            raw = replacement
            replaced += 1
        out.extend(raw)
    require(replaced==1 and len(out)==len(data),'missing specification region')
    return bytes(out)


def variant(data,target):
    """Rebuild matched first-pad frames. Carry every differing source layout verbatim."""
    s = parse(data)
    original = dimensions(data,s)
    root,ctx,members,args = anchors(data,s)
    original_frames = prefix(ctx,root)
    original_frames.update(specification(original,ctx,*args))
    proposed = prefix(ctx,root)
    proposed.update(specification(target,ctx,*args))
    objects = [data[e.offset:e.end] for e in s.rows]
    links = [data[e.link:e.link_end] for e in s.rows]
    changed, carried = [], []
    allowed = set()
    for i,(name,baseline) in enumerate(original_frames.items()):
        row = s.rows[i]
        candidate = proposed[name]
        if objects[i]!=baseline:
            carried.append(name)
            if name=='length':
                # Stale originals have a different ID/group. Preserve that binding verbatim.
                off = node(data,s,i+1).payload-row.offset
                require(off>0 and baseline[off-1:off+8]==objects[i][off-1:off+8] and
                        objects[i][off-1]==230,'incompatible stale length')
                candidate = objects[i][:off]+candidate[off:off+8]+objects[i][off+8:]
            else:
                require(candidate==baseline,'cannot change a mismatched object')
                continue
        require(len(candidate)==len(objects[i]),'size change')
        if candidate!=objects[i]:
            require(name=='length' or name.startswith(('line_','point_')),'unexpected object delta')
            changed.append(name)
            # Locate the old coordinate payloads independently of the generated bytes.
            coords = {original.width/2,-original.width/2,original.depth/2,-original.depth/2}
            if name=='length':
                pos = node(data,s,i+1).payload
                allowed.update(range(pos,pos+8))
            else:
                for value in coords:
                    token = b'\xe6'+struct.pack('<d',value)
                    j = objects[i].find(token)
                    while j!=-1:
                        allowed.update(range(row.offset+j+1,row.offset+j+9))
                        j = objects[i].find(token,j+9)
        objects[i] = candidate
    link_count = 0
    for i,link in enumerate(references(ctx,root,members)):
        if link==links[i]:
            links[i]=link
            link_count+=1
    types = [descriptor(k) for k in s.kinds]
    require(types==s.types,'unrecognized R21 type descriptors')
    table = frame(12,compact(len(types))+b''.join(types))+compact(max(e.serial for e in s.rows))
    views = [attributes(e.kind,s.words) for e in s.rows]
    equal = [a==b for a,b in zip(views,s.attrs,strict=True)]
    visual = frame(11,b''.join(a if ok else b for a,b,ok in zip(views,s.attrs,equal)))+b'\xfe'
    def pack(parts):
        payload = frame(4,b''.join(parts)+b'\xde') + frame(8,b''.join(links))
        return wrap(table,payload,visual,s.words)
    baseline = pack([data[e.offset:e.end] for e in s.rows])
    require(container_bytes(data,s,baseline)==data,'null edit not byte-exact')
    out = container_bytes(data,s,pack(objects))
    diffs = [i for i,(x,y) in enumerate(zip(data,out,strict=True)) if x!=y]
    require(set(diffs)<=allowed and bool(diffs)==(target!=original),'unexpected byte changes')
    check = parse(out)
    require(dimensions(out,check)==target,'dimension roundtrip')
    return out,dict(source_sha256=sha256(data).hexdigest(),sha256=sha256(out).hexdigest(),
                    source_mm=asdict(original),requested_mm=asdict(target),changed_records=changed,
                    changed_offsets=diffs,first_52_carried_or_partial=carried,first_52_matching_links=link_count,
                    types=len(types),matching_display_rows=sum(equal),objects=len(objects),
                    stream_range=[s.start,s.end],template_required=True,geometry_regenerated=False,
                    catia_tested=False)
