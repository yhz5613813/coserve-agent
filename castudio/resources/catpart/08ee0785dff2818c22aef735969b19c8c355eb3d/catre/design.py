"""Small, ordered construction language. No CATIA or CAD library required for writing."""
from dataclasses import dataclass,asdict
import json
from pathlib import Path
from math import isfinite
from .construct import Block,Cylinder
from .scope import need
from .lineage import confirmed
from .product import Identity
from .check_document import read_regions
from .k1 import create_k1,Plate
from .check_k1 import verify_k1
from .k4 import Pair,create_k4,verify_k4
from .k5 import Window,create_k5,verify_k5
from .q2 import create_q2,verify_q2
from .z1 import create_z1,verify_z1
from .pocket import Mixed,Boss
from . import advanced,fillet


@dataclass(frozen=True)
class Sketch:
    name:str
    shape:str
    dimensions:tuple
    x:float=0.
    y:float=0.
    support:str="XY"


@dataclass(frozen=True)
class Operation:
    name:str
    kind:str
    sketch:str
    previous:str|None
    length:float

    @property
    def output(self):
        return self.name+'.ResultOUT'


@dataclass(frozen=True)
class EdgeFillet:
    name:str
    previous:str
    corner:str
    radius:float
    kind:str='EdgeFillet'
    sketch=None

    @property
    def output(self):
        return self.name+'.ResultOUT'


class Design:
    """One solid chain with named local XY sketches. References use logical names."""
    def __init__(self,sketches,operations):
        sketches=tuple(sketches)
        operations=tuple(operations)
        names=[s.name for s in sketches+operations]
        need(all(isinstance(n,str) and n.isidentifier() for n in names)
             and len(names)==len(set(names)),'invalid or duplicate name')
        by_sketch={s.name:s for s in sketches}
        for s in sketches:
            need(all(type(v) in (float,int) and isfinite(v) for v in (s.x,s.y)),'center')
            need(s.shape in ('rectangle','circle') and
                 len(s.dimensions)==(2 if s.shape=='rectangle' else 1),'profile')
        need(bool(operations) and {op.sketch for op in operations if op.sketch is not None}==set(by_sketch),'sketch reference')
        # A successor table makes declaration order irrelevant and catches forks.
        following={op.previous:op for op in operations}
        need(len(following)==len(operations),'multiple starts or branched history')
        plan=[]
        key=None
        while key in following:
            op=following.pop(key)
            if isinstance(op,EdgeFillet):
                need(op.kind=='EdgeFillet' and len(plan)==1 and len(operations)==2,'single fillet after Pad')
                base=by_sketch[plan[0].sketch]
                need(base.shape=='rectangle','fillet base')
                fillet.Round(Block(*base.dimensions,plan[0].length),op.corner,op.radius)
                plan.append(op)
                key=op.output
                continue
            need(op.kind in ('Pad','Pocket') and (plan or op.kind=='Pad'),'invalid operation')
            s=by_sketch[op.sketch]
            (Block if s.shape=='rectangle' else Cylinder)(*s.dimensions,op.length)
            plan.append(op)
            key=op.output
        need(not following and plan,'missing producer or cyclic history')
        self.sketches=by_sketch
        self.operations=tuple(plan)

    @classmethod
    def from_dict(cls,obj):
        need(set(obj)=={'sketches','operations','unit','plane'} and
             obj['unit']=='mm' and obj['plane']=='XY','expected XY in mm')
        return cls([Sketch(**{**s,'dimensions':tuple(s['dimensions'])}) for s in obj['sketches']],
                   [(EdgeFillet if o.get('kind')=='EdgeFillet' else Operation)(**o) for o in obj['operations']])

    def as_dict(self):
        return dict(unit='mm',plane='XY',sketches=[asdict(s) for s in self.sketches.values()],
                    operations=[asdict(o) for o in self.operations])

    def affected(self,name):
        """Conservative transitive rebuild set, independent of geometry."""
        need(name in self.sketches or any(o.name==name for o in self.operations),'unknown change')
        rebuild=[]
        for op in self.operations:
            if rebuild or name in (op.name,op.sketch):
                rebuild.append(op.name)
        return rebuild

    def native_model(self):
        ops=self.operations
        need(len(ops)<=3 and self.sketches[ops[0].sketch].x==self.sketches[ops[0].sketch].y==0,
             'no native backend for this chain or placement')
        first=self.sketches[ops[0].sketch]
        need(first.support=='XY','base support')
        for s in self.sketches.values():
            if s.support!='XY':
                need(len(ops)==2 and ops[1].sketch==s.name and ops[1].kind=='Pad' and
                     s.support==ops[0].name+'.top','unsupported attachment')
        if first.shape=='circle':
            need(len(ops)==1,'native circular base only supports one operation')
            return 'Z1',Cylinder(*first.dimensions,ops[0].length)
        base=Block(*first.dimensions,ops[0].length)
        if len(ops)==1:
            return 'Q2',base
        if isinstance(ops[1],EdgeFillet):
            return 'K8',fillet.Round(base,ops[1].corner,ops[1].radius)
        second=self.sketches[ops[1].sketch]
        if len(ops)==2 and ops[1].kind=='Pad':
            need(second.shape=='rectangle' and second.x==second.y==0 and
                 second.support==ops[0].name+'.top','K7 needs the top face')
            return 'K7',Boss(base,Block(*second.dimensions,ops[1].length))
        if len(ops)==3 and {self.sketches[op.sketch].shape for op in ops[1:]}=={'rectangle','circle'}:
            cuts=[]
            for op in ops[1:]:
                s=self.sketches[op.sketch]
                need(op.kind=='Pocket' and s.support=='XY','mixed through pockets')
                if s.shape=='rectangle':
                    need(s.x==s.y==0,'centered rectangle')
                    cuts.append(Window(base,Block(*s.dimensions,op.length)))
                else:
                    cuts.append(Plate(base,s.dimensions[0],op.length,s.x,s.y))
            return ('K6A' if second.shape=='rectangle' else 'K6B'),Mixed(tuple(cuts))
        if second.shape=='rectangle':
            need(len(ops)==2 and ops[1].kind=='Pocket' and second.x==second.y==0,
                 'only one centered rectangular pocket is supported')
            return 'K5',Window(base,Block(*second.dimensions,ops[1].length))
        cuts=[]
        for op in ops[1:]:
            profile=self.sketches[op.sketch]
            need(op.kind=='Pocket' and profile.shape=='circle','unsupported native sequence')
            cuts.append(Plate(base,profile.dimensions[0],op.length,profile.x,profile.y))
        if len(cuts)==2:
            return 'K4',Pair(tuple(cuts))
        return cuts[0].code,cuts[0]

    def compile(self,identity):
        label,model=self.native_model()
        writer,reader={'Q2':(create_q2,verify_q2),'Z1':(create_z1,verify_z1),
                       'K8':(fillet.create,fillet.verify),
                       'K1':(create_k1,verify_k1),'K2':(create_k1,verify_k1),'K3':(create_k1,verify_k1),
                       'K4':(create_k4,verify_k4),'K5':(create_k5,verify_k5),
                       **{k:(advanced.create,advanced.verify) for k in ('K6A','K6B','K7')}}[label]
        buf=writer(model,identity)
        checks=reader(buf,**({'blind':True} if isinstance(model,Plate) and not model.through else {}))
        regions=read_regions(buf)
        chain=confirmed(regions[16].payload,regions[23].payload)
        need(len(chain)==len(self.operations),'wrong operation count')
        mapped=[]
        for op,step in zip(self.operations,chain,strict=True):
            need(step.kind==op.kind and (step.sketch is None)==isinstance(op,EdgeFillet),'sketch or operation mismatch')
            mapped.append(dict(name=op.name,sketch_name=op.sketch,previous=op.previous,
                               output=op.output,decoded=step.summary()))
        if label in ('K6A','K6B','K7','K8'):
            need(checks['model']==model,'decoded shape differs')
        elif label=='K5':
            need(checks['dimensions_mm']==[model.base.width,model.base.depth,model.base.height] and
                 checks['cut_mm']==[model.cutter.width,model.cutter.depth,model.cutter.height],
                 'incorrect rectangular pocket')
        elif label=='K4':
            need(checks['dimensions_mm']==[model.base.width,model.base.depth,model.base.height],
                 'incorrect pad')
            for cut,stage in zip(model.cuts,checks['stages'],strict=True):
                need(stage['center_mm']==[cut.x,cut.y] and stage['diameter_mm']==2*cut.radius
                     and stage['depth_mm']==cut.depth,'incorrect pocket')
        elif label.startswith('K'):
            need(checks['center_mm']==[model.x,model.y],'incorrect pocket center')
            need(checks['dimensions_mm']==[model.base.width,model.base.depth,model.base.height,
                 model.radius*2] and checks['depth_mm']==model.depth,'incorrect cut')
        elif label=='Q2':
            need(checks['geometry_check']['stored_mm']==[model.width,model.depth,model.height],
                 'incorrect pad')
        else:
            c=checks['physical_mm']
            need((c['radius'],c['height'])==(model.radius,model.height),'incorrect round pad')
        return buf,dict(backend=label,history=mapped,sha256=checks['sha256'],catia_tested=False)

    def reference(self):
        """Optional CAD backend. Apply each Boolean to the preceding solid."""
        import cadquery as cq
        result=None
        for op in self.operations:
            if isinstance(op,EdgeFillet):
                px,py=op.corner[::2]
                edges=[e for e in result.Edges() if e.BoundingBox().zlen>0 and
                       (e.Center().x>0)==(px=='+') and (e.Center().y>0)==(py=='+')]
                need(len(edges)==1,'ambiguous edge')
                result=result.fillet(op.radius,edges)
                need(result.isValid() and len(result.Solids())==1,'invalid fillet')
                continue
            s=self.sketches[op.sketch]
            z=0.
            if s.support!='XY':
                need(s.support==self.operations[0].name+'.top' and result is not None,'reference support')
                z=result.BoundingBox().zmax
            xy=cq.Workplane('XY',origin=(0,0,z)).center(s.x,s.y)
            profile=xy.circle(*s.dimensions) if s.shape=='circle' else xy.rect(*s.dimensions)
            tool=profile.extrude(op.length).val()
            if result is None:
                result=tool
            else:
                before=result.Volume()
                result=result.cut(tool) if op.kind=='Pocket' else result.fuse(tool)
                need(abs(result.Volume()-before)>1.e-8,'ineffective operation')
            need(result.isValid() and len(result.Solids())==1,'single solid required')
        return result


if __name__=='__main__':
    import argparse,secrets,time
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('plan',type=Path)
    parser.add_argument('new_output_directory',type=Path)
    args=parser.parse_args()
    design=Design.from_dict(json.loads(args.plan.read_text(encoding='utf8')))
    data,report=design.compile(Identity(int(time.time())-1,4096+secrets.randbelow(61440)))
    if report['backend'] in ('Z1','K1','K2','K3','K4','K6A','K6B','K8'):
        import sys
        report['release_status']='offline_only'
        print('Experiment mit Rundgeometrie. Wegen gemeldeter Hänger und Programmabbrüche '
              'nur offline analysieren. Vorerst weder in NovoViewer noch in CATIA öffnen.',file=sys.stderr)
    out=args.new_output_directory
    out.mkdir(parents=True,exist_ok=False)
    (out/(report['backend']+'.CATPart')).write_bytes(data)
    (out/'history.json').write_text(json.dumps(report,indent=2)+'\n')
