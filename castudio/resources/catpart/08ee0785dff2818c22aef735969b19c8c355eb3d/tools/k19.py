"""Build and inspect experimental K19 documents. Dimensions are millimetres."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
from struct import unpack

from catre.check_document import read_regions
from catre.construct import Block
from catre.k19 import create,modes
from catre.mounting_io import load,publish
from catre.pocket import Plate
from catre.product import Identity
from catre.scope import need,read_graph
from catre.through63 import Through

# Thickness, pocket diameter, pocket depth, Hole X, Hole Y and Hole diameter.
CASES = dict(base=(25,30,10,-55,-25,10),thicker=(30,30,10,-55,-25,10),
             deeper=(25,30,16,-55,-25,10),wider=(25,36,10,-55,-25,10),
             move=(25,30,10,-50,-25,10),larger_hole=(25,30,10,-55,-25,14),
             same_diameter=(25,20,10,-55,-25,20),short_stock=(11,30,10,-55,-25,10))


def build(case):
    h,d,z,x,y,b = CASES[case]
    pocket = Plate(Block(180,100,h),d/2,z)
    return create(pocket,Through(x,y,b),Identity(1797811200,19001+list(CASES).index(case)))


def read(raw,*,positioned=False):
    """Recover a canonical K19 or K20 design and verify its three stored solids."""
    from catre.centered import scene_links, _root_refs
    from catre.cgm_check import objects, check_solid
    from catre.display import validate_cache
    from catre.k4 import shell_check
    from catre.radius import verify_radius
    from catre.results import roster
    from catre.scope import first_pad
    from catre.sketch_dimension import verify_dimensions
    from catre.spec_stream import parse
    from tools import bore56,lineage70,pocket73,replay63,table61,update57
    from tools.mixed55 import Experiment

    regions = read_regions(raw)
    cgm,history = regions[20].payload,regions[23].payload
    e = Experiment(raw)
    label = 'K20' if positioned else 'K19'
    need(len(e.rows)==(120 if positioned else 116) and [(v.kind,v.operation,v.result,v.sketch) for v in e.chain]==
         [('Pad',25,26,15),('Pocket',62,63,55),('Hole',93,94,106)],'expected '+label)
    if positioned:
        from tools.key80 import bindings
        from tools.solver77 import ordinals
        bindings(e.s)
        need([v for _,v,_,_ in ordinals(e)]==list(range(1,12)),'K20 constraint ordinals')
    rec = e.run()['records'][-1]
    _root_refs(e.s,93)
    need(e.fields(3)['_FtrList']==[15,25,55,62,93] and modes(e.s)==regions[30].payload,
         'body or mode vectors')
    limit = e.link(93,'EndLimit','SimpleLimit')
    init = update57.tagged(e,limit,'Init')
    need(e.fields(limit)['Init']==(93,'ResultIN') and init['oid']==e.node(63,'Solid').ident
         and init['tag']=='d4','end limit predecessor')
    tags = table61.evidence(e,93)
    need(tags['thread']['state']=='smooth' and tags['limit']['ea']==96,'through signature')
    program = replay63.replay(e,rec,positioned=positioned)
    need(program['program_matches']==program['link_matches']==(39 if positioned else 35) and
         all(r[-1] for r in program['tails']),'through program')

    width,length = verify_dimensions(e.s,e.rows,e.w,15,centered=True)
    height = e.length(e.link(25,'EndLimit','Limit'),'Length','Length')
    stock = Block(e.node(width-1,'LENGTH').value,e.node(length-1,'LENGTH').value,height['mm'])
    dims = first_pad(cgm,history,{i:v.kind for i,v in e.rows.items()})['stored_mm']
    need(dims==[stock.width,stock.depth,stock.height],'Pad dimensions')
    need(rec['length']['mm']==e.node(91,'LENGTH').value==stock.height and
         rec['length'].get('evidence')=='roster only' and program['section_mm']==12,'through length')
    profile = pocket73.trace(raw)
    radius = verify_radius(e.s,parse(e.s),e.nodes,sk=55)
    need(radius['stored']==profile['radius_mm'] and profile['center_mm']==[0,0],'Pocket center')
    pocket = Plate(stock,radius['stored'],profile['depth_mm'])
    hole = Through(*rec['point']['xy'],rec['diameter']['mm'])
    walls = bore56.trims(raw)
    need(len(walls)==2 and sum(w['xy']==rec['point']['xy'] for w in walls)==1,'through center')
    need(bore56.inspect_hole(e,rec,walls)['lines']==1,'through trim')
    stage, = lineage70.trace(raw,after_pocket=True)['stages']
    kept = {profile['floor'],*(wall for _,wall in profile['walls'])}
    need(kept<=set(stage['carried']) and [r['old'] for r in stage['replacements']]==
         [48,profile['entry'][1]],'lost Pocket faces')

    scopes,cells,_ = read_graph(history)
    visible = [s for s in scopes.values() if s.flag]
    need([s.feature for s in visible]==[9,11,13,94] and
         regions[26].payload==roster([s.body for s in visible]),'visible Solid')
    book = objects(cgm)
    need(len(check_solid(cgm,scopes[54].body))==6,'Pad shell')
    shells = []
    for n,key,reverse in [(1,85,{82,83,84,86}),(2,141,{82,83,84,139,140,143})]:
        bits = {int.from_bytes(cells[i].details[-5:-1],'little'):int(i in reverse)
                for i in scopes[key].nodes}
        shells.append(shell_check(book,scopes[key].body,stock,bits,n-1,n))
    need(validate_cache(raw,regions),'missing display')
    scene_links(read_regions(regions[36].payload)[12].payload,history,94)
    _,nonce,epoch,_ = unpack('<4I',bytes.fromhex(regions[2].name[1:]))
    ident = Identity(epoch,nonce,line_id=e.node(21,'2DLine').ident)
    need(create(pocket,hole,ident,positioned=positioned)==raw,'noncanonical '+label+' document')
    report = dict(sha256=sha256(raw).hexdigest(),stock_mm=dims,
                  features=[dict(kind='Pocket',diameter=2*pocket.radius,depth=pocket.depth),
                            dict(kind='Through',**vars(hole))],
                  pocket=profile,hole=stage,topology=shells,native='untested')
    if positioned:
        report['features'][1]['kind'] = 'PositionedThrough'
        report['position'] = rec['offsets']
        report['point'] = rec['point']
    return pocket,hole,ident,report


def check(raw):
    return read(raw)[-1]


def height_fields(raw):
    """Absolute half-open file ranges and numeric rule, after canonical input validation."""
    from catre.height75 import geometry_slots, encode
    from tools.mixed55 import Experiment
    regions = read_regions(raw)
    e = Experiment(raw)
    spans = {}
    for i in (29,91,97):
        n = e.node(i,'LENGTH')
        need(n.payload is not None and e.s[n.payload-1]==230,'height encoding')
        start = e.base+n.payload
        spans[start] = (start+8,'height',16,i)
    for offset,(tag,kind,rule) in geometry_slots(regions[20].payload,regions[23].payload).items():
        start = regions[20].offset+offset
        spans[start] = (start+len(encode(rule,1)),rule,20,tag)
    return spans


def edit_height(raw,height,*,positioned=False):
    """Change three spec doubles and the reachable CGM fields, then rebuild only the display."""
    from dataclasses import replace
    from catre.display import uncached,with_display
    from catre.height75 import encode
    pocket,hole,identity,_ = read(raw,positioned=positioned)
    new = replace(pocket,base=replace(pocket.base,height=height))
    need(not new.through,'Pocket floor must remain inside stock')
    before = read_regions(raw)
    patched = bytearray(raw)
    stop = 0
    for start,(end,rule,region,_) in sorted(height_fields(raw).items()):
        entry = before[region]
        need(stop<=start and entry.offset<=start<end<=entry.offset+len(entry.payload)
             and raw[start:end]==encode(rule,pocket.base.height),'height source mismatch')
        patched[start:end] = encode(rule,height)
        stop = end
    edited = with_display(uncached(read_regions(bytes(patched))),variant='curved')
    after = read_regions(edited)
    cache = after[36]
    need(cache.offset==before[36].offset and len(cache.payload)==len(before[36].payload),
         'variable display layout')
    patched[cache.offset:cache.offset+len(cache.payload)] = cache.payload
    need(edited==patched,'changed an unrelated byte')
    need(edited==create(new,hole,identity,positioned=positioned),'height patch differs from cold build')
    return edited


def main():
    from catre.mounting_io import number
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest='action',required=True)
    build_cli = commands.add_parser('build')
    build_cli.add_argument('output',type=Path)
    build_cli.add_argument('--case',choices=CASES,default='base')
    commands.add_parser('inspect').add_argument('file',type=Path)
    change = commands.add_parser('height')
    change.add_argument('file',type=Path)
    change.add_argument('output',type=Path)
    change.add_argument('mm',type=number)
    args = cli.parse_args()
    raw = build(args.case) if args.action=='build' else load(args.file)
    if args.action=='height':
        raw = edit_height(raw,args.mm)
    report = check(raw)
    if args.action!='inspect':
        publish(args.output,raw)
    print(json.dumps(report,indent=2,allow_nan=False))


if __name__=='__main__':
    main()
