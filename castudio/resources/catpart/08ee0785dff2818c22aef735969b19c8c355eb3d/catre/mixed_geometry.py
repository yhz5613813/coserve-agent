"""Experimental R21 CGM and history for a centered Pocket then a through Hole."""
from dataclasses import replace

from . import k1, k13
from .cgm_pad import Journal
from .pocket import Pair, Plate
from .scope import need
from .through63 import Through


def journal(pocket,through):
    need(type(pocket) is Plate and not pocket.through and pocket.x==pocket.y==0
         and type(through) is Through,'expected centered blind Pocket and Through')
    section = through.section()
    section.packets()
    second = Plate(pocket.base,through.diameter/2,None,through.x,through.y)
    pair = Pair((replace(pocket,x=0.,y=0.),second))
    j = Journal()
    # Keep the first circular sketch. Replace only the second circle with
    # the Hole's open section before the Journal assigns reference distances.
    skip = False
    previous = 0
    for row in k1.journal(pair).items:
        if row.name=='cut2_circle':
            k13.section(j,section,through=True)
            skip = True
        if row.name=='cut2_pad':
            skip = False
        if not skip:
            refs = row.refs
            if row.name=='cut2_btrim':
                # Newest opening first, as in the two-Hole R21 prefix.
                need(refs[2:]==('binner','cut2_binner'),'opening order')
                refs = refs[:2]+refs[2:][::-1]
            j.add(row.name,row.kind,refs,row.data,counted=row.counted,
                  flags=row.flags,step=row.tag-previous)
        previous = row.tag
    need({'cut_sketch','cut_result','section','solid'}<=j.ids.keys() and
         'cut2_circle' not in j.ids,'unexpected K19 layout')
    return j


def _through(scope,cell,sketch_support,features,previous,faces):
    """Continue from the blind Pocket, retaining its two walls and floor."""
    ops = [(i,k) for i,k in features.items() if k in ('Pad','Pocket','Hole')]
    need(ops==[(25,'Pad'),(62,'Pocket'),(93,'Hole')] and previous==85 and len(faces)==9,
         'unexpected Pocket history')
    entry,wall1,wall2,floor,exit_face,*sides = faces
    # Follow the same two support gaps as the second Hole in K18.
    sketch_support(93,84,'cut2_')
    sketch_support(116,108,'sec_')
    scope(132,106,'section',[133,134,135])
    for n,name in enumerate(('edge0','vtx0','vtx1')):
        cell(133+n,132,name,n+1)
    scope(136,93,'cut2_pad',range(137,141),[previous,132])
    cell(137,136,'cut2_tface',parents=[exit_face])
    cell(138,136,'cut2_bface',parents=[entry])
    cell(139,136,'cut2_face1',0,[133],used=True)
    cell(140,136,'cut2_face0',0,[133],used=True)
    scope(141,94,'solid',[142,143,139,140,wall1,wall2,floor,*sides],[136,previous])
    cell(142,141,'cut2_ttrim',parents=[exit_face],modified=True,used=True)
    cell(143,141,'cut2_btrim',parents=[entry],modified=True)
    return 144


def history(cgm,spec,identity,j):
    return k1.graph(cgm,spec,identity,j,after_pockets=_through)
