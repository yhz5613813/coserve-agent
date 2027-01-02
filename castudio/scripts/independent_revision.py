"""Recompile explicit v2 length edits in the offline experiment. Never execute project code."""
from copy import deepcopy
import math

from independent_design import _arguments, _number, compile_design
from independent_model import counterbore


MIN_OFFSET_MM = 0.01
MAX_OFFSET_MM = 100000


def _check_offsets(report, original, features, parameters, edited, updates):
    """Check the linked sketch dimensions against both placements in the original axes."""
    roots = report['parameters_mm']
    if not updates.keys() <= roots.keys() or len(report['bindings']) != report['formula_count']:
        raise ValueError('Missing linked parameter or incomplete formula report. Rebuild as a new document.')
    for name, value in roots.items():
        if name not in parameters or parameters[name]['value'] * parameters[name].get('unit_scale', 1) != value:
            raise ValueError(f'Stale parameter link report for {name}')
    for use in report['bindings']:
        key = use['fields'][0]
        if use['datum'] or key not in ('x', 'y'):
            continue
        index = use['feature_index']
        corner = len(use['fields']) == 2
        field = 'corner_' + key if corner else key
        if 'axis_origin_mm' not in use or use.get('axis_side') not in (-1, 1):
            raise ValueError(f'Feature {index} {field} lacks sketch axis information. Regenerate the link report.')
        axis, side = use['axis_origin_mm'], use['axis_side']
        for part, values in ((original, parameters), (features, edited)):
            feature = part[index]
            position = getattr(feature, key)
            if corner:
                position -= feature.size[0 if key == 'x' else 1]/2
            distance = side * (position - axis)
            terms = use.get('terms', [use])
            driven = sum(values[t['name']]['value'] * values[t['name']].get('unit_scale', 1) * t['scale']
                         for t in terms) + use['offset_mm']
            if (side * position <= side * axis + MIN_OFFSET_MM or not MIN_OFFSET_MM < driven <= MAX_OFFSET_MM
                    or not math.isclose(driven, distance, rel_tol=1e-12, abs_tol=1e-10)):
                raise ValueError(f'Feature {index} {field} sketch offset {driven:g} mm at axis {axis:g} mm '
                                 f'must match the original side in ({MIN_OFFSET_MM}, {MAX_OFFSET_MM}] mm. '
                                 'Rebuild with a new sketch origin.')


def _argument_location(params, path):
    """Address a validated source argument, including points.i.j, in a rebuild."""
    field, *indices = path.split('.')
    if type(params) is not dict or field not in params:
        raise ValueError('The rebuilt argument differs from the requested parameter edit')
    for index in indices:
        params, field = params[field], int(index)
        if type(params) is not list or field >= len(params):
            raise ValueError('The rebuilt argument differs from the requested parameter edit')
    return params, field


def _directions(node):
    """Signed source edges survive clipping and rebasing even when no formula is emitted."""
    p = node['params']
    if node['op'] == 'extrude':
        return tuple((p[k] > 0) - (p[k] < 0) for k in 'xyz')
    if node['op'] == 'make_line_redge':
        points = [p['start'], p['end']]
    elif node['op'] in ('polyline', 'make_polyline_wire'):
        points = p['points']
    else:
        return ()
    return tuple((b > a) - (b < a) for start, end in zip(points, points[1:]) for a, b in zip(start, end))


def revise_design(design, changes, *, link_report=None):
    """Apply values in declared units to *all* proven uses, before clipping or folding transforms.

    Treat the design record as immutable. A partial dependency blocks that parameter only.
    Preserve the actual input features and placements so a second revision can use this record.
    Supply attach_design's report to check travel in an existing document.
    Without it the result is for a fresh document with freshly selected axes.
    """
    if type(changes) is not dict or not changes:
        raise ValueError("Expected a nonempty object of named parameter values")
    original, metadata = compile_design(design)
    parameters = {item['name']: item for item in design['parameters']}
    updates = {}
    for key, value in changes.items():
        if key not in parameters:
            raise ValueError(f"Unknown design parameter: {key}")
        if _number(value) == parameters[key]['value']:
            continue
        if key in metadata.get('untraced_parameters', ()):
            raise ValueError(f"Rebuild from source for untracked parameter: {key}")
        updates[key] = dict(before=parameters[key]['value'], after=value,
                            unit=parameters[key].get('unit', 'mm'), uses=[])
    if not updates:
        raise ValueError("No changed parameter values")

    revised = deepcopy(design)
    edited = {item['name']: item for item in revised['parameters']}
    for name, change in updates.items():
        edited[name]['value'] = change['after']
    for node in revised['nodes']:
        arguments = _arguments(node, parameters)
        for path, names in node['parameter_refs'].items():
            if not updates.keys() & set(names):
                continue
            arg = arguments[path]
            if arg.unresolved:
                raise ValueError(f"Rebuild from source for unresolved expression: {node['id']}.{path}")
            rule = node.get('parameter_scales', {}).get(path)
            if rule and rule['op'] == 'divide':
                parameter = edited[rule['parameter']]
                mm = parameter['value'] * parameter.get('unit_scale', 1)
                value = mm / rule['constant']
            else:
                value = sum(arg.contributions(edited)) + arg.offset_mm
            container, key = _argument_location(node['params'], path)
            container[key] = value
            for name in names:
                if name in updates:
                    updates[name]['uses'].append(dict(node=node['id'], path=path, before_mm=arg.value, after_mm=value))

    for name, change in updates.items():
        if not change['uses']:
            raise ValueError(f"No dimensional uses for {name}")
    features, provenance = compile_design(revised)
    if bool(counterbore(original)) != bool(counterbore(features)):
        raise ValueError("The edit changes separate cuts into or out of a counterbore; export as a new design")
    # A punch leaving a floor, breaking through, or entering from a different
    # face changes the operation, even if both solids can be written separately.
    for old, new in zip(metadata['semantic_limits'], provenance['semantic_limits'], strict=True):
        if old['kind'] != new['kind']:
            raise ValueError("Cut entry or through condition changed; export as a new design")
    for before, after in zip(design['nodes'], revised['nodes'], strict=True):
        if _directions(before) != _directions(after):
            raise ValueError("Profile side or extrusion direction changed; export as a new design")
    for before, after in zip(metadata['features'], provenance['features'], strict=True):
        if before['bindings'] != after['bindings']:
            raise ValueError("Feature binding changed; export as a new design")
    if original == features:
        raise ValueError("Changes do not affect the resolved features")
    if link_report is not None:
        _check_offsets(link_report, original, features, parameters, edited, updates)
    affected = [entry['index'] for before, after, entry in zip(original, features, provenance['features'], strict=True)
                if before != after]
    return revised, features, provenance, dict(changes=updates, affected_features=affected,
                                                sketch_offsets_checked=link_report is not None)


def checked_revision(original, target, changes, *, link_report=None):
    """Require agreement with a separate CADFlow rebuild, including unedited inputs and all dependency edges."""
    if not original or not target:
        raise ValueError('Two published v2 records are required for a revision')
    revised, _, _, details = revise_design(original, changes, link_report=link_report)
    if revised != target:
        # CADFlow can fold factors in a different order. Only tolerate rounding in
        # the numeric arguments actually touched by this revision.
        candidate = deepcopy(target)
        nodes = {n['id']: n for n in candidate['nodes']}
        updated = {p['name']: p for p in revised['parameters']}
        combinations = {n['id']: _arguments(n, updated) for n in revised['nodes'] if n.get('parameter_combinations')}
        for change in details['changes'].values():
            for use in change['uses']:
                if use['node'] not in nodes:
                    continue
                args, field = _argument_location(nodes[use['node']]['params'], use['path'])
                expected = use['after_mm']
                if type(args[field]) not in (float, int):
                    continue
                arg = combinations.get(use['node'], {}).get(use['path'])
                if arg is not None and len(arg.scales) > 1:
                    if arg.matches(updated, args[field]):
                        args[field] = expected
                elif abs(args[field]-expected) <= 4*math.ulp(expected):
                    args[field] = expected
        if revised != candidate:
            raise ValueError('The rebuilt record differs from the requested parameter edit')
        if any(node['op'] in ('extrude', 'make_extrude_rsolid') for node in revised['nodes']):
            # Rounding individual coordinates must not hide a broken joint or a
            # non-perpendicular sweep in the actual, unnormalized rebuild.
            compile_design(target)
            if any(_directions(a) != _directions(b) for a, b in zip(revised['nodes'], target['nodes'], strict=True)):
                raise ValueError('The rebuilt profile direction differs from the requested parameter edit')
    return details
