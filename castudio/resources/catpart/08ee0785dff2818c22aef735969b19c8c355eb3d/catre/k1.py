"""Experimental R21 XY plate and circular or rectangular subtractions."""
from struct import pack
from dataclasses import replace
from .cgm_pad import Journal,axes,support,body,bounds,pad_journal
from . import cgm_pad
from .cgm_circle import profile,cylinder_shell
from .pocket import Plate,Pair,Mixed,MountingPlate,Window,make_spec,read_plate,modes
from .document import project
from .scope import need,allocations,rect_links
from .spec_stream import parse
from .q2 import pack_result
from .properties import blob
from .archive import SHORT,LE


def journal(part):
    j=pad_journal(part.base)
    # The first result is retained in history. Only the cut result is visible.
    j.ids['base_result']=j.ids.pop('solid')
    j.items[-1]=replace(j.items[-1],name='base_result')
    cuts=part.cuts if isinstance(part,(Pair,Mixed,MountingPlate)) else (part,)
    holes={'b':[],'t':[]}
    caps={'b':'face4','t':'face5'}
    inherited=[]
    for i,cut in enumerate(cuts):
        prefix='cut_' if not i else f'cut{i+1}_'
        last=i==len(cuts)-1
        append_cut(j,cut,prefix,holes,caps,inherited,last)
    return j


def append_cut(j,part,prefix,holes,caps,inherited,last):
    # The pad and every intermediate result keep their own unchanged shell.
    mark='' if prefix=='cut_' else prefix
    cut=Journal()
    support(cut,'support',0xee,step=34)
    rectangular=isinstance(part,Window)
    if rectangular:
        tool=part.cutter
        cgm_pad.profile(cut,tool.width/2,tool.depth/2)
        cgm_pad.shell(cut)
        cgm_pad.geometry(cut,tool)
    else:
        axes(cut)
        profile(cut,part.radius,part.x,part.y)
        cylinder_shell(cut,part.radius,part.tool().height,part.x,part.y)
    prev=0
    for row in cut.items:
        # The cutter shares the upper plane only for a through cut.
        if row.name=='solid' or (row.name=='top' and part.through):
            continue
        def target(name):
            if rectangular and name=='supportplane' and (row.name.startswith('skc') or row.name in ('face4','loop4')):
                return name
            if (name=='top' and part.through) or (name=='supportplane' and row.name in ('bcap','bface','bloop')):
                return name
            return prefix+name
        j.add(prefix+row.name,row.kind,[target(t) for t in row.refs],row.data,
              counted=row.counted,flags=row.flags,step=row.tag-prev)
        prev=row.tag
    for p,surf,n in [('b','supportplane','4'),('t','top','5')]:
        if p=='t' and not part.through:
            continue
        cap=prefix+p+'cap'
        inner=mark+p+'inner'
        if rectangular:
            curves='skc' if p=='b' else 'topc'
            pairs=[(prefix+curves+str(k),prefix+p+'e'+str(k)) for k in reversed(range(4))]
        else:
            pairs=[(cap,prefix+p+'e0'),(cap,prefix+p+'e1')]
        senses=sum(2<<(3*k) for k in range(len(pairs)))
        size=(3*len(pairs)+7)//8
        j.add(inner,98,[v for pair in pairs for v in pair]+[surf],
              bytes((128+len(pairs),0x50))+senses.to_bytes(size,'little')+bytes(2),counted=True)
        holes[p].append(inner)
        caps[p]=mark+p+'trim'
        j.add(caps[p],95,[surf,'loop'+n,*holes[p]],b'\1\0',counted=True)
    faces=[prefix+'face0',caps['t'],prefix+'face1','face0','face1','face2','face3',caps['b']]
    added=[prefix+'face0',prefix+'face1']
    if rectangular:
        extra=[prefix+'face2',prefix+'face3']
        faces.extend(extra)
        added.extend(extra)
    if not part.through:
        roof=prefix+('face5' if rectangular else 'tface')
        added.append(roof)
        faces.append(roof)
    faces.extend(inherited)
    inherited.extend(added)
    reverse=set(inherited)|{caps['b']}
    need(6<=len(faces)<=26 and len(set(faces))==len(faces),'unsupported shell')
    signs=sum(1<<(i+4) for i,name in enumerate(faces) if name in reverse)
    width=(len(faces)+4+7)//8
    control=(signs|1).to_bytes(width,'little')+b'\xff\xff'
    j.add(mark+'result_shell',97,faces,control,counted=True)
    j.add(mark+'result_region',96,[mark+'result_shell'],counted=True)
    j.add(mark+'result_domain',101,[mark+'result_region'],pack('<IH',1,3),counted=True)
    b=part.base
    body(j,'solid' if last else prefix+'result',mark+'result_domain',
         bbox=bounds(b.width/2,b.depth/2,b.height,.1))


def graph(cgm,spec,identity,j,*,after_pockets=None):
    """Emit stock and Pocket history, optionally continuing from the last result."""
    frames=list(allocations(cgm))
    ids=j.ids
    need(frames[-1].tag==ids['solid'],'allocation mismatch')
    features={e.serial:e.kind for e in parse(spec).rows}
    boss='fsur_body' in ids
    pockets=[n for n,kind in features.items() if kind=='Pocket' or (boss and kind=='Pad' and n!=25)]
    def stamp(i):
        return identity.epoch+int(i>=3),10000+1000*i
    nscopes,count=10,37
    scopes,cells=rect_links(frames,features,[stamp(i) for i in range(nscopes)])
    def wrap(kind,key,data):
        return pack('<HII',kind,key,len(data))+data
    def numbers(ns):
        return pack('<%dI'%len(ns),*ns)
    def scope(key,feature,body_name,links,parents=()):
        nonlocal scopes,nscopes
        raw=pack('<BIIHIBI',0,*stamp(nscopes),4,feature,int(body_name=='solid'),len(links))+numbers(links)
        nscopes+=1
        raw+=pack('<HHHIH',0,1,4,ids[body_name],len(parents))+numbers(parents)+bytes(4)
        scopes+=wrap(2,key,raw)
    def cell(key,owner,name,label=None,parents=(),*,modified=False,used=False):
        nonlocal cells,count
        count+=1
        detail=b'' if label is None else pack('<IB',1,48+label)
        raw=pack('<IH',owner,len(parents))+numbers(parents)
        raw+=pack('<BH',int(modified),len(detail))+detail
        raw+=pack('<HBHHHIB',0,int(used),0,1,4,ids[name],0)
        cells+=wrap(3,key,raw)
    def sketch_support(key,support,prefix):
        scope(key,support,prefix+'supportbody',range(key+1,key+6))
        cell(key+1,key,prefix+'supportface')
        for n in range(4):
            cell(key+2+n,key,prefix+'supporte'+str(n),2+n)
        key+=6
        scope(key,support+1,prefix+'origin_body',[key+1])
        cell(key+1,key,prefix+'origin_vertex')
        key+=2
        for n,axis in enumerate(('u','v')):
            p=prefix+axis
            scope(key,support+2+n,p+'body',range(key+1,key+4))
            cell(key+1,key,p+'edge')
            cell(key+2,key,p+'vertexa',2)
            cell(key+3,key,p+'vertexb',3)
            key+=4
        return key
    key=61
    previous=54
    old_faces=[48,49,50,51,52,53]
    bottom,top=49,48
    if boss:
        scope(key,91,'fsur_body',[top,*range(key+1,key+5)])
        for k in range(4):cell(key+1+k,key,'te'+str(k))
        key+=5
    for i,op in enumerate(pockets):
        last=i==len(pockets)-1 and after_pockets is None
        prefix='cut_' if not i else f'cut{i+1}_'
        rect=features[op-1]=='2DLine'
        width=4 if rect else 2
        support=op-(8 if rect else 5)
        key=sketch_support(key,support,prefix)
        sketch=key
        scope(key,support-2,prefix+'sketch',range(key+1,key+1+width))
        for k in range(width):
            cell(key+1+k,key,prefix+'ske'+str(k),k+1 if rect else 1)
        key+=1+width
        tool=key
        scope(key,op,prefix+'pad',range(key+1,key+3+width),[previous,sketch])
        cell(key+1,key,prefix+('face4' if rect else 'bface'),1,used=boss)
        for k in range(width):
            edge=width-1-k
            cell(key+2+k,key,prefix+'face'+str(edge),0,[sketch+edge+1],used=True)
        mark=prefix if i else ''
        through=not boss and mark+'ttrim' in ids
        cell(key+width+2,key,prefix+('face5' if rect else 'tface'),2,used=not through)
        key+=width+3
        replaced=[top] if boss else ([bottom,top] if through else [bottom])
        for n,(old,name) in enumerate(zip(replaced,('ttrim',) if boss else ('btrim','ttrim'))):
            cell(key+1+n,key,mark+name,parents=[old],modified=True)
        bottom=key+1
        if through:
            top=key+2
        result=list(range(key+1,key+1+len(replaced)))+list(range(tool+2,tool+2+width))
        if not through:
            result.append(tool+width+2)
        result.extend(n for n in old_faces if n not in replaced)
        scope(key,op+1,'solid' if last else prefix+'result',result,[tool,previous])
        old_faces,previous=result,key
        key+=1+len(replaced)
    if after_pockets is not None:
        key=after_pockets(scope,cell,sketch_support,features,previous,old_faces)
    group=SHORT(1)+SHORT(4)+LE(14)+LE(1)+SHORT(1)+b'0'
    suffix=LE(0)+LE(1)+SHORT(5)+LE(1)+blob(group)+SHORT(1)+LE(1)+LE(0)
    return SHORT(13)+b'\1'+LE(key-1)+LE(nscopes)+scopes+LE(count)+cells+suffix


def create_k1(part,identity):
    need(isinstance(part,Plate),'expected Plate')
    name=part.code+'.CATPart'
    entries=project(identity,name,part,check=lambda p:read_plate(p,blind=not part.through),make=make_spec,
                    product_id=identity.line_id+87)
    j=journal(part)
    return pack_result(identity,entries,j,graph_builder=lambda c,s,a:graph(c,s,a,j),mode_builder=modes)
