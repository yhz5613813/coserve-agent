"""Generate and inspect synthetic R21 counterbores. Never starts CATIA."""
import argparse
from dataclasses import replace
from hashlib import sha256
import json
from math import pi
from pathlib import Path
from struct import unpack

from catre.cgm_check import objects, counted, face_cycles, payload
from catre.check_document import read_regions
from catre.construct import Block
from catre.counterbore import Counterbore, create
from catre.mounting_io import load, publish
from catre.product import Identity
from catre.scope import need, first_pad, read_graph
from tools import bore56, hole58, table61, update57
from tools import guard76
from tools.mixed55 import Experiment
from tools.replay64 import shape

STOCK = Block(180,100,25)
BASE = Counterbore(5,-25,10,15,18,5)
CASES = dict(base=BASE, deeper_head=replace(BASE,head_depth=7),
             wider_head=replace(BASE,head_diameter=20), deeper=replace(BASE,depth=17),
             wider=replace(BASE,diameter=12), shifted=replace(BASE,x=9))


def build(case):
    return create(STOCK,CASES[case],Identity(1797811200,15001+list(CASES).index(case)))


def topology(cgm, history, walls, bore):
    scopes,cells,_ = read_graph(history)
    book = objects(cgm)

    def tag(i):
        return int.from_bytes(cells[i].details[-5:-1],'little')

    def members(body):
        for kind in (91,101,96):
            (body,),_ = counted(body,payload(book,body,kind))
        return counted(body,payload(book,body,97))[0]

    need([s.feature for s in scopes.values() if s.flag]==[9,11,13,65] and
         [scopes[k].feature for k in (100,107,115)]==[80,64,65] and
         scopes[107].inputs==(54,100) and scopes[115].inputs==(107,54),'counterbore history')
    need([cells[i].parents for i in [*range(108,115),116]]==
         [(49,),(105,),(105,),(104,),(101,),(103,),(103,),(49,)],'face ancestry')
    (wire,),_ = counted(scopes[100].body,payload(book,scopes[100].body,91))
    edges,_ = counted(wire,payload(book,wire,92))
    need(edges==[tag(i) for i in (101,103,104,105)],'section order')
    result = members(scopes[115].body)
    for k,n in [(107,7),(115,12)]:
        faces = members(scopes[k].body)
        need(len(faces)==len(set(faces))==n and sorted(faces)==sorted(map(tag,scopes[k].nodes)),
             'shell membership')
    head,pilot = sorted(walls,key=lambda w:w['trim_z'][0])
    def face_ids(wall):
        return sorted(f['tag'] for f in wall['faces'])

    need(face_ids(head)==sorted([tag(109),tag(110)]) and
         face_ids(pilot)==sorted([tag(113),tag(114)]),'cylinder ancestry')
    # A shoulder has two cycles. Each shares an entire rim with one wall.
    pairs = []
    centers = []
    for key,level,neighbors in [(111,bore.head_depth,[head,pilot]), (112,bore.depth,[pilot])]:
        plane = tag(key)
        paths = face_cycles(book,plane)
        need(len(paths)==len(neighbors),'cap loops')
        centers.append([*neighbors[0]['xy'],level])
        for (surface,loop),wall in zip(paths,neighbors,strict=True):
            need(unpack('<3dB2d',payload(book,surface,39))==(0,0,level,0xee,1,1),'plane level')
            rim = {row[0] for row in loop}
            need(len(rim)==2,'cap rim')
            for f in face_ids(wall):
                (_,cycle), = face_cycles(book,f)
                shared = rim.intersection(row[0] for row in cycle)
                need(len(shared)==1,'rim not shared')
                rim -= shared
                pairs.append([f,plane])
    return dict(result_faces=result,section_edges=edges,head_faces=face_ids(head),
                body_faces=face_ids(pilot),shoulder=tag(111),bottom=tag(112),adjacency=pairs,
                shoulder_center=centers[0],bottom_center=centers[1])


def check(raw):
    regions = read_regions(raw)
    cgm,history = regions[20].payload,regions[23].payload
    e = Experiment(raw)
    ops = e.run()['records']
    need([(r['kind'],r['operation']['ea']) for r in ops]==[('Pad',25),('Hole',64)]
         and len(e.rows)==98 and not e.group('Pocket','2DCircle') and
         e.nodes[64].alias=='Bore_Counterbored','K15 layout only')
    rec = ops[1]
    bore = shape(rec)
    data,_ = hole58.inspect(raw)
    hole, = data['holes']
    need(hole['count']==42 and hole['dimensions']==[72,68,79,78] and
         data['detached']==[[60,61,62,63]],'counterbore ownership')
    tags = table61.evidence(e,64)
    need(tags['standard']['state']=='default' and tags['thread']['state']=='smooth' and
         e.link(66,'Type','HoleLimitType')==67,'limit or thread')
    chain = update57.evidence(raw)
    stock = first_pad(cgm,history,{i:v.kind for i,v in e.rows.items()})['stored_mm']
    need(stock==[180,100,25] and stock[2]==chain[0]['target']['mm'] and chain[0]['ids_agree']
         and [o['result']['tag'] for o in chain]==['d8','d8'] and chain[1]['input']['tag']=='d4'
         and chain[1]['input']['oid']==chain[0]['result']['oid'],'stock or result link')
    physical = bore56.inspect(raw)
    walls = physical['walls']
    section, = physical['holes']
    need(len(walls)==2 and section['lines']==4,'counterbore section')
    topo = topology(cgm,history,walls,bore)
    # Exact replay is intentionally restricted to our own synthetic saves.
    need(create(STOCK,bore,guard76.identity(regions,e))==raw,'not a canonical K15 document')
    cut = pi/4*(bore.diameter**2*(bore.depth-bore.head_depth)+bore.head_diameter**2*bore.head_depth)
    dims = {k:[rec[k]['offset'],rec[k]['offset']+8] for k in
            ('diameter','length','counterbore_depth','counterbore_diameter')}
    return dict(sha256=sha256(raw).hexdigest(),bytes=len(raw),stock_mm=stock,bore_mm=vars(bore),
                analytic_mm3=180*100*25-cut,signature=hole['signature'],dimension_spans=dims,
                section=section,topology=topo,walls=walls,native='untested')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='action',required=True)
    writer = commands.add_parser('build')
    writer.add_argument('file',type=Path)
    writer.add_argument('--case',choices=CASES,default='base')
    commands.add_parser('inspect').add_argument('file',type=Path)
    a = parser.parse_args()
    if a.action=='build':
        raw = build(a.case)
        report = check(raw)
        need(report['bore_mm']==vars(CASES[a.case]),'input mismatch')
        publish(a.file,raw)
    else:
        report = check(load(a.file))
    print(json.dumps(report,indent=2,allow_nan=False))


if __name__=='__main__':
    main()
