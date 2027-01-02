"""Read the bounded R21 line/axis layout. No writer code or geometric inference of IDs."""
from math import isfinite
import re
import struct
from .graph import word, uint
from .sections import compact_at, end_of
from .scope import need


def line_operands(p, row, count):
    """First four operands are local x, y, dx, dy in this line variant."""
    need(row.kind == '2DLine', 'expected line')
    pos = end_of(p, row.offset+7, row.end, 6)
    stop = end_of(p, pos, row.end, 7)
    found = list(re.finditer(rb'\xe8\xe4\x07[\x36\x37]\x88\x81',p[pos+6:stop]))
    need(len(found)==1, 'unknown line payload')
    pos += 6+found[0].end()
    values=[]
    for _ in range(count):
        need(pos<stop,'truncated operand')
        tag=p[pos]
        pos+=1
        if tag==230:
            need(pos+8<=stop,'truncated float')
            values.append(struct.unpack_from('<d',p,pos)[0])
            pos+=8
        elif tag in (231,232,233):
            values.append(232-tag)
        else:
            raise ValueError('unsupported line operand')
    need(all(map(isfinite,values)),'nonfinite operand')
    return tuple(values)


def direction(p, row):
    return line_operands(p,row,4)[2:]


def axis_link(row, words):
    """Decode a simple, complete relationship record. Never classify by axis name."""
    data=row.data
    key,pos=word(data,0,words)
    need(row.kind=='ConstraintDYS' and key=='ftype','expected constraint')
    desc=data[pos:pos+52]
    need(len(desc)==52 and desc[:30]==bytes.fromhex(
        'e52e000000110309dc64110000011e35dc47a10000000107000000050009')
        and desc[34:]==bytes.fromhex('000c0000000000000000000004a947dc3585'),'descriptor')
    kind=uint(desc,30)
    pos+=52
    def vec(name):
        nonlocal pos
        label,pos=word(data,pos,words)
        n,pos=compact_at(data,pos)
        need(label==name and n==2 and data[pos]==129,'axis binding')
        out=[]
        for _ in range(2):
            serial,pos=compact_at(data,pos+1)
            need(data[pos]==129,'binding separator')
            out.append(serial)
        pos+=1
        return tuple(out)
    parent_first=word(data,pos,words)[0]=='father'
    if parent_first:
        _,pos=word(data,pos,words)
        sk,pos=compact_at(data,pos)
    pair=vec('elts')
    need(vec('blocs')==pair,'axis block disagreement')
    if not parent_first:
        need(pos<len(data),'no explicit owner')
        key,pos=word(data,pos,words)
        need(key=='father','axis parent')
        sk,pos=compact_at(data,pos)
    need(pos==len(data),'axis tail')
    return kind, pair, sk


def verify_axes(p, rows, words, sketch, ids):
    """Check assignments against axes, ownership and the actual line vectors."""
    used=set()
    bindings=[]
    axes={49:('2DAxis_HDirection',sketch+4),50:('2DAxis_VDirection',sketch+5)}
    for number in ids:
        kind,(line,axis),owner=axis_link(rows[number],words)
        need(kind in axes and axis in rows and axes[kind]==(rows[axis].kind,axis),'axis type')
        need(owner==sketch and sketch+6<=line<sketch+10 and line not in used,'axis owner or line')
        dx,dy=direction(p,rows[line])
        need((abs(dx),abs(dy))==((1,0) if kind==49 else (0,1)),'line direction disagrees')
        used.add(line)
        bindings.append((line,axis))
    need(len(used)==4,'four constrained lines required')
    return bindings
