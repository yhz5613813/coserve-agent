"""Offline R21 emission and readback. Import only after selecting the isolated checkout."""
from dataclasses import replace
from functools import partial
from math import isfinite, ulp
import secrets
import time

from catre import body_modes, display, foundation, k1, k5, mounting, regenerate
from catre import advanced, face_support, pocket, sketch_plane
from catre.cgm_check import objects
from catre.check_document import read_regions
from catre.check_k1 import verify_k1
from catre.construct import Block
from catre.design import Design, Operation, Sketch
from catre.display_mesh import steps_for_sag
from catre.document import project
from catre.pocket import make_spec, read_plate
from catre.product import Identity
from catre.q2 import pack_result
from catre.scope import first_pad, need, read_graph
from tools import bore56, guard76, k13, k14, k15, k18, k19, key80, rebind81
from tools.k511 import LINE_ID
from tools.mixed55 import Experiment

from independent_model import counterbore, volume
from independent_step import walls
import independent_pockets
import independent_round


def _centered(plate, identity):
    make = partial(make_spec, radial=True, visual=True, bag=foundation.prism_defaults(plate.base.height))
    sections = project(identity, plate.code + '.CATPart', plate, make=make,
                       check=partial(read_plate, blind=not plate.through), product_id=LINE_ID + 87)
    journal = k1.journal(plate)
    content = pack_result(identity, sections, journal, graph_builder=partial(k1.graph, j=journal),
                          mode_builder=body_modes.modes)
    data = display.with_display(content, variant='curved')
    info = verify_k1(data, blind=not plate.through, mode_builder=body_modes.modes)
    dims = [plate.base.width, plate.base.depth, plate.base.height, plate.radius*2]
    need(info['dimensions_mm'] == dims and info['depth_mm'] == plate.depth
         and info['center_mm'] == [0, 0], 'Serialized Pocket dimensions changed')
    return data, dict(backend='K5.13', dimensions_mm=dims, depth_mm=plate.depth, topology=info['topology'])


def _check_single(raw, block, cut):
    regions = read_regions(raw)
    e = Experiment(raw)
    cgm, history = regions[20].payload, regions[23].payload
    stock = first_pad(cgm, history, {i: row.kind for i, row in e.rows.items()})['stored_mm']
    need(stock == [block.width, block.depth, block.height], 'Hole stock differs from build')
    pad, record = e.run()['records']
    need([pad['kind'], record['kind']] == ['Pad', 'Hole'], 'Expected a Pad and a Hole')
    guard76.single(raw, regions, e, stock, cut)
    kind = cut['kind']
    cls = regenerate.HOLES[kind][0]
    bore = cls(**{k: v for k, v in cut.items() if k != 'kind'})
    need(record['point']['xy'] == [bore.x, bore.y] and record['diameter']['mm'] == bore.diameter
         and record['length']['mm'] == cut.get('depth', block.height), 'Hole dimension mismatch')
    physical = bore56.inspect(raw)
    if kind == 'Through':
        return k14.history_check(cgm, history, bore)
    if kind == 'Blind':
        return k13.wire_check(cgm, history, bore)
    need(k15.shape(record) == bore, 'Counterbore dimensions changed')
    return k15.topology(cgm, history, physical['walls'], bore)


def _holes(block, cuts, identity):
    plan = [dict(kind='Pad', **vars(block)), *cuts]
    raw, layout = regenerate.synthesize(plan, identity)
    if len(cuts) == 1:
        topology = _check_single(raw, block, cuts[0])
        layout = {'Blind': 'K13', 'Through': 'K14', 'Counterbore': 'K15'}[layout]
    else:
        report = k18.check(raw) if layout == 'K18' else k19.read(raw, positioned=layout == 'K20')[-1]
        need(report['features'] == cuts and report['stock_mm'] == [block.width, block.depth, block.height],
             'Two-cut history changed')
        topology = report['topology']
    # H-080/081: the older Hole layouts reference a stale display-mode key.
    # Resolve only the operands certified by the pinned dictionary/owner audit.
    if layout != 'K20':
        e = Experiment(raw)
        key, targets = rebind81._plan(e, key80.inspect(raw, strict=False))
        corrected = bytearray(raw)
        for location in targets:
            corrected[location] = key[0]
        raw = bytes(corrected)
        need(Experiment(raw).run() == e.run(), 'Mode binding changed the feature chain')
    return raw, dict(backend=layout, topology=topology, hole_parameters_mm=cuts)


def _plate_circles(features):
    stock, *tools = features
    block = Block(*stock.size, stock.height)
    return [independent_pockets.CircularCut(block, f.size[0], f.height, f.x-stock.x, f.y-stock.y,
                                           f.start-stock.start) for f in tools]


def check_capacity(features):
    """Check Studio's circular layouts without constructing a document or its display mesh."""
    stock, *tools = features
    if stock.profile == 'cylinder':
        if tools:
            independent_round.prepare(stock, tools, None)
        else:
            independent_round.rim_steps(stock.size[0], display.SAG)
    elif tools and all(f.profile == 'cylinder' and f.kind == 'Pocket' for f in tools) and not counterbore(features):
        independent_pockets.check_capacity(_plate_circles(features))
    elif any(f.profile == 'box' for f in tools):
        from independent_rect import prepare
        prepare(features)


def _circular(features, identity, *, positioned, native_holes, legacy, pocket_origin, explicit_start):
    stock, *tools = features
    origin = (stock.x, stock.y, stock.start)
    circles = _plate_circles(features)
    first = circles[0]
    block = first.base
    pair = counterbore(features)
    mixed_depths = len(circles) == 2 and not first.through and circles[1].through
    kinds = ['Hole' if native_holes else f.kind for f in tools]
    explicit = 'Hole' in kinds
    central = first.x == first.y == 0
    if explicit:
        need(not positioned and not legacy, 'Explicit Hole conflicts with the requested Pocket layout')
        need(kinds == ['Hole'] or (kinds == ['Hole', 'Hole'] and (pair or mixed_depths))
             or (kinds == ['Pocket', 'Hole'] and central and mixed_depths),
             'Unsupported native Hole sequence')
    # A stepped bore has overlapping profiles and a single compound Hole.
    # All independent cuts preserve the caller's operation order and kind.
    elif positioned or (not pair and (not legacy or (len(circles) > 1 and not mixed_depths))):
        # A coincidence has no LENGTH to drive. Use a fixed frame outside the
        # cutter centers when any initial offset would collapse onto an axis.
        if pocket_origin is None and any(abs(v) <= .01 for c in circles for v in (c.x, c.y)):
            pocket_origin = (stock.x-block.width/2, stock.y-block.depth/2)
        raw, stages = independent_pockets.build(circles, identity, origin=origin, pocket_origin=pocket_origin,
                                               explicit_start=explicit_start)
        info = dict(backend='CircularPockets', topology=stages, stock_origin_mm=list(origin[:2]),
                    pocket_origin_mm=list(pocket_origin or origin[:2]))
        return raw, info
    if legacy and len(circles) == 1 and central:
        return _centered(first, identity)

    def hole(circle):
        values = dict(x=circle.x, y=circle.y, diameter=2*circle.radius)
        if circle.through:
            return dict(kind='Through', **values)
        return dict(kind='Blind', depth=circle.depth, **values)

    if len(circles) == 1:
        return _holes(block, [hole(first)], identity)
    if pair:
        pilot, head = pair
        stepped = dict(kind='Counterbore', x=pilot.x, y=pilot.y, diameter=2*pilot.size[0],
                       depth=pilot.height, head_diameter=2*head.size[0], head_depth=head.height)
        return _holes(block, [stepped], identity)
    second = hole(circles[1])
    if central and kinds[0] == 'Pocket':
        if min(abs(second['x']), abs(second['y'])) >= .01:
            second['kind'] = 'PositionedThrough'
        return _holes(block, [dict(kind='Pocket', diameter=2*first.radius, depth=first.depth), second], identity)
    return _holes(block, [hole(first), second], identity)


def _exchange_cut_names(journal):
    # separate_profile addresses the first cutter by name. Swap the internal
    # namespaces in both directions without moving records or changing tags.
    def exchange(name):
        if name.startswith('cut2_'):
            return 'cut_' + name[5:]
        if name.startswith('cut_'):
            return 'cut2_' + name[4:]
        return name

    journal.items = [replace(r, name=exchange(r.name), refs=tuple(map(exchange, r.refs))) for r in journal.items]
    journal.ids = {exchange(name): tag for name, tag in journal.ids.items()}


def _rectangular_feature(identity, *, design=None, placed=None):
    # The sketch needs its own support, separate from the solid rim.
    if placed is None:
        backend, model = design.native_model()
    else:
        import independent_rect
        backend, model, index = independent_rect.prepare(placed)
    if backend == 'K7':
        make = face_support.make_boss
        journal = face_support.boss_journal(model)
        tool = model.cutter
        # The separator calls the material plane "supportplane". The boss
        # contacts the top of the first Pad, restored on the new rim below.
        for i, row in enumerate(journal.items):
            if row.name.startswith('cut_skc'):
                need(row.refs == ('top',), 'Unexpected boss sketch support')
                journal.items[i] = replace(row, refs=('supportplane',))
    else:
        make = make_spec
        journal = k1.journal(model)
        tool = model.cutter if backend == 'K5' else model.cuts[backend == 'K6B'].cutter
        if backend == 'K6B':
            _exchange_cut_names(journal)
    journal = sketch_plane.separate_profile(journal, tool)
    if backend == 'K6B':
        _exchange_cut_names(journal)
    if backend == 'K7':
        for i, row in enumerate(journal.items):
            if row.name.startswith('cut_rimc'):
                need(row.refs == ('supportplane',), 'Unexpected boss trim support')
                journal.items[i] = replace(row, refs=('top',))
    if placed is not None:
        return independent_rect.emit(placed, index, backend, model, journal, identity, make)
    sections = project(identity, backend + '.CATPart', model, make=make, check=advanced.read_spec,
                       product_id=identity.line_id + 160)
    plain = pack_result(identity, sections, journal, graph_builder=partial(k1.graph, j=journal),
                        mode_builder=pocket.modes)
    raw = display.with_display(plain)
    need(advanced.verify(raw)['model'] == model, 'Stored feature dimensions changed')
    regions = read_regions(raw)
    scopes = {s.feature: s for s in read_graph(regions[23].payload)[0].values()}
    sketch = 76 if backend == 'K6B' else 53
    sketch_plane.require_local(objects(regions[20].payload), scopes[sketch+2].body, scopes[sketch].body)
    return raw, dict(backend=backend, local_sketch_plane=True)


def _profiles(features, identity):
    from independent_model import placed_rectangle
    if placed_rectangle(features):
        return _rectangular_feature(identity, placed=features)
    sketches, ops = [], []
    for i, feature in enumerate(features):
        shape = 'rectangle' if feature.profile == 'box' else 'circle'
        support = 'op0.top' if i and feature.kind == 'Pad' else 'XY'
        sketches.append(Sketch(f'sk{i}', shape, feature.size, feature.x, feature.y, support))
        ops.append(Operation(f'op{i}', feature.kind, sketches[-1].name, ops[-1].output if i else None, feature.height))
    design = Design(sketches, ops)
    stock = features[0]
    if len(features) == 2 and features[1].kind == 'Pad':
        return _rectangular_feature(identity, design=design)
    if len(features) >= 3 and features[1].profile == 'box' and features[1].height < stock.height:
        raw, info = mounting.compile_design(design, identity, positioned=True)
        return independent_pockets.order_constraints(raw), dict(backend='K12', topology=info['stages'])
    if len(features) == 3:
        return _rectangular_feature(identity, design=design)
    if len(features) == 2 and features[1].kind == 'Pocket':
        _, window = design.native_model()
        plain = k5.create_k5(window, identity, local_plane=True, shared=True, axis_constraints=True,
                             dimensions=True, centered=True, centered_base=True)
        raw = display.with_display(plain)
        info = k5.verify_k5(raw, require_local_plane=True, require_dimensions=True, require_centered_base=True)
        need(info['dimensions_mm'] == [*stock.size, stock.height]
             and info['cut_mm'] == [*features[1].size, features[1].height], 'Rectangular profile mismatch')
        return raw, dict(backend='K5', centered_dimensions=True, topology=info['topology'])
    raw, info = design.compile(identity)
    if len(read_regions(raw)) == 37:
        if stock.profile == 'cylinder':
            raw = independent_pockets.cylinder_display(raw, identity, stock.size[0])
        else:
            raw = display.with_display(raw)
    return raw, dict(backend=info['backend'])


def generate(features, *, positioned_pockets=False, native_holes=False, legacy_layout=False, pocket_origin=None,
             provenance=None, thumbnail=False):
    """A supplied pocket_origin fixes the circular sketches to world XY in mm.

    The default is the initial stock center, or its low corner if a circle
    would coincide with an axis. Supply a datum outside the intended travel
    to keep each local offset on one side of its axis throughout edits.
    Pass compile_design's provenance to retain driven sketch dimensions
    and circular Pocket start limits at world zero. With thumbnail=True,
    use the verified plate display mesh for the document preview when available.
    """
    stock, *tools = features
    circular = bool(tools) and all(c.profile == 'cylinder' for c in tools)
    if pocket_origin is not None:
        need(type(pocket_origin) in (tuple, list) and len(pocket_origin) == 2
             and all(type(v) in (int, float) and isfinite(v) for v in pocket_origin),
             'Expected a finite world XY pocket origin in mm')
        need(circular and all(c.kind == 'Pocket' for c in tools) and not native_holes and not legacy_layout
             and not counterbore(features), 'A fixed sketch origin requires independent circular Pockets')
        pocket_origin = tuple(pocket_origin)
    origin = (stock.x, stock.y, stock.start)
    for f in tools:
        if f.kind == 'Pad':
            need(f.start == stock.start + stock.height, 'Boss must start on the stock top')
    from independent_model import placed_rectangle
    round_stock = stock.profile == 'cylinder'
    if round_stock:
        if tools:
            need(circular and not native_holes and not legacy_layout and not counterbore(features)
                 and all(c.kind == 'Pocket' for c in tools),
                 'Round stock requires independent circular Pockets')
        need(not (legacy_layout and any(origin)), 'Legacy circular Pad requires a world-origin base')
    elif placed_rectangle(features):
        need(not legacy_layout and not stock.start, 'Placed rectangles require stock starting at Z=0')
    elif any(origin) or any(f.start for f in tools if f.kind != 'Pad'):
        top = stock.start + stock.height
        need(stock.profile == 'box' and not native_holes and not legacy_layout
             and all(f.profile == 'cylinder' and f.kind == 'Pocket' and (f.start == stock.start or
                     (stock.start < f.start < top and f.height == top-f.start)) for f in tools)
             and not counterbore(features),
             'Translated or upper-entry cuts require independent circular Pockets')
    need(sum((positioned_pockets, native_holes, legacy_layout)) <= 1, 'Conflicting layout requests')
    need(not positioned_pockets or circular, 'Positioned Pockets require a plate with only circular cuts')
    need(not (native_holes or any(c.kind == 'Hole' for c in tools)) or circular,
         'Native Hole requires a plate with only circular cuts')
    need(stock.kind == 'Pad' and (not circular or all(c.kind in ('Pocket', 'Hole') for c in tools)),
         'Expected Pad followed by circular cuts')
    centered_single = legacy_layout and circular and len(tools) == 1 and tools[0].x == tools[0].y == 0
    settings = dict(line_id=LINE_ID) if centered_single else {}
    identity = Identity(int(time.time()), secrets.randbelow(0xf000) + 0x1000, **settings)
    drivers = provenance['features'][0]['field_parameters'] if provenance is not None else {}
    explicit_start = circular and provenance is not None and any(
        'start' in edit['field_parameters'] and (round_stock or feature.start == 0)
        for feature, edit in zip(features, provenance['features'], strict=True))
    if round_stock and tools:
        raw, info = independent_pockets.build_round(stock, tools, identity, explicit_start=explicit_start,
                                                    pocket_origin=pocket_origin)
    elif round_stock and not legacy_layout and (any(origin) or drivers.keys() & {'x', 'y', 'radius', 'start'}
                                                or independent_round.rim_steps(stock.size[0], display.SAG) > 60):
        raw, info = independent_pockets.build_cylinder(stock, identity, explicit_start='start' in drivers)
    elif not tools and stock.profile == 'box' and (any(origin) or drivers.keys() & {'x', 'y', 'width', 'length', 'start'}):
        raw, _ = independent_pockets.build([], identity, stock=Block(*stock.size, stock.height), origin=origin,
                                           explicit_start='start' in drivers)
        info = dict(backend='PlacedPad', stock_origin_mm=list(origin[:2]))
    elif circular:
        raw, info = _circular(features, identity, positioned=positioned_pockets,
                              native_holes=native_holes, legacy=legacy_layout, pocket_origin=pocket_origin,
                              explicit_start=explicit_start)
    else:
        raw, info = _profiles(features, identity)
    sag = info.get('display_sag_mm', display.SAG)
    mesh = None
    if 'rectangle_origin_mm' in info and info['backend'] in ('K5', 'K7'):
        from independent_rect import planar_mesh
        mesh = planar_mesh(raw, identity)
    elif info['backend'] == 'CircularPockets':
        # The plate writer knows its layout. Rebuild it once instead of
        # triangulating unrelated legacy variants before the curved cache.
        plain = display.uncached(read_regions(raw))
        regenerated, mesh = independent_pockets.plate_display(plain, identity, _plate_circles(features))
        need(regenerated == raw, 'Stale circular Pocket display cache')
        if mesh is not None:
            points = len(mesh[5]) + 8
            faces = len(mesh[4])
            info['plate_display'] = dict(shell_faces=faces, points=points, index_bytes=2 if points > 256 else 1)
            # Historical CATIA reopen evidence covers plate shells up to 18 faces.
            if faces > 18 or points > 256:
                info['offline_only'] = True
    elif round_stock and (tools or independent_round.rim_steps(stock.size[0], sag) > 60):
        plain = display.uncached(read_regions(raw))
        regenerated, mesh = independent_pockets.round_display(plain, identity, stock.size[0], len(tools), sag,
                                                              with_mesh=True)
        need(regenerated == raw, 'Stale round stock display cache')
        points = len(mesh[5])
        info['round_display'] = dict(shell_faces=len(mesh[4]), points=points, index_bytes=2 if points > 256 else 1)
        info['display_half_steps'] = independent_round.display_steps([f.size[0] for f in features], sag)[stock.size[0]]
        if points > 256 or len(mesh[4]) > 18 or info['display_half_steps'] > 60:
            info['offline_only'] = True
    elif round_stock and steps_for_sag(stock.size[0], sag) > 24:
        plain = display.uncached(read_regions(raw))
        regenerated = independent_pockets.cylinder_display(plain, identity, stock.size[0])
        need(regenerated == raw, 'Stale adaptive cylinder display cache')
        info['display_half_steps'] = steps_for_sag(stock.size[0], sag)
    else:
        need(display.validate_cache(raw, read_regions(raw)), 'Missing display cache')
    key80.inspect(raw)
    e = Experiment(raw)
    stored = sorted((*w['xy'], w['radius'], *w['trim_z']) for w in bore56.trims(raw))
    expected = sorted(walls(features))
    # Upper rims are reconstructed from a midplane and signed half-depth.
    # Subtracting them can lose a few bits at the scale of the stock height.
    tolerance = 4*ulp(max(abs(stock.start), stock.height))
    xy_tolerance = 2*ulp(max(abs(stock.x), abs(stock.y), *stock.size))
    need(len(stored) == len(expected) and all(a[2] == b[2] and
         max(abs(a[0]-b[0]), abs(a[1]-b[1])) <= xy_tolerance and
         max(abs(a[3]-b[3]), abs(a[4]-b[4])) <= tolerance for a, b in zip(stored, expected)),
         'Stored cylinder placements or trims disagree with build')
    history = [e.nodes[i].alias for i, r in e.rows.items()
               if r.kind in ('PRTSketch', 'Pad', 'Pocket', 'Hole') and e.nodes[i].alias]
    info.update(expected_history=history, operations=[s.kind for s in e.chain],
                source_features_mm=[f.parameters() for f in features], volume_mm3=volume(features),
                reference_skeleton=False, catia_verified=False, step_geometry_verified=False)
    if thumbnail:
        from independent_preview import attach
        raw = attach(raw, features, mesh=mesh)
    return raw, info
