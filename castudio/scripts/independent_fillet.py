"""Standalone K8. The selected line belongs to the evaluated stock, before finishing."""
import hashlib
import math
import secrets
import time
from dataclasses import dataclass

from independent_design import _RULES, _arguments, _frame, _name, _number, _require, _vector, compile_design
from independent_model import Feature


@dataclass(frozen=True)
class Plan:
    stock: Feature
    corner: str
    radius: float
    index: int | None
    endpoints: tuple
    pad_id: str
    placements: tuple
    finish_id: str


def _graph_edge(selector, params):
    _require(selector.keys() == {'target_kind', 'geo_selector'} and selector['target_kind'] == 'edge'
             and params.keys() == {'radius', 'edge_count', 'selected_edges', 'selected_edge_node_ids'}
             and _number(params['edge_count']) == 1, 'Expected one graph edge')
    geo = selector['geo_selector']
    edge = params['selected_edges'][0]
    _require(edge.keys() == {'graph_id', 'node_id', 'output_slot', 'kind', 'topo_id', 'selector_hint'}
             and all(_name(edge[k]) for k in ('graph_id', 'node_id', 'topo_id'))
             and edge['kind'] == 'EDGE' and _number(edge['output_slot']) == 0
             and type(params['selected_edge_node_ids']) is list and len(params['selected_edge_node_ids']) == 1
             and _name(params['selected_edge_node_ids'][0]), 'Invalid runtime selection ID')
    # The runtime ref can predate selection-node creation. The ordered design
    # inputs establish ownership. metadata_geo indices are local annotations.
    hint = edge['selector_hint']
    _require(geo.keys() <= {'mode', 'kind', 'metadata_geo', 'bbox', 'geom_type', 'length', 'center', 'start', 'end'}
             and geo['mode'] == 'geo_exact' and geo.get('geom_type', 'LINE') == 'LINE'
             and hint['kind'] == geo['kind'] == 'edge' and type(hint['tags']) is list
             and all(type(tag) is str and tag.strip() for tag in hint['tags'])
             and type(geo['metadata_geo']) is dict and _number(hint['length']) == _number(geo['length']),
             'Expected an exact boundary line')
    if 'edge_index' in geo['metadata_geo']:
        index = geo['metadata_geo']['edge_index']
        _require(type(index) is int and 0 <= index <= 2**53-1, 'Invalid local edge index')
    if 'center' in hint:
        # Only a vertical edge of a box can have its midpoint on both XY extremes.
        _require(hint.keys() == {'kind','tags','length','center'} and not {'start','end'} & geo.keys()
                 and _vector(hint['center']) == _vector(geo['center']), 'Conflicting selector center')
        x, y, z = _vector(geo['center'])
        ends = ((x, y, z-geo['length']/2), (x, y, z+geo['length']/2))
    else:
        _require(hint.keys() == {'kind','tags','length','start','end'}
                 and all(_vector(hint[k]) == _vector(geo[k]) for k in ('start','end')), 'Conflicting endpoints')
        ends = tuple(sorted((_vector(geo['start']), _vector(geo['end']))))
    if 'bbox' in geo:
        _require(geo['bbox'].keys() == {'min', 'max'}
                 and ends == (_vector(geo['bbox']['min']), _vector(geo['bbox']['max'])), 'Inconsistent edge bounds')
    return ends, geo, None


def _model_edge(params):
    _require(params.keys() == {'radius', 'edges', 'edge_indices', 'selected_edges'}
             and (params['edges'] is None) != (params['edge_indices'] is None), 'Expected explicit Model edge')
    indices = params['edges'] if params['edges'] is not None else params['edge_indices']
    edge = params['selected_edges'][0]
    _require(edge.keys() == {'index', 'length', 'center', 'endpoints'} and type(edge['index']) is int
             and 0 <= edge['index'] < 12 and indices == [edge['index']] and type(indices[0]) is int
             and type(edge['endpoints']) is list and len(edge['endpoints']) == 2, 'Wrong Model edge index')
    return tuple(sorted(map(_vector, edge['endpoints']))), edge, edge['index']


def _parse(design):
    """Parse the entire v2 chain without importing OCCT or the preview renderer."""
    from catre.construct import Block
    from catre.fillet_spec import Round

    try:
        nodes = design['nodes']
        graph = design['engine'] == 'GraphSession'
        _require(type(nodes) is list and 2 + graph <= len(nodes) <= 2048
                 and all(type(n) is dict and _name(n.get('id')) for n in nodes)
                 and len({n['id'] for n in nodes}) == len(nodes), 'Invalid fillet chain')
        finish = nodes[-1]
        base = nodes[:-2] if graph else nodes[:-1]
        _require(design['root'] == finish['id'] and finish['op'] == ('make_fillet_rsolid' if graph else 'fillet')
                 and base[0]['op'] == ('make_box_rsolid' if graph else 'box')
                 and all(n['op'] == ('make_translate_rshape' if graph else 'translate') for n in base[1:])
                 and finish['inputs'] == [n['id'] for n in nodes[len(base)-1:-1]], 'Expected a terminal box fillet')
        if graph:
            _require(nodes[-2]['op'] == 'make_select_redge' and nodes[-2]['inputs'] == [base[-1]['id']],
                     'Selection must belong to the same stock')
        features, edits = compile_design(dict(design, nodes=base, root=base[-1]['id']))
        stock, = features
        _require(stock.kind == 'Pad' and stock.profile == 'box' and (stock.x, stock.y, stock.start) == (0, 0, 0),
                 'K8 requires a centered XY Pad at Z=0')
        parameters = {p['name']: p for p in design['parameters']}
        for node in nodes:
            origin, axes = _frame(node)
            _require(all(v.value == 0 for v in origin) and axes == [(0, 1), (1, 1), (2, 1)], 'Expected world frame')
        for node in nodes[len(base):]:
            unknown = node.get('untraced_parameters', [])
            _require(node.keys() <= {'id', 'op', 'inputs', 'params', 'frame', 'parameter_refs', *_RULES,
                                     'untraced_parameters', 'label', 'id_source'}
                     and node['id_source'] in ('name', 'section', 'auto')
                     and (node['id_source'] == 'auto' and 'label' not in node or _name(node.get('label')))
                     and type(unknown) is list and ('untraced_parameters' not in node or unknown)
                     and all(_name(k) and k in parameters for k in unknown)
                     and len(set(unknown)) == len(unknown) and type(node['params']) is dict,
                     'Invalid fillet or selection metadata')
            numeric = {'radius': node['params']['radius']} if node is finish else {}
            _arguments(dict(node, params=numeric), parameters)
        p = finish['params']
        _require(type(p['selected_edges']) is list and len(p['selected_edges']) == 1, 'Expected one selected edge')
        ends, edge, index = _graph_edge(nodes[-2]['params'], p) if graph else _model_edge(p)
        w, d = stock.size
        h = stock.height
        x, y, z = ends[0]
        _require((abs(x), abs(y), z) == (w/2, d/2, 0) and ends[1] == (x, y, h)
                 and _vector(edge['center']) == (x, y, h/2) and _number(edge['length']) == h,
                 'Expected one full vertical box edge')
        corner = ('+' if x > 0 else '-') + 'X' + ('+' if y > 0 else '-') + 'Y'
        part = Round(Block(w, d, h), corner, _number(p['radius']))
        edit, = edits['features']
        return Plan(stock, corner, part.radius, index, ends, edit['operation_id'],
                    tuple(reversed(edit['transform_ids'])), finish['id'])
    except (KeyError, TypeError, IndexError, AttributeError, OverflowError) as error:
        raise ValueError('Malformed fillet record') from error


def _target(plan):
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedMapOfShape
    from OCP.TopoDS import TopoDS
    from OCP.gp import gp_Pnt

    w, d = plan.stock.size
    box = BRepPrimAPI_MakeBox(gp_Pnt(-w/2, -d/2, 0), w, d, plan.stock.height).Shape()
    edges = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(box, TopAbs_EDGE, edges)
    matches = []
    for i in range(edges.Extent()):
        edge = TopoDS.Edge_s(edges.FindKey(i+1))
        curve = BRepAdaptor_Curve(edge)
        ends = sorted(curve.Value(u).Coord() for u in (curve.FirstParameter(), curve.LastParameter()))
        if tuple(ends) == plan.endpoints:
            matches.append((i, edge))
    _require(len(matches) == 1 and plan.index in (None, matches[0][0]), 'Selected edge does not match the stock')
    builder = BRepFilletAPI_MakeFillet(box)
    builder.Add(plan.radius, matches[0][1])
    builder.Build()
    _require(builder.IsDone(), 'Could not construct the selected fillet')
    return builder.Shape()


def _display(raw, model):
    from catre import display, display_mesh
    from catre.check_document import read_regions

    regions = read_regions(raw)
    mesh = display_mesh.shell(regions[20].payload, regions[23].payload)
    arcs = [line for line in mesh[2].values() if len(line) > 2]
    _require(len(arcs) == 2 and len(arcs[0]) == len(arcs[1]), 'Expected two matching fillet arcs')
    x, y = model['center']
    r = model['radius']
    error = 0.
    for line in arcs:
        for a, b in zip(line, line[1:]):
            dx, dy = b[0]-a[0], b[1]-a[1]
            _require(dx or dy, 'Collapsed CGR chord')
            u = min(1., max(0., ((x-a[0])*dx + (y-a[1])*dy)/(dx*dx+dy*dy)))
            for t in (0., u, 1.):
                error = max(error, abs(math.hypot(a[0]+t*dx-x, a[1]+t*dy-y)-r))
    _require(error <= display.SAG, 'K8 display exceeds the declared CGR sag')
    return mesh, len(arcs[0])-1, error


def _native(plan):
    from catre import fillet
    from catre.construct import Block
    from catre.product import Identity

    part = fillet.Round(Block(*plan.stock.size, plan.stock.height), plan.corner, plan.radius)
    raw = fillet.create(part, Identity(int(time.time()), secrets.randbelow(0xf000)+0x1000))
    model = fillet.verify(raw)
    _require(model['model'] == part, 'K8 fillet readback mismatch')
    return raw, _display(raw, model)


def check(design):
    """Capacity preflight only. Check the actual K8 tessellation without exposing a document."""
    plan = _parse(design)
    _native(plan)
    return plan


def export(record, step):
    from catre import display
    from catre.check_document import read_regions
    from catre.lineage import confirmed
    from b33_datums_reader import Features
    from independent_brep import verify_target
    from independent_preview import attach

    source = step.read_bytes()
    digest = hashlib.sha256(source).hexdigest()
    from independent_design import captured_solid
    _require(captured_solid(record) and record.get('source_sha256') == digest,
             'Expected a captured matching solid build')
    design = record.get('design_record')
    plan = _parse(design)
    stock = plan.stock
    removed = (1-math.pi/4)*plan.radius**2*stock.height
    volume = stock.area*stock.height-removed
    if 'volume_mm3' in record:
        actual = record['volume_mm3']
        _require(type(actual) in (float, int) and 0 < actual <= stock.area*stock.height
                 and math.isclose(actual, volume, rel_tol=1e-7), 'Wrong fillet volume')
    verification = verify_target(source, _target(plan), removed)

    raw, (mesh, steps, sag) = _native(plan)
    data = attach(raw, [stock], mesh=mesh)
    # preview.attach preserves every model and CGR payload. Read ownership from the final streams.
    regions = read_regions(data)
    spec = Features(regions[16].payload)
    pad, finish = confirmed(regions[16].payload, regions[23].payload)
    _require((pad.kind, finish.kind, finish.prior, finish.sketch) == ('Pad', 'EdgeFillet', pad.result, None)
             and pad.sketch is not None, 'Wrong K8 history')
    names = [spec.alias(spec.target(i)) for i in (pad.sketch, pad.operation, finish.operation)]
    _require(all(names) and len(set(names)) == 3, 'Ambiguous K8 aliases')
    history = [dict(step=1, kind='pad', sourceId=plan.pad_id, placements=list(plan.placements),
                    treeName=names[1], label=names[1], sketchName=names[0], driverInputs=[]),
               dict(step=2, kind='edgefillet', sourceId=plan.finish_id, placements=[],
                    treeName=names[2], label=names[2], driverInputs=[])]
    unavailable = {p['name']: 'K8 source parameter links are unsupported' for p in design['parameters']}
    info = dict(backend='K8', operations=['Pad', 'EdgeFillet'], expected_history=names, history_features=history,
                parameter_linkage='none', reference_skeleton=False, source_sha256=digest,
                input_verification=dict(method='occt', **verification), volume_mm3=volume,
                display_sag_mm=display.SAG, display_arc_steps=steps, measured_sag_mm=sag,
                offline_only=True, catia_verified=False, step_geometry_verified=False)
    if unavailable:
        info['parameter_links'] = dict(unavailable=unavailable, native_constraints=False)
    return data, info
