"""Experimental single-region V5_CFV2 archive generation. No template reader."""
from dataclasses import dataclass
import struct

MAGIC = b'V5_CFV2\0'
TAIL = b'CATIA_V5 CB0001\0'
EOF_MAGIC = b'CB__END\0'
BE = struct.Struct('>I').pack
LE = struct.Struct('<I').pack
SHORT = struct.Struct('<H').pack
U16 = struct.Struct('>H').pack
PAD = bytes(4)


@dataclass(frozen=True)
class Entry:
    name: str
    parent: int
    payload: bytes | None = None
    marker: int = 0

    @property
    def kind(self):
        return 1 if self.payload is None else 2

    def label(self):
        prefix = SHORT(self.marker) if self.marker else b''
        name = prefix+self.name.encode('utf-16le')+bytes(2)
        return SHORT(len(name))+name


def directory(seq,entries):
    """Children have a big endian record size and a big endian UTF-16 label."""
    rows = []
    for i,child in reversed(list(enumerate(entries,2))):
        if child.parent==seq:
            text = (U16(child.marker) if child.marker else b'')+child.name.encode('utf-16be')+bytes(2)
            label = U16(len(text))+text
            rows.append(BE(12+len(label))+BE(i)+U16(child.kind)+bytes(2)+label)
    content = BE(seq)+BE(len(rows))+b''.join(rows)
    return BE(len(content)+4)+content


def pack(entries,root_name,ticks,*,region_stamps=None,nested=False):
    """Store children first, then their directory. Serial numbers start at 2."""
    if len(entries)<3 or len(entries)>250 or entries[0].parent!=1 or entries[0].kind!=1:
        raise ValueError('invalid root')
    if nested:
        if entries[1].parent!=2 or entries[1].name!='MAIN' or entries[1].kind!=2:
            raise ValueError('expected nested MAIN stream')
    elif entries[1].parent!=2 or entries[1].kind!=1 or entries[-1].parent!=2 or entries[-1].kind!=2:
        raise ValueError('expected a product directory and final root property')
    regions = {}
    offsets = {}
    stream = bytearray()
    for seq,e in enumerate(entries,2):
        if seq>2 and (not 2<=e.parent<seq or entries[e.parent-2].kind!=1):
            raise ValueError('missing parent directory')
        regions[seq] = directory(seq,entries) if e.kind==1 else e.payload
        if not regions[seq]:
            raise ValueError('empty region')

    # In the single-extent R21 display sample, large scene streams precede
    # the small directory streams. The exact transition is still tentative.
    early={i for i,e in enumerate(entries,2) if nested and e.kind==2 and
           e.name=='MainDataStream' and len(e.payload)>=8192}
    def visit(seq):
        for i,child in enumerate(entries,2):
            if child.parent==seq and i not in early and i!=(3 if nested else len(entries)+1):
                visit(i)
        if nested and seq==2:
            visit(3)
        elif not nested and seq==3:
            visit(len(entries)+1)
        offsets[seq] = 64+len(stream)
        stream.extend(regions[seq])
    for i in sorted(early):
        visit(i)
    visit(2)
    if len(offsets)!=len(entries):
        raise ValueError('unreachable entry')

    count = len(entries)+1
    leaves = sum(len(regions[i]) for i,e in enumerate(entries,2) if e.kind==2)
    stamp = BE(ticks & 0xffffffff)+BE(ticks>>32)
    def stamps(seq):
        if region_stamps is not None:
            return region_stamps[seq]
        return stamp+(bytes(16) if seq==2 else stamp*2)
    def xrec(seq):
        return b'\x01'+BE(offsets[seq])+BE(len(regions[seq]))*2
    def flags(seq):
        return BE((0x80000012 if seq==2 else 17) if nested else 18)+bytes(35)
    def meta(seq):
        e = entries[seq-2]
        return BE(e.kind)+BE(len(regions[seq]))+PAD+stamps(seq)+flags(seq)
    root = BE(86)+BE(1)+bytes(93)+b'\x01'+BE(len(regions[2]))+PAD+stamps(2)+flags(2)
    catalog = bytearray(root+Entry(root_name,1).label())
    for i,e in enumerate(entries,2):
        hdr = b'\x00\x00\x6a'+BE(i)+U16(e.kind)+meta(i)
        if len(hdr)!=84:
            raise ValueError('unexpected record length')
        catalog.extend(hdr+xrec(i))
        if i<count:
            catalog.extend(bytes(8)+BE(entries[i-1].parent)+meta(i+1)+entries[i-1].label())

    tail_at = 64+len(stream)
    tail_size = 64+len(catalog)+20
    preamble = (TAIL+b'N'+U16(1000)+U16(64)+U16(12)+U16(count-1)+U16(count)+
                BE(leaves)+BE(tail_at+tail_size)+bytes(29))
    head = MAGIC+BE(tail_at)+BE(tail_size)+b'\xff'*8+bytes(35)+b'\x02_\r\n\0'
    return head+stream+preamble+catalog+PAD*2+BE(tail_size)+EOF_MAGIC
