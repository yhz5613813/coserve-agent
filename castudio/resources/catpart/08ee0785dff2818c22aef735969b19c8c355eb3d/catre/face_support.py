"""Experimental, narrow R21 upper Pad face. See H-032 for evidence and assumptions."""
from dataclasses import replace
from .construct import frame,byte,vocabulary,specification,integer,CONFIG
from .foundation import compact,stamp,prefix,PREFIX
from .links import profile_links,references,vector
from .spec_stream import assemble,dictionary
from .scope import need
X=bytes.fromhex
NAMES=tuple(('Sketch_Boss Pad_Boss FeatureFSUR Label Support BRepType CurrentResolveScopeInfo '
             'SuperBRep IntersectionBRepShape1 IntersectionBRepShape2 BrpRsur _Algo _Support '
             '_Strategy None _Limits ShortBrpLocation _Label _SpecList').split())

def surface(ctx,base):
    # Link the support through the initial Pad scope (47), not the Solid serial.
    W=ctx.ref
    obj,links=[],[]
    def add(kind,serial,flags,delta,attrs,parents,refs):
        ty=29+serial-91
        h=bytes((0,flags))+W(kind)*2+b'\xea'+serial.to_bytes(4,'little')
        h+=stamp(ctx.stamp+77+2*(serial-91))+byte(130)+integer(ctx.ident+delta)+integer(ctx.group)*2
        h+=bytes((3,129+ty))
        fields=b'\xfe'.join(W(k)+(X(v) if isinstance(v,str) else v) for k,v in attrs)+b'\xfe\xfe'
        obj.append(frame(5,b'\0'+frame(6,h)+frame(7,fields)+stamp(ctx.stamp+78+2*(serial-91))))
        head=bytes(((4,20,84)[len(parents)],1))+compact(ty)+b''.join(map(compact,parents))
        data=b''.join(W(k)+v for k,v in refs)
        links.append(frame(9,head+frame(10,data+b'\xfe')))
    config=CONFIG[:-20]+X('6c7f7aba6aded511804a001083ff913c06000000')
    add('FeatureFSUR',91,8,55,[('_AlgorithmConfiguration',config),
        ('Label',integer(ctx.ident+54)+X('e8d41a37fe')),('Support',integer(base.ident+48)+X('e8d41737fe')),
        ('BRepType','d4b4e8c01c378020241010'),('CurrentResolveScopeInfo',X('d4b8e8c01c37')+compact(47)),
        ('SuperBRep','d4b6e9d4170437fe'),('IntersectionBRepShape1','d4b8e9d4170437fe'),
        ('IntersectionBRepShape2','d4bae9d4170437fe')],(55,55),[('Label',compact(92)),('Support',compact(25))])
    add('BrpRsur',92,8,54,[('_Algo','82e8c01c378c'),('_Support','82e8c01a37fe'),
         ('_Strategy',X('82e8c01237')+W('None')),('_Limits','81e8e01a37fe')],(91,),[('_Support',compact(93))])
    add('ShortBrpLocation',93,12,53,[('_Label',X('a3e8e00a378781')+b'2(E,2)'),
         ('_SpecList','82e9e0170837fe')],(92,),[('_SpecList',vector(25))])
    return obj,links

def make_boss(part,*,identity):
    words=tuple(dict.fromkeys(PREFIX+vocabulary(False)+('Sketch_Block','Pad_Block')+NAMES))
    need(len(words)<=202,'short dictionary')
    base,root=identity({w:52+i for i,w in enumerate(words)})
    base=replace(base,stamp=base.stamp-90)
    ctx=replace(base,serial=59,ident=base.ident+50,stamp=base.stamp+90)
    root=replace(root,feature_count=2,result=ctx.ident+49)
    objects=list(prefix(base,root).values())
    objects.extend(specification(part.base,base,'Sketch_Block','Pad_Block',base.stamp-13,base.group).values())
    objects.extend(specification(part.cutter,ctx,'Sketch_Boss','Pad_Boss',ctx.stamp-13,ctx.group,
                previous=base,plane_id=ctx.ident+55,boss_z=part.base.height).values())
    members=[(15,base.ident+39),(25,base.ident+48),(63,ctx.ident+48),(53,ctx.ident+39)]
    links=references(base,root,members)+profile_links(ctx,previous=25,op_type=17,face=91)
    o,l=surface(ctx,base)
    return assemble(frame(4,b''.join(objects+o)+b'\xde')+frame(8,b''.join(links+l))+dictionary(words))

def boss_journal(part):
    from .cgm_pad import Journal,pad_journal,support,profile,shell,geometry,body,bounds
    from struct import pack
    b,t=part.base,part.cutter
    j=pad_journal(b)
    j.ids['base_result']=j.ids.pop('solid')
    j.items[-1]=replace(j.items[-1],name='base_result')
    body(j,'fsur_body','fsur_shell')
    j.add('fsur_shell',97,['face5'],b'\x03\xff\xff',counted=True)
    other=Journal()
    support(other,'support',0xee)
    profile(other,t.width/2,t.depth/2)
    shell(other)
    geometry(other,t)
    last=0
    z=b.height
    for row in other.items:
        if row.name=='solid':continue
        refs=['top' if name=='supportplane' and (row.name.startswith('skc') or
              row.name in ('face4','loop4')) else 'cut_'+name for name in row.refs]
        raw=bytearray(row.data)
        if row.kind in (2,14,39):
            raw[16:24]=pack('<d',z+(t.height if row.name=='top' else 0.))
        if row.name=='sketch':
            raw[21:29]=pack('<ff',z-.001,z+.001)
        j.add('cut_'+row.name,row.kind,refs,bytes(raw),counted=row.counted,
              flags=row.flags,step=row.tag-last)
        last=row.tag
    rim=[s+str(i) for i in reversed(range(4)) for s in ('cut_skc','cut_be')]
    j.add('tinner',98,rim+['top'],bytes.fromhex('845092040000'),counted=True)
    j.add('ttrim',95,['top','loop5','tinner'],b'\1\0',counted=True)
    faces=['face'+str(i) for i in range(5)]+['ttrim']+['cut_face'+str(i) for i in (0,1,2,3,5)]
    j.add('result_shell',97,faces,pack('<HH',257,65535),counted=True)
    j.add('result_region',96,['result_shell'],counted=True)
    j.add('result_domain',101,['result_region'],pack('<IH',1,3),counted=True)
    body(j,'solid','result_domain',bbox=bounds(b.width/2,b.depth/2,z+t.height,.1))
    return j
