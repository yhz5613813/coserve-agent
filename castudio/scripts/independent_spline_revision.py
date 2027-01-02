"""Check a new CADFlow publication against the original spline and requested length edits."""
from copy import deepcopy
import math

from independent_design import _Length, _number, _require
from independent_spline_design import _axis, _orient, _shape, _source, _sources, plan, plan_many


def _checked_links(record, planner, *args):
    _require(type(record) is dict and record.get('design_status', 'captured') == 'captured'
             and type(record.get('source_sha256')) is str and record['source_sha256'],
             'Expected a captured CADFlow spline design and matching STEP')
    engine = record.get('engine', 'cadflow')
    notebook = (record.get('schema_version') == 1 and record.get('geometry_kind') == 'surface'
                and type(engine) is str and engine.startswith('cadflow '))
    _require(engine == 'cadflow' or notebook, 'Expected a CADFlow build')
    design = record.get('design_record')
    links = planner(design, *args)
    if notebook:
        # bridge.py records the actual uppercase values as a flat dictionary.
        snapshot = record.get('parameters')
        _require(type(snapshot) is dict, 'Invalid notebook parameter snapshot')
        for p in design['parameters']:
            name = p['name']
            if name in links[0] or name in snapshot:
                _require(_number(snapshot.get(name)) == p['value'], f'Stale notebook parameter: {name}')
    elif 'parameters' in record:
        snapshot = record['parameters']
        _require(type(snapshot) is dict and type(snapshot.get('values')) is list, 'Invalid build parameter snapshot')
        parameters = {p['name']: p for p in design['parameters']}
        for item in snapshot['values']:
            _require(type(item) is dict and type(item.get('name')) is str and item['name'] in parameters,
                     'Unknown or duplicate build parameter')
            p = parameters.pop(item['name'])
            _require(_number(item.get('value')) == p['value'] and item.get('unit') == p.get('unit'),
                     f"Stale build parameter: {item['name']}")
    return links


def checked_links(record, net):
    return _checked_links(record, plan, *net)


def checked_set_links(record, patches):
    """Check captured parameters and return plan_many's links in checked_spline_set order.

    The caller has verified the publication and STEP artifact. Agent builds
    explicitly record capture status. Notebook success omits that field.
    """
    _require(type(record) is dict and 'engine' in record, 'Expected a CADFlow surface publication')
    if record['engine'] == 'cadflow':
        _require(record.get('design_status') == 'captured', 'Expected a captured CADFlow build design')
    links = _checked_links(record, plan_many, patches)
    if record['engine'] != 'cadflow':
        overrides = record.get('parameter_overrides', {})
        _require(type(overrides) is dict, 'Invalid notebook parameter overrides')
        for p in record['design_record']['parameters']:
            name = p['name']
            if name in overrides:
                _require(_number(overrides[name]) == p['value'], f'Stale notebook override: {name}')
    return links


def _edits(source, target, changes, drivers):
    _require(type(changes) is dict and changes, 'Expected a nonempty object of named parameter values')
    expected = deepcopy(source)
    params = {p['name']: p for p in expected['parameters']}
    updates = {}
    for name, value in changes.items():
        _require(name in drivers, f'Expected a proven spline length: {name}')
        p = params[name]
        if _number(value) != p['value']:
            updates[name] = dict(before=p['value'], after=value, unit=p.get('unit', 'mm'), uses=[])
            p['value'] = value
    _require(updates, 'No changed parameter values')
    _require(expected['parameters'] == target['parameters'], 'Rebuilt spline parameters differ from the requested edit')

    # Both plans have checked every rule against its own values. Admit a rebuilt
    # numeric argument only on a proven path reached by a changed parameter.
    for node, rebuilt in zip(expected['nodes'], target['nodes'], strict=True):
        refs = node['parameter_refs']
        _require(refs == rebuilt['parameter_refs'], 'Spline dependencies changed')
        for path, names in refs.items():
            if updates.keys().isdisjoint(names):
                continue
            old, new = node['params'], rebuilt['params']
            field, *indices = path.split('.')
            for index in indices:
                old, new = old[field], new[field]
                field = int(index)
            for name in names:
                if name in updates:
                    updates[name]['uses'].append(dict(node=node['id'], path=path, before_mm=old[field], after_mm=new[field]))
            old[field] = new[field]
    _require(expected == target, 'The rebuild changed spline geometry or metadata outside the requested edit')
    return updates


def _delta(length, before, after):
    return math.fsum(scale*(after[name]-before[name]) for name, scale in length.scales.items())


def _moved(grid, before, after):
    """Count resolvable displacements once per pole in this unrounded basis."""
    count = 0
    for row in grid:
        for xyz in row:
            for length in xyz:
                delta = _delta(length, before, after)
                x = length.value
                if abs(delta) > 2*min(1e-6, 1e-8+5e-12*max(abs(x), abs(x+delta))):
                    count += 1
                    break
    return count


def _step_axes(patch):
    points, weights, basis = patch
    axes = [_axis(basis, axis, n) for axis, n in zip('uv', _shape(points))]
    return points, weights, axes


def _revision_grid(source, previous, current, before, after):
    # STEP extraction already applies the face sense. Compare both UV maps
    # to the same occurrence, retaining its original sense even after sewing.
    grid, weights, axes = source
    _, was_reversed = _orient(grid, weights, axes, *_step_axes(previous), with_parity=True)
    predicted = [[[_Length(x.value + _delta(x, before, after), x.scales, x.offset_mm)
                   for x in xyz] for xyz in row] for row in grid]
    ordered, is_reversed = _orient(predicted, weights, axes, *current, with_parity=True)
    _require(was_reversed == is_reversed, 'Rebuilt STEP spline face changed orientation')
    # Apply the inverse edit in the target basis. The old STEP may have
    # different knots, degrees and pole counts even for the same occurrence.
    return ordered, _moved(ordered, after, before)


def _motion(source, source_net, target_net, original, revised):
    before, _ = original
    after, target_bindings = revised
    grid, weights, axes, _ = _source(source, _shape(source_net[0]))
    source_moved = _moved(grid, before, after)
    _require(source_moved, 'Requested lengths produce no resolvable spline pole motion')
    current = _step_axes(target_net)
    _require(_orient(grid, weights, axes, *current, allow_missing=True) is None,
             'The target still describes the original publication')
    ordered, moved = _revision_grid((grid, weights, axes), source_net, current, before, after)
    _require(moved, 'Requested lengths produce no resolvable target spline pole motion')
    for u, row in enumerate(ordered, 1):
        for v, xyz in enumerate(row, 1):
            for axis, length in zip('XYZ', xyz):
                binding = target_bindings.get((u, v, axis))
                scales = {t['name']: t['scale'] for t in binding.get('terms', [binding])} if binding else {}
                _require(length.scales == scales, 'Rebuilt spline pole drivers changed orientation or coefficients')
    return source_moved, moved


def checked_revision(original, target, changes, source_net, target_net):
    """Return revision details and the target link plan for two checked_spline results.

    The caller checks each manifest against its STEP with OCCT before calling.
    Neither publication is modified. Only the new reference net has live links.
    affected_poles counts target reference poles, affected_source_poles counts
    original design poles. Both count resolvable motion before STEP rounding.
    """
    old_links = checked_links(original, source_net)
    new_links = checked_links(target, target_net)
    source = original['design_record']
    updates = _edits(source, target['design_record'], changes, old_links[0])
    source_moved, moved = _motion(source, source_net, target_net, old_links, new_links)
    _require(original['source_sha256'] != target['source_sha256'], 'The target STEP is the original publication')
    return dict(changes=updates, affected_poles=moved, affected_source_poles=source_moved, mode='recompiled-new-document',
                previous_sha256=original['source_sha256'], previous_verification='occt-single-face',
                sheet_regenerated=True, reference_skeleton_regenerated=True), new_links


def checked_set_revision(original, target, changes, source_patches, target_patches):
    """Check two complete publications without mutation and return details and the target links.

    Both patch lists must come from checked_spline_set. A stale, incomplete
    or undeclared change raises ValueError before any document is written.
    Pole counts follow checked_revision and include each occurrence separately.
    """
    before, _, previous = checked_set_links(original, source_patches)
    links = checked_set_links(target, target_patches)
    after, _, current = links
    source = original['design_record']
    updates = _edits(source, target['design_record'], changes, before)
    _require(original['source_sha256'] != target['source_sha256'], 'The target STEP is the original publication')
    old_sheets = {tuple(match['path']): i for i, match in enumerate(previous, 1)}
    _require(old_sheets.keys() == {tuple(match['path']) for match in current}, 'Spline occurrence paths changed')

    # Use the original design axes and weights as well as its coordinates.
    # Two independent STEP roundings can disagree by twice the transfer budget.
    sources, _ = _sources(source, [_shape(points) for points, _, _ in source_patches])
    nets = {tuple(path): (grid, weights, axes) for path, grid, weights, axes in sources}
    sheets, moving = [], []
    for sheet, (match, patch) in enumerate(zip(current, target_patches, strict=True), 1):
        path = tuple(match['path'])
        previous_sheet = old_sheets[path]
        target_net = _step_axes(patch)
        source_count = _moved(nets[path][0], before, after)
        ordered, count = _revision_grid(nets[path], source_patches[previous_sheet-1], target_net, before, after)
        for row, actual in zip(ordered, match['grid'], strict=True):
            for xyz, rebuilt in zip(row, actual, strict=True):
                _require(all(a.scales == b.scales for a, b in zip(xyz, rebuilt, strict=True)),
                         'Rebuilt spline pole drivers changed orientation or coefficients')
        if source_count and count:
            moving.append((ordered, target_net))
        sheets.append(dict(sheet=sheet, previous_sheet=previous_sheet, path=list(path),
                           affected_poles=count, affected_source_poles=source_count))
    _require(moving, 'Requested lengths produce no resolvable spline pole motion')

    # A subset can trade positions. Check both directions when a designer
    # used an elevated copy of another sheet. STEP order and UV may change.
    for ordered, net in moving:
        if any(_orient(*prior, *net, allow_missing=True) is not None for prior in nets.values()):
            continue
        if not any(_orient(ordered, net[1], net[2], *_step_axes(patch), allow_missing=True) is not None
                   for patch in source_patches):
            break
    else:
        raise ValueError('Moving sheets still describe the original publication')
    return dict(changes=updates, sheets=sheets, affected_poles=sum(s['affected_poles'] for s in sheets),
                affected_source_poles=sum(s['affected_source_poles'] for s in sheets),
                mode='recompiled-new-document', previous_sha256=original['source_sha256'],
                previous_verification='occt-full-domain-spline-set', sheet_regenerated=True,
                reference_skeleton_regenerated=True), links
