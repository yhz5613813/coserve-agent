"""Experimental, bounded source graph for full offline R21 regeneration."""
from dataclasses import fields
from graphlib import TopologicalSorter
from math import isfinite

from . import centered, counterbore, k13, through63, thread65
from .construct import Block
from .design import Design, Operation, Sketch
from .display import with_display
from .scope import need
from .position68 import solve

HOLES = {'Blind': (k13.Blind,k13.create), 'Through': (through63.Through,through63.create),
         'Counterbore': (counterbore.Counterbore,counterbore.create),
         'Tapped': (thread65.Tapped,thread65.create)}


def sequence(features):
    """Check the complete operation list before resolving, writing or verifying it."""
    need(type(features) is list and 1<=len(features)<=3 and
         all(type(f) is dict and type(f.get('kind')) is str for f in features)
         and features[0]['kind']=='Pad','expected Pad and supported cuts')
    kinds = [f['kind'] for f in features[1:]]
    if len(kinds)==1:
        need(kinds[0]=='Pocket' or kinds[0] in HOLES,'unsupported cut')
    if len(kinds)==2:
        need(kinds in (['Blind','Through'],['Pocket','Through'],
                       ['Pocket','PositionedThrough']),'unsupported two-cut chain')


def dimensions(source, change=None):
    """Resolve named millimetre quantities in dependency order. Only drivers can change."""
    need(type(source) is dict and set(source)=={'unit','parameters','features'}
         and source['unit']=='mm','expected parameters and features in mm')
    params = source['parameters']
    features = source['features']
    need(type(params) is dict and 0<len(params)<=128 and
         all(type(k) is str and k.isidentifier() for k in params),'invalid parameter names')
    sequence(features)
    paired = len(features)==3
    deps = {}
    for key,v in params.items():
        if type(v) is list:
            need(len(v)==3 and v[1] in ('+','-') and
                 all(type(i) is str and i in params for i in v[::2]),'invalid relation')
            deps[key] = v[::2]
        else:
            need(type(v) in (float,int) and abs(v)<=100000,'invalid driving dimension')
            deps[key] = []
    overrides = {} if change is None else change
    need(type(overrides) is dict and all(k in deps and not deps[k] for k in overrides),
         'can only edit driving dimensions')
    values = {}
    for key in TopologicalSorter(deps).static_order():
        val = overrides.get(key,params[key])
        if deps[key]:
            a,b = (values[n] for n in deps[key])
            val = a+b if val[1]=='+' else a-b
        need(type(val) in (float,int) and abs(val)<=100000 and isfinite(val),'invalid mm')
        values[key] = val
    resolved = []
    used = set()
    for feature in features:
        kind = feature['kind']
        refs = {k:v for k,v in feature.items() if k!='kind'}
        center = {}
        if kind=='PositionedThrough':
            need('position' in refs,'position equations required')
        shape = 'Through' if kind=='PositionedThrough' else kind
        if shape in HOLES and 'position' in refs:
            need('x' not in refs and 'y' not in refs,'ambiguous XY drivers')
            center,drivers = solve(refs.pop('position'),values,resolved[0])
            used.update(drivers)
        if kind=='Pocket':
            required = {'diameter','depth'}
        else:
            need((kind=='Pad' and not resolved) or (shape in HOLES and (len(resolved)==1 or paired)),
                 'invalid sequence')
            required = {f.name for f in fields(Block if kind=='Pad' else HOLES[shape][0])}
        need((set(refs)|set(center))==required and all(type(n) is str and n in values for n in refs.values()),
             'feature dimensions')
        used.update(refs.values())
        resolved.append(dict(kind=kind,**center,**{k:values[v] for k,v in refs.items()}))
    for key in reversed(values):
        if key in used:
            used.update(deps[key])
    need(used==set(values),'unused parameter')
    return values,resolved


def synthesize(plan,identity):
    sequence(plan)
    pad = plan[0]
    stock = Block(pad['width'],pad['depth'],pad['height'])
    base = Sketch('Base','rectangle',(stock.width,stock.depth))
    first = Operation('Stock','Pad',base.name,None,stock.height)
    if len(plan)==1:
        plain,_ = Design([base],[first]).compile(identity)
        return with_display(plain),'Q2'
    cut = plan[1]
    kind = cut['kind']
    if len(plan)==3 and kind=='Pocket':
        from .k19 import create
        from .pocket import Plate
        plate = Plate(stock,cut['diameter']/2,cut['depth'])
        last = through63.Through(**{k:v for k,v in plan[2].items() if k!='kind'})
        positioned = plan[2]['kind']=='PositionedThrough'
        return create(plate,last,identity,positioned=positioned),'K20' if positioned else 'K19'
    if kind=='Pocket':
        circle = Sketch('Circle','circle',(cut['diameter']/2,))
        second = Operation('Recess','Pocket',circle.name,first.output,cut['depth'])
        raw,_ = centered.compile_design(Design([base,circle],[first,second]),identity)
        return raw,'K5.10'
    if len(plan)==3:
        from .k18 import create
        blind = k13.Blind(**{k:v for k,v in cut.items() if k!='kind'})
        last = through63.Through(**{k:v for k,v in plan[2].items() if k!='kind'})
        return create(stock,blind,last,identity),'K18'
    cls,writer = HOLES[kind]
    bore = cls(**{k:v for k,v in cut.items() if k!='kind'})
    return writer(stock,bore,identity),kind


def regenerate(source,identity,change=None):
    """Rebuild the complete file from the source graph. The source remains unchanged."""
    before,original = dimensions(source)
    values,plan = dimensions(source,change)
    raw,backend = synthesize(plan,identity)
    dirty = [k for k in values if values[k]!=before[k]]
    first = next((i for i,f in enumerate(plan) if f!=original[i]),len(plan))
    return raw,dict(backend=backend,values_mm=values,features=plan,changed=dirty,
                    affected=[f['kind'] for f in plan[first:]],native='untested')
