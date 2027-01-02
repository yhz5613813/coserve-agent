"""Generate and inspect bounded K14 through-bore candidates. No CATIA automation."""
import argparse
from hashlib import sha256
import json
from math import pi
from pathlib import Path
from struct import unpack

from catre.cgm_check import objects, counted, payload, decode_targets, face_cycles
from catre.check_document import read_regions
from catre.construct import Block, scalar
from catre.display import validate_cache
from catre.product import Identity
from catre.scope import need, read_graph, first_pad
from catre.spec_stream import ref
from catre.through63 import Through, create
from tools import hole58, bore56, update57, table61
from tools import guard76
from tools.mixed55 import Experiment

CASES = dict(base=(16,-22,13,14), thicker=(20,-22,13,14), wider=(16,-22,13,16),
             shifted=(16,-18,13,14), thin=(10,-22,13,14))
X = bytes.fromhex


def build(name):
    h,x,y,d = CASES[name]
    return create(Block(140,80,h),Through(x,y,d),Identity(1797811200,14001+list(CASES).index(name)))


def history_check(cgm,history,hole):
    s,c,_ = read_graph(history)
    book = objects(cgm)

    def children(n,kind):
        return counted(n,payload(book,n,kind))[0]

    def allocation(n):
        return int.from_bytes(c[n].details[-5:-1],'little')

    need([a.feature for a in s.values() if a.flag]==[9,11,13,65] and
         s[100].feature==77 and s[104].feature==64 and s[109].feature==65 and
         s[104].inputs==(54,100) and s[109].inputs==(104,54),'through history')
    need([c[i].parents for i in range(105,109)]==[(48,),(49,),(101,),(101,)] and
         [c[i].parents for i in (110,111)]==[(48,),(49,)],'through ancestry')
    (wire,) = children(s[100].body,91)
    (edge,) = children(wire,92)
    need(s[100].nodes==(101,102,103) and allocation(101)==edge,'section edge')
    (a,b,lo,hi),sense = decode_targets(edge,payload(book,edge,94),4)
    need(sense==b'\1' and [a,b]==[allocation(102),allocation(103)] and a!=b,'section vertices')
    curves = []
    for point,v,t in [(lo,a,-6),(hi,b,6)]:
        (use,),_ = decode_targets(v,payload(book,v,93),1)
        need(children(use,5)==[point],'point use')
        (mapping,curve),detail = counted(point,payload(book,point,6))
        need(children(mapping,36)==[curve] and unpack('<dIdI',detail)==(t,1,t,1),'section incidence')
        curves.append(curve)
    need(curves[0]==curves[1],'disconnected wall')
    (plane,),line = decode_targets(curve,payload(book,curve,24),1)
    need(unpack('<H6d',line)==(0,6,hole.diameter/2,-1,0,-6,6) and
         unpack('<3dB2d',payload(book,plane,39))==(hole.x,hole.y,0,0xf3,1,1),'section line')
    (domain,) = children(s[109].body,91)
    (region,) = children(domain,101)
    (shell,) = children(region,96)
    faces = children(shell,97)
    need(len(faces)==len(set(faces))==8 and sorted(faces)==sorted(allocation(n) for n in s[109].nodes),
         'eight result faces')
    caps = []
    for n in (110,111):
        face = allocation(n)
        need(face in faces and len(face_cycles(book,face))==2,'missing inner trim')
        caps.append(face)
    return dict(section_edge=edge,plane=plane,result_faces=faces,perforated_caps=caps)


def check(raw):
    regions = read_regions(raw)
    cgm,history = regions[20].payload,regions[23].payload
    e = Experiment(raw)
    ops = e.run()['records']
    need([(r['kind'],r['operation']['ea']) for r in ops]==[('Pad',25),('Hole',64)]
         and not e.group('Pocket','2DCircle') and len(e.rows)==87,'K14 layout only')
    data,_ = hole58.inspect(raw)
    topology, = data['holes']
    need(topology['count']==31 and data['detached']==[[60,61,62,63]],'owner closure')
    tags = table61.evidence(e,64)
    need(tags['standard']['state']=='default' and tags['thread']['state']=='smooth' and
         tags['limit']['ea']==67 and e.link(66,'Type','HoleLimitType')==67 and
         X(tags['limit']['tail'])==X('819282')+ref(e.w,'HoleLimitType')+X('848149'),
         'Up To Last signature')
    chain = update57.evidence(raw)
    need([o['result']['tag'] for o in chain]==['d8','d8'] and chain[0]['ids_agree'] and
         chain[1]['input']['tag']=='d4' and chain[1]['input']['oid']==chain[0]['result']['oid'],
         'relationship evidence')
    stock = first_pad(cgm,history,{i:v.kind for i,v in e.rows.items()})['stored_mm']
    rec = ops[1]
    h = stock[2]
    need(stock[:2]==[140,80] and h==chain[0]['target']['mm']==rec['length']['mm'] and
         rec['length'].get('evidence')=='roster only','extent disagreement')
    need(e.s[e.rows[68].end-15:e.rows[68].end]==X('969682')+ref(e.w,'LENGTH')+scalar(h)+X('8149'),
         'length flags')
    bore = Through(*rec['point']['xy'],rec['diameter']['mm'])
    need(abs(bore.x)+bore.diameter/2<70 and abs(bore.y)+bore.diameter/2<40,'stock perimeter')
    result = bore56.inspect(raw)
    wall, = result['walls']
    info, = result['holes']
    need(wall['trim_z']==[0,h] and info['lines']==1,'wall extent')
    expected = bore.section().packets()
    for k,(_,a,b) in info['spans'].items():
        name = {'p0':'corner','p1':'entry','line0':'wall'}.get(k,k)
        need(raw[a:b]==expected[name],'section program')
    wire = history_check(cgm,history,bore)
    need(validate_cache(raw,regions),'display missing')
    guard76.single(raw,regions,e,stock,dict(kind="Through",**vars(bore)))
    return dict(sha256=sha256(raw).hexdigest(),bytes=len(raw),stock_mm=stock,bore_mm=vars(bore),
                analytic_mm3=(140*80-pi*(bore.diameter/2)**2)*h,signature=topology['signature'],
                tags=tags,wire=wire,section_mm=rec['section_points'][0]['xy'][0],
                programs=info['spans'],stored_length=rec['length'],wall=wall,native='untested')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['build','inspect'])
    parser.add_argument('file',type=Path)
    parser.add_argument('--case',choices=CASES,default='base')
    a = parser.parse_args()
    if a.action=='build':
        raw = build(a.case)
        report = check(raw)
        b = report['bore_mm']
        need((report['stock_mm'][2],b['x'],b['y'],b['diameter'])==CASES[a.case],'input mismatch')
        with a.file.open('xb') as f:
            f.write(raw)
    else:
        report = check(a.file.read_bytes())
    print(json.dumps(report,indent=2,allow_nan=False))


if __name__=='__main__':
    main()
