"""Experimental H-047 backend for the existing catre Design language.

One centered rectangular Pad and a blind Pocket on XY. JSON names and roof
rules belong to the source graph. The file receives resolved dimensions.
"""
from functools import partial
from math import pi
from struct import unpack_from, error
import json

from .assembly import indexed
from .foundation import compact
from .graph import decode
from .links import vector
from .spec_stream import parse, ref
from .check_document import read_regions
from .check_k1 import verify_k1
from .design import Design, Operation, Sketch
from .display import with_display
from .document import project
from .k1 import graph, journal
from .k5 import create_k5, read_window, verify_k5
from .k59_measure import corners, measure, position_table
from .lineage import confirmed
from .pocket import Plate, Window, make_spec, modes, read_plate
from .profile_guard import sketch_paths
from .q2 import pack_result
from .scope import need, read_graph


def parse_design(text):
    """Parse a graph without silently ignoring a duplicate dimension."""
    def unique(pairs):
        obj = dict(pairs)
        need(len(obj) == len(pairs), 'duplicate JSON key')
        return obj

    def dimension(x):
        need(type(x) in (int, float) and .01 <= x <= 100000, 'invalid dimension')
        return x

    doc = json.loads(text, object_pairs_hook=unique)
    need(isinstance(doc, dict) and type(doc.get('operations')) is list and
         type(doc.get('sketches')) is list and
         len(doc['operations']) == len(doc['sketches']) == 2, 'two sketches and operations required')
    ops = doc['operations']
    need(all(isinstance(o, dict) for o in ops) and
         {o.get('kind') for o in ops} == {'Pad', 'Pocket'}, 'expected Pad and Pocket')
    pad = next(o for o in ops if o['kind'] == 'Pad')
    cut = next(o for o in ops if o['kind'] == 'Pocket')
    height = dimension(pad.get('length'))
    if 'roof_mm' in cut:
        need('length' not in cut, 'choose length or roof_mm')
        cut['length'] = height - dimension(cut.pop('roof_mm'))
    need(dimension(cut.get('length')) < height, 'blind pocket required')
    for sk in doc['sketches']:
        need(isinstance(sk, dict) and isinstance(sk.get('dimensions'), list), 'dimensions array')
        for d in sk['dimensions']:
            dimension(d)
    try:
        design = Design.from_dict(doc)
    except (TypeError, KeyError) as exc:
        raise ValueError('invalid construction graph') from exc
    _model(design)
    return design


def _model(design):
    need(len(design.operations) == len(design.sketches) == 2 and
         [o.kind for o in design.operations] == ['Pad', 'Pocket'] and
         all(s.support == 'XY' and s.x == s.y == 0 for s in design.sketches.values()),
         'expected two centered XY profiles')
    name, part = design.native_model()
    need(name in ('K2', 'K5') and not part.through, 'blind rectangular or circular pocket required')
    return part


def _dimensions(b):
    return b.width, b.depth, b.height


def as_design(part):
    """Canonical geometry graph. The original source names and formulas are not recoverable."""
    x, y, z = _dimensions(part.base)
    if isinstance(part, Window):
        a, b, d = _dimensions(part.cutter)
        sketch = Sketch('window', 'rectangle', (a, b))
    else:
        d = part.depth
        sketch = Sketch('bore', 'circle', (part.radius,))
    return Design([Sketch('outline', 'rectangle', (x, y)), sketch],
                  [Operation('base', 'Pad', 'outline', None, z),
                   Operation('cut', 'Pocket', sketch.name, 'base.ResultOUT', d)])


def scene_links(scene, graph_data, result):
    """Verify the two different IDs in the nested display against the live scope."""
    need(scene[:2] == b'\xa3\xff' and unpack_from('<I', scene, 2)[0] == len(scene)-2 and
         scene[146:148] == b'\x95\xff' and scene[187:192] == bytes.fromhex('ffff020001'),
         'unexpected scene layout')
    scopes, _, _ = read_graph(graph_data)
    visible = [s for s in scopes.values() if s.flag and s.feature == result]
    need(len(visible) == 1, 'unique visible result')
    feature = unpack_from('<I', scene, 131)[0]
    body = unpack_from('<I', scene, 183)[0]
    need((feature, body) == (result, visible[0].body), 'stale scene reference')
    return dict(feature=feature, body=body)


def _root_refs(spec, operation):
    stream = parse(spec)
    root = stream.rows[1]
    words = stream.words
    prefix = ref(words, '_PartProperties') + compact(5)
    need(root.kind == 'MechanicalPart' and root.data.startswith(prefix), 'part properties')
    members, tail = indexed(root.data[len(prefix):], words, '_FtrList')
    expected = []
    for i, kind in [(9,'GSMPlane'),(11,'GSMPlane'),(13,'GSMPlane'),
                    (3,'MechanicalTool'),(5,'MechanicalPartProperties')]:
        row = stream.rows[i-1]
        node = decode(spec, row.offset, row.end, words)
        need(row.kind == kind and node is not None, 'root target')
        expected.append((i, node.ident))
    need(members == expected, 'root member ID mismatch')
    need(tail == ref(words,'_DefaultValuesObject') + compact(4)
         + ref(words,'_ReferencePlanes') + vector(9,11,13)
         + ref(words,'CurrentFeature') + compact(operation)
         + ref(words,'MainTool') + compact(3), 'root references')


def inspect(raw):
    """Read an H-047 document without the source design or a reference file."""
    try:
        return _inspect(raw)
    except (IndexError, KeyError, TypeError, error, OverflowError, AttributeError) as exc:
        raise ValueError('malformed or unsupported R21 record') from exc


def _inspect(raw):
    regions = read_regions(raw)
    need(len(regions) == 40, 'cached R21 document required')
    spec, history = (regions[i].payload for i in (16, 23))
    paths = sketch_paths(spec)
    _root_refs(spec, paths['Pocket'][0])
    chain = confirmed(spec, history)
    need([s.kind for s in chain] == ['Pad', 'Pocket'] and all(
        (s.operation, s.sketch) == paths[s.kind][::2] for s in chain), 'history/profile conflict')
    scene = read_regions(regions[36].payload)[12].payload
    links = scene_links(scene, history, chain[-1].result)
    path = paths['Pocket']
    if path == (65, 73, 55):
        part = read_window(spec)
        need(not part.through, 'blind pocket required')
        check = verify_k5(raw, require_centered_base=True, require_local_plane=True)
        a, b, depth = _dimensions(part.cutter)
        area = a*b
        points, _ = position_table(scene, (16, 0))
        need(set(points) == corners(_dimensions(part.base)) | corners(_dimensions(part.cutter)),
             'rectangle cache mismatch')
        centered = True
    else:
        need(path in ((60, 68, 53), (62, 70, 55)), 'unknown circular pocket')
        centered = path[2] == 55
        part = read_plate(spec, blind=True, centered_base=centered)
        check = verify_k1(raw, blind=True, centered_base=centered)
        readings = measure(raw, stock=_dimensions(part.base))
        need(readings['consistent_radii'] and readings['consistent_depths'], 'stale dimensions')
        depth, area = part.depth, pi*part.radius**2
    x, y, z = _dimensions(part.base)
    return as_design(part), dict(sha256=check['sha256'], bytes=len(raw), paths=paths, scene=links,
        spec_objects=check['spec_objects'], topology=check['topology'], dimensioned_base=centered,
        depth_mm=depth, roof_mm=z-depth, expected_volume_mm3=x*y*z-area*depth,
        catia_tested=False)


def compile_design(design, identity, *, legacy_base=False):
    """Synthesize the whole document. No CATPart input is read."""
    part = _model(design)
    if isinstance(part, Plate):
        flags = dict(centered_base=not legacy_base)
        entries = project(identity, 'K2.CATPart', part,
                          check=partial(read_plate, blind=True, **flags),
                          make=partial(make_spec, radial=True, **flags),
                          product_id=identity.line_id+87)
        j = journal(part)
        plain = pack_result(identity, entries, j, graph_builder=lambda c,s,a: graph(c,s,a,j),
                            mode_builder=modes)
        raw = with_display(plain, variant='curved')
    else:
        need(not legacy_base, 'legacy base option is only for K5.9')
        raw = with_display(create_k5(part, identity, local_plane=True, shared=True,
                           axis_constraints=True, dimensions=True, centered=True, centered_base=True))
    decoded, report = inspect(raw)
    need(_model(decoded) == part, 'readback differs from requested dimensions')
    return raw, report
