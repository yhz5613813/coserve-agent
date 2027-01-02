"""One trimmed quadrant between two walls. Distances and arc lengths in mm."""
from dataclasses import replace
from math import pi
from struct import pack
from .cgm_pad import pad_journal,body,loop,bounds,incidence,LIMIT
from .scope import rect_links,allocations
from .spec_stream import parse
from .archive import SHORT,LE
from .properties import blob
from .graph import decode

def journal(part):
    b=part.base
    j=pad_journal(b)
    j.ids['prior']=j.ids.pop('solid')
    j.items[-1]=replace(j.items[-1],name='prior')
    corner,prev=part.sides
    for name in ('redge','intersection'):
        body(j,name,name+'_wire')
        j.add(name+'_wire',92,['z'+str(corner)],b'\x81'+pack('<4H',1,1,1,3),counted=True)
    r,h=part.radius,b.height
    x,y=b.width/2,b.depth/2
    sx,sy=((1,1),(-1,1),(-1,-1),(1,-1))[part.index]
    cx,cy=sx*(x-r),sy*(y-r)
    a=part.index*pi*r/2
    end=(part.index+1)*pi*r/2
    half=h/2
    j.add('chart',40,data=pack('<3dB7dBd',cx,cy,half,46,1.,1.,r,a,end,-half,half,3,-pi*r))
    # Insert the quarter circle after the incoming straight segment.
    order=list(range(4))
    order.insert(prev+1,4)
    for k,i in enumerate(order):
        tag=str(i)
        if i==4:
            surf='blend'
            start,stop=a,end
            z0,z1=-half,half
        else:
            surf='plane'+tag
            length=b.width if i%2==0 else b.depth
            start=r if i==corner else 0.
            stop=length-(r if i==prev else 0.)
            z0,z1=0.,h
        for key,u in [('l',start),('r',stop)]:
            j.add(key+'wall'+tag,24,[surf],pack('<H3d',1,u,z0,z1))
        for side,cap,level in [('b','supportplane',z0),('t','top',z1)]:
            curve=side+'curve'+tag
            wall=side+'iso'+tag
            j.add(wall,24,[surf],pack('<H3d',2,level,start,stop))
            if i==4:
                u,v=start,stop
                data=pack('<5dBd',cx,cy,r,u,v,1,0.)
                j.add(curve,25,[cap],data)
                mapping=pack('<BH6d',10,1,u,v,r*2**-50,u,v,r*2**-50)
            else:
                e=length/2
                u,v=start-e,stop-e
                data=(pack('<H3d',2,-y,u,v),pack('<H3d',1,x,u,v),
                      pack('<H6d',0,0.,y,-1.,0.,u,v),pack('<H6d',0,-x,0.,0.,-1.,u,v))[i]
                j.add(curve,24,[cap],data)
                mapping=pack('<BH9d',11,3,-LIMIT,LIMIT-e,0.,e-LIMIT,LIMIT,1.,-e,u,v)
            m=side+'pair'+tag
            j.add(m,36,[curve,wall],mapping,counted=True)
            incidence(j,side+'from'+tag,m,curve,u)
            incidence(j,side+'to'+tag,m,curve,v)
    j.add('blend',55,['chart','plane'+str(prev),'plane'+str(corner),
          'rwall'+str(prev),'lwall'+str(corner)],pack('<HHdhhdHH',1,1,r,-1,-1,0.,0,1),counted=True)
    for k,i in enumerate(order):
        tag,n,p=str(i),str(order[(k+1)%5]),str(order[k-1])
        first,second='rwall'+p,'lwall'+tag
        # The first parameter is always in the straight wall coordinate system.
        if p=='4':first,second=second,first
        offset=half if '4' in (tag,p) else 0.
        j.add('upright'+tag,36,[first,second],
              pack('<BH9d',11,3,-LIMIT+offset,LIMIT,0.,-LIMIT,LIMIT-offset,1.,offset,0.,h)
              if offset else pack('<BH5d',11,1,-LIMIT,LIMIT,0.,0.,h),counted=True)
        for side,z in [('b',0.),('t',h)]:
            incidence(j,side+'up'+tag,'upright'+tag,first,z)
            j.add(side+'pointF'+tag,5,[side+'to'+p,side+'from'+tag,side+'up'+tag],counted=True)
            j.add(side+'vertex'+tag,93,[side+'pointF'+tag],b'\0')
            j.add(side+'edge'+tag,94,[side+'vertex'+tag,side+'vertex'+n,side+'from'+tag,side+'to'+tag],b'!')
        j.add('post'+tag,94,['bvertex'+tag,'tvertex'+tag,'bup'+tag,'tup'+tag],b'!')
        surf='plane'+tag if i!=4 else 'blend'
        loop(j,'wallLoop'+tag,surf,[('lwall'+tag,'post'+tag),('biso'+tag,'bedge'+tag),
             ('rwall'+tag,'post'+n),('tiso'+tag,'tedge'+tag)],side=True)
        j.add('wallFace'+tag,95,[surf,'wallLoop'+tag],b'\1\0',counted=True)
    for side,surf in [('b','supportplane'),('t','top')]:
        refs=[side+name+str(i) for i in order for name in ('curve','edge')]
        j.add(side+'rim',98,refs+[surf],pack('<BBI',133,65,0x7fff),counted=True)
        j.add(side+'capFace',95,[surf,side+'rim'],b'\1\0',counted=True)
    j.add('finalShell',97,['wallFace'+str(i) for i in order]+['bcapFace','tcapFace'],
          pack('<HH',1|(1<<9),65535),counted=True)
    j.add('finalRegion',96,['finalShell'],counted=True)
    j.add('finalDomain',101,['finalRegion'],pack('<IH',1,3),counted=True)
    body(j,'solid','finalDomain',bbox=bounds(x,y,h,.1))
    return j

def graph(cgm,spec,identity,j,part):
    features={s.serial:s.kind for s in parse(spec).rows}
    stamps=[(identity.epoch+int(i>=3),10000+i*1000) for i in range(13)]
    scopes,cells=rect_links(list(allocations(cgm)),features,stamps[:10])
    def wrap(t,key,buf):return pack('<HII',t,key,len(buf))+buf
    def nums(ns):return pack('<%dI'%len(ns),*ns)
    def scope(index,key,op,body_name,links,parents=()):
        raw=pack('<BIIHIBI',0,*stamps[index],4,op,int(index==12),len(links))+nums(links)
        raw+=pack('<HHHIH',0,1,4,j.ids[body_name],len(parents))+nums(parents)+bytes(4)
        return wrap(2,key,raw)
    def cell(key,owner,name,parents=(),changed=False,used=False):
        raw=pack('<IH',owner,len(parents))+nums(parents)
        raw+=pack('<BHHBHHHIB',int(changed),0,0,int(used),0,1,4,j.ids[name],0)
        return wrap(3,key,raw)
    pair=[53-i for i in part.sides]
    z='z'+str(part.sides[0])
    scopes+=scope(10,61,59,'redge',[62])+scope(11,63,58,'intersection',[64])
    cells+=cell(62,61,z)+cell(64,63,z,pair)
    scopes+=scope(12,65,54,'solid',list(range(66,73)),[54])
    for i in range(4):
        cells+=cell(66+i,65,'wallFace'+str(i),[53-i],i in part.sides,True)
    cells+=cell(70,65,'bcapFace',[49],True,True)+cell(71,65,'tcapFace',[48],True,True)
    cells+=cell(72,65,'wallFace4',pair,False,True)
    group=SHORT(1)+SHORT(4)+LE(14)+LE(1)+SHORT(1)+b'0'
    suffix=LE(0)+LE(1)+SHORT(5)+LE(1)+blob(group)+SHORT(1)+LE(1)+LE(0)
    return SHORT(13)+b'\1'+LE(72)+LE(13)+scopes+LE(46)+cells+suffix

def modes(spec):
    s=parse(spec)
    def ident(n):
        if n<0:return -1
        e=s.rows[n-1]
        return decode(spec,e.offset,e.end,s.words).ident
    def vec(a):return LE(len(a))+pack('<%di'%len(a),*a)
    serials=[9,11,13,-1,-1,15,-1,26,-1,25,-1,54,-1,53,-1]
    groups=[[2,2,0,53],[2,3],[-1,54],[-1,-1],[-1,-1],list(map(ident,[2,3]+serials)),
            serials,[-1]*5+[3,3,-1,-1,3,3,-1,-1,3,3]]
    lines=list(range(21,25))
    sketch=[[15],[ident(17)],[17],[4],[1,2,3,4],list(map(ident,lines)),lines]
    return b''.join(map(vec,groups))+LE(len(sketch))+b''.join(map(vec,sketch))
