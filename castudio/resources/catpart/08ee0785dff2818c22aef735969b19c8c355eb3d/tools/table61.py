"""Bounded StandardTable, thread and limit observations on the R21 dev pair."""
from hashlib import sha256
import json
from pathlib import Path
import sys

from catre.foundation import compact
from catre.links import vector
from catre.scope import need
from catre.spec_stream import ref
from tools.mixed55 import Experiment
from tools.roster48 import DEV

X = bytes.fromhex
TABLE = {'81e9c0170437fefe':'default','82e8c01737fefe':'linked','84e8c01737fefe':'unbound'}
THREAD = {'82e8d41c3781fe':'smooth','83e8d41c3781fe':'smooth','83e8d41c3782fe':'threaded'}


def token(e,op,key,choices):
    v,pos = e.value(op)
    label = ref(e.w,key)
    matches = [(p,code,name) for code,name in choices.items()
               for p in [v.find(label+X(code))] if p>=0 and (p==0 or v[p-1]==254)]
    need(len(matches)==1 and v.count(b'\xfe'+label)==1,'ambiguous or unsupported '+key)
    p,code,name = matches[0]
    return dict(code=code,state=name,span=[pos+p,pos+p+len(label)+len(X(code))])


def evidence(e,op):
    st = token(e,op,'StandardTable',TABLE)
    th = token(e,op,'ThreadType',THREAD)
    f = e.fields(op)
    linked = f.get('StandardTable')
    need((st['state']=='linked')==(linked is not None)==(th['state']=='threaded'),
         'thread and table conflict')
    if linked is not None:
        need(e.rows[linked].kind=='DesignTable','wrong table kind')
        parent = e.owners[linked]
        bag = e.rows[parent]
        need(bag.kind=='DefaultValuesBag' and e.groups[parent]==[linked] and
             bag.data==b''.join(ref(e.w,k)+vector(linked) for k in ('Hole_ListDTable','ListStdTar')),
             'default table roster mismatch')
        r = e.rows[op]
        tag = ref(e.w,'StandardTable')+compact(linked)
        start = e.base+r.link_end-1-len(r.data)+r.data.index(tag)
        st.update(ea=linked,link=[start,start+len(tag)],owner=parent,role=e.rows[linked].role,
                  roster=[e.base+bag.link_end-1-len(bag.data),e.base+bag.link_end-1])
    limit = f['StartLimit']
    mode = e.fields(limit)['Type']
    row = e.rows[mode]
    need(row.kind=='HoleLimitType' and e.owners[mode]==limit,'limit type ownership')
    tail = e.s[row.end-7:row.end]
    need(tail[:2]==X('8192') and tail[3:4]==ref(e.w,'HoleLimitType') and tail[5:]==X('8149'),
         'unsupported type trailer')
    return dict(ea=op,standard=st,thread=th,
                limit=dict(ea=mode,tail=tail.hex(),span=[e.base+row.end-7,e.base+row.end]))


def audit(directory):
    samples = {}
    for digest,_,_ in DEV[3:5]:
        raw = (directory/digest).read_bytes()
        need(sha256(raw).hexdigest()==digest,'input hash')
        e = Experiment(raw)
        items = [evidence(e,i) for i in sorted(e.group('Hole'))]
        need([r['thread']['state'] for r in items]==['smooth']*3+['threaded','smooth'],
             'producer classification')
        linked, = [r for r in items if 'link' in r['standard']]
        st = linked['standard']
        edits = dict(thread=linked['thread']['span'][1]-2,table=st['span'][0]+1,
                     target=st['link'][1]-1,roster=st['roster'][1]-2,
                     unbound=items[-1]['thread']['span'][1]-2)
        rejected = {}
        for label,p in edits.items():
            b = bytearray(raw)
            b[p] ^= 3 if label in ('thread','unbound') else 1
            alt = Experiment(b)
            try:
                evidence(alt,items[-1]['ea'] if label=='unbound' else linked['ea'])
            except (ValueError,KeyError) as err:
                rejected[label] = [p,str(err)]
            else:
                raise ValueError('control accepted: '+label)
        samples[digest] = dict(holes=items,controls=rejected)
    return samples


if __name__=='__main__':
    print(json.dumps(audit(Path(sys.argv[1])),indent=2))
