"""Generate and inspect the bounded K18 blind and through Hole pair offline."""
import argparse
from hashlib import sha256
import json
from pathlib import Path

from catre.check_document import read_regions
from catre.cgm_check import objects,check_solid
from catre.construct import Block
from catre.k4 import shell_check
from catre.k18 import Blind,Through,create
from catre.mounting_io import load,publish
from catre.product import Identity
from catre.results import roster
from catre.scope import need,read_graph,first_pad
from tools import bore56,hole58,lineage70,replay59,replay63,table61
from tools import guard76
from tools.mixed55 import Experiment

# Stock height, blind X, depth, diameter, through X and diameter in mm.
CASES = dict(base=(25,-65,12,10,-30,10),move_first=(25,-60,12,10,-30,10),
             move_second=(25,-65,12,10,-25,10),deeper=(25,-65,16,10,-30,10),
             thicker=(30,-65,12,10,-30,10),wider=(25,-65,12,12,-30,10),
             wider_second=(25,-65,12,10,-30,14))


def build(case):
    h,x,z,d,u,v = CASES[case]
    return create(Block(180,100,h),Blind(x,-25,d,z),Through(u,-25,v),
                  Identity(1797811200,18001+list(CASES).index(case)))


def replay(e,ops):
    first = replay59.replay(e,ops[1])
    second = replay63.replay(e,ops[2])
    need(all(r[-1] for r in second['tails']),'through literal mismatch')
    values = first['program_matches']+second['program_matches']
    links = first['link_matches']+second['link_matches']
    entries = first['rows']+second['rows']
    return dict(values=values,links=links,
                value_exceptions=[r[0] for r in entries if not r[3]],
                link_exceptions=[r[0] for r in entries if not r[6]])


def check(raw):
    regions = read_regions(raw)
    cgm,history = regions[20].payload,regions[23].payload
    e = Experiment(raw)
    ops = e.run()['records']
    need(len(e.rows)==124 and [(t.kind,t.operation,t.result) for t in e.chain]==
         [('Pad',25,26),('Hole',64,65),('Hole',101,102)],'K18 layout')
    report = lineage70.trace(raw)
    programs = replay(e,ops)
    need(programs['values']==programs['links']==72,'Hole program mismatch')
    for op in (64,101):
        need(table61.evidence(e,op)['thread']['state']=='smooth','threaded control')
    ownership,_ = hole58.inspect(raw)
    need([v['count'] for v in ownership['holes']]==[33,31] and
         ownership['detached']==[[60,61,62,63],[97,98,99,100]],'private sketches or limits')
    dims = first_pad(cgm,history,{i:v.kind for i,v in e.rows.items()})['stored_mm']
    stock = Block(*dims)
    a,b = ops[1:]
    blind = Blind(*a['point']['xy'],a['diameter']['mm'],a['length']['mm'])
    through = Through(*b['point']['xy'],b['diameter']['mm'])
    need(b['length']['mm']==stock.height and b['length'].get('evidence')=='roster only'
         and b['section_points'][0]['xy'][0]==12,'through extent')
    physical = bore56.inspect(raw)
    need(len(physical['walls'])==2 and [q['lines'] for q in physical['holes']]==[2,1],
         'Hole sections')
    s,c,_ = read_graph(history)
    visible = [q for q in s.values() if q.flag]
    need([q.feature for q in visible]==[9,11,13,102] and
         regions[26].payload==roster([q.body for q in visible]),'visible result')
    book = objects(cgm)
    need(len(check_solid(cgm,s[54].body))==6,'Pad shell')
    shells = []
    for n,key in enumerate((110,166),1):
        reverse = {107,108,109,111} if n==1 else {107,108,109,164,165,168}
        flags = {int.from_bytes(c[j].details[-5:-1],'little'):int(j in reverse)
                 for j in s[key].nodes}
        shells.append(shell_check(book,s[key].body,stock,flags,n-1,n))
    # Limit exact comparison to this synthetic family.
    need(create(stock,blind,through,guard76.identity(regions,e))==raw,'not a canonical K18 build')
    return dict(sha256=sha256(raw).hexdigest(),stock_mm=dims,
                features=[dict(kind='Blind',**vars(blind)),dict(kind='Through',**vars(through))],
                programs=programs,topology=shells,lineage=report,native='untested')


if __name__=='__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['build','inspect'])
    parser.add_argument('file',type=Path)
    parser.add_argument('--case',choices=CASES,default='base')
    args = parser.parse_args()
    raw = build(args.case) if args.action=='build' else load(args.file)
    report = check(raw)
    if args.action=='build':
        publish(args.file,raw)
    print(json.dumps(report,indent=2,allow_nan=False))
