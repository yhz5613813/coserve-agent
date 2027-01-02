"""Relocate generated local Hole links, including indexed solver outputs."""
from .foundation import compact
from .graph import word
from .links import OFFSET_TYPE
from .scope import need
from .sections import compact_at
from .spec_stream import ref


def remap(data,words,serial):
    """Translate EA operands in the emitted 7C0A body, preserving OIDs and keys."""
    out = bytearray()
    pos = 0

    def key():
        nonlocal pos
        label,pos = word(data,pos,words)
        out.extend(ref(words,label))
        return label

    def number(link=False):
        nonlocal pos
        v,pos = compact_at(data,pos)
        out.extend(compact(serial(v) if link else v))
        return v

    while pos<len(data):
        name = key()
        if name in ('_FtrList','bloc_children','elts','blocs','Constraints','values','OutputGeoms'):
            count = number()
            need(number()==0,'vector marker')
            for _ in range(count):
                number(True)
                if name in ('Constraints','values','OutputGeoms'):
                    need(data[pos]==128,'missing indexed object ID')
                    out.extend(data[pos:pos+5])
                    pos += 5
                else:
                    need(number()==0,'list marker')
        elif name=='ftype':
            descriptor = data[pos:pos+len(OFFSET_TYPE)]
            need(descriptor==OFFSET_TYPE,'unexpected offset descriptor')
            out.extend(descriptor)
            pos += len(descriptor)
        elif data[pos]==253:
            out.append(253)
            pos += 1
            number(True)
            key()
        else:
            number(True)
    return bytes(out)
