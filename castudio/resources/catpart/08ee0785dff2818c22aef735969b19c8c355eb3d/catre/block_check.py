"""Read back a lab fragment using the existing graph reader and a narrow line decoder."""
import hashlib
import math
import struct
from .graph import tables, uint, decode, resolve


def line_points(record):
    # The first six operands are a point, a unit vector and parameter bounds.
    pos = 7 + uint(record, 9)
    end = pos + uint(record, pos+2)
    marker = bytes.fromhex('d53de8e407378881')
    pos = record.index(marker, pos + 6, end) + len(marker)
    values = []
    for _ in range(6):
        tag = record[pos]
        pos += 1
        if tag == 0xe6:
            values.append(struct.unpack_from('<d', record, pos)[0])
            pos += 8
        elif tag in (0xe7, 0xe8, 0xe9):
            values.append(0xe8 - tag)
        else:
            raise ValueError('unsupported coordinate tag')
    if record[pos:pos+2] != b'\xe7\xfe':
        raise ValueError('unexpected line suffix')
    x, y, dx, dy, lo, hi = values
    if (dx, dy) not in ((1,0), (0,1), (-1,0), (0,-1)) or not lo < hi:
        raise ValueError('invalid axis-aligned line')
    return [(x+dx*t, y+dy*t) for t in (lo, hi)]


def read_block(data):
    """Check selected fields. Does not validate CATIA compatibility."""
    (start, stop, words), = tables(data)
    if start or stop + uint(data, stop+2) != len(data):
        raise ValueError('unexpected dictionary boundary')
    nodes, edges = [], []
    count = cursor = 0
    while cursor < stop:
        size = uint(data, cursor+2)
        if data[cursor:cursor+2] != b'|\x05' or size < 19 or cursor+size > stop:
            raise ValueError('bad frame')
        node = decode(data, cursor, stop, words)
        if node:
            nodes.append(node)
            if node.kind == '2DLine':
                edges.append(line_points(data[cursor:cursor+size]))
        cursor += size
        count += 1
    ids = {n.ident:n for n in nodes}
    if count != 38 or len(ids) != len(nodes) or len(nodes) != 33:
        raise ValueError('unexpected R21 block graph')
    pad, = [n for n in nodes if n.kind == 'Pad']
    def follow(n, key, kind):
        target = ids.get(n.refs.get(key))
        if not target or target.kind != kind:
            raise ValueError('broken reference '+key)
        return target
    profile = follow(pad, 'Profile', 'Profile')
    sketch = follow(profile, 'ProfileList', 'PRTSketch')
    solver = follow(sketch, 'SolveManager', 'SolveManager')
    support = follow(solver, 'AbsoluteAxis', 'SketchSupport')
    axis = follow(pad, 'Direction', 'Axis1')
    if follow(axis, 'Direction', 'Profile') is not profile:
        raise ValueError('axis points to wrong profile')
    follow(pad, 'ResultOUT', 'Solid')
    start_limit = follow(pad, 'StartLimit', 'Limit')
    end_limit = follow(pad, 'EndLimit', 'Limit')
    if follow(pad, 'ThickThin1', 'LENGTH').role!='ThickThin1':
        raise ValueError('unexpected thickness reference')
    row, = resolve(nodes, stop)
    if 'length' not in row['dimensions']:
        raise ValueError('missing pad length')
    height = row['dimensions']['length']['value']
    points = [n.xy for n in nodes if n.kind == '2DPoint']
    if len(edges) != 4 or points != [p for edge in edges for p in edge]:
        raise ValueError('point and line data disagree')
    if any(edges[i-1][1] != edge[0] for i,edge in enumerate(edges)):
        raise ValueError('open wire')
    corners = points[::2]
    x, y = zip(*corners)
    width, depth = max(x)-min(x), max(y)-min(y)
    if (height <= 0 or len(set(corners)) != 4 or len(set(x)) != 2 or len(set(y)) != 2
            or min(x) != -max(x) or min(y) != -max(y)):
        raise ValueError('unexpected block geometry')
    # In this fragment only the two limit types, the start length and
    # ThickThin2 use the short marker 1 instead of a target identifier.
    markers = {(pad.ident,'ThickThin2'), (start_limit.ident,'Length'),
               (start_limit.ident,'Type'), (end_limit.ident,'Type')}
    if (len(markers)!=4 or 1 in ids or
            any(key not in ids[oid].short or ids[oid].refs[key]!=1 for oid,key in markers)):
        raise ValueError('unexpected anonymous field marker')
    missing = [(n.kind, field, ref) for n in nodes for field,ref in n.refs.items()
               if ref not in ids and (n.ident,field) not in markers]
    if not support.refs.get('GenerElts') or missing != [('SketchSupport', 'GenerElts', support.refs['GenerElts'])]:
        raise ValueError('unexpected unresolved explicit references')
    return dict(format='R21 experimental fragment', is_catpart=False, catia_tested=False,
                sha256=hashlib.sha256(data).hexdigest(), framing_bytes=stop,
                dictionary_bytes=len(data)-stop, frames=count, decoded_nodes=len(nodes),
                unresolved_in_decoded_subset=missing, pad=pad.alias, sketch=sketch.alias,
                corners_xy_mm=corners, dimensions_mm=dict(width=width, depth=depth, height=height))


def step_check(report, path):
    """Reconstruct only from decoded geometry, assuming XY and positive Z."""
    import cadquery as cq
    dims = report['dimensions_mm']
    model = cq.Workplane('XY').polyline(report['corners_xy_mm']).close().extrude(dims['height'])
    cq.exporters.export(model, str(path))
    solids = cq.importers.importStep(str(path)).solids().vals()
    solid, = solids
    box = solid.BoundingBox()
    sizes = [box.xlen, box.ylen, box.zlen]
    expected = [dims[k] for k in ('width', 'depth', 'height')]
    if (not solid.isValid() or len(solid.Faces()) != 6
        or not all(math.isclose(a,b,abs_tol=1e-6) for a,b in zip(sizes,expected))
        or not math.isclose(solid.Volume(), math.prod(expected), rel_tol=1e-7)):
        raise ValueError('STEP round trip failed')
    return dict(cadquery=cq.__version__, valid_solids=1, faces=6, bbox_mm=sizes,
                volume_mm3=solid.Volume(), assumed_direction='+Z')
