"""Offline R21 update evidence. Never infer CATIA's update status or write mutations."""
from hashlib import sha256
from itertools import product
import json
from struct import pack

from catre.k59_edit import edit_pocket
from catre.k59_measure import depth_slot, measure
from catre.lineage import attribute
from catre.scope import need
from catre.spec_stream import ref
from tools.bridge49 import NATIVE
from tools.mixed55 import Experiment, read_regions


def tagged(e, i, name):
    oid, tag = attribute(e.s, e.rows[i], e.w, name)
    value, base = e.value(i)
    packet = ref(e.w, name)+b'\x80'+pack('<I',oid)+b'\xe8'+bytes.fromhex(tag)+b'\x17'
    need(value.count(packet)==1, 'nonunique relationship')
    pos = base+value.index(packet)+len(packet)-2
    return dict(tag=tag, offset=pos, oid=oid)


def evidence(raw):
    e = Experiment(raw)
    chain = []
    for step in e.chain:
        op = step.operation
        result = tagged(e,op,'ResultOUT')
        row = dict(ea=op, kind=step.kind, result=result)
        if step.prior is not None:
            row['input'] = tagged(e,op,'ResultIN')
        if step.kind in ('Pad','Pocket'):
            limit = e.fields(op)['EndLimit']
            length = e.fields(limit)['Length']
            d = e.node(length,'LENGTH')
            need(e.owners[limit]==op and e.owners[length]==limit and
                 d.payload is not None and d.value>0, 'length ownership')
            row['limit'] = tagged(e,op,'EndLimit')
            row['length'] = tagged(e,limit,'Length')
            row['target'] = dict(ea=length, oid=d.ident, mm=d.value, offset=e.base+d.payload)
            row['ids_agree'] = (row['limit']['oid']==e.node(limit,'Limit').ident and
                                row['length']['oid']==d.ident)
        chain.append(row)
    return chain


def controls():
    raw = (NATIVE/'K5_9.CATPart').read_bytes()
    target = edit_pocket(raw,depth_mm=12)
    a, b = read_regions(raw), read_regions(target)
    fields = (16,20,36)
    need(len(raw)==len(target) and a.keys()==b.keys() and
         {k for k in a if a[k].payload!=b[k].payload}==set(fields), 'unexpected regions')
    depth = a[16].offset+depth_slot(a[16].payload)
    need(raw[depth:depth+8]==pack('<d',10) and target[depth:depth+8]==pack('<d',12),
         'depth slot')
    for mask in product((0,1), repeat=3):
        case = bytearray(raw)
        for bit,k in zip(mask,fields):
            x,y = a[k],b[k]
            need(x.offset==y.offset and len(x.payload)==len(y.payload), 'layout')
            if bit:
                case[x.offset:x.offset+len(x.payload)] = y.payload
        name = ''.join(map(str,mask))
        if name=='111':
            need(bytes(case)==target, 'incomplete reconstruction')
        yield name,bytes(case)
    # Isolate a marker change without claiming it is a valid update request.
    case = bytearray(raw)
    field = evidence(raw)[-1]['result']
    need(field['tag']=='d8', 'ResultOUT form')
    case[field['offset']] ^= 16
    yield 'marker_only',bytes(case)


def audit():
    from catpart.diff.version_diff import diff_versions
    variants = dict(controls())
    raw = variants['000']
    results = {}
    base = evidence(raw)
    for name,b in variants.items():
        d = diff_versions(raw,b).to_dict()
        geo = d['geometry']
        need(geo['status']==('skipped' if b==raw else 'ok') and
             d['parameters']['status']=='ok', 'upstream abstention')
        dims = measure(b)
        current = evidence(b)
        offsets = [i for i,(x,y) in enumerate(zip(raw,b,strict=True)) if x!=y]
        tags = [r['result']['tag'] for r in current]
        results[name] = dict(sha256=sha256(b).hexdigest(),
            changed_bytes=len(offsets), only_byte=offsets[0] if len(offsets)==1 else None,
            result_tags=tags, ids_agree=all(r.get('ids_agree',True) for r in current),
            depths=dims['depth_mm'], agree=dims['consistent_depths'],
            catpart_diff=dict(mesh_status=geo['status'], changed_bytes=d['file']['changed_bytes'],
                parameters=d['parameters'], volume_delta_mm3=geo['volume_delta'],
                bbox_delta_mm=geo['bbox_delta']['extent'] if geo['bbox_delta'] else None))
    return dict(schema='catre-update-v1', upstream='d975746e790d25feed9e0442ff8ce6439ab4584a',
                mask=['specification','CGM','display'], baseline_fields=base,
                results=results, native_observations=[])


if __name__ == '__main__':
    print(json.dumps(audit(),indent=2,allow_nan=False))
