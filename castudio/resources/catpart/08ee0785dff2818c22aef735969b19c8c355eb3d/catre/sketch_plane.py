"""Experimental K5.2: isolate sketch wire from coincident result trimming curves."""
from .cgm_pad import Journal,box_curves
from .cgm_check import counted,decode_targets,payload
from .scope import need

def separate_profile(source,tool):
    """Keep the original tags. Use part of the free range ahead of the tool."""
    j=Journal()
    old=['cut_skc'+str(i) for i in range(4)]
    rim={name:'cut_rimc'+str(i) for i,name in enumerate(old)}
    for row in source.items:
        refs=row.refs
        if row.name in rim:
            need(refs==('supportplane',),'unexpected sketch plane')
            refs=('cut_supportplane',)
        if row.name=='cut_pad':
            need(row.tag-j.items[-1].tag>4,'missing free curve tags')
            box_curves(j,'cut_rimc','supportplane',tool.width/2,tool.depth/2)
        if 'cut_pad' in j.ids:
            refs=tuple(rim.get(k,k) for k in refs)
        step=row.tag-(j.items[-1].tag if j.items else 0)
        j.add(row.name,row.kind,refs,row.data,flags=row.flags,counted=row.counted,step=step)
    need(all(j.ids[k]==v for k,v in source.ids.items()) and len(j.ids)==len(source.ids)+4,'tag drift')
    return j

def plane_links(book,support_body,sketch_body):
    (domain,),_=counted(support_body,payload(book,support_body,91))
    (face,),_=counted(domain,payload(book,domain,97))
    surfaces,_=counted(face,payload(book,face,95))
    plane=surfaces[0]
    payload(book,plane,39)
    (wire,),_=counted(sketch_body,payload(book,sketch_body,91))
    edges,_=counted(wire,payload(book,wire,92))
    need(len(set(edges))==len(edges)==4,'four distinct edges required')
    details=[]
    for edge in edges:
        (_,_,a,b),_=decode_targets(edge,payload(book,edge,94),4)
        curves=[]
        for i in (a,b):
            links,_=counted(i,payload(book,i,6))
            need(len(links)==2,'single curve incidence required')
            curves.append(links[1])
        need(curves[0]==curves[1],'curve identity')
        c=curves[0]
        (surface,),_=decode_targets(c,payload(book,c,24),1)
        payload(book,surface,39)
        details.append(dict(edge=edge,curve=c,plane=surface))
    return dict(support=plane,links=details,matched=all(x['plane']==plane for x in details))

def require_local(book,support_body,sketch_body):
    need(plane_links(book,support_body,sketch_body)['matched'],'sketch wire on a different plane')
