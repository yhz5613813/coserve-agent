"""Regenerate independent explicit sheets from an OCCT-checked publication and affine lengths."""
from copy import deepcopy
import math

from independent_design import _Length, _number, _require, _unit_scale
from independent_spline_carrier import carrier
from independent_spline_design import _bindings, _orient, _shape, _sources
from independent_spline_revision import _delta, _moved, _step_axes, checked_links, checked_set_links


def _values(record, changes, before):
    _require(type(changes) is dict and changes, 'Expected a nonempty object of named parameter values')
    params = {p['name']: p for p in record['design_record']['parameters']}
    overrides = record.get('parameter_overrides', {})
    _require(type(overrides) is dict, 'Invalid parameter overrides')
    for name in overrides.keys() & params.keys():
        _require(_number(overrides[name]) == params[name]['value'], f'Stale parameter override: {name}')
    after, updates = before.copy(), {}
    for name, value in changes.items():
        _require(name in before, f'Expected an active spline length: {name}')
        p = params[name]
        _require(_number(value) != p['value'], f'Expected a changed length: {name}')
        after[name] = value * _unit_scale(p)
        updates[name] = dict(before=p['value'], after=value, unit=p.get('unit', 'mm'))
    return after, updates


def _scales(binding):
    return {term['name']: term['scale'] for term in binding.get('terms', [binding])}


def _apply(patches, bindings, before, after, changes):
    # Retain the STEP rounding on every pole. Only checked coordinates may move.
    result = [([[deepcopy(point) for point in row] for row in points], deepcopy(weights), deepcopy(basis))
              for points, weights, basis in patches]
    effective = set()
    for key, binding in bindings.items():
        sheet = key[0] if len(key) == 4 else 1
        u, v, axis = key[-3:]
        row = result[sheet-1][0][u-1]
        xyz = list(row[v-1])
        k = 'XYZ'.index(axis)
        scales = _scales(binding)
        length = _Length(xyz[k], scales)
        delta = _delta(length, before, after)
        _require(math.isfinite(delta), 'Nonfinite pole displacement')
        if delta:
            xyz[k] += delta
            row[v-1] = type(row[v-1])(xyz)
        # Two requested edits can cancel on one coordinate. Check each
        # contribution here, and the distinct final surface in _update.
        for name in (scales.keys() & changes.keys()) - effective:
            component = _Length(length.value, {name: scales[name]})
            if _moved([[[component]]], before, after):
                effective.add(name)
    _require(effective == changes.keys(), f'No resolvable pole motion for {sorted(changes.keys() - effective)}')
    return result


def _update(record, changes, patches, links):
    before, bindings = links[:2]
    after, updates = _values(record, changes, before)
    revised = _apply(patches, bindings, before, after, changes)
    many = len(patches) > 1
    sources, _ = _sources(record['design_record'], [_shape(p[0]) for p in patches])
    paths = [m['path'] for m in links[2]] if many else [sources[0][0]]
    original = {tuple(path): (grid, weights, axes) for path, grid, weights, axes in sources}
    # Independently move the design poles before rational refinement. A face
    # must still match exactly one occurrence, in the same UV orientation.
    predicted = {}
    for path, (grid, weights, axes) in original.items():
        moved = [[[_Length(x.value + _delta(x, before, after), x.scales, x.offset_mm)
                   for x in xyz] for xyz in row] for row in grid]
        predicted[path] = moved, weights, axes

    sheets, matches, formulas = [], [], {}
    distinct = False
    previous = [_step_axes(patch) for patch in patches]
    for sheet, (path, prior, patch) in enumerate(zip(paths, previous, revised, strict=True), 1):
        key = tuple(path)
        target = _step_axes(patch)
        _, old_parity = _orient(*original[key], *prior, with_parity=True)
        ordered, parity = _orient(*predicted[key], *target, with_parity=True)
        _require(old_parity == parity, 'Regenerated spline face changed orientation')
        _require(all(_orient(*other, *target, allow_missing=True) is None
                     for other_key, other in predicted.items() if other_key != key),
                 'Ambiguous regenerated spline occurrence')
        points, weights, basis = patch
        carrier(points, weights=weights, basis=basis)
        rules, _ = _bindings(ordered, points, after)
        if many:
            matches.append(dict(path=path, grid=ordered))
            formulas.update({(sheet, *coord): rule for coord, rule in rules.items()})
        else:
            formulas = rules
        source_count = _moved(original[key][0], before, after)
        count = _moved(ordered, after, before)
        sheets.append(dict(sheet=sheet, previous_sheet=sheet, path=path,
                           affected_poles=count, affected_source_poles=source_count))
        if source_count and count and not distinct:
            # Reversal and permutations of existing sheets can move many poles.
            distinct = (all(_orient(*old, *target, allow_missing=True) is None for old in original.values())
                        and all(_orient(*predicted[key], *old, allow_missing=True) is None for old in previous))
    _require(distinct, 'No resolvable change from the original spline publication')
    _require(formulas.keys() == bindings.keys() and
             all(_scales(rule) == _scales(bindings[key]) for key, rule in formulas.items()),
             'Regenerated pole drivers or coefficients changed')
    report = dict(mode='affine-new-document', changes=updates, sheets=sheets,
                  affected_poles=sum(s['affected_poles'] for s in sheets),
                  affected_source_poles=sum(s['affected_source_poles'] for s in sheets),
                  previous_sha256=record['source_sha256'],
                  previous_verification='occt-full-domain-spline-set' if many else 'occt-single-face',
                  sheet_regenerated=True, reference_skeleton_regenerated=True, sheet_parametric=False,
                  catia_verified=False)
    prepared = (after, formulas, matches) if many else (after, formulas)
    return report, prepared, revised


def checked_update(record, changes, net):
    """Return (report, checked_links-style formulas, updated net) for a fresh static sheet.

    Pass checked_spline's result and absolute values in declared units. Invalid
    edits raise ValueError before writing. Inputs and the publication stay unchanged.
    """
    report, prepared, patches = _update(record, changes, [net], checked_links(record, net))
    return report, prepared, patches[0]


def checked_set_update(record, changes, patches):
    """Return (report, checked_set_links-style formulas, updated patches) in original STEP order.

    Pass checked_spline_set's complete result and absolute values in declared units.
    Invalid edits raise ValueError. No files are written and inputs remain unchanged.
    """
    return _update(record, changes, patches, checked_set_links(record, patches))
