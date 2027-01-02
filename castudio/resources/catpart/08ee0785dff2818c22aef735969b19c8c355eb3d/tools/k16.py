"""Generate and inspect bounded K16 candidates offline."""
import argparse
from dataclasses import replace
from hashlib import sha256
import json
from math import pi
from pathlib import Path
from struct import unpack

from catre.check_document import read_regions
from catre.construct import Block
from catre.display import validate_cache
from catre.foundation import compact as C
from catre.graph import word
from catre.links import vector
from catre.mounting_io import load, publish
from catre.product import Identity
from catre.scope import first_pad, need
from catre.sections import compact_at
from catre.spec_stream import ref
from catre.thread65 import Tapped, METRIC, HEADER, create
from tools import bore56, hole58, table61, update57
from tools.k13 import wire_check
from tools import guard76
from tools.mixed55 import Experiment

STOCK = Block(180,100,25)
BASE = Tapped(40,-25,8.376,15,10)
CASES = dict(base=BASE, longer_thread=replace(BASE,thread_depth=12),
             deeper=replace(BASE,depth=17), shifted=replace(BASE,x=35),
             m8=replace(BASE,diameter=6.647), m12=replace(BASE,diameter=10.106))
X = bytes.fromhex


def build(case):
    return create(STOCK,CASES[case],Identity(1797811200,16001+list(CASES).index(case)))


def strings(e,i,key,code):
    data,start = e.value(i)
    tag = ref(e.w,key)+X(code)
    need(data.count(tag)==1,'missing or ambiguous '+key)
    p = data.index(tag)
    need(p==0 or data[p-1]==254,'bad list boundary')
    count,pos = compact_at(data,p+len(tag))
    need(0<count<=175 and data[pos]==129,'unsupported list')
    pos += 1
    items = []
    for _ in range(count):
        item,pos = word(data,pos,e.w)
        items.append(item)
    need(data[pos]==254,'list terminator')
    return items,[start+p,start+pos]


def metric(e,op):
    """Join the two observed R21 layouts. Never classify by dimensions alone."""
    record = table61.evidence(e,op)
    if record['thread']['state']=='smooth':
        return None
    t = record['standard']['ea']
    need(record['standard']['role']=='Metric_Thick_Pitch','unexpected standard')
    need(len(e.groups[t])==3,'table components')
    config,active,sheet = e.groups[t]
    for i,kind in ((config,'Integer'),(active,'Boolean'),(sheet,'DTTextSheet')):
        e.node(i,kind)
    def W(key):
        return ref(e.w,key)
    need(e.rows[t].data==W('paramin')+X('828105')+C(config)+C(0)+W('sheet')+C(sheet)
         +W('active')+C(active)+W('Components')+vector(active,config),'table links')
    fields = e.fields(op)
    desc = fields['ThreadDescription']
    pitch = fields['Pas']
    need(e.owners[desc]==op and e.node(desc,'String').role=='ThreadDescription'
         and e.owners[pitch]==op and e.node(pitch,'LENGTH').role=='Pas','thread roles')
    values,start = e.value(desc)
    pos = start-e.base+len(values)
    prefix = X('849382')+W('String')
    need(e.s.startswith(prefix,pos),'description literal')
    name,end = word(e.s,pos+len(prefix),e.w)
    need(e.s[end:e.rows[desc].end]==X('8149') and name in METRIC,'designation')
    names,nspan = strings(e,desc,'ListOfValues','82e8e01237')
    cells,cspan = strings(e,sheet,'sheetCopy','84e8e01237')
    data,_ = e.value(sheet)
    need(len(names) in (3,34) and len(set(names))==len(names) and name in names
         and tuple(cells[:5])==HEADER and len(cells)==5*(1+len(names))
         and names==cells[8::5] and W('columnsNb')+X('d1cbe8c01c3786fe') in data
         and W('rowsNb')+X('d1e3e8c01c37')+C(len(names)+1)+b'\xfe' in data,'sheet roster')
    row = names.index(name)+1
    dims = cells[5*row:5*row+3]
    need(all(s.endswith('mm') for s in dims),'sheet units')
    nominal = e.length(op,'DiameterThread','DiameterThread')
    pilot = e.length(op,'Diameter','Diameter')
    td = e.length(op,'ThreadDepth','ThreadingDepth')
    depth = e.length(fields['StartLimit'],'Length','Depth')
    observed = nominal['mm'],e.nodes[pitch].value,pilot['mm']
    need(tuple(float(s[:-2]) for s in dims)==observed==METRIC[name],'metric row disagreement')
    need(0<td['mm']<depth['mm'] and unpack('<d',e.s[td['offset']-e.base:td['offset']-e.base+8])[0]==td['mm'],
         'thread depth')
    outline,_ = hole58.outline(e,op)
    need(outline['count']==35,'thread closure')
    return dict(name=name,nominal_mm=observed[0],pitch_mm=observed[1],pilot_mm=observed[2],
                thread_mm=td['mm'],depth_mm=depth['mm'],rows=len(names),selected=row,
                sheet=cspan,choices=nspan,description=[e.base+pos,e.base+end],
                threading_depth=[td['offset'],td['offset']+8],signature=outline['signature'],
                markers=record)


def check(raw):
    regions = read_regions(raw)
    cgm,history = regions[20].payload,regions[23].payload
    e = Experiment(raw)
    ops = e.run()['records']
    need([(r['kind'],r['operation']['ea']) for r in ops]==[('Pad',25),('Hole',64)]
         and len(e.rows)==95,'K16 layout')
    thread = metric(e,64)
    need(thread and thread['rows']==3,'expected embedded metric table')
    stock = first_pad(cgm,history,{i:v.kind for i,v in e.rows.items()})['stored_mm']
    chain = update57.evidence(raw)
    need(chain[0]['target']['mm']==stock[2] and
         chain[1]['input']['oid']==chain[0]['result']['oid'],'Pad to Hole')
    b = Tapped(*ops[1]['point']['xy'],thread['pilot_mm'],thread['depth_mm'],thread['thread_mm'])
    physical = bore56.inspect(raw)
    need(len(physical['walls'])==1 and physical['holes'][0]['reproduced']==8,'pilot geometry')
    wire_check(cgm,history,b)
    need(validate_cache(raw,regions),'display')
    need(create(Block(*stock),b,guard76.identity(regions,e))==raw,'not a canonical K16 candidate')
    volume = stock[0]*stock[1]*stock[2]-pi*(b.diameter/2)**2*b.depth
    return dict(sha256=sha256(raw).hexdigest(),stock_mm=stock,bore_mm=vars(b),
                metric=thread,analytic_mm3=volume,wall=physical['walls'][0],native='untested')


if __name__=='__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['build','inspect'])
    parser.add_argument('file',type=Path)
    parser.add_argument('--case',choices=CASES,default='base')
    args = parser.parse_args()
    raw = build(args.case) if args.action=='build' else load(args.file)
    report = check(raw)
    if args.action=='build':
        need(report['bore_mm']==vars(CASES[args.case]),'input mismatch')
        publish(args.file,raw)
    print(json.dumps(report,indent=2,allow_nan=False))
