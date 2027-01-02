"""H-048. Bounded synthetic R21 Pad, rectangular recess and disjoint XY circle pockets."""
from dataclasses import asdict
from hashlib import sha256
import json
from math import pi
from struct import unpack, error as StructError

from .assembly import indexed
from .centered import _root_refs, scene_links
from .cgm_check import check_solid, face_cycles, objects
from .check_document import read_regions
from .circle_check import read_cylinder
from .construct import Block
from .design import Design, Operation, Sketch
from .display import with_display
from .mounting_io import MAX_BYTES, number
from .document import project
from .foundation import compact
from .graph import decode
from .k1 import graph, journal
from .k4 import shell_check
from .k5 import read_mounting_prefix
from .incidence import join
from .lineage import confirmed, serial_fields
from .pocket import MountingPlate, Plate, Window, make_spec, modes, read_profile
from .product import Identity
from .q2 import pack_result
from .results import roster
from .scope import need, read_graph
from .sketch_plane import require_local, separate_profile
from .spec_stream import parse, ref


def model(design, *, radial_chain=False, positioned=False):
    ops = design.operations
    need(3 <= len(design.sketches) == len(ops) <= 8 and
         [o.kind for o in ops] == ['Pad']+['Pocket']*(len(ops)-1),
         'expected a Pad, a recess and one to six circle Pockets')
    profiles = [design.sketches[o.sketch] for o in ops]
    need([s.shape for s in profiles] == ['rectangle']*2+['circle']*(len(ops)-2)
         and all(s.support == 'XY' for s in profiles), 'expected two rectangles then XY circles')
    stock, recess, *holes = profiles
    need(stock.x == stock.y == recess.x == recess.y == 0, 'centered rectangles required')
    base = Block(*stock.dimensions, ops[0].length)
    window = Window(base, Block(*recess.dimensions, ops[1].length))
    circles = tuple(Plate(base, sk.dimensions[0], op.length, sk.x, sk.y)
                    for sk,op in zip(holes,ops[2:],strict=True))
    return MountingPlate((window, *circles), radial_chain, positioned)


def parse_design(text):
    """Resolve source-only rules. No native formula or Hole feature is claimed."""
    def unique(pairs):
        obj = dict(pairs)
        need(len(obj) == len(pairs), 'duplicate JSON key')
        return obj

    need(isinstance(text,str) and len(text)<=MAX_BYTES,'bounded JSON text required')
    try:
        doc = json.loads(text,object_pairs_hook=unique,parse_float=number,parse_constant=number)
    except RecursionError as exc:
        raise ValueError('excessive JSON nesting') from exc
    need(type(doc) is dict and type(doc.get('operations')) is list and
         type(doc.get('sketches')) is list and 3 <= len(doc['operations']) == len(doc['sketches']) <= 8,
         'one sketch per operation, three to eight operations')
    ops = doc['operations']
    need(all(type(o) is dict and o.get('kind') in ('Pad','Pocket') for o in ops), 'operation')
    pads = [o for o in ops if o['kind'] == 'Pad']
    need(len(pads)==1, 'one Pad required')
    height = pads[0].get('length')
    need(type(height) in (float,int) and .01 <= height <= 100000, 'invalid Pad length')
    for o in ops:
        need(sum(k in o for k in ('length','roof_mm','through')) == 1, 'choose one limit')
        if 'roof_mm' in o:
            roof = o.pop('roof_mm')
            need(type(roof) in (float,int) and .01 <= roof < height, 'invalid roof')
            o['length'] = height-roof
        if 'through' in o:
            need(o.pop('through') is True, 'expected through=true')
            o['length'] = height
    for sk in doc['sketches']:
        need(type(sk) is dict and type(sk.get('dimensions')) is list, 'dimensions')
    try:
        design = Design.from_dict(doc)
        model(design)
        return design
    except (TypeError, KeyError, OverflowError) as exc:
        raise ValueError('invalid construction graph') from exc


def resolved(part):
    window, *circles = part.cuts
    base, cut = part.base, window.cutter
    profiles = [Sketch('outline','rectangle',(base.width,base.depth)),
                Sketch('window','rectangle',(cut.width,cut.depth))]
    names = ['base','recess']
    for letter,c in zip('ABCDEF',circles):
        profiles.append(Sketch('bore'+letter,'circle',(c.radius,),c.x,c.y))
        names.append('cut'+letter)
    ops = []
    lengths = [base.height,cut.height]+[c.depth for c in circles]
    for sk,name,d in zip(profiles,names,lengths,strict=True):
        ops.append(Operation(name, 'Pocket' if ops else 'Pad', sk.name,
                             ops[-1].output if ops else None, d))
    return Design(profiles, ops)


def read_spec(spec):
    from .radius import DIM, verify_radius
    stream = parse(spec)
    radial_chain = DIM in stream.kinds
    positioned = 'Offset' in stream.words
    window = read_mounting_prefix(spec, radial_chain=radial_chain, positioned=positioned)
    rows = {r.serial:r for r in stream.rows}
    nodes = {i:decode(spec,r.offset,r.end,stream.words) for i,r in rows.items()}
    w = stream.words
    sketches = [r.serial for r in stream.rows if r.kind=='PRTSketch']
    operations = [r.serial for r in stream.rows if r.kind in ('Pad','Pocket')]
    need(len(sketches)==len(operations) and operations[:2]==[25,65], 'feature counts')
    last = operations[-1]
    _root_refs(spec,last)
    body,tail = indexed(rows[3].data,w,'_FtrList')
    key = ref(w,'ResultOUT')
    need(body == [(i,nodes[i].ident) for i in [15,*operations,*reversed(sketches[1:])]] and
         tail == key+b'\xfd'+compact(last)+key, 'result and body order')

    def check(i, label, dest):
        need(nodes[i].refs[label] == nodes[dest].ident, 'object link ' + label)

    check(3,'ResultOUT',last+1)
    check(5,'ResultIN',last+1)
    cuts = [window]
    previous = 65
    for sk,op in zip(sketches[2:],operations[2:],strict=True):
        fields = serial_fields(rows[op],w)
        need(rows[op].kind == 'Pocket' and fields['ResultIN'] == (previous,'ResultOUT')
             and fields['Profile'] == op+8 and fields['EndLimit'] == op+2
             and fields['ResultOUT'] == op+1, 'circle history')
        for src,k,dst in [(op,'ResultIN',previous+1),(op,'ResultOUT',op+1),
                          (op,'Profile',op+8),(op+8,'ProfileList',sk),(op,'EndLimit',op+2),
                          (op+2,'Length',op+4),(sk,'SolveManager',sk+1),
                          (sk+1,'AbsoluteAxis',sk+2),(sk+2,'GenerElts',9)]:
            check(src,k,dst)
        profile,tail = indexed(rows[op+8].data,w,'ProfileList')
        members = [sk+1,sk+2,sk+6]
        if radial_chain:
            members.append(sk+24)
            position = None
            if positioned:
                from .position import verify_position
                position = verify_position(spec,stream,nodes,sk)
                members.extend([position['point'],*(item['constraint'] for item in position['axes'])])
            verify_radius(spec,stream,nodes,sk=sk,free_center=True,position=position)
        need(profile == [(sk,nodes[sk].ident)] and not tail and
             serial_fields(rows[sk],w)['_FtrList'] == members, 'sketch ownership')
        radius,x,y = read_profile(spec, rows[sk+6])
        limit = nodes[op+4]
        need(limit.role == 'Depth' and 0 < limit.value <= window.base.height, 'circle depth')
        cuts.append(Plate(window.base, radius, limit.value, x, y))
        previous = op
    return MountingPlate(tuple(cuts),radial_chain,positioned)


def _box(cgm, scope, block):
    points = {p for poly in check_solid(cgm,scope.body) for p in poly}
    need(points == {(x,y,z) for x in (-block.width/2,block.width/2)
                    for y in (-block.depth/2,block.depth/2) for z in (0.,block.height)},
         'stored prism differs from sketch')


def stages(part, spec, cgm, history):
    chain = confirmed(spec,history)
    paths = join(spec,history)
    need(len(chain)==len(paths)==1+len(part.cuts) and
         [(s.operation,s.sketch,s.result) for s in chain] ==
         [(p['feature']['serial'],p['sketch']['serial'],p['solid']) for p in paths], 'scope history')
    scopes,cells,_ = read_graph(history)
    by = {v.feature:v for v in scopes.values()}
    n = len(part.cuts)-1
    need(len(by)==len(scopes)==17+7*n and len(cells)==60+19*n+sum(c.through for c in part.cuts),
         'scope counts')
    book = objects(cgm)

    def tag(i):
        return int.from_bytes(cells[i].details[-5:-1],'little')

    prev = by[26]
    _box(cgm,prev,part.base)
    for sk in (15,55):
        require_local(book,by[sk+2].body,by[sk].body)
    top,bottom = prev.nodes[:2]
    faces = {tag(i):int(i==bottom) for i in prev.nodes}
    volume = part.base.width*part.base.depth*part.base.height
    reports = []
    sides = []
    through = 0
    for index,(cut,step) in enumerate(zip(part.cuts,chain[1:],strict=True)):
        sk,tool,result = (by[i] for i in (step.sketch,step.operation,step.result))
        need(tool.inputs==(prev.serial,sk.serial) and result.inputs==(tool.serial,prev.serial),
             'scope ancestry')
        need([cells[i].parents for i in tool.nodes] ==
             [(),*((v,) for v in reversed(sk.nodes)),()], 'cutter ancestry')
        tags = list(map(tag,tool.nodes))
        if index==0:
            b = cut.cutter
            _box(cgm,tool,b)
            removed = b.width*b.depth*b.height
            sides.append(4)
        else:
            c = read_cylinder(cgm,sk.body,tool.body,None,list(map(tag,sk.nodes)),
                              [tags[i] for i in (3,0,1,2)])
            need((c['radius'],c['height'],*c['center']) == (cut.radius,cut.depth,cut.x,cut.y),
                 'CGM circle placement')
            removed = pi*cut.radius**2*cut.depth
            sides.append(2)
        changed = [bottom,top] if cut.through else [bottom]
        for j,old in enumerate(changed):
            new = result.nodes[j]
            need(cells[new].parents==(old,) and cells[new].owner==result.serial,'trim lineage')
            contours = face_cycles(book,tag(new))
            (surface,loop), = face_cycles(book,tags[-1 if j else 0])
            rim = reversed(loop) if index==0 else loop
            need(contours[:-1]==face_cycles(book,tag(old)) and
                 contours[-1]==(surface,[(e,v,u,c,2) for e,u,v,c,_ in rim]),'rim inheritance')
            faces[tag(new)] = faces.pop(tag(old))
        bottom = result.nodes[0]
        if cut.through:
            top = result.nodes[1]
        new_faces = tool.nodes[1:-1] if cut.through else tool.nodes[1:]
        faces.update({tag(n):1 for n in new_faces})
        inherited = (set(prev.nodes)-set(changed)) | set(new_faces)
        need(set(result.nodes[len(changed):])==inherited and len(result.nodes)==len(faces)
             and set(map(tag,result.nodes))==set(faces),'inherited cells')
        through += int(cut.through)
        topology = shell_check(book,result.body,part.base,faces,through,index+1,sides=sides)
        volume -= removed
        reports.append(dict(operation=step.operation, sketch=step.sketch, solid=step.result,
                            expected_mm3=volume, removed_mm3=removed, topology=topology))
        prev = result
    return reports


def inspect(raw):
    """Strict generated-layout reader, not a general CATPart importer."""
    need(isinstance(raw,(bytes,bytearray)) and 0<len(raw)<=MAX_BYTES,'bounded mounting bytes required')
    try:
        return _inspect(bytes(raw))
    except (StructError,KeyError,IndexError,TypeError,AttributeError,ArithmeticError,RecursionError) as exc:
        raise ValueError('unsupported mounting encoding') from exc


def _inspect(raw):
    r = read_regions(raw)
    need(len(r)==40 and r[2].name.startswith('.'), 'cached R21 document required')
    spec,cgm,history = (r[i].payload for i in (16,20,23))
    part = read_spec(spec)
    host,nonce,epoch,slot = unpack('<4I',bytes.fromhex(r[2].name[1:]))
    need((host,slot)==(0x56c00008,0x3b), 'unsupported document family')
    uid = Identity(epoch,nonce)
    need(make_spec(part,identity=uid.sketch)==spec, 'noncanonical generated specification')
    # Rebuild from the specification and identity only. Reusing raw payloads here
    # allowed incidental modifications in the stored history and auxiliary streams.
    expected = _render(part,uid)
    if raw!=expected:
        clean = read_regions(expected)
        need(cgm==clean[20].payload,'CGM circle placement or geometry mismatch')
        need(history==clean[23].payload,'noncanonical history')
        need(r[36].payload==clean[36].payload,'stale curved display')
        raise ValueError('noncanonical mounting document')
    checks = stages(part,spec,cgm,history)
    final = checks[-1]['solid']
    visible = [s for s in read_graph(history)[0].values() if s.flag]
    need([s.feature for s in visible]==[9,11,13,final] and r[30].payload==modes(spec) and
         r[26].payload==roster([s.body for s in visible]), 'visible solids')
    links = scene_links(read_regions(r[36].payload)[12].payload,history,final)
    report = dict(bytes=len(raw), sha256=sha256(raw).hexdigest(),
        stock=asdict(part.base), scene=links, stages=checks, catia_tested=False)
    if part.radial_chain:
        from .radius import observations
        report['radius_dimensions'] = observations(spec,r[16].offset)
        need(len(report['radius_dimensions'])==len(part.cuts)-1,'missing radius observations')
    if part.positioned:
        from .position import offsets
        report['positions'] = offsets(spec,r[16].offset)
    return resolved(part), report


def _render(part,uid):
    n = len(part.cuts)-1
    name = 'K9.CATPart' if n==2 and all(c.through for c in part.cuts[1:]) else 'K10.CATPart'
    if part.positioned:
        name = "K12.CATPart"
    elif part.radial_chain:
        name = "K11.CATPart"
    entries = project(uid,name,part,check=read_spec,make=make_spec,
                      product_id=uid.line_id+110+27*n)
    j = separate_profile(journal(part),part.cuts[0].cutter)
    plain = pack_result(uid,entries,j,graph_builder=lambda c,s,a:graph(c,s,a,j),mode_builder=modes)
    return with_display(plain,variant='curved')


def compile_design(design, uid, *, radial_chain=False, positioned=False):
    mode = dict(radial_chain=radial_chain or positioned,positioned=positioned)
    part = model(design,**mode)
    raw = _render(part,uid)
    other,report = inspect(raw)
    need(model(other,**mode)==part, 'readback differs from requested design')
    return raw,report
