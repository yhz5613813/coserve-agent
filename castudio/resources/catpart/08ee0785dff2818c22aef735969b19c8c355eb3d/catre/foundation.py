"""Experimental R21 object prefix. Local numbers do not constitute a CATIA document."""
from dataclasses import dataclass
import struct
from .construct import byte, frame, integer, u32

X = bytes.fromhex
PREFIX = ('CATCatalogManager', 'catalogManager', 'catalogLinks', '') + tuple("""
MechanicalPart Part1 _PartProperties ShowNoShowStamp _FtrList _DefaultValuesObject
_ReferencePlanes CurrentFeature MainTool MechanicalTool ExternalPartInputs _UpdateRegister
ResultOUT MMAlias PartBody DefaultValuesBag CreationRelease MechanicalPartProperties WetArea
ResultIN Volume Density Mass VOLUME AREA MASS GSMPlane xy-plane fixed Type NO_MODIFY
FromExternalSpecification TypeObject Activity Position NewActivity Activity2 NewTMLayDownTolerance
GSMApproximation GSMInternal Component _AlgorithmConfiguration yz-plane zx-plane
""".split())
PLANES = ('xy-plane', 'yz-plane', 'zx-plane')


@dataclass(frozen=True)
class Root:
    # Independent counters observed in the header, not user-facing CAD dimensions.
    namespace: int
    nonce: int
    part_group: int
    part_stamp: int
    property_stamp: int
    body_tail: int
    plane_group: int
    plane_origin: int
    plane_base: int
    plane_stamp: int
    plane_tail: int
    result: int
    feature_count: int
    # Zero-based body roster slot. A mixed history can also list sketches
    # between operations, independently of the ShowNoShowStamp count.
    current_index: int | None = None

    @property
    def current(self):
        return self.feature_count if self.current_index is None else self.current_index


def stamp(value):
    return b'\x80' + value.to_bytes(5, 'little')


def fields(ctx, attrs):
    return b'\xfe'.join(ctx.ref(k) + (X(v) if isinstance(v, str) else v)
                        for k, v in attrs) + b'\xfe\xfe'


def obj(ctx, kind, role, serial, tick, ids, sub, flags, attrs, tail):
    h = bytes((0, flags)) + ctx.ref(kind) + ctx.ref(role) + b'\xea' + u32(serial)
    h += stamp(tick) + ids + bytes((3, sub))
    return frame(5, b'\0' + frame(6, h) + frame(7, fields(ctx, attrs)) + stamp(tail))


def planes(ctx, root):
    """Three plane/internal pairs in the narrow R21 layout."""
    result = {}
    groups = integer(root.plane_group) + integer(root.plane_origin)
    for i, role in enumerate(PLANES):
        serial = ctx.serial - 12 + 2*i
        ident = root.plane_base + 2*i
        tick = root.plane_stamp + 4*i
        tail = root.plane_tail + 2*i
        result[role] = obj(ctx, 'GSMPlane', role, serial, tick,
            integer(ident) + groups, 0x89, 0, [
                ('fixed', '82e8c01c3782'), ('Type', '82e8d41c379f'),
                ('NO_MODIFY', '81e8c01c37fe'), ('FromExternalSpecification', 'd4cae9d41a0437fe'),
                ('TypeObject', integer(ident-1) + X('e8d41a37fe')),
                ('Activity', 'd76be9d4170437fe'), ('Position', '81e9f4070437fe'),
                ('NewActivity', 'd76de9d4080437fe'), ('Activity2', '8017160000e9d408043782'),
                ('NewTMLayDownTolerance', '8001160000e9d4070437fe'),
                ('GSMApproximation', '81e9d4170437fe')], tail)
        result[role+'_type'] = obj(ctx, 'GSMInternal', 'GSMInternal', serial+1, tick+2,
            b'\x82' + integer(ident-1) + groups, 0x8a, 8, [
                ('Component', '81e8e01a37fe'), ('_AlgorithmConfiguration', '82e8e00a37fe')], tail-1)
    return result


def scalar(value):
    """A length in the tagged form of the specification. One and zero have codes of their own."""
    if value in (0, 1):
        return b'\xe7' if value else b'\xe8'
    return b'\xe6' + struct.pack('<d', value)


def prism_defaults(length, stamp=1):
    """The three Pad and Pocket defaults of a native bag, in the usual order and form.

    H-099 found them in 102 of 103 public R21 parts with a Pad. The length usually equals one
    prism length of the part. Thin thicknesses of 1 and 0 are the common values. The three
    entries share one small counter. CreationRelease has zero. The counter cannot be derived
    from a file. One is its smallest native value.
    """
    if not 1 <= stamp <= 79:
        raise ValueError('unsupported bag counter')
    head = bytes((0x81 + stamp,)) + X('e8c00737')
    return (('Prism_EndLimit_Length', head + scalar(float(length))),
            ('Prism_ThickThin1', head + scalar(1)), ('Prism_ThickThin2', head + scalar(0)))


def prefix(ctx, root, *, bag=()):
    """Object slots 1..14. DefaultValuesBag assumes a part without hole defaults.

    `bag` lists further scalar defaults that precede CreationRelease.
    """
    if ctx.serial != 21 or root.feature_count < 1:
        raise ValueError('only the first R21 rectangular sketch is supported')
    W = ctx.ref
    part = root.result + 3
    g = integer(root.part_group)
    ns = integer(root.namespace)
    h = X('0104') + W('CATCatalogManager') + W('catalogManager') + b'\xea' + u32(1)
    h += X('fef656c000080000') + root.nonce.to_bytes(2,'big') + root.namespace.to_bytes(4,'big')
    h += X('0000005d81') + ns*2 + X('0380ffffffff')
    links = W('catalogLinks') + X('81e8e0183787')
    links += b''.join(bytes((0x81, 129+i)) + X('e8016f') for i in (1,3,7,10,11,12))
    out = {'catalog': frame(5, b'\0'+frame(6,h)+frame(7,links+X('81fe'))+stamp(root.part_stamp-24))}
    def show(n):
        return ('ShowNoShowStamp', compact(n)+X('e8c01c37')+g)
    def feature_list(ident):
        return ('_FtrList', integer(ident)+X('e8f41a37fe'))
    n = 2*root.feature_count
    out['part'] = obj(ctx,'MechanicalPart','Part1',2,root.part_stamp,integer(part)+g+ns,0x82,0,[
        ('_PartProperties','82e8c01737fe'), show(n+3), feature_list(part-1),
        ('_DefaultValuesObject','82e8c01737fe'), ('_ReferencePlanes','84e8e01737fe'),
        ('CurrentFeature',compact(root.current+3)+X('e8c01737fe')),
        ('MainTool',X('82e8c017')+W('MechanicalTool')+b'\xfe'),
        ('ExternalPartInputs','d498e9f4170437fe'), ('_UpdateRegister','e304e9f4170437fe')],
        root.body_tail+2)
    out['body'] = obj(ctx,'MechanicalTool','MechanicalTool',3,root.part_stamp+2,
        b'\x82'+integer(part-2)+g+ns,0x83,8,[
            feature_list(root.result-1),show(n),('ResultOUT',integer(root.result)+X('e8d81737fe')),
            ('MMAlias',X('d4c9e8c01237')+W('PartBody'))],root.body_tail)
    ps = root.property_stamp
    out['defaults'] = obj(ctx,'DefaultValuesBag','DefaultValuesBag',4,ps,
        X('80ffffffffda70')+ns+ns,0x84,12,
        [*bag,('CreationRelease','81e8c01c37fe')],ps-1)
    out['properties'] = obj(ctx,'MechanicalPartProperties','MechanicalPartProperties',5,ps+2,
        integer(part-1)+g+integer(root.plane_origin),0x85,0,[
            ('_FtrList','84e8e01a37fe'), ('WetArea','82e8c81737fe'),
            ('ResultIN',integer(root.result)+X('e8d41737fe')), ('Volume','82e8c81737fe'),
            ('Density','81e9d4170437fe'), ('Mass','82e8c81737fe')],root.body_tail+1)
    for i,(kind,role) in enumerate((('VOLUME','Volume'),('AREA','WetArea'),('MASS','Mass'))):
        h = b'\0\0'+W(kind)+W(role)+b'\xea'+u32(6+i)+stamp(ps+(3,5,6)[i])
        h += X('81818103')+byte(0x86+i)
        tail = X('829681')+W(kind)+b'\xe8'+(X('fef6')+bytes(16) if i==0 else X('8149'))
        out[role] = frame(5, b'\x02'+frame(6,h)+frame(7,b'\xfe')+tail)
    out.update(planes(ctx,root))
    return out


def compact(n):
    if 0 <= n < 80:
        return byte(129+n)
    if 80 <= n < 5120:
        return bytes((209+n//256, n%256))
    return integer(n)
