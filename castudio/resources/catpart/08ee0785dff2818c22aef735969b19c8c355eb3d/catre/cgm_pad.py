"""Generate R21 CGM allocation records for one centered +Z rectangular pad.

The output is a bare record sequence, without a CGM stream envelope.
Allocation grammar based on cadmpeg docs/formats/catia.md §§3 and 6.
"""
from dataclasses import dataclass
from math import hypot
from struct import pack
from .construct import Block
from .scope import need

LIMIT=10_000_000.


def scalar(n, forward=False):
    """Short form for 0..63, otherwise a tagged little-endian integer."""
    need(0<=n<2**24,'invalid relative distance')
    if n<64:
        return bytes([4*n+1+2*forward])
    width=(n.bit_length()+7)//8
    return bytes([4*width+2*forward])+n.to_bytes(width,'little')


def doubles(*vals):
    return pack('<%dd'%len(vals),*vals)


def bounds(x,y,z,tol):
    return pack('<6f',-x-tol,x+tol,-y-tol,y+tol,-tol,z+tol)


@dataclass(frozen=True)
class Record:
    name:str
    kind:int
    tag:int
    refs:tuple
    data:bytes
    counted:bool
    flags:int


class Journal:
    """Assign end addresses first, then resolve forward and backward references."""
    def __init__(self):
        self.items=[]
        self.ids={}

    def add(self,name,kind,refs=(),data=b'',*,counted=False,flags=3,step=1):
        need(name not in self.ids and step>0,'duplicate name or bad allocation')
        tag=(self.items[-1].tag if self.items else 0)+step
        self.ids[name]=tag
        self.items.append(Record(name,kind,tag,tuple(refs),data,counted,flags))

    def encode(self):
        chunks=[]
        prev=0
        for row in self.items:
            delta=scalar(row.tag-prev)
            prev=row.tag
            refs=bytearray()
            if row.counted:
                need(len(row.refs)<128,'long list unsupported')
                refs.append(128+len(row.refs))
            for other in row.refs:
                need(other in self.ids and other!=row.name,'missing or cyclic self link')
                distance=self.ids[other]-row.tag
                refs.extend(scalar(distance-1,True) if distance>0 else scalar(-distance))
            payload=bytes(refs)+row.data
            need(len(payload)<256,'large payload unsupported')
            chunks.append(bytes([0xb1+len(delta),row.flags,row.kind,len(payload)])+delta+payload)
        return b''.join(chunks)


def box_curves(j,p,surface,x,y):
    # Parametric lines in the supporting plane, ordered around the rectangle.
    for i,(mode,args) in enumerate(((2,(-y,-x,x)),(1,(x,-y,y)),
                                    (0,(0.,y,-1.,0.,-x,x)),(0,(-x,0.,0.,-1.,-y,y)))):
        j.add(p+str(i),0x18,[surface],pack('<H',mode)+doubles(*args))


def incidence(j,label,mapping,curve,value):
    j.add(label,6,[mapping,curve],pack('<dI',value,1)*2,counted=True)


def wire(j,p,x,y,*,sketch):
    for i in range(4):
        k=str(i)
        nxt=str((i+1)%4)
        other=p+'end3' if not i else p+'end'+str(i-1)
        extent=y if i%2 else x
        j.add(p+'v'+k,0x5d,[p+'point'+k],b'\0')
        pair=[other,p+'start'+k] if i else [p+'start'+k,other]
        j.add(p+'point'+k,5,pair,counted=True)
        j.add(p+'e'+k,0x5e,[p+'v'+k,p+'v'+nxt,p+'start'+k,p+'end'+k],
              b'\x01' if sketch else b'\x21')
        j.add(p+'map'+k,0x24,[p+'c'+k],b'\x0f'+doubles(-extent,extent),counted=True)
        for side,value in (('start',-extent),('end',extent)):
            incidence(j,p+side+k,p+'map'+k,p+'c'+k,value)


def body(j,p,root,*,bbox=None,step=1,terminal=b'\xea\x0f'):
    data=pack('<IB',1,int(bbox is not None))+(bbox or b'')+terminal
    j.add(p,0x5b,[root],data,counted=True,flags=0x13,step=step)


def loop(j,name,surface,pairs,*,side=False):
    refs=[a for pair in pairs for a in pair]+[surface]
    # The orientation words below are fitted to this perimeter traversal.
    j.add(name,0x62,refs,pack('<BBI',128+len(pairs),0x41,0x05fa if side else 0x0fff),
          counted=True)


def support(j,p,orientation,step=1):
    j.add(p+'plane',0x27,data=pack('<3dB2d',0.,0.,0.,orientation,1.,1.),step=step)
    body(j,p+'body',p+'shell')
    box_curves(j,p+'c',p+'plane',LIMIT,LIMIT)
    j.add(p+'shell',0x61,[p+'face'],b'\x13\xff\xff',counted=True)
    j.add(p+'face',0x5f,[p+'plane',p+'loop'],b'\1\0',counted=True,flags=0x83)
    loop(j,p+'loop',p+'plane',[(p+'c'+str(i),p+'e'+str(i)) for i in range(4)])
    wire(j,p,LIMIT,LIMIT,sketch=False)


def axes(j):
    j.add('origin',2,data=doubles(0,0,0))
    body(j,'origin_body','point_ref')
    j.add('point_ref',0x64,['origin_vertex','origin_use'],b'\0')
    j.add('origin_use',5,['origin'],counted=True)
    j.add('origin_vertex',0x5d,['origin_use'],b'\0')
    for p,dx,dy in [('u',1.,0.),('v',0.,1.)]:
        j.add(p,0x0e,data=doubles(0,0,0,dx,dy,0,1,-LIMIT,LIMIT))
        body(j,p+'body',p+'wire')
        j.add(p+'wire',0x5c,[p+'edge'],b'\x81'+pack('<4H',1,1,1,3),counted=True)
        j.add(p+'map',0x24,[p],b'\x0f'+doubles(-LIMIT,LIMIT),counted=True)
        for side,d in [('a',-LIMIT),('b',LIMIT)]:
            incidence(j,p+side,p+'map',p,d)
        for side in 'ab':
            j.add(p+'use'+side,5,[p+side],counted=True)
        for side in 'ab':
            j.add(p+'vertex'+side,0x5d,[p+'use'+side],b'\0')
        j.add(p+'edge',0x5e,[p+'vertexa',p+'vertexb',p+'a',p+'b'],b'\x21',flags=0x83)


def profile(j,x,y):
    axes(j)
    box_curves(j,'skc','supportplane',x,y)
    body(j,'sketch','wire',bbox=bounds(x,y,0.,.001),terminal=b'\xff\xff')
    j.add('wire',0x5c,['ske'+str(i) for i in range(4)],
          bytes([0x84])+pack('<10H',*([1]*9+[3])),counted=True)
    wire(j,'sk',x,y,sketch=True)


def shell(j):
    body(j,'pad','domain',step=10)
    j.add('domain',0x65,['region'],pack('<IH',1,3),counted=True,step=14)
    j.add('region',0x60,['shell'],counted=True)
    j.add('shell',0x61,['face'+str(i) for i in range(6)],b'\x01\x01\xff\xff',counted=True)

    def column(i,step):
        k=str(i)
        j.add('z'+k,0x5e,['bv'+k,'tv'+k,'bz'+k,'tz'+k],b'!',step=step)
        for side in 'bt':
            j.add(side+'v'+k,0x5d,[side+'point'+k],b'\0')

    for i in range(4):
        k,n=str(i),str((i+1)%4)
        j.add('face'+k,0x5f,['plane'+k,'loop'+k],b'\1\0',counted=True)
        if i==0:
            column(i,2)
        if i<3:
            column(i+1,1 if i==0 else 2)
        for side in 'bt':
            j.add(side+'e'+k,0x5e,[side+'v'+k,side+'v'+n,side+'start'+k,side+'end'+k],
                  b'!',step=2 if i==3 and side=='b' else 1)
        loop(j,'loop'+k,'plane'+k,[('left'+k,'z'+k),('low'+k,'be'+k),
                                   ('right'+k,'z'+n),('high'+k,'te'+k)],side=True)
    for k,surface,p,edge in [('4','supportplane','skc','be'),('5','top','topc','te')]:
        j.add('face'+k,0x5f,[surface,'loop'+k],b'\1\0',counted=True)
        loop(j,'loop'+k,surface,[(p+str(i),edge+str(i)) for i in range(4)])


def geometry(j,block):
    x,y,z=block.width/2,block.depth/2,block.height
    widths=[]
    for i,((a,b),(c,d)) in enumerate(block.edges()):
        w=hypot(c-a,d-b)
        widths.append(w)
        j.add('plane'+str(i),0x27,data=pack('<3dB6d',a,b,0.,0x5e if a!=c else 0x5d,
                                          1. if i<2 else -1.,1.,0.,w,0.,z))
    j.add('top',0x27,data=pack('<3dB2d',0.,0.,z,0xee,1.,1.))
    for i in range(4):
        k,prev=str(i),str((i-1)%4)
        for left in ((True,False) if i==0 else (False,True)):
            label,side,x0=('left',k,0.) if left else ('right',prev,widths[i-1])
            j.add(label+side,0x18,['plane'+side],pack('<H3d',1,x0,0.,z))
    for i in range(4):
        j.add('vertical'+str(i),0x24,(['left'+str(i),'right3'] if i==0 else ['right'+str(i-1),'left'+str(i)]),
              pack('<BH5d',11,1,-LIMIT,LIMIT,0.,0.,z),counted=True)
    for label,level in (('low',0.),('high',z)):
        for i,w in enumerate(widths):
            j.add(label+str(i),0x18,['plane'+str(i)],pack('<H3d',2,level,0.,w))
    box_curves(j,'topc','top',x,y)
    for side,cap,wall in [('b','skc','low'),('t','topc','high')]:
        for i,w in enumerate(widths):
            e=w/2
            j.add(side+'map'+str(i),0x24,[cap+str(i),wall+str(i)],
                  pack('<BH9d',11,3,-LIMIT,LIMIT-e,0.,e-LIMIT,LIMIT,1.,-e,-e,e),counted=True)
    for side,cap,level in [('b','skc',0.),('t','topc',z)]:
        for i in range(4):
            k=str(i)
            def corner(u):
                edge=str(u%4)
                start=u==i
                incidence(j,side+('start' if start else 'end')+edge,side+'map'+edge,
                          cap+edge,(-1 if start else 1)*widths[u]/2)
            for u in ((i,i-1) if i==0 else (i-1,i)):
                corner(u)
            incidence(j,side+'z'+k,'vertical'+k,'left0' if not i else 'right'+str(i-1),level)
    for side in 'bt':
        for i in range(4):
            k=str(i)
            a,b=side+'start'+k,side+'end'+str((i-1)%4)
            j.add(side+'point'+k,5,([a,b] if not i else [b,a])+[side+'z'+k],counted=True)
    body(j,'solid','domain',bbox=bounds(x,y,z,.1))


def base_journal():
    j=Journal()
    for name,orient in [('xy',0xee),('yz',0xdd),('zx',0xf3)]:
        support(j,name,orient)
    support(j,'support',0xee,step=34)
    return j


def pad_journal(block:Block):
    j=base_journal()
    profile(j,block.width/2,block.depth/2)
    shell(j)
    geometry(j,block)
    return j
