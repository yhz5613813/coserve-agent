"""Offline CATPart length dependencies. No writer, checkout or CATIA required.

read(bytes) returns parameters by name, dimensions by LENGTH serial and active
formulas by output serial. Serial numbers are local to the document. A formula
must agree with both the object's Valby link and its stored value in mm.
This checks the specification only. Native regeneration needs a separate test.
"""
from graphlib import TopologicalSorter
import math
import re
import struct

from b33_datums_reader import Features, Unreadable, check, compact, read as read_datums, streams, u32


def _terms(binding, *, source=False):
    """Normalize old single bindings and check ordered multi-input length bindings."""
    check(type(binding) is dict, 'expected a length binding')
    keys = {'name', 'scale', 'unit_scale'} if source else {'name', 'scale'}
    if 'terms' in binding:
        terms = binding['terms']
        check(binding.keys() == {'terms', 'offset_mm'} and type(terms) is list and 2 <= len(terms) <= 16
              and all(type(t) is dict and t.keys() == keys for t in terms), 'invalid length terms')
    else:
        check('name' in binding and binding.keys() <= keys | {'offset_mm'}, 'invalid single length')
        terms = [dict(binding, scale=binding.get('scale', 1))]
    check(all(type(t['name']) is str and t['name'] and type(t['scale']) in (int, float)
              and math.isfinite(t['scale']) and t['scale'] != 0 for t in terms)
          and len({t['name'] for t in terms}) == len(terms), 'expected distinct lengths with finite nonzero scales')
    offset = binding.get('offset_mm', 0)
    check(type(offset) in (int, float) and math.isfinite(offset), 'expected a finite mm offset')
    return terms


def _links(spec, row):
    """Tagged relation vectors and nested sketch types are absent from the datum reader."""
    data, at, links = row.links, 0, {}
    while at < len(data):
        key, at = spec.word(data, at)
        check(key not in links, f'{row.serial}: duplicate {key}')
        if key == 'ftype':
            check(data[at] == 0xe5, 'expected embedded constraint type')
            size = u32(data, at + 1)
            links[key] = data[at:at+5+size]
            at += 5 + size
            check(data[at] == 0x85, 'invalid constraint type terminator')
            at += 1
        elif key in ('paramin', 'paramout', 'Components', '_FtrList', 'elts', 'blocs', 'values',
                     'ProfileList', 'Constraints', 'OutputGeoms', 'bloc_children'):
            count, at = compact(data, at)
            check(data[at] == 0x81, f'{row.serial}: unsupported {key} vector')
            at += 1
            links[key] = []
            for _ in range(count):
                if key in ('paramin', 'paramout'):
                    check(data[at] == 5, f'{row.serial}: expected length reference')
                    at += 1
                serial, at = compact(data, at)
                ident, at = compact(data, at)
                links[key].append((serial, ident))
        elif key == 'Geometries':
            check(data[at] == 0xfd, 'expected indirect sketch geometry')
            source, at = compact(data, at+1)
            via, at = spec.word(data, at)
            links[key] = (source, via)
        else:
            check(key in ('expression', 'active', 'father', 'CstAttr_Dimension', 'CstAttr_DimensionAxis',
                          'AbsoluteAxis', 'SolveManager'),
                  f'{row.serial}: unknown link {key}')
            links[key], at = compact(data, at)
    check(at == len(data), f'{row.serial}: damaged links')
    return links


def _members(spec, group, kind):
    links = _links(spec, group)
    items = links['Components']
    check(items and len(links) == 1 and spec.fields(group) == {'Components': (len(items)+1, 'e8e11a:', b'')},
          f'{group.kind}: invalid member count')
    result = {}
    for serial, ident in items:
        row = spec.target(serial)
        check(ident == 0 and row.kind == kind and row.parents == (group.serial,) and serial not in result,
              f'{group.kind}: invalid member {serial}')
        result[serial] = row
    check(set(result) == {x.serial for x in spec.rows.values() if x.parents[:1] == (group.serial,)},
          f'{group.kind}: missing member')
    return result


def _number(spec, row, user):
    end = row.end
    check(end[:2] == (b'\x85\x96' if user else b'\x84\x96') and end[2] in (0x81, 0x82),
          f'{row.serial}: unsupported length')
    kind, at = spec.word(end, 3)
    if end[at] == 0xe6:
        value = struct.unpack_from('<d', end, at+1)[0]
        at += 9
    else:
        value = {0xe7: 1., 0xe8: 0., 0xe9: -1.}[end[at]]
        at += 1
    check(kind == 'LENGTH' and math.isfinite(value) and len(end) == at+2 and end[at] == 0x81,
          f'{row.serial}: invalid length value')
    return value


def _dimension(spec, row, owner):
    """Resolve the feature via the owner and confirm the owner's forward reference."""
    if not owner.parents:  # Unattached HoleLimit definitions are not editable targets.
        return None
    feature = spec.target(owner.parents[0])
    limit = None
    n = row.serial
    if owner.kind == 'Limit':
        links = spec.links(owner)
        if feature.kind not in ('Pad', 'Pocket') or not row.ident:
            return None
        operation = spec.links(feature)
        limit, = (field for field in ('EndLimit', 'StartLimit') if operation[field] == owner.serial)
        check(row.role in ('Length', 'Depth') and links['Length'] == n and (n, None) in links['_FtrList']
              and spec.fields(feature)[limit][0] == owner.ident, f'{n}: inconsistent extrusion limit')
    elif owner.kind == 'Hole' and row.role == 'Diameter':
        feature = owner
        check(spec.links(owner)['Diameter'] == n and spec.fields(owner)['Diameter'][0] == row.ident,
              f'{n}: inconsistent hole diameter')
    elif owner.kind == 'HoleLimit' and feature.kind == 'Hole':
        if spec.links(feature)['StartLimit'] != owner.serial or spec.fields(owner)['Length'][1] != 'e8d417:':
            return None
        check(row.role == 'Depth' and spec.links(owner)['Length'] == n and spec.fields(owner)['Length'][0] == row.ident,
              f'{n}: inconsistent blind depth')
    elif owner.kind == 'ConstraintDYS':
        links = _links(spec, owner)
        check(feature.kind == 'PRTSketch' and row.role in ('Length', 'Radius', 'Offset')
              and (n, 0) in links['_FtrList'] and links['values'] == [(n, row.ident)]
              and spec.fields(owner)['values'][0] == row.ident, f'{n}: inconsistent sketch dimension')
    elif owner.kind == 'GSMPointCoord':
        links = spec.links(owner)
        i = ('X', 'Y', 'Z').index(row.role)
        identifiers = {ident for _, ident in links['Values'] if ident}
        check(spec.fields(owner)['Values'][0] in (identifiers or {3}) and (row.ident or not row.links),
              f'{n}: inconsistent coordinate identifier')
        check(feature.kind == 'GSMPoint' and links['Component'][i] == (n, None)
              and links['Values'][i] == (n, row.ident or None), f'{n}: inconsistent point coordinate')
    elif owner.kind == 'GSMPlaneOffset':
        links = spec.links(owner)
        check(feature.kind == 'GSMPlane' and row.role == 'Offset' and links['Distance'] == n
              and links['Component'] == [(n, None)], f'{n}: inconsistent plane offset')
    elif owner.kind == 'ParameterSet':
        feature = owner
    else:
        return None
    if owner.kind in ('GSMPointCoord', 'GSMPlaneOffset'):
        check(spec.links(feature)['TypeObject'] == owner.serial and spec.fields(feature)['TypeObject'][0] == owner.ident,
              f'{n}: disconnected datum definition')
    result = dict(role=row.role, owner=owner.serial, owner_kind=owner.kind, feature=feature.serial,
                  feature_kind=feature.kind, label=spec.alias(feature),
                  value_mm=_number(spec, row, owner.kind == 'ParameterSet'))
    if limit:
        result['limit'] = limit
    return result


def _formula(spec, relation, lengths):
    links, fields = _links(spec, relation), spec.fields(relation)
    n = relation.serial
    check(set(links) == {'paramin', 'paramout', 'expression', 'active', 'Components'}
          and set(fields) == {'intermede', 'paramin', '_AlgorithmConfiguration', 'expression', 'active',
                              'Components', 'synchrone', 'paramout', 'comment'}
          and links['Components'] == [(links['active'], 0)] and len(links['paramout']) == 1
          and fields['synchrone'][2] == b'\x82' and fields['paramout'] == (2, 'e8e80b:', b''),
          f'{n}: unsupported formula links')
    expression, active = spec.target(links['expression']), spec.target(links['active'])
    check(expression.kind == 'Formula' and active.kind == 'Boolean' and active.role == 'Activity'
          and active.parents == expression.parents == (n,) and not active.links and not expression.links,
          f'{n}: wrong expression or activity owner')
    kind, at = spec.word(active.end, 3)
    check(kind == 'Boolean' and active.end[:3] == b'\x84\x92\x82' and active.end[at:-1] == b'\x83\x81'
          and active.values == b'\xfe',
          f'{n}: inactive or unsupported formula')
    target, tag = links['paramout'][0]
    output = spec.target(target)
    check(tag == 0 and target in lengths and lengths[target]['owner_kind'] != 'ParameterSet'
          and spec.links(output) == {'Valby': n} and spec.fields(output) == {'Valby': (relation.ident, 'e8d417:', b'')},
          f'{n}: inconsistent Valby output')
    inputs = []
    for serial, ident in links['paramin']:
        check(ident and serial in lengths and spec.target(serial).ident == ident, f'{n}: invalid input {serial}')
        inputs.append(serial)
    check(inputs and len(set(inputs)) == len(inputs)
          and fields['paramin'] == (max(i for _, i in links['paramin']), 'e8f40b:', b''),
          f'{n}: inconsistent input identifiers')
    props = spec.fields(expression)
    check(set(props) == {'comment', 'body', 'ParserVersion', 'param'} and props['ParserVersion'][2] == b'\x85',
          f'{n}: unknown formula grammar')
    texts = {}
    for key in ('body', 'param'):
        _, code, raw = props[key]
        texts[key], at = spec.word(raw, 0)
        check(code == 'e8c012:' and at == len(raw), f'{n}: malformed {key}')
    args = ','.join(f'#{i+1}_ :  #In LENGTH' for i in range(len(inputs)))
    check(texts['param'] == f'({args}) : LENGTH\n', f'{n}: invalid length signature')
    return target, dict(serial=n, name=relation.role, body=texts['body'], inputs=inputs)


_TOKEN = re.compile(r'#[1-9][0-9]*_|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?(?:mm)?|[-+*/()]')


def _evaluate(body, values, actual, max_error_mm):
    """Track the signed offset and absolute term contributions separately for cancellation."""
    tokens, used, at = [], set(), 0
    while at < len(body):
        if body[at].isspace():
            at += 1
            continue
        token = _TOKEN.match(body, at)
        check(token and len(tokens) < 256, 'unsupported formula expression')
        tokens.append(token.group())
        at = token.end()
    tokens.append('')
    at = 0

    def expression(precedence):
        nonlocal at
        token = tokens[at]
        at += 1
        if token == '(':
            value, unit, weight, offset = expression(0)
            check(tokens[at] == ')', 'unclosed formula parenthesis')
            at += 1
        elif token in ('+', '-'):
            value, unit, weight, offset = expression(3)
            if token == '-':
                value, offset = -value, -offset
        elif token.startswith('#'):
            index = int(token[1:-1])-1
            used.add(index)
            value, unit = values[index], 1
            weight, offset = abs(value), 0
        else:
            value, unit = float(token.removesuffix('mm')), int(token.endswith('mm'))
            weight, offset = 0, value if unit else 0
        while {'+': 1, '-': 1, '*': 2, '/': 2}.get(tokens[at], 0) > precedence:
            op = tokens[at]
            at += 1
            other, dim, other_weight, other_offset = expression(1 if op in '+-' else 2)
            if op in '+-':
                check(unit == dim, 'incompatible formula units')
                value += other if op == '+' else -other
                weight += other_weight
                offset += other_offset if op == '+' else -other_offset
            elif op == '*':
                check(unit+dim <= 1, 'unsupported product of lengths')
                if dim:
                    weight, offset = other_weight*abs(value), other_offset*value
                else:
                    weight, offset = weight*abs(other), offset*other
                value *= other
                unit += dim
            else:
                check(dim == 0 and other != 0, 'invalid formula divisor')
                value /= other
                weight, offset = weight/abs(other), offset/other
        check(all(map(math.isfinite, (value, weight, offset))), 'non-finite formula result')
        return value, unit, weight, offset

    value, unit, weight, offset = expression(0)
    check(unit == 1 and not tokens[at] and used == set(range(len(values))), 'invalid formula operands')
    tolerance = 1e-12*max(1, abs(actual), abs(offset), weight)
    return abs(value-actual) <= min(tolerance, max_error_mm)


def _read(spec):
    def rows(kind):
        return [x for x in spec.rows.values() if x.kind == kind]

    part, = rows('MechanicalPart')
    identifiers = [x.ident for x in spec.rows.values() if x.ident and x.kind != 'CATCatalogManager']
    check(len(set(identifiers)) == len(identifiers), 'duplicate feature identifier')
    lengths, parameters, formulas, driven = {}, {}, {}, set()
    for row in rows('LENGTH'):
        owner = spec.target(row.parents[0])
        dimension = _dimension(spec, row, owner)
        if dimension:
            lengths[row.serial] = dimension
        if row.links or row.values != b'\xfe':
            driven.add(row.serial)
    if rows('ParameterSet') or rows('RelationSet') or rows('RelationExpFct') or rows('Formula') or driven:
        pset, = rows('ParameterSet')
        rset, = rows('RelationSet')
        roots = spec.links(part)['_FtrList']
        for group in (pset, rset):
            check(group.parents == (part.serial, part.serial) and roots.count((group.serial, group.ident)) == 1,
                  f'{group.kind}: disconnected from part')
        for serial, row in _members(spec, pset, 'LENGTH').items():
            check(row.role and row.role not in parameters and row.ident and serial in lengths,
                  'duplicate or invalid user length')
            parameters[row.role] = serial
        members = _members(spec, rset, 'RelationExpFct')
        check(len(rows('RelationExpFct')) == len(rows('Formula')) == len(members), 'orphan formula')
        for relation in members.values():
            target, formula = _formula(spec, relation, lengths)
            check(target not in formulas, f'{target}: multiple drivers')
            formulas[target] = formula
        check(driven == formulas.keys(), 'lengths and formula outputs differ')
        for target in TopologicalSorter({s: f['inputs'] for s, f in formulas.items()}).static_order():
            if target in formulas:
                formula = formulas[target]
                inputs = [lengths[i]['value_mm'] for i in formula['inputs']]
                # Even at the datum model limit of 1e6 mm, a 1e-12 relative
                # allowance is only 1e-6 mm. Cancelling terms cannot widen it.
                dimension = lengths[target]
                limit = 1e-6 if dimension['owner_kind'] == 'GSMPointCoord' else math.inf
                check(_evaluate(formula['body'], inputs, dimension['value_mm'], limit),
                      f'{target}: formula result differs from stored length')
    return dict(parameters=parameters, lengths=lengths, formulas=formulas)


def read(data):
    """Return the checked length graph or raise ValueError on unsupported specifications."""
    try:
        return _read(Features(streams(data)['spec']))
    except (IndexError, KeyError, struct.error, OverflowError) as exc:
        raise Unreadable('damaged or unsupported length graph') from exc


def _datum_links(data, graph):
    """Check GSMTool geometry and references. HybridBody support offsets are lengths only."""
    driven = {i for i in graph['formulas'] if graph['lengths'][i]['owner_kind'] in ('GSMPointCoord', 'GSMPlaneOffset')}
    if not driven:
        return []
    doc = read_datums(data)
    sets = {row.serial for row in doc.spec.rows.values() if row.kind == 'GSMTool'}
    expected = {i for i in driven if doc.spec.target(graph['lengths'][i]['feature']).parents[0] in sets}
    check(set(doc.driven) == expected, 'missing driven datum')
    sheets = {}
    for surface in doc.unsupported:
        # Explicit sheets are independent of the net. Compare their ownership
        # across edits without requiring the external generator to read a file.
        row = doc.spec.target(surface['object'])
        step = doc.history.by_feature.get(row.serial)
        check(row.kind == 'GSMBiDim' and not row.links and step and not step.inputs and step.shown
              and len(step.cells) == 5, 'unsupported or dependent surface')
        check(row.serial not in sheets, 'duplicate surface')
        sheets[row.serial] = row.parents, surface['name']
    for group in doc.sets:
        for item in group['items']:
            if item['type'] == 'point':
                del item['at']
            elif 'offset' in item:
                del item['offset']
    return doc.sets, sheets


def verify_edit(before, after, changes_mm):
    """Check dimensions and datum references. Verify solids and explicit sheets separately."""
    a, b = read(before), read(after)
    check(changes_mm and changes_mm.keys() <= a['parameters'].keys(), 'expected named user lengths')
    check(a['parameters'] == b['parameters'] and a['formulas'] == b['formulas']
          and a['lengths'].keys() == b['lengths'].keys(), 'length dependency graph changed')
    check(_datum_links(before, a) == _datum_links(after, b), 'skeleton references changed')
    expected = {a['parameters'][k]: v for k, v in changes_mm.items()}
    changed = []
    for n, original in a['lengths'].items():
        current = b['lengths'][n]
        value = current['value_mm']
        check(dict(original, value_mm=value) == current, f'{n}: dimension owner or role changed')
        if n in expected:
            check(type(expected[n]) in (int, float) and value != original['value_mm']
                  and math.isclose(value, expected[n], rel_tol=1e-12, abs_tol=1e-12), f'{n}: wrong user edit')
        elif value != original['value_mm']:
            check(n in a['formulas'], f'{n}: unrelated dimension changed')
            changed.append(n)
    check(changed, 'no driven length changed')
    return changed
