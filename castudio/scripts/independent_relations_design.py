"""Resolve generated CATPart dimensions from the solid history and sketch solver."""
from collections import defaultdict
import math

from catre.lineage import confirmed
from catre.radius import numbers
from tools.solver77 import constraint

import b33_datums_reader as reader
from b33_datums import need
from b33_datums_design import skeleton
from independent_relations import _links, _terms


def _values(spec, row, size):
    raw = spec.fields(row)['DataBloc'][2]
    count, start = reader.compact(raw, 0)
    need(count == size and raw[start] == 0x81, f'{row.serial}: unexpected sketch vector')
    values, end = numbers(raw, start+1, count)
    need(end == len(raw), f'{row.serial}: extra sketch operands')
    return values


def _same(actual, expected, subject):
    need(len(actual) == len(expected) and all(math.isclose(a, b, rel_tol=1e-12, abs_tol=1e-10)
         for a, b in zip(actual, expected)), f'{subject}: stored geometry differs from design')


def _axes(spec, sketch, boss_z=None):
    """Check the actual support and solver axes before interpreting local sketch coordinates."""
    links = _links(spec, sketch)
    solver = spec.target(links['SolveManager'], spec.fields(sketch)['SolveManager'][0])
    axis = spec.target(links['AbsoluteAxis'], spec.fields(solver)['AbsoluteAxis'][0])
    solved = _links(spec, solver)
    need(solver.kind == 'SolveManager' and axis.kind == 'SketchSupport'
         and solver.parents[0] == axis.parents[0] == sketch.serial
         and solved['AbsoluteAxis'] == axis.serial and links['Geometries'] == (solver.serial, 'OutputGeoms'),
         'sketch and solver disagree')
    support = spec.target(spec.links(axis)['GenerElts'], spec.fields(axis)['GenerElts'][0])
    basis = _values(spec, axis, 9)
    need(basis[:6] == [1, 0, 0, 0, 1, 0] and spec.fields(axis)['GenerSense'][2] == b'\x82',
         'unsupported sketch axes')
    if boss_z is not None:
        need(support.kind == 'FeatureFSUR' and basis[8] == boss_z, 'unconfirmed boss support')
    else:
        part = spec.target(support.parents[0])
        need(support.kind == 'GSMPlane' and support.role.removesuffix('-plane') == 'xy' and basis[8] == 0
             and part.kind == 'MechanicalPart' and (support.serial, None) in spec.links(part)['_ReferencePlanes'],
             'unsupported extrusion support')
    return links, solved, axis, basis[6:]


def _sketch(spec, step, feature):
    """Check the operation profile, solver membership, XY placement and actual operands."""
    op = spec.target(step.operation)
    profile = spec.target(spec.links(op)['Profile'], spec.fields(op)['Profile'][0])
    sketch = spec.target(step.sketch)
    need(profile.kind == 'Profile' and profile.parents[0] == op.serial and sketch.kind == 'PRTSketch'
         and _links(spec, profile)['ProfileList'] == [(sketch.serial, sketch.ident)]
         and spec.fields(profile)['ProfileList'][0] == sketch.ident, 'profile and history sketch disagree')
    direction = spec.target(spec.links(op)['Direction'], spec.fields(op)['Direction'][0])
    need(direction.kind == 'Axis1' and direction.parents[0] == op.serial
         and spec.links(direction)['Direction'] == profile.serial
         and spec.fields(direction)['Direction'][0] == profile.ident
         and spec.fields(direction)['Rev'][2] == spec.fields(op)['Sym'][2] == b'\x81',
         'unsupported extrusion direction or symmetry')
    boss = step.kind == 'Pad' and step.prior is not None
    links, solved, axis, (ox, oy, oz) = _axes(spec, sketch, feature.start if boss else None)
    members = {n: spec.target(n) for n, _ in links['_FtrList']}
    need(all(row.parents[0] == sketch.serial for row in members.values()), 'foreign sketch member')
    constraints = {n for n, x in members.items() if x.kind == 'ConstraintDYS'}
    roster = solved.get('Constraints', [])
    need(len(roster) == len(constraints) and {spec.target(n, ident).serial for n, ident in roster} == constraints,
         'solver and sketch constraints disagree')
    lines = {n: x for n, x in members.items() if x.kind == '2DLine'}
    circles = [x for x in members.values() if x.kind == '2DCircle']
    directions, endpoints = {}, {}
    if feature.profile == 'box':
        need(len(lines) == 4 and not circles, 'expected a single rectangular profile')
        corners = {}
        for n, line in lines.items():
            x, y, dx, dy, lo, hi, _ = _values(spec, line, 7)
            need((abs(dx), abs(dy)) in ((1, 0), (0, 1)), 'non-axial rectangle side')
            directions[n] = 'width' if dx else 'length'
            for key, u in [('StartPoint', lo), ('EndPoint', hi)]:
                point = members[spec.links(line)[key]]
                need(point.kind == '2DPoint', 'unknown rectangle endpoint')
                at = _values(spec, point, 2)
                _same(at, (x+dx*u, y+dy*u), 'line endpoint')
                corners[tuple(at)] = point.serial
                endpoints.setdefault(point.serial, []).append(directions[n])
        _same((ox, oy), (feature.x, feature.y), 'rectangle origin')
        w, h = feature.size
        need(corners.keys() == {(x, y) for x in (-w/2, w/2) for y in (-h/2, h/2)}, 'rectangle corners differ')
        anchor = corners[-w/2, -h/2]
    else:
        need(feature.profile == 'cylinder' and not lines, 'unsupported sketch profile')
        circle, = circles
        x, y, _, radius, start, stop, _ = _values(spec, circle, 7)
        _same((ox+x, oy+y, radius, start, stop), (feature.x, feature.y, feature.size[0], 0, math.tau), 'circle')
        center = spec.links(circle).get('Center')
        if center:
            need(members[center].kind == '2DPoint', 'expected circle center')
            _same(_values(spec, members[center], 2), (x, y), 'circle center')

    targets, aligned = {}, set()
    for n in constraints:
        rule = constraint(members[n].links, spec.words)
        refs = [s for s, _ in rule['elts']]
        if 'values' not in rule:
            if lines and rule['ftype'] in (49, 50):
                line, direction = refs
                horizontal = rule['ftype'] == 49
                ref = spec.target(direction)
                need(rule['father'] == sketch.serial and ref.parents[0] == axis.serial
                     and ref.kind == ('2DAxis_HDirection' if horizontal else '2DAxis_VDirection')
                     and directions[line] == ('width' if horizontal else 'length'), 'invalid rectangle alignment')
                aligned.add(line)
            continue
        (serial, ident), = rule['values']
        length = spec.target(serial, ident)
        roles = {33: 'Offset', 37: 'Length', 44: 'Radius'}
        need(length.parents == (n,) and length.kind == 'LENGTH' and length.role == roles.get(rule['ftype']),
             'wrong constraint parameter')
        if rule['ftype'] == 37 and feature.profile == 'box':
            line, = refs
            need(line in directions and rule['father'] == line, 'invalid length reference')
            key = directions[line]
        elif rule['ftype'] == 44 and circles:
            need(refs == [circle.serial] and rule['father'] == circle.serial, 'invalid radius reference')
            key = 'radius'
        elif rule['ftype'] == 33:
            direction, point = refs
            ref = spec.target(direction)
            need(ref.parents[0] == axis.serial and spec.links(ref)['PlanarSupport'] == axis.serial
                 and spec.fields(ref)['PlanarSupport'][0] == axis.ident
                 and (direction, None) in spec.links(axis)['_FtrList']
                 and point == (anchor if lines else center) and rule['father'] == sketch.serial,
                 'invalid sketch offset target')
            key = {'2DAxis_VDirection': 'x', '2DAxis_HDirection': 'y'}[ref.kind]
        else:
            raise ValueError(f'{n}: unsupported dimensional constraint')
        need(key not in targets, f'{key}: ambiguous sketch dimension')
        targets[key] = serial
    if lines and ('x' in targets or 'y' in targets):
        need(len(constraints) == 8 and aligned == lines.keys()
             and all(sorted(sides) == ['length', 'width'] for sides in endpoints.values())
             and targets.keys() == {'x', 'y', 'width', 'length'}, 'incomplete anchored rectangle')
    return targets, (ox, oy, oz)


def _hole(spec, step, feature, stock):
    """Native Hole uses a diameter, a placement sketch and a separate section sketch."""
    op = spec.target(step.operation)
    links, fields = spec.links(op), spec.fields(op)
    need(feature.profile == 'cylinder' and links['Profile'] == step.sketch
         and fields['Type'][2] == b'\x81' and feature.start == stock.start == 0, 'unsupported hole definition')
    sketch = spec.target(links['Sketch'], fields['Sketch'][0])
    position, _, _, (ox, oy, _) = _axes(spec, sketch)
    point, = (spec.target(i) for i, _ in position['_FtrList'] if spec.target(i).kind == '2DPoint')
    need(sketch.kind == 'PRTSketch' and sketch.parents[0] == op.serial
         and point.parents[0] == sketch.serial, 'invalid hole position')
    x, y = _values(spec, point, 2)
    _same((ox+x, oy+y), (feature.x, feature.y), 'hole position')
    limit = spec.target(links['StartLimit'], fields['StartLimit'][0])
    need(limit.kind == 'HoleLimit' and limit.parents[0] == op.serial, 'invalid hole limit')
    targets = {'radius': links['Diameter']}
    mode = spec.fields(limit)['Length'][1]
    limit_type = spec.target(spec.links(limit)['Type'])
    need(limit_type.kind == 'HoleLimitType' and limit_type.parents == (limit.serial,), 'missing hole limit type')
    _, at = spec.word(limit_type.end, 3)
    if feature.height == stock.height:
        need(mode == 'e8c017:' and limit_type.end[at] == 0x84, 'expected through hole')
    else:
        need(mode == 'e8d417:' and limit_type.end[at] == 0x81, 'expected blind hole')
        targets['height'] = spec.links(limit)['Length']
    return targets


def _points(data, features, provenance):
    """Match the full generated reference graph, including line and plane endpoints."""
    doc = reader.read(data, strict=True)
    if not doc.sets:
        return {}
    expected = skeleton(features, provenance)['sets']
    reader.compare(doc.sets, expected)
    # Only the canonical design skeleton is accepted. Its unique visible names
    # are resolved after comparing every member and all reference edges.
    actual = {item['name']: int(item['id']) for group in doc.sets for item in group['items']}
    need(len(actual) == sum(len(group['items']) for group in doc.sets), 'ambiguous skeleton member')
    return {item['id']: actual[item['name']] for group in expected for item in group['items']
            if item['type'] == 'point'}


def _sources(edit, sources, parameters, values, unavailable, related):
    """Keep field dependencies even if only part of a source expression is known."""
    from independent_design import _unit_scale

    i = edit['index']
    fields = {}
    for field, binding in edit['bindings'].items():
        terms = _terms(binding, source=True)
        contributions = []
        for term in terms:
            p = parameters[term['name']]
            need(term['unit_scale'] == _unit_scale(p), 'inconsistent source unit')
            contributions.append(p['value']*term['unit_scale']*term['scale'])
        actual, offset = values[field], binding.get('offset_mm', 0)
        magnitude = max(1, abs(actual), abs(offset), sum(map(abs, contributions)))
        need(math.isfinite(magnitude) and abs(sum(contributions)+offset-actual) <= 1e-12*magnitude,
             f'feature {i}: inconsistent {field} binding')
        fields[field] = terms

    for field in sorted(edit['field_parameters'].keys() | fields.keys()):
        declared = set(edit['field_parameters'].get(field, ()))
        bound = {t['name'] for t in fields.get(field, ())}
        names = declared | bound
        for name in sorted(names):
            related[name].update(names)
            if declared != bound or field in edit['unbound_fields']:
                unavailable[name] = f'feature {i}: unresolved {field}'

    # Validate evidence per source path. A confirmed term can cancel from
    # the solid or affect only cutter reach, leaving its other uses intact.
    for source in [*edit.get('profile_source_ids', ()), edit['source_id'], *edit['transform_ids']]:
        node = sources[source]
        link = edit['source_bindings'].get(source, {})
        for path, names in node['parameter_refs'].items():
            rules = [key for key in ('direct_parameters', 'parameter_scales', 'parameter_affines',
                                     'parameter_combinations') if path in link.get(key, {})]
            confirmed = (len(rules) == 1 and link.get('parameter_refs', {}).get(path) == names
                         and link[rules[0]][path] == node.get(rules[0], {}).get(path))
            if not confirmed:
                for name in names:
                    unavailable[name] = f'feature {i}: unresolved source argument {path}'
    return fields


def plan(data, features, provenance, graph):
    """Map each resolved solid use, excluding drivers with missing evidence across the part."""
    from independent_model import counterbore
    if counterbore(features):
        raise ValueError('Native compound counterbore parameter linking is not supported')
    streams = reader.streams(data)
    spec = reader.Features(streams['spec'])
    chain = confirmed(streams['spec'], streams['history'])
    need(provenance['kind'] == 'design_edits' and provenance['version'] == 1 and not graph['parameters'],
         'expected compiled design edits and a fresh generated part')
    points = _points(data, features, provenance)
    dimensions = graph['lengths']
    parameters = {p['name']: p for p in provenance['parameters']}
    unavailable = {}
    pending = {}
    related = defaultdict(set)
    for name in provenance.get('untraced_parameters', []):
        unavailable[name] = 'untraced source dependency'
    for limit in provenance['semantic_limits']:
        if limit['kind'] == 'boss_on_stock_top' and not limit['source_tracks_support']:
            for name in limit['parameters']:
                unavailable[name] = 'boss source does not follow the stock top'

    for i, (step, feature, edit) in enumerate(zip(chain, features, provenance['features'], strict=True)):
        values = dict(feature.parameters(), start=feature.start)
        need(edit['index'] == i and dict(edit['values_mm'], start=edit['values_mm'].get('start', 0)) == values
             and (feature.kind == step.kind or (step.kind == 'Hole' and feature.kind == 'Pocket')),
             f'feature {i}: design and solid history disagree')
        bindings = edit['bindings']
        terms = _sources(edit, provenance['sources'], parameters, values, unavailable, related)

        def use(serial, fields, *, factor=1, offset=0, datum=False, weights=None, axis=None):
            # Fold the native coordinate itself. For instance (T-D)+D needs only T.
            scales = defaultdict(float)
            magnitude = defaultdict(float)
            constant = offset
            coefficients = weights if weights is not None else (factor,)*len(fields)
            expected = offset
            for key, coefficient in zip(fields, coefficients, strict=True):
                expected += coefficient*values[key]
                if key in bindings:
                    for term in terms[key]:
                        part = coefficient*term['scale']
                        scales[term['name']] += part
                        magnitude[term['name']] += abs(part)
                    constant += coefficient*bindings[key].get('offset_mm', 0)
                else:
                    constant += coefficient*values[key]
            # Compare only contributions to the same root. A small isolated
            # coefficient can still represent an intentional movement.
            for name, value in list(scales.items()):
                need(math.isfinite(magnitude[name]), f'feature {i}: nonfinite combined scale')
                if abs(value) <= 8*math.ulp(1.0)*magnitude[name]:
                    del scales[name]
            if serial is not None:
                _same((dimensions[serial]['value_mm'],), (expected,),
                      f'feature {i} {fields}')
            if not scales:
                return
            for name in scales:
                related[name].update(scales)
            if (serial is None or (not spec.target(serial).ident and not datum) or len(scales) > 16
                    or any(k in edit['unbound_fields'] for k in fields)):
                for name in scales:
                    unavailable[name] = f'feature {i}: no independent length for {"+".join(fields)}'
                return
            inputs = [dict(name=k, scale=v) for k, v in scales.items()]
            rule = inputs[0] if len(inputs) == 1 else dict(terms=inputs)
            need(serial not in pending, f'{serial}: ambiguous design use')
            pending[serial] = dict(rule, offset_mm=constant, feature_index=i,
                                   fields=list(fields), datum=datum)
            if axis is not None:
                pending[serial].update(axis_origin_mm=axis, axis_side=coefficients[0])

        if step.kind == 'Hole':
            targets = _hole(spec, step, feature, features[0])
            use(targets['radius'], ('radius',), factor=2)
            if 'height' in targets:
                use(targets['height'], ('height',))
            for field in ('x', 'y', 'start'):
                use(None, (field,))
        else:
            targets, origin = _sketch(spec, step, feature)
            for key in ('width', 'length') if feature.profile == 'box' else ('radius',):
                use(targets.get(key), (key,))
            for key, span, zero in zip(('x', 'y'), ('width', 'length'), origin[:2]):
                if feature.profile == 'box' and key in targets:
                    # The fixed support lies above/right of the low corner. A Model.box
                    # width contribution to its center cancels out of this distance.
                    use(targets[key], (key, span), weights=(-1, .5), offset=zero, axis=zero)
                    continue
                sign = -1 if values[key] < zero else 1
                use(targets.get(key), (key,), factor=sign, offset=-sign*zero, axis=zero)
            op = spec.target(step.operation)
            limits = {key: spec.links(spec.target(spec.links(op)[key]))['Length'] for key in ('EndLimit', 'StartLimit')}
            for role, serial in limits.items():
                if serial in dimensions:
                    need(dimensions[serial]['feature'] == op.serial and dimensions[serial]['limit'] == role,
                         'foreign extrusion limit')
            if step.kind == 'Pad' and step.prior is not None:
                use(limits['EndLimit'], ('height',))
            else:
                use(limits['EndLimit'], ('start', 'height'))
                start = limits['StartLimit']
                if start in dimensions:
                    use(start, ('start',), factor=-1)
                else:
                    need(feature.start == 0 and spec.number(spec.target(start))[0] == 0, 'missing second limit')
                    use(None, ('start',), factor=-1)
        if points:
            source, operation = edit['source_id'], edit['operation_id']
            path = [operation] if source != operation else []
            key = '/'.join([*path, *reversed(edit['transform_ids']), source])
            for suffix, z in (('low', ('start',)), ('high', ('start', 'height'))):
                point = points[f'{key}.{suffix}']
                coords = {d['role']: n for n, d in dimensions.items() if d['feature'] == point}
                for role, fields in [('X', ('x',)), ('Y', ('y',)), ('Z', z)]:
                    use(coords[role], fields, datum=True)

    used = {t['name'] for b in pending.values() if not b['datum'] for t in b.get('terms', [b])}
    reach = {name for limit in provenance['semantic_limits'] for name in limit.get('conditional_reach_parameters', ())}
    for name in parameters:
        if name not in used:
            reason = 'conditional cutter reach without a solid length target' if name in reach else 'no solid length target'
            unavailable.setdefault(name, reason)
    # Never freeze one input to make another appear editable. Follow shared fields transitively.
    queue = list(unavailable)
    while queue:
        excluded = queue.pop()
        for name in sorted(related[excluded]):
            if name not in unavailable:
                unavailable[name] = f'combined length requires unavailable parameter {excluded}'
                queue.append(name)
    return {n: b for n, b in pending.items()
            if all(t['name'] not in unavailable for t in b.get('terms', [b]))}, unavailable
