"""Generate and inspect an R21 lab fragment with a PartBody. Not a CATPart file."""
import argparse
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
from .block_check import read_block, step_check
from .construct import Block, Cylinder, Context, vocabulary, frame, byte, specification
from .foundation import PREFIX, Root, prefix
from .links import references
from .graph import tables, word, uint, decode, header_id
from .sections import section, direct, compact_at


def build(block, *, identity=None):
    # Local synthetic scope for one sketch. Deliberately deterministic, no document UUID.
    circle = isinstance(block,Cylinder)
    extra = ('Sketch_Circle','Pad_Cylinder') if circle else ('Sketch_Block','Pad_Block')
    names = tuple(dict.fromkeys(PREFIX + vocabulary(circle) + extra))
    ctx = Context(21, 100, 32, 1, {s:i+52 for i,s in enumerate(names)})
    root = Root(namespace=1, nonce=1, part_group=1, part_stamp=32, property_stamp=53,
                body_tail=180, plane_group=1, plane_origin=1, plane_base=ctx.ident-16,
                plane_stamp=68, plane_tail=80, result=ctx.ident+49, feature_count=1)
    if identity is not None:
        ctx,root = identity(ctx.words)
    objects = prefix(ctx,root)
    objects.update(specification(block,ctx,*names[-2:],ctx.stamp-13,ctx.group))
    rows = references(ctx,root,circle=circle)
    directory = frame(2,bytes((209,len(names))) +
                      b''.join(byte(len(s)+1)+s.encode('ascii') for s in names))
    return (frame(4,b''.join(objects.values())+b'\xde') +
            frame(8,b''.join(rows)) + directory)


def indexed(data, words, expected):
    if not data or (data[0]==0x32 and len(data)<5):
        raise ValueError('missing list key')
    label,i = word(data,0,words)
    count,i = compact_at(data,i)
    if label!=expected or data[i:i+1]!=b'\x81' or count>(len(data)-i-1)//2:
        raise ValueError('bad list header')
    i += 1
    items = []
    for _ in range(count):
        serial,i = compact_at(data,i)
        ident,i = compact_at(data,i)
        if serial in (0,0xffffffff) or ident in (0,0xffffffff):
            raise ValueError('missing serial or object ID')
        items.append((serial,ident))
    return items,data[i:]


def inspect(data):
    """Validate selected links by serial AND, where available, by object ID."""
    from .lineage import serial_fields
    (start,stop,words), = tables(data)
    if start or stop+uint(data,stop+2)!=len(data):
        raise ValueError('trailing data')
    entries,end = section(data,0,stop,words)
    if end!=stop or [e.serial for e in entries]!=list(range(1,53)):
        raise ValueError('unexpected R21 block section')
    rows = {e.serial:e for e in entries}
    nodes = {}
    for e in entries:
        node = decode(data,e.offset,e.end,words)
        if node:
            nodes[e.serial] = node
    if len(set(n.ident for n in nodes.values()))!=len(nodes):
        raise ValueError('duplicate object ID')
    def require(ok,message):
        if not ok:
            raise ValueError(message)
    def target(serial,key,dest,kind):
        require(serial in nodes and dest in nodes and rows[dest].kind==kind
                and nodes[serial].refs.get(key)==nodes[dest].ident,
                f'wrong {key} from {serial}')
    def simple(serial):
        return direct(rows[serial].data,words)
    require(rows[2].kind=='MechanicalPart' and rows[3].kind=='MechanicalTool'
            and nodes[3].alias=='PartBody','missing part or body')
    body,tail = indexed(rows[3].data,words,'_FtrList')
    require(body==[(15,nodes[15].ident),(25,nodes[25].ident)],'wrong body members')
    label,i = word(tail,0,words)
    require(label=='ResultOUT' and tail[i]==253,'missing result indirection')
    sn,i = compact_at(tail,i+1)
    label,i = word(tail,i,words)
    require(sn==25 and label=='ResultOUT' and i==len(tail),'wrong current result')
    target(3,'ResultOUT',26,'Solid')
    target(5,'ResultIN',26,'Solid')
    target(25,'ResultOUT',26,'Solid')
    target(25,'EndLimit',27,'Limit')
    target(25,'StartLimit',30,'Limit')
    target(25,'ThickThin1',49,'LENGTH')
    target(27,'Length',29,'LENGTH')
    target(25,'Profile',33,'Profile')
    target(33,'ProfileList',15,'PRTSketch')
    profile,tail = indexed(rows[33].data,words,'ProfileList')
    require(profile==[(15,nodes[15].ident)] and not tail,'wrong profile')
    target(15,'SolveManager',16,'SolveManager')
    target(16,'AbsoluteAxis',17,'SketchSupport')
    target(17,'GenerElts',9,'GSMPlane')
    for sn,role in ((9,'xy-plane'),(11,'yz-plane'),(13,'zx-plane')):
        require(rows[sn].role==role and simple(sn)=={'TypeObject':sn+1} and
                rows[sn+1].kind=='GSMInternal','wrong plane')
    key,i = word(rows[17].data,0,words)
    count,i = compact_at(rows[17].data,i)
    require(key=='_FtrList' and count==3 and rows[17].data[i]==129,'bad sketch support')
    i+=1
    for axis in (18,19,20):
        target(axis,'PlanarSupport',17,'SketchSupport')
        sn,i = compact_at(rows[17].data,i)
        require(sn==axis and rows[17].data[i]==129 and
                simple(axis)=={'PlanarSupport':17},'broken sketch axis')
        i+=1
    require(direct(rows[17].data[i:],words)=={'GenerElts':9},'wrong support plane')
    for i in range(4):
        sn = 37+2*i
        require(simple(21+i)=={'StartPoint':sn,'EndPoint':sn+1}
                and rows[sn].kind==rows[sn+1].kind=='2DPoint','wrong line endpoints')

    # Reuse the independent v5 dimensional check on just the sketch/Pad objects.
    report = read_block(data[rows[15].offset:rows[52].end]+data[stop:])
    # These four short operands number anonymous fields in this fragment.
    # Verify both the serial link and the zero ID before exempting a marker.
    anonymous = {(25,'ThickThin2'):50, (27,'Type'):28, (30,'Type'):31, (30,'Length'):32}
    for (sn,key),dest in anonymous.items():
        target_row = rows[dest]
        start = target_row.offset+7
        h = data[start+6:start+uint(data,start+2)]
        require(serial_fields(rows[sn],words).get(key)==dest and header_id(h,words)==0
                and key in nodes[sn].short and nodes[sn].refs[key]==1,
                'wrong anonymous target')
    known = {n.ident for n in nodes.values()}
    missing = [(n.kind,k,v) for sn,n in nodes.items() for k,v in n.refs.items()
               if v not in known and (sn,k) not in anonymous]
    require(not missing,'dangling explicit reference')
    report.update(format='R21 object and link fragment',sha256=hashlib.sha256(data).hexdigest(),
                  frames=len(rows),relationship_rows=len(rows),decoded_nodes=len(nodes),
                  framing_bytes=stop,body=nodes[3].alias,sketch_support=rows[9].role,
                  unresolved_in_decoded_subset=missing,
                  opaque_objects=[e.role for e in entries if e.serial not in nodes],
                  complete_document=False)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('width','depth','height'):
        parser.add_argument('--'+name,required=True,type=float,help='mm')
    parser.add_argument('--out',required=True,type=Path,help='new directory')
    parser.add_argument('--step',action='store_true',help='optional neutral reconstruction')
    args = parser.parse_args()
    if args.out.suffix.lower()=='.catpart':
        parser.error('This generator only emits fragments')
    block = Block(args.width,args.depth,args.height)
    data = build(block)
    report = inspect(data)
    if report['dimensions_mm']!=asdict(block):
        raise ValueError('dimension mismatch')
    args.out.mkdir(parents=True,exist_ok=False)
    (args.out/'assembly.bin').write_bytes(data)
    if args.step:
        report['step_check'] = step_check(report,args.out/'Block.step')
    summary = json.dumps(report,indent=2)+'\n'
    (args.out/'design.json').write_text(summary,encoding='utf-8')
    print(summary,end='')


if __name__=='__main__':
    main()
