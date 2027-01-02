"""K13 offline generator and bounded read-back. Never starts CATIA."""
import argparse
from dataclasses import replace
from hashlib import sha256
import json
from math import pi
from pathlib import Path
from struct import unpack

from catre.bore56 import Blind
from catre.cgm_check import objects, counted, payload, decode_targets
from catre.check_document import read_regions
from catre.construct import Block
from catre.display import validate_cache
from catre.k13 import create
from catre.product import Identity
from catre.scope import need, read_graph, first_pad
from tools import hole58, bore56, update57
from tools import guard76
from tools.mixed55 import Experiment

STOCK = Block(140,80,16)
BASE = Blind(-22,13,14,9)
CASES = dict(base=BASE, deeper=replace(BASE,depth=11), wider=replace(BASE,diameter=16),
             shifted=replace(BASE,x=-18), moved=replace(BASE,y=16))


def build(case):
    return create(STOCK,CASES[case],Identity(1797811200,13001+list(CASES).index(case)))


def wire_check(cgm,history,bore):
    scopes,cells,_ = read_graph(history)
    book = objects(cgm)

    def children(n,kind):
        return counted(n,payload(book,n,kind))[0]

    def allocation(n):
        return int.from_bytes(cells[n].details[-5:-1],'little')

    need([s.feature for s in scopes.values() if s.flag]==[9,11,13,65] and
         scopes[100].feature==77 and scopes[105].inputs==(54,100) and
         scopes[110].inputs==(105,54) and scopes[110].feature==65 and
         scopes[105].feature==64 and scopes[100].nodes==(101,102,103,104),
         'K13 history')
    need([cells[i].parents for i in range(106,110)]==[(49,),(103,),(103,),(101,)]
         and cells[111].parents==(49,), 'section ancestry')
    (wire,) = children(scopes[100].body,91)
    edges = children(wire,92)
    need(edges==[allocation(101),allocation(103)],'wire edges')
    x,y,r,d = bore.x,bore.y,bore.diameter/2,bore.depth
    vertices = []
    planes = []
    for k,edge in enumerate(edges):
        (start,end,lo,hi),sense = decode_targets(edge,payload(book,edge,94),4)
        need(sense==b'\1','wire sense')
        vertices.extend((start,end))
        maps = []
        for point,vertex in [(lo,start),(hi,end)]:
            (use,),_ = decode_targets(vertex,payload(book,vertex,93),1)
            need(point in children(use,5),'endpoint incidence')
            maps.append(children(point,6))
        need(maps[0]==maps[1],'curve mapping')
        mapping,curve = maps[0]
        need(children(mapping,36)==[curve],'curve target')
        (plane,),data = decode_targets(curve,payload(book,curve,24),1)
        planes.append(plane)
        if k==0:
            need(unpack('<H3d',data)==(1,d,0,r),'bottom curve')
        else:
            need(unpack('<H6d',data)==(0,d/2,r,-1,0,-d/2,d/2),'wall curve')
    need(vertices[0]==allocation(102) and vertices[-1]==allocation(104) and
         vertices[1]==vertices[2] and len(set(vertices))==3,'wire junction')
    need(planes[0]==planes[1] and unpack('<3dB2d',payload(book,planes[0],39))==
         (x,y,0,0xf3,1,1),'section chart')
    (domain,) = children(scopes[110].body,91)
    (region,) = children(domain,101)
    (shell,) = children(region,96)
    result = children(shell,97)
    need(len(result)==len(set(result))==9 and sorted(result)==
         sorted(allocation(n) for n in scopes[110].nodes),'result face ownership')
    return dict(edges=edges,vertices=vertices,section_plane=planes[0],result_faces=result)


def check(raw):
    regions = read_regions(raw)
    cgm,history = regions[20].payload,regions[23].payload
    e = Experiment(raw)
    ops = e.run()['records']
    need([(r['kind'],r['operation']['ea']) for r in ops]==[('Pad',25),('Hole',64)]
         and not e.group('Pocket','2DCircle') and len(e.rows)==89,'K13 layout only')
    data,_ = hole58.inspect(raw)
    hole, = data['holes']
    need(hole['count']==33 and data['detached']==[[60,61,62,63]],'K13 owner closure')
    chain = update57.evidence(raw)
    need([o['result']['tag'] for o in chain]==['d8','d8'] and chain[0]['ids_agree'] and
         chain[1]['input']['tag']=='d4' and chain[1]['input']['oid']==chain[0]['result']['oid'],
         'relationship evidence')
    stock = first_pad(cgm,history,{i:v.kind for i,v in e.rows.items()})['stored_mm']
    need(tuple(stock)==(140,80,16) and stock[2]==chain[0]['target']['mm'],'stock or pad mismatch')
    rec = ops[1]
    bore = Blind(*rec['point']['xy'],rec['diameter']['mm'],rec['length']['mm'])
    need(0<bore.depth<stock[2] and bore.diameter>0 and
         abs(bore.x)+bore.diameter/2<stock[0]/2 and
         abs(bore.y)+bore.diameter/2<stock[1]/2,'outside K13 stock')
    physical = bore56.inspect(raw)
    need(len(physical['walls'])==1 and physical['holes'][0]['reproduced']==8,'wall count')
    wire = wire_check(cgm,history,bore)
    need(validate_cache(raw,regions),'display missing')
    guard76.single(raw,regions,e,stock,dict(kind="Blind",**vars(bore)))
    exact = stock[0]*stock[1]*stock[2]-pi*(bore.diameter/2)**2*bore.depth
    return dict(sha256=sha256(raw).hexdigest(), bytes=len(raw), stock_mm=stock,
                bore_mm=vars(bore), analytic_mm3=exact, signature=hole['signature'],
                active_depth=rec['length'], diameter=rec['diameter'], wire=wire,
                programs=physical['holes'][0]['spans'], wall=physical['walls'][0],
                relationships=chain, native='untested')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['build','inspect'])
    parser.add_argument('file',type=Path)
    parser.add_argument('--case',choices=CASES,default='base')
    a = parser.parse_args()
    if a.action=='build':
        raw = build(a.case)
        report = check(raw)
        need(report['bore_mm']==vars(CASES[a.case]),'input mismatch')
        with a.file.open('xb') as f:
            f.write(raw)
    else:
        report = check(a.file.read_bytes())
    print(json.dumps(report,indent=2,allow_nan=False))


if __name__=='__main__':
    main()
