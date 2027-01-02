"""Re-encode the 46-row R21 counterbore window, including four detached records."""
from hashlib import sha256
import json
from pathlib import Path
import sys

from catre.counterbore import Counterbore, counter_programs
from catre.scope import need
from catre.spec_stream import ref
from tools import bore56, hole58
from tools.mixed55 import Experiment
from tools.replay59 import remap
from tools.roster48 import DEV


def shape(record):
    return Counterbore(*record['point']['xy'],record['diameter']['mm'],record['length']['mm'],
                       record['counterbore_diameter']['mm'],record['counterbore_depth']['mm'])


def replay(e,record):
    op = record['operation']['ea']
    refs = e.fields(op)
    pos = refs['Sketch']
    prior = refs['ResultIN'][0]
    table = {9:e.fields(e.fields(pos)['AbsoluteAxis'])['GenerElts'],
             25:prior,26:e.fields(prior)['ResultOUT']}
    table.update({i:i+op-64 for i in range(53,99)})
    need(hole58.closure(e,op)==[table[i] for i in range(53,99) if not 60<=i<=63],
         'counterbore owner closure')
    names = {'Position_Bore':e.nodes[pos].alias,'Bore_Blind':e.nodes[op].alias}
    rows,fields,links = counter_programs(lambda k:ref(e.w,names.get(k,k)),
        lambda i:e.nodes[table[i]].ident,{k:v[:-1] for k,v in shape(record).packets().items()})
    result = []
    for i,(kind,role,flags,*_) in rows.items():
        n = table[i]
        row = e.rows[n]
        need((row.kind,row.role)==(kind,role),'role mismatch')
        value = b'\xfe'.join(fields.get(i,()))+b'\xfe'*(2 if flags else 1)
        link = remap(b''.join(links.get(i,())),e.w,table.__getitem__)
        src,start = e.value(n)
        end = e.base+row.link_end-1
        result.append([n,start,start+len(src),src==value,end-len(row.data),end,row.data==link])
    return dict(operation=op,program_matches=sum(r[3] for r in result),
                link_matches=sum(r[6] for r in result),rows=result)


def audit(directory):
    out = {}
    for digest,_,_ in DEV[3:5]:
        raw = (directory/digest).read_bytes()
        need(sha256(raw).hexdigest()==digest,'input hash')
        e = Experiment(raw)
        record, = [r for r in e.run()['records'] if 'counterbore_depth' in r]
        walls = bore56.trims(raw)
        section = bore56.inspect_hole(e,record,walls)
        result = replay(e,record)
        result.update(shape=vars(shape(record)),section=section,
                      walls=[w for w in walls if w['tag'] in section['wall_tags']],
                      signature=hole58.outline(e,record['operation']['ea'])[0]['signature'])
        out[digest] = result
    return out


if __name__=='__main__':
    print(json.dumps(audit(Path(sys.argv[1])),indent=2,allow_nan=False))
