"""One centered full circle on XY, two half-arcs, one +Z extrusion."""
from math import tau, sin, pi
from struct import pack
from .cgm_pad import base_journal,axes,body,bounds,incidence,loop,doubles,LIMIT


def curve(j,name,plane,r,x=0.,y=0.):
    j.add(name,0x19,[plane],pack('<5dBd',x,y,r,0.,tau*r,1,0.))


def profile(j,r,x=0.,y=0.):
    curve(j,'circle','supportplane',r,x,y)
    body(j,'sketch','wire',bbox=pack('<6f',x-r-.001,x+r+.001,y-r-.001,y+r+.001,-.001,.001),terminal=b'\xff\xff')
    j.add('wire',0x5c,['ske0','ske1'],b'\x82'+pack('<6H',1,1,1,1,1,3),counted=True)
    j.add('skmap',0x24,['circle'],b'\x0f'+doubles(0.,tau*r),counted=True)
    for i in range(3):
        incidence(j,'sk'+str(i),'skmap','circle',i*pi*r)
    for name,pair in [('0',['sk0','sk2']),('1',['sk1'])]:
        j.add('skp'+name,5,pair,counted=True)
    for i in '01':
        j.add('skv'+i,0x5d,['skp'+i],b'\0')
    ring(j,'sk',1)


def ring(j,p,flag):
    for i in range(2):
        k,n=str(i),str(1-i)
        j.add(p+'e'+k,0x5e,[p+'v'+k,p+'v'+n,p+k,p+str(i+1)],bytes([flag]))


def charts(j,r,h,x=0.,y=0.):
    # Axial origin is the mid-plane. u is an arc length, v an axial distance.
    z,L=h/2,tau*r
    j.add('mantle',0x28,data=pack('<3dB7dB',x,y,z,0x2e,1.,1.,r,0.,L,-z,z,7))
    j.add('top',0x27,data=pack('<3dB2d',0.,0.,h,0xee,1.,1.))
    for k,u in enumerate((0.,L,L/2)):
        j.add('line'+str(k),0x18,['mantle'],pack('<H3d',1,u,-z,z))
    def mapping(name,refs,a,b,c,d,eps):
        j.add(name,0x24,refs,pack('<BH6d',10,1,a,b,eps,c,d,eps),counted=True)
    # Error estimates in the observed mappings depend on floating point evaluation.
    mapping('vertical0',['line0','line1'],-LIMIT,LIMIT,-z,z,abs((y+sin(L/r)*r)-y))
    j.add('vertical1',0x24,['line2'],b'\x0f'+doubles(-z,z),counted=True)
    for label,level in [('b',-z),('t',z)]:
        j.add(label+'iso',0x18,['mantle'],pack('<H3d',2,level,0.,L/2))
    curve(j,'bcap','supportplane',r,x,y)
    curve(j,'tcap','top',r,x,y)
    for p in 'bt':
        mapping(p+'map',[p+'iso',p+'cap'],0.,L,0.,L,r*2**-50)
    for p,v in [('b',-z),('t',z)]:
        for i in (0,2,1):
            incidence(j,p+str(i),p+'map',p+'cap',i*L/2)
            if i:
                k=str(i%2)
                incidence(j,p+'z'+k,'vertical'+k,'line'+str(2*(i%2)),v)


def cylinder_journal(part):
    j=base_journal()
    axes(j)
    r,h=part.radius,part.height
    profile(j,r)
    cylinder_shell(j,r,h)
    body(j,'solid','domain',bbox=bounds(r,r,h,.1))
    return j


def cylinder_shell(j,r,h,x=0.,y=0.):
    body(j,'pad','domain',step=10)
    j.add('domain',0x65,['region'],pack('<IH',1,3),counted=True,step=14)
    j.add('region',0x60,['shell'],counted=True)
    j.add('shell',0x61,['face0','face1','tface','bface'],b'\x81\xff\xff',counted=True)
    for p in 'bt':
        for k,uses in [('0',[p+'0',p+'2',p+'z0']),('1',[p+'1',p+'z1'])]:
            j.add(p+'p'+k,5,uses,counted=True)
            j.add(p+'v'+k,0x5d,[p+'p'+k],b'\0')
        ring(j,p,0x21)
    for i in '01':
        j.add('z'+i,0x5e,['bv'+i,'tv'+i,'bz'+i,'tz'+i],b'!')
    for k,a,b,n in [('0','line0','line2','1'),('1','line2','line1','0')]:
        j.add('face'+k,0x5f,['mantle','loop'+k],b'\1\0',counted=True)
        loop(j,'loop'+k,'mantle',[(a,'z'+k),('biso','be'+k),(b,'z'+n),('tiso','te'+k)],side=True)
    for p,surf in [('b','supportplane'),('t','top')]:
        j.add(p+'face',0x5f,[surf,p+'loop'],b'\1\0',counted=True)
        j.add(p+'loop',0x62,[p+'cap',p+'e0',p+'cap',p+'e1',surf],
              b'\x82\x41\x3f\0\0',counted=True)
    charts(j,r,h,x,y)
