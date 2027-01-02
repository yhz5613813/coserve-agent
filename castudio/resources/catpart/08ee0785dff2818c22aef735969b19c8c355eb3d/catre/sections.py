"""Bounded walks over R21 object and relationship frames. No whole-file validation."""
from dataclasses import dataclass
from .graph import uint, word, compact_at


def end_of(b, pos, stop, code):
    if pos < 0 or pos+6 > stop or b[pos:pos+2] != bytes((124,code)):
        raise ValueError(f'expected frame {code} at {pos}')
    end = pos+uint(b,pos+2)
    if not pos+6 <= end <= stop:
        raise ValueError('bad frame length')
    return end


@dataclass(frozen=True)
class Entry:
    offset: int
    end: int
    kind: str
    role: str
    serial: int
    link: int
    link_end: int
    data: bytes


def section(b, pos, stop, words):
    obj_end = end_of(b,pos,stop,4)
    links_end = end_of(b,obj_end,stop,8)
    i, j = pos+6, obj_end+6
    items = []
    while i < obj_end-1:
        ie = end_of(b,i,obj_end,5)
        if b[i+6] == 3:
            he, start = ie, i+7  # compact record without a nested 7c06
        else:
            he, start = end_of(b,i+7,ie,6), i+15
        kind, k = word(b,start,words)
        role, k = word(b,k,words)
        if k+5 > he or b[k]!=234:
            raise ValueError('unsupported object header')
        je = end_of(b,j,links_end,9)
        if b[i+6] == 3:
            data = b''  # Skip the opaque compact link row, preserving alignment.
        else:
            attr = b.find(b'|\x0a',j+6,je)
            if end_of(b,attr,je,10) != je or b[je-1] != 254:
                raise ValueError('invalid relationship row')
            data = b[attr+6:je-1]
        items.append(Entry(i,ie,kind,role,uint(b,k+1),j,je,data))
        i,j = ie,je
    if i != obj_end-1 or b[i]!=222 or j != links_end:
        raise ValueError('inconsistent section boundaries')
    return items, links_end


def direct(data, words):
    """Only for rows containing a sequence of simple key, serial pairs."""
    i, refs = 0, {}
    while i<len(data):
        name,i = word(data,i,words)
        if name in refs:
            raise ValueError('duplicate label')
        refs[name],i = compact_at(data,i)
    return refs
