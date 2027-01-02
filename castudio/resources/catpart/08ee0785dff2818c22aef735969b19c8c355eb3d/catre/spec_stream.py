"""Experimental, bounded R21 OSMX specification stream. No document container."""
from dataclasses import dataclass
from .assembly import build, inspect
from .construct import frame, byte, u32
from .foundation import compact
from .graph import tables, uint, word
from .sections import section, compact_at, end_of

# Opaque type signatures shared by the R21 reference files. Only the leading
# 28 types are needed for a single rectangular pad. Not a general type library.
FAMILIES = {
    4:'09dc64110000011e35dc47a100000001', 6:'8086f01c00006ef135daebc0000b71b7',
    8:'809be8250000584b36fa40d80008119e', 13:'09dc64110000010335dc485300000001',
    14:'09dc6411000000eb35dc480000000001', 15:'09dc6411000000e935dc497800000001'}
FAMILIES[16]='808998c700004e46364c066900098f57'
TYPES = {
    'CstAttr_Dimension':(4,59,'00000000'), 'CstAttr_DimensionAxis':(4,60,'00000000'),
    'EdgeFillet':(15,22,'3651544b'), 'CstEdgeRibbon':(15,18,'3651544b'),
    'FeatureIntersectionEdge':(4,120,'772c2c48'), 'FeatureREDGE':(4,21,'a147dc35'),
    'BrpIRedge':(16,4,'69064c36'), 'Real':(6,3,'00000000'),
    'FeatureFSUR':(4,18,'a147dc35'), 'BrpRsur':(16,5,'69064c36'),
    'ShortBrpLocation':(16,8,'25d0b83f'),
    'MechanicalPart':(4,4,'f9d23248'), 'MechanicalTool':(4,62,'66e0364d'),
    'DefaultValuesBag':(4,68,'a947dc35'), 'MechanicalPartProperties':(4,69,'a947dc35'),
    'VOLUME':(6,79,'00000000'), 'AREA':(6,89,'00000000'), 'MASS':(6,72,'00000000'),
    'GSMPlane':(8,40,'d940fa36'), 'GSMInternal':(8,9,'4f640742'),
    'PRTSketch':(13,2,'5b48dc35'), 'SolveManager':(14,10,'8b722d4d'),
    'SketchSupport':(14,11,'8b722d4d'), '2DAxis_Origin':(14,28,'8b722d4d'),
    '2DAxis_HDirection':(14,8,'8b722d4d'), '2DAxis_VDirection':(14,9,'8b722d4d'),
    '2DLine':(14,13,'1b883d3c'), 'Pad':(15,32,'3651544b'), 'Solid':(4,10,'e788b93b'),
    'Limit':(15,9,'3651544b'), 'PrismLimitType':(15,7,'3651544b'),
    'LENGTH':(6,56,'00000000'), 'Profile':(15,53,'3651544b'), 'Axis1':(15,4,'3651544b'),
    'RelationSymetric':(6,42,'00000000'), 'Boolean':(6,44,'00000000'),
    '2DPoint':(14,12,'1b883d3c'), 'ConstraintDYS':(4,30,'d3a00e39'),
    'MFparameter':(4,74,'65088d3f'), '2DCircle':(14,14,'1b883d3c')}

X = bytes.fromhex
FLAGS = b'NOTHING-CNEXTINFOS-UpdateVersion-StreamBlock-SafeEarlyBlock-StrongEarly'
BUILD = b'V5R21SP0HF0 built on 04-14-2011.20.00'
HEADER = b'OSMX'+X('a48200')+u32(len(FLAGS))+FLAGS+byte(len(BUILD)+1)+BUILD+X('e704')


# Additional object types seen on the two R21 hole revisions.
for name, code in [('HoleLimit',28),('HoleLimitType',8),('Hole',29),('SimpleLimit',6),
                   ('SweepLimitType',5),('HoleCounterBoredType',26),('Pocket',33)]:
    TYPES[name] = (15,code,'3651544b')
for name, code in [('ANGLE',60),('String',5),('DesignTable',173),('Integer',4),('DTTextSheet',175)]:
    TYPES[name] = (6,code,'00000000')


def descriptor(kind):
    family,code,tail = TYPES[kind]
    return (compact(family)+X('e52e0000001103'+FAMILIES[family]+'07000000050009')+
            u32(code)+X('000c0000000000000000000004'+tail+'e681'))


def ref(words,name):
    i = words.index(name)
    return byte(52+i) if i<202 else b'2'+u32(i+1)


# Graphic defaults that three producers of the public R21 population share. See formats/h101.md.
VISUAL = {'2DLine':('VPLine','8eed8419ffffff0102'),'2DCircle':('VPLine','8eed8419ffffff0102'),
          '2DPoint':('VPPoint','8eec84058c8c8c08')}


def attributes(kind,words):
    items = []
    axes = ('SketchSupport','2DAxis_Origin','2DAxis_HDirection','2DAxis_VDirection')
    if kind in VISUAL and VISUAL[kind][0] in words:
        # A dictionary that lists the graphic words selects the native pair for sketch elements.
        name,value = VISUAL[kind]
        items.append(ref(words,name)+X(value))
    if kind in axes or kind in ('2DLine','2DPoint','2DCircle','PRTSketch'):
        opts = 'cd' if kind=='PRTSketch' else 'c4'
        items.append(ref(words,'VPGlobal')+X('8eea84'+opts+'ff00'))
    if kind in axes or kind=='GSMPlane':
        items.append(ref(words,'FromArtToShape')+X('8382'))
    return compact(len(items))+b''.join(items)


def dictionary(words):
    data = compact(len(words))
    for name in words:
        encoded = name.encode('utf8')
        data += (byte(1+len(encoded)) if len(encoded)<255 else b'\0'+u32(len(encoded)))+encoded
    return frame(2,data)


def wrap(types,objects,visuals,words):
    head = HEADER+u32(len(HEADER)+4+len(types)+len(objects)+len(visuals))
    return head+types+objects+visuals+dictionary(words)


def generate(block, *, identity=None):
    return assemble(build(block, identity=identity))


def assemble(fragment, *, visual=False):
    (_,stop,words), = tables(fragment)
    rows,_ = section(fragment,0,stop,words)
    words += ['FromArtToShape','VPGlobal']
    if visual:
        # Native dictionaries list the words of the value block in the order of their first use.
        words += [name for name in ('VPLine','VPPoint') if any(VISUAL.get(r.kind,('',))[0]==name for r in rows)]
    kinds = list(dict.fromkeys(r.kind for r in rows[1:]))
    types = frame(12,compact(len(kinds))+b''.join(map(descriptor,kinds)))+compact(len(rows))
    attrs = frame(11,b''.join(attributes(r.kind,words) for r in rows))+b'\xfe'
    return wrap(types,fragment[:stop],attrs,words)


@dataclass
class Stream:
    start: int
    end: int
    kinds: list
    types: list
    rows: list
    attrs: list
    words: list
    first: int
    last: int


def parse(data):
    """Recognize only R21 examples with the observed header and fixed-width type records."""
    found = []
    for lo,stop,words in tables(data):
        if not {'Pad','PRTSketch'}.issubset(words) or not {'2DLine','2DCircle'}.intersection(words):
            continue
        start = data.rfind(HEADER,lo,stop)
        if start<0:
            continue
        offset = start+len(HEADER)
        if start+uint(data,offset)!=stop:
            raise ValueError('bad OSMX directory offset')
        pos = offset+4
        end = end_of(data,pos,stop,12)
        n,pos = compact_at(data,pos+6)
        if pos+n*54!=end:
            raise ValueError('unrecognized type table')
        types = [data[i:i+54] for i in range(pos,end,54)]
        count,first = compact_at(data,end)
        rows,last = section(data,first,stop,words)
        if not rows or max(r.serial for r in rows)!=count or rows[0].kind!='CATCatalogManager':
            raise ValueError('object count')
        kinds = [None]*n
        for row in rows[1:]:
            tag,_ = compact_at(data,row.link+8)
            if not 1<=tag<=n or kinds[tag-1] not in (None,row.kind):
                raise ValueError('inconsistent type index')
            kinds[tag-1] = row.kind
        if None in kinds:
            raise ValueError('unused type')
        attr_end = end_of(data,last,stop,11)
        pos = last+6
        attrs = []
        widths = {'VPGlobal':6,'VPLine':9,'VPPoint':8,'FromArtToShape':2}
        for row in rows:
            begin = pos
            cnt,pos = compact_at(data,pos)
            for _ in range(cnt):
                label,pos = word(data,pos,words)
                if label not in widths:
                    raise ValueError('unknown visualization attribute '+label)
                pos += widths[label]
            if pos>attr_end:
                raise ValueError('attributes exceed section')
            attrs.append(data[begin:pos])
        if pos!=attr_end or data[pos:stop]!=b'\xfe':
            raise ValueError('visualization boundary')
        found.append(Stream(start,stop+uint(data,stop+2),kinds,types,rows,attrs,words,first,last))
    if len(found)!=1:
        raise ValueError('one matching specification stream required')
    return found[0]


def validate(data):
    s = parse(data)
    if s.start or s.end!=len(data) or len(s.kinds)!=28 or len(s.rows)!=52:
        raise ValueError('single-pad stream required')
    if list(map(descriptor,s.kinds))!=s.types:
        raise ValueError('type descriptor mismatch')
    if [attributes(r.kind,s.words) for r in s.rows]!=s.attrs:
        raise ValueError('unexpected display attributes')
    result = inspect(data[s.first:s.last]+dictionary(s.words))
    result['inner_object_sha256'] = result.pop('sha256')
    return result
