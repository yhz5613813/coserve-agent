"""Experimental single-block R21 probe, generated without a template or preview."""
from dataclasses import replace
from hashlib import sha256
from .archive import Entry,pack
from .document import Container,project,records,tolerances
from .properties import storage
from .results import cgm_stream,scope_stream,roster,modes,see_flags,layers
from .cgm_pad import pad_journal
from .cgm_check import check_solid
from .check_document import read_regions
from .r21_trial import dimensions
from .spec_stream import parse
from .scope import read_graph,first_pad,need,named_stream,allocations


BASE=[('AppliCont','CATContainer',0x3d),('CATCompoundCont','CATContainer',0x40),
      ('CATProdCont','CATFeatCont',0x42),('CATPrtCont','CATProdCont',0x51)]
EXTRA=[('CGMGeom',0x53),('CATMFBRP',0x56),('CATSeeBodyCont',0x58),
       ('CATBRepModeContainer',0x5a),('CATStdCont',0x6c)]


def create_q2(block,identity):
    entries=project(identity,'Q2.CATPart',block)
    return pack_result(identity,entries,pad_journal(block))


def pack_result(a,entries,j,*,graph_builder=scope_stream,mode_builder=modes):
    spec=entries[14].payload
    need(spec[:4]==b'OSMX','part stream')
    idx,raw=records([Container(n,p,a.uid(k)) for n,p,k in BASE]+
                    [Container(n,'CATContainer',a.uid(k)) for n,k in EXTRA])
    for i,buf in enumerate([tolerances(idx,raw),idx,raw],3):
        entries[i]=replace(entries[i],payload=buf)
    end=entries[-4:]
    entries=entries[:-4]
    epoch=a.epoch+a.elapsed
    uid=replace(a,epoch=epoch).uid(0x100)
    cgm=cgm_stream(j,epoch,uid)
    graph=graph_builder(cgm,spec,a)
    visible=[s.body for s in read_graph(graph)[0].values() if s.flag]
    payloads=(cgm,graph,roster(visible),mode_builder(spec),layers())
    for (name,k),data in zip(EXTRA,payloads,strict=True):
        label=a.label(k)
        parent=len(entries)+2
        meta=storage(name,name,[a.uid(k)])
        if name=='CATMFBRP':
            # Eight-byte strings have a distinct short form in this registration.
            meta=meta.replace(b'4\x08CATMFBRP',b' CATMFBRP')
        entries.extend([Entry(label,3),Entry('Cont_'+label,parent,data),
                        Entry('CATStorageProperty',parent,meta,3)])
        if name=='CATSeeBodyCont':
            entries.append(Entry('CATPropertySets',parent,see_flags(),3))
    return pack(entries+end,entries[0].name,(epoch+11644473600)*10_000_000)


def verify_q2(b):
    regions=read_regions(b)
    from .display import validate_cache
    cached=validate_cache(b,regions)
    spec=regions[16].payload
    s=parse(spec)
    block=dimensions(spec,s)
    need(len(s.rows)==52,'scope family')
    features={r.serial:r.kind for r in s.rows}
    slots={}
    for seq in (11,15,19,22,25,29,32):
        label=regions[seq].name
        uid=b''.join(int(el,16).to_bytes(4,'big') for el in label.split('_'))
        need(len(uid)==16 and regions[7].payload.count(uid)==1,'directory UID')
        payload,spans=named_stream(b,uid)
        need(payload==regions[seq+1].payload and uid in regions[seq+2].payload,'registration')
        slots[seq]=payload
    cgm,g=slots[19],slots[22]
    ss,cc,_=read_graph(g)
    need(len(ss)==10 and len(cc)==37,'graph sizes')
    need([features.get(row.feature) for row in ss.values() if row.flag]==
         ['GSMPlane']*3+['Solid'],'visible features')
    visible=[r.body for r in ss.values() if r.flag]
    need(slots[25]==roster(visible) and slots[29]==modes(spec),'parallel lists')
    report=first_pad(cgm,g,features)
    need([block.width,block.depth,block.height]==report['stored_mm'],'stale dimensions')
    faces=check_solid(cgm,visible[-1])
    points={p for face in faces for p in face}
    expected={(x,y,z) for x in (-block.width/2,block.width/2)
              for y in (-block.depth/2,block.depth/2) for z in (0.,block.height)}
    need(points==expected,'unexpected physical corners')
    return dict(sha256=sha256(b).hexdigest(),bytes=len(b),regions=len(regions),
                spec_objects=len(s.rows),scopes=len(ss),nodes=len(cc),visible=visible,
                records=len(list(allocations(cgm))),polygons=faces,
                geometry_check=report,catia_tested=False,display_cache=cached)
