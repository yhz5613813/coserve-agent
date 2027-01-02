"""R21 experiment. A centered blind circular Pocket followed by an Up To Last Hole."""
from dataclasses import replace
from functools import partial

from . import mixed_geometry
from .body_modes import modes
from .construct import frame, specification, vocabulary
from .display import with_display
from .document import project
from .foundation import PREFIX, prefix
from .hole_fields import WORDS
from .hole_links import remap
from .hole_spec import _append, hide_sketches
from .links import references
from .pocket import pocket_rows
from .q2 import pack_result
from .scope import need
from .spec_stream import assemble, dictionary, parse, ref
from .through63 import through_programs


def make_spec(part, *, identity, positioned=False):
    pocket,hole = part
    extra = ('Sketch_Block','Pad_Block','Sketch_Circle','2DCircle','Circle','Pocket',
             'Pocket_Circle','Depth','Center','Radius','CstAttr_Dimension','CstAttr_DimensionAxis')
    if positioned:
        extra += ('Offset',)
    words = tuple(dict.fromkeys(PREFIX+vocabulary(False)+extra+WORDS))
    words = tuple('Bore_Through' if w=='Bore_Blind' else w for w in words)
    base,root = identity({w:52+i for i,w in enumerate(words)})
    base = replace(base,stamp=base.stamp-300)
    # The first 81 entities follow the constrained K5.10 circle layout.
    circle = replace(base,serial=61,ident=base.ident+34,stamp=base.stamp+90)

    def serial(i):
        return i+29 if i>=53 else {25:62,26:63}.get(i,i)

    def oid(i):
        if i==9:
            return root.plane_base
        if i in (25,26):
            return circle.ident+48+(i-25)
        # Keep the hole's private identifiers above all Pocket allocations.
        return base.ident+{64:140,65:141}.get(i,i+40)

    members = [(15,base.ident+39),(25,base.ident+48),(55,circle.ident+39),
               (62,oid(25)),(93,oid(64))]
    root = replace(root,feature_count=3,current_index=len(members)-1,result=oid(65))
    objects = list(prefix(base,root).values())
    objects.extend(specification(pocket.base,base,'Sketch_Block','Pad_Block',
                                 base.stamp-13,base.group,shared=True,axis_constraints=True,
                                 dimensions=True,centered=True).values())
    objects.extend(specification(pocket.tool(),circle,'Sketch_Circle','Pocket_Circle',
                                 circle.stamp-13,circle.group,previous=base,
                                 plane_id=root.plane_base,radial=True,
                                 radial_ordinal=9 if positioned else 5).values())
    links = references(base,root,members,centered_base=True)+pocket_rows(circle,radial=True)
    need(len(objects)==len(links)==81,'unexpected Pocket prefix')

    def word(k):
        return ref(words,'Bore_Through' if k=='Bore_Blind' else k)

    section = hole.section()
    packets = {k:v[:-1] for k,v in section.packets().items()}
    rows,fields,edges = through_programs(word,oid,packets,bind_mode=positioned)
    if positioned:
        from .position20 import bind
        bind(word,oid,rows,fields,edges)
    edges = {i:(remap(b''.join(parts),words,serial),) for i,parts in edges.items()}
    for i,ordinal in {53:3,77:4,86:5,87:6}.items():
        row = rows[i]
        rows[i] = (*row[:3],ordinal,*row[4:])
    # Type indices follow first occurrence. The Pocket adds four before the Hole.
    classes = ('HoleLimit','HoleLimitType','ANGLE','Hole','SimpleLimit','SweepLimitType','String')
    known = {'Boolean':25,'PRTSketch':10,'SolveManager':11,'SketchSupport':12,
             '2DAxis_Origin':13,'2DAxis_HDirection':14,'2DAxis_VDirection':15,
             '2DLine':16,'Solid':18,'LENGTH':21,'2DPoint':26,'MFparameter':28,'ConstraintDYS':27}
    known.update({name:33+n for n,name in enumerate(classes)})
    _append(objects,links,replace(base,stamp=base.stamp+90),known,word,oid,pocket.base,
            section,rows,fields,edges,through=True,translate=serial)
    need(len(objects)==len(links)==(120 if positioned else 116),'unexpected mixed chain')
    payload = assemble(frame(4,b''.join(objects)+b'\xde')+frame(8,b''.join(links))+dictionary(words))
    return hide_sketches(payload,(82,106))


def create(pocket,through,identity,*,positioned=False):
    j = mixed_geometry.journal(pocket,through)
    name = 'K20.CATPart' if positioned else 'K19.CATPart'
    entries = project(identity,name,(pocket,through),check=parse,make=partial(make_spec,positioned=positioned),
                      product_id=identity.line_id+146)
    raw = pack_result(identity,entries,j,graph_builder=lambda c,s,a:mixed_geometry.history(c,s,a,j),
                      mode_builder=modes)
    return with_display(raw,variant='curved')
