"""Additional native solid layouts for verified, published STEP + design records."""
import hashlib
import math
import secrets
import time

from independent_design import _place, _require, read_design_graph


def layout(design):
    """Select only by operations. The backend validates the complete reachable chain."""
    if not isinstance(design, dict) or not isinstance(design.get('nodes'), list):
        return None
    nodes = design['nodes']
    ops = set()
    for n in nodes:
        if not isinstance(n,dict) or not isinstance(n.get('op'),str):
            return None
        op = n['op']
        ops.add(op)
        if op in ('fillet', 'make_fillet_rsolid'):
            return 'fillet'
        if op in ('polyline','make_polyline_wire'):
            points = n.get('params',{}).get('points') if isinstance(n.get('params'),dict) else None
            if isinstance(points,list) and (len(points) > 5 or
                                            len(points) == 5 and points[0] != points[-1]):
                return 'outline'
        if op == 'make_wire_from_edges_rwire' and isinstance(n.get('inputs'),list) and len(n['inputs']) > 4:
            return 'outline'
    if (ops & {'union','make_union_rsolid'} and not ops & {'cut','make_cut_rsolid','box','make_box_rsolid'}
            and ops & {'cylinder','make_cylinder_rsolid','circle_profile','make_circle_face',
                       'make_circle_wire','make_circle_redge'}):
        return 'shaft'
    return None


def _pads(design):
    from independent_model import Feature
    from independent_shaft import prepare
    nodes, _, _ = read_design_graph(design)
    features, sources = [], []

    def add(key, moves=(), operation=None, groups=()):
        node, op, data = nodes[key]
        if op in ('translate','rotate','mirror','scale'):
            add(node['inputs'][0], (key,*moves), operation, groups)
        elif op == 'union':
            for i,item in enumerate(node['inputs']):
                add(item, moves, operation or (key if i else None), groups+((key,) if operation else ()))
        else:
            _require(op == 'cylinder', 'Stepped stock requires circular Pads')
            row, _, _ = _place(op, data, (nodes[t][1:] for t in moves), round_pad=True)
            r,h = row['dims']
            x,y,z = row['base']
            features.append(Feature('Pad','cylinder',(r,),h,x,y,z))
            source = dict(sourceId=operation or key, placements=list(reversed(moves)))
            if operation:
                source['primitiveId'] = key
            if groups:
                source['groupIds'] = list(groups)
            if node['inputs']:
                profile = node['inputs'].copy()
                for p in profile:
                    profile.extend(nodes[p][0]['inputs'])
                source['profileSources'] = [dict(sourceIds=profile, placements=[])]
            sources.append(source)

    add(design['root'])
    _require(len(features) > 1, 'Expected consecutive Pads')
    prepare(features)
    return features, sources


def check(kind, design):
    if kind == 'fillet':
        from independent_fillet import check as preflight
    elif kind == 'outline':
        from independent_outline_source import check as preflight
    else:
        preflight = _pads
    return preflight(design)


def export(kind, record, step):
    if kind == 'fillet':
        from independent_fillet import export as write
        return write(record, step)
    if kind == 'outline':
        from independent_outline_source import export as write
        return write(record, step)
    from catre.product import Identity
    from independent_brep import verify_material
    from independent_shaft import build
    data = step.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    from independent_design import captured_solid
    _require(captured_solid(record) and record.get('source_sha256') == digest,
             'Expected a captured matching solid build')
    design = record['design_record']
    features, sources = _pads(design)
    expected = math.fsum(f.area*f.height for f in features)
    if 'volume_mm3' in record:
        _require(math.isclose(record['volume_mm3'],expected,rel_tol=1e-7), 'Recorded volume disagrees with the feature tree')
    comparison = verify_material(data,features)
    identity = Identity(int(time.time()), secrets.randbelow(0xf000)+0x1000)
    raw, info = build(features,identity)
    info.update(source_sha256=digest, input_verification=dict(method='occt',**comparison))
    if design['parameters']:
        info['parameter_links'] = dict(native_constraints=False, unavailable={
            p['name']:'pad-dimension-not-linked' for p in design['parameters']})
    names = info['expected_history']
    _require(len(names) == 2*len(features), 'Incorrect Pad and sketch references')
    info['history_features'] = [dict(step=i+1,kind='pad',**source,driverInputs=[],
                                     treeName=names[2*i+1],label=names[2*i+1],sketchName=names[2*i])
                                for i,source in enumerate(sources)]
    return raw, info
