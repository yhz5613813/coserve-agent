"""Candidate R21 CATBRepModeContainer projection from an indexed body roster."""
from struct import pack

from .assembly import indexed
from .graph import decode
from .lineage import serial_fields, solid_id
from .scope import need
from .spec_stream import parse


def modes(data):
    """Project the ordered chain into the R21 parallel vectors, excluding private sketches."""
    stream = parse(data)
    rows = {r.serial:r for r in stream.rows}

    def ident(i):
        if i<0:
            return -1
        r = rows[i]
        # The older reference uses a different header flag for the part.
        if r.kind=='MechanicalPart':
            return solid_id(data,r,stream.words)
        node = decode(data,r.offset,r.end,stream.words)
        need(node is not None,'missing mode object')
        return node.ident

    def fields(i):
        return serial_fields(rows[i],stream.words)

    serials = [9,11,13]
    sketches,supports,counts,lines = [],[],[],[]
    last = None
    roster,_ = indexed(rows[3].data,stream.words,'_FtrList')
    need(len(dict(roster))==len(roster),'duplicate body member')
    for i,uid in roster:
        need(ident(i)==uid,'body member identifier')
        rel = fields(i)
        if rows[i].kind=='PRTSketch':
            geo = [k for k in rel['_FtrList'] if rows[k].kind in ('2DLine','2DCircle')]
            need(geo,'empty body sketch')
            sketches.append(i)
            supports.append(rel['AbsoluteAxis'])
            counts.append(len(geo))
            lines.extend(geo)
            serials.extend([-1,-1,i,-1])
        else:
            need(rows[i].kind in ('Pad','Pocket','Hole') and
                 rel.get('ResultIN')==(None if last is None else (last,'ResultOUT')),'mode order')
            last = i
            result = rel['ResultOUT']
            serials.extend([result,-1,i,-1])
    need(last is not None and fields(3)['ResultOUT']==(last,'ResultOUT'),'missing result')
    groups = [[2,2,0,last],[2,3],[-1,result],[-1,-1],[-1,-1],
              list(map(ident,[2,3]+serials)),serials,[-1]*3+[-1,-1,3,3]*((len(serials)-3)//4)]
    tables = [sketches,list(map(ident,supports)),supports,counts,
              [i+1 for n in counts for i in range(n)],list(map(ident,lines)),lines]

    def vector(v):
        return pack('<I%di'%len(v),len(v),*v)

    return b''.join(map(vector,groups))+pack('<I',len(tables))+b''.join(map(vector,tables))
