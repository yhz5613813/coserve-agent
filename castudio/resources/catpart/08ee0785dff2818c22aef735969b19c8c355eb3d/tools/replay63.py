"""Rebind K14 to the single Up To Last sample in two R21 saves."""
from hashlib import sha256
import json
from pathlib import Path
import sys

from catre.bore56 import Blind
from catre.scope import need
from catre.spec_stream import ref
from catre.through63 import through_programs,active_literal
from tools.hole58 import closure
from tools.mixed55 import Experiment
from tools.replay59 import remap
from tools.roster48 import DEV


def replay(e,record,*,positioned=False):
    op = record['operation']['ea']
    f = e.fields(op)
    pos = f['Sketch']
    prior = f['ResultIN'][0]
    table = {9:e.fields(e.fields(pos)['AbsoluteAxis'])['GenerElts'],
             25:prior,26:e.fields(prior)['ResultOUT']}
    table.update({i:i+op-64 for i in range(53,92 if positioned else 88)})
    names = {'Position_Bore':e.nodes[pos].alias,'Bore_Blind':e.nodes[op].alias}
    shape = Blind(*record['point']['xy'],record['diameter']['mm'],record['section_points'][0]['xy'][0])
    def W(k):
        return ref(e.w,names.get(k,k))
    def oid(i):
        return e.nodes[table[i]].ident
    packets = {k:v[:-1] for k,v in shape.packets().items()}
    rows,fields,links = through_programs(W,oid,packets,bind_mode=positioned)
    if positioned:
        from catre.position20 import bind
        bind(W,oid,rows,fields,links)
    need(set(closure(e,op))=={table[i] for i in rows if i not in (60,61,62,63)},'wrong closure')
    result = []
    for i,(kind,role,flags,*_) in rows.items():
        n = table[i]
        row = e.rows[n]
        need((row.kind,row.role)==(kind,role),'role mismatch')
        value = b'\xfe'.join(fields.get(i,()))+b'\xfe'*(2 if flags else 1)
        body = remap(b''.join(links.get(i,())),e.w,table.__getitem__)
        src,start = e.value(n)
        end = e.base+row.link_end-1
        result.append([n,start,start+len(src),src==value,end-len(row.data),end,row.data==body])
    tails = []
    for i in (67,68):
        _,expected = active_literal(i,oid,0,W,record['length']['mm'])
        stop = e.rows[table[i]].end
        tails.append([table[i],e.base+stop-len(expected),e.base+stop,e.s[stop-len(expected):stop]==expected])
    return dict(program_matches=sum(r[3] for r in result),link_matches=sum(r[6] for r in result),
                section_mm=shape.depth,length_mm=record['length']['mm'],tails=tails,rows=result)


def audit(directory):
    out = {}
    for digest,_,_ in DEV[3:5]:
        raw = (directory/digest).read_bytes()
        need(sha256(raw).hexdigest()==digest,'input hash')
        e = Experiment(raw)
        record, = [r for r in e.run()['records'] if r['operation']['ea']==101]
        out[digest] = replay(e,record)
    return out


if __name__=='__main__':
    print(json.dumps(audit(Path(sys.argv[1])),indent=2))
