"""Experimental R21 Pad → flat blind Hole → separate Up To Last Hole."""
from functools import partial

from . import k1, k13
from .bore56 import Blind
from .cgm_pad import Journal
from .construct import Block
from .display import with_display
from .document import project
from .hole_spec import make_spec,modes
from .pocket import Pair,Plate
from .q2 import pack_result
from .scope import need
from .spec_stream import parse
from .through63 import Through


def through_history(scope,cell):
    """The through cutter inherits the already perforated entry cap."""
    scope(157,114,'second_section',[158,159,160])
    for k,name in enumerate(('edge0','vtx0','vtx1')):
        cell(158+k,157,'second_'+name,k+1)
    scope(161,101,'cut2_pad',range(162,166),[110,157])
    cell(162,161,'cut2_tface',parents=[48])
    cell(163,161,'cut2_bface',parents=[111])
    cell(164,161,'cut2_face1',0,[158],used=True)
    cell(165,161,'cut2_face0',0,[158],used=True)
    scope(166,102,'solid',[167,168,164,165,107,108,109,50,51,52,53],[161,110])
    cell(167,166,'cut2_ttrim',parents=[48],modified=True,used=True)
    cell(168,166,'cut2_btrim',parents=[111],modified=True)


def journal(block,blind,through):
    first = Plate(block,blind.diameter/2,blind.depth,blind.x,blind.y)
    last = Plate(block,through.diameter/2,None,through.x,through.y)
    need(not first.through,'first Hole must have a floor')
    pair = Pair((first,last))
    result = Journal()
    # Reuse the two-stage cylindrical cuts. Replace each temporary circle
    # subgraph with its own open ZX section before assigning references.
    pending = None
    prev = 0
    for row in k1.journal(pair).items:
        if row.name in ('cut_circle','cut2_circle'):
            second = row.name=='cut2_circle'
            pending = 'cut2_pad' if second else 'cut_pad'
            wire = Journal()
            k13.section(wire,through.section() if second else blind,through=second)
            prefix = 'second_' if second else ''
            previous = 0
            for item in wire.items:
                result.add(prefix+item.name,item.kind,[prefix+r for r in item.refs],item.data,
                           counted=item.counted,flags=item.flags,step=item.tag-previous)
                previous = item.tag
        if row.name==pending:
            pending = None
        if pending is None:
            refs = row.refs
            # The native entry plane lists the newest opening first.
            if row.name=='cut2_btrim':
                need(refs[2:]==('binner','cut2_binner'),'opening order')
                refs = refs[:2]+refs[2:][::-1]
            result.add(row.name,row.kind,refs,row.data,counted=row.counted,
                       flags=row.flags,step=row.tag-prev)
        prev = row.tag
    need(pending is None and {'section','second_section','cut_result','solid'}<=result.ids.keys(),
         'unsupported K18 journal')
    return result


def create(block,blind,through,identity):
    need(type(block) is Block and type(blind) is Blind and type(through) is Through,
         'expected Block, Blind and Through')
    blind.packets()
    through.section().packets()
    j = journal(block,blind,through)
    entries = project(identity,'K18.CATPart',(block,blind),check=parse,
                      make=partial(make_spec,second=through),product_id=identity.line_id+166)
    raw = pack_result(identity,entries,j,graph_builder=lambda c,s,a:k13.history(c,s,a,j),
                      mode_builder=modes)
    return with_display(raw,variant='curved')
