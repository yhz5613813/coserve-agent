"""Recover named edits from a linked solid for an independently checked rebuild."""
from collections import defaultdict
import math
import re
import struct

import b33_datums_reader as reader
from b33_datums import BODY, frame
from b33_datums_design import skeleton, visible
from independent_design import _UNITS, _number, _require, _unit_scale, compile_design
from independent_relations import _links, read, verify_edit
from independent_revision import revise_design
from independent_step import _expected, _match, walls


def mark_headings(provenance, ids):
    """Annotate only compiled sources from Studio's verified publication."""
    sources = provenance['sources']
    _require(isinstance(ids, list) and all(isinstance(key, str) and sources.get(key, {}).get('label') for key in ids)
             and len(set(ids)) == len(ids), 'Invalid Studio heading IDs')
    for key in ids:
        sources[key]['label_source'] = 'section'


def _purpose(node, body, previous=False):
    """A title can supply intent, never the extent or shape of a cut."""
    label = node.get('label', '')
    # In older records the ID tracks the variable even when a section supplied the label.
    variable = ((previous or node.get('label_source') != 'section') and node['id_source'] == 'name'
                and node['id'] in (label, f"name:{label}:{node['op']}"))
    if variable and (not body or re.fullmatch(r'[a-z]\d*', label, re.I)):
        return ''
    title = re.sub(r'\s*\((?:build|add|subtract|intersect)(?:,.*?)?\)\s*$', '', label, flags=re.I).strip()
    if re.search(r'[_=]|[a-z][A-Z]|\b[PH]\d+\b|^(?:auto|name|section):', title):
        return ''
    title = re.sub(r'(?:局部通孔|贯穿孔|贯通孔|通孔|盲孔|柱形沉孔|沉孔|阶梯孔|沉头孔|'
                   r'\b(?:(?:through|thru|blind)[ -]+(?:bore|hole)|counter[ -]?bore)s?)$', '', title, flags=re.I)
    if re.search(r"贯穿|贯通|通孔|盲孔|沉孔|沉头|锪|阶梯孔|倒角|through|\bthru|blind|counter[ -]?(bor|sink|sunk)|c['’]?bore|chamfer", title, re.I):
        return ''
    return ' '.join(re.sub(r'[^\w -]', ' ', title).split())


_UNIT_CAPTIONS = {*_UNITS, '毫米'}


def naming_modes(provenance):
    """Replay a whole publication with one naming convention."""
    yield {}
    # Every older title generation kept literal unit captions on all roots.
    if any(p.get('label', '').strip() in _UNIT_CAPTIONS for p in provenance['parameters']):
        yield {'unit_labels': True}
    if any(len(edit['transform_ids']) > 1 for edit in provenance['features']):
        yield {'local_titles': False, 'unit_labels': True}
    if any('profile_id' in edit for edit in provenance['features']):
        yield {'profile_titles': False, 'local_titles': False, 'unit_labels': True}
    yield {'previous': True, 'unit_labels': True}
    yield {'legacy': True, 'unit_labels': True}


def _operation_names(features, provenance, legacy, previous=False, profile_titles=True, local_titles=True):
    sources = provenance['sources']
    titles = []
    repeated_stock = False
    for edit in provenance['features']:
        local = [edit['source_id']]
        for transform in edit['transform_ids']:
            # Stop at the Boolean boundary. Later transforms position the whole result.
            if sources[transform]['inputs'] != [local[-1]]:
                break
            local.append(transform)
        operation = sources[edit['operation_id']]
        if legacy or previous or not local_titles:
            local = [local[0], local[-1]]
        candidates = [sources[key] for key in reversed(local)]
        if operation.get('role') or (not legacy and len(operation['inputs']) == 2):
            candidates.insert(0, operation)
        if legacy:
            titles.append(next((n['label'] for n in candidates if n.get('label')), ''))
            continue
        purposes = (_purpose(n, edit['operation_id'] == edit['source_id'], previous) for n in candidates)
        title = next(filter(None, purposes), '')
        if titles and title and title.casefold() == titles[0].casefold():
            repeated_stock = True
            # Remaining candidates belong to this occurrence, never its siblings.
            title = '' if previous else next((p for p in purposes if p and p.casefold() != titles[0].casefold()), '')
        if not title and profile_titles and not previous and 'profile_id' in edit:
            # A folded section can supply a purpose, but cannot invalidate
            # the stock title or promote a construction edge to an operation.
            profile = sources[edit['profile_id']]
            if profile['id_source'] == 'section' or profile.get('label_source') == 'section':
                purpose = _purpose(profile, False)
                if not titles or purpose.casefold() != titles[0].casefold():
                    title = purpose
        titles.append(title)
    if repeated_stock:
        titles[0] = ''
    for i, (feature, edit, title) in enumerate(zip(features, provenance['features'], titles, strict=True)):
        if legacy and title:
            yield title.replace('_', ' ')
        elif feature.kind == 'Pad':
            yield title or ('Boss' if i else 'Base plate' if feature.profile == 'box' else 'Round base')
        elif feature.profile == 'cylinder':
            title = re.sub(r'(?:孔|\b(?:bore|hole)s?)$', '', title, flags=re.I).strip()
            if re.search(r'[\u3400-\u9fff]$', title):
                yield title + ('通孔' if edit['through'] else '盲孔')
            else:
                bore = 'through bore' if edit['through'] else 'blind bore'
                yield f'{title} {bore}' if title else bore.capitalize()
        else:
            yield 'Rectangular pocket' + (f' - {title}' if title else '')


def solid_names(features, provenance, report, *, legacy=False, previous=False, profile_titles=True, local_titles=True,
                unit_labels=False):
    """Use previous for the shared-heading namespace, legacy for original verbatim titles."""
    operations, taken = [], set()
    for i, label in enumerate(_operation_names(features, provenance, legacy, previous, profile_titles, local_titles)):
        operations.append(visible(label, i, taken))

    # Datum duplicates and cancelled terms cannot turn a local driver into a shared one.
    scope = defaultdict(lambda: defaultdict(set))
    for use in report['bindings']:
        if not use['datum']:
            for term in use.get('terms', [use]):
                scope[term['name']][use['feature_index']].update(use['fields'])
    roots = report['parameters_mm']
    taken.update(s.casefold() for p in provenance['parameters'] for s in (p['name'], 'CS_' + p['name']))
    aliases = {}
    for parameter in provenance['parameters']:
        key = parameter['name']
        if key not in roots:
            continue
        choices = []
        for i in scope[key]:
            # A top-entry depth can drive the lower limit while the top stays fixed.
            # Name the design dimension, not the surviving limit in the native formula.
            for field, rule in provenance['features'][i]['bindings'].items():
                term = next((t for t in rule.get('terms', [rule]) if t['name'] == key), None)
                if term is None:
                    continue
                title = {'width':'X span', 'length':'Y span', 'x':'center X', 'y':'center Y',
                         'start':'start Z', 'radius':'radius',
                         'height':'thickness' if not i else 'height' if features[i].kind == 'Pad' else 'depth'}[field]
                single = 'terms' not in rule and not rule.get('offset_mm')
                diameter = single and field == 'radius' and term['scale'] == .5
                direct = (single and term['scale'] == 1) or diameter
                if diameter:
                    title = 'diameter'
                elif not direct:
                    title += ' driver'
                choices.append((not direct, field in ('x','y','start'), i, title))
        _require(choices, 'Missing solid input for linked parameter')
        _, _, index, dimension = min(choices)
        label = parameter.get('label')
        if (not label or (label == key and label.isascii() and ' ' not in label)
                or (not unit_labels and label.strip() in _UNIT_CAPTIONS)):
            label = dimension
            if dimension.endswith(' driver') and len(scope[key]) > 1:
                # Equal offsets translate a group. Opposite half-offsets change its spacing.
                for axis in ('x', 'y'):
                    rules = [provenance['features'][i]['bindings'].get(axis, {}) for i in scope[key]]
                    scales = [next((t['scale'] for t in r.get('terms', [r]) if t.get('name') == key), None)
                              for r in rules]
                    if all(axis in fields for fields in scope[key].values()) and set(scales) in ({1}, {-.5, .5}):
                        label = axis.upper() + (' shift' if set(scales) == {1} else ' spacing')
                        break
        prefix = 'Shared - ' if len(scope[key]) > 1 else ''
        aliases[key] = visible(f'{prefix}{operations[index]} - {label}', key, taken)
    return operations, aliases


def replay_skeleton(features, provenance, sets):
    """Select one complete ordered namespace. Geometry and edges are checked separately."""
    def names(groups):
        return [(group['name'], [item['name'] for item in group['items']]) for group in groups]

    saved = names(sets)
    for candidate in (provenance, dict(provenance, legacy_skeleton=True)):
        if names(skeleton(features, candidate)['sets']) == saved:
            return candidate
    raise ValueError('Skeleton names differ from the publication')


def _baseline(data, doc, graph, features, provenance, report):
    """Re-derive the binding plan from the regenerated publication's own axes and history."""
    import b33_datums_part as part
    from catre.check_document import read_regions
    from catre.lineage import confirmed
    from independent_relations_design import plan
    from independent_relations_writer import _body
    streams = reader.streams(data)
    chain = confirmed(streams['spec'], streams['history'])
    if doc.driven:
        # plan reads a fresh skeleton in strict mode. Project the generated
        # datum lengths back to literals in a private copy, retaining their
        # serials and values. The actual formulas are checked below.
        spec, *_ = part.lift(streams['spec'], streams['product'])
        for n in doc.driven:
            row = doc.spec.target(n)
            lead, head, _, end = part.split_object(row.raw[0])
            spec.objects[n-1] = part.join_object(lead, head, b'\xfe', end)
            head = row.raw[1][6:].removesuffix(frame(10, row.links + b'\xfe'))
            spec.links[n-1] = frame(9, head + frame(10, b'\xfe'))
        index = part.locate(read_regions(data), streams)
        data = part.rebuild(data, {index['spec']: spec.dump()})
    uses, _ = plan(data, features, provenance, dict(parameters={}, lengths=graph['lengths']))
    formulas = graph['formulas']
    _require(uses and uses.keys() == formulas.keys() and len(uses) == report['formula_count'] == len(report['bindings']),
             'Incomplete solid formula report')
    reported = {b['target']: b for b in report['bindings']}
    for n, use in uses.items():
        terms = use.get('terms', [use])
        formula = formulas[n]
        _require(reported.get(n) == dict(use, target=n, relation=formula['serial'])
                 and formula['inputs'] == [graph['parameters'][t['name']] for t in terms]
                 and formula['body'] == _body(terms, use['offset_mm']), f'{n}: stale solid formula or binding')
    return chain


def _constraint_kind(data):
    # A compact descriptor refers to a type in the local catalog. On save
    # CATIA can expand that reference to its MechMod catalog identifier.
    # Only the constraints used by the sketch writer have a verified mapping.
    if len(data) == 51 and data[27:30] == b'\x05\x00\x09':
        return int.from_bytes(data[30:34], 'little')
    if len(data) == 64 and data[27:43] == bytes.fromhex('1200021009dc64110000011e35dc47a9'):
        code = int.from_bytes(data[43:47], 'big')
        catalog = {36: 33, 40: 37, 47: 44, 52: 49, 53: 50}
        _require(code in catalog, 'Unsupported sketch constraint type')
        return catalog[code]
    raise ValueError('Unknown sketch constraint descriptor')


def _constraint_flag(spec, value):
    # The dictionary index can change when CATIA rewrites a document.
    # Resolve the referenced word, retaining the actual flags on both sides.
    _require(value.startswith(bytes.fromhex('82888181818180feffffff37')), 'Unknown constraint binding')
    name, end = spec.word(value, 12)
    return name, value[end:]


def _structure(doc, chain, *, same_catalog=True):
    """Use feature identities for ancestry. A native update can renumber steps and bodies."""
    spec, history = doc.spec, doc.history
    _require(not doc.unsupported and len(history.steps) == len(history.by_feature), 'Unexpected solid feature history')
    last = history.last
    if last in history.cells:
        last = history.cells[last][0]
    _require(history.steps[last].feature == chain[-1].result, 'Unexpected final solid')
    bodies = {tag for tag, record in doc.geometry.records.items() if record.kind == BODY}
    _require(len(bodies) == len(history.steps) and bodies == {s.body for s in history.steps.values()},
             'Unexpected geometry body in solid history')
    cells = {n for s in history.steps.values() for n in s.cells}
    _require(cells == history.cells.keys() and all(n in history.steps[c[0]].cells for n, c in history.cells.items()),
             'Unexpected solid history cells')
    edges = {s.feature: (len(s.cells), tuple(history.steps[k].feature for k in s.inputs))
             for s in history.steps.values()}
    rows = {}
    for n, row in spec.rows.items():
        links, flags = {}, {}
        if row.kind in ('Profile', 'PRTSketch', 'SolveManager', 'ConstraintDYS'):
            links = _links(spec, row)
            if not same_catalog and 'ftype' in links:
                links['ftype'] = _constraint_kind(links['ftype'])
        elif row.kind in ('MechanicalTool', 'HybridBody', 'Pad', 'Pocket', 'Hole', 'Axis1', 'Limit',
                          'HoleLimit', 'SketchSupport', '2DLine', '2DCircle'):
            links = spec.links(row)
        # CATIA assigns a new identifier to a modified object and refreshes
        # its references. Verify those locally, then compare stable serials.
        for key, targets in links.items():
            if isinstance(targets, list):
                links[key] = [spec.target(i, ident or None).serial for i, ident in targets]
        if row.kind in ('PrismLimitType', 'HoleLimitType'):
            _, at = spec.word(row.end, 3)
            flags['limit_type'] = row.end[at]
        if row.kind in ('Pad', 'Pocket', 'Hole', 'Axis1', 'ConstraintDYS'):
            flags = {k: v[2] for k, v in spec.fields(row).items()
                     if k in ('Rev', 'Sym', 'Thin', 'NewActivity', 'activity_boolean', 'mode_integer')}
            if row.kind == 'ConstraintDYS' and not same_catalog:
                for key in ('mode_integer', 'activity_boolean'):
                    flags[key] = _constraint_flag(spec, flags[key])
        rows[n] = row.kind, row.role, row.parents, links, flags
    return rows, edges


def _plane(geometry, data):
    # Bounded plane carriers append four domain limits to the same frame
    # used by the datum reader. Only the frame locates the face in space.
    if geometry.modern:
        flags, at = geometry.scalar(data, 0)
        if flags & 0x1800 != 0x1800:
            data = struct.pack('<BH', 8, flags | 0x1800) + data[at:-32]
    elif data[24] & 0xc0 != 0xc0:
        data = data[:24] + bytes([data[24] | 0xc0]) + data[25:-32]
    origin, u, v = geometry.frame(data)
    normal = reader.normal_of(u, v)
    axis, = (i for i, x in enumerate(normal) if x)
    _require(abs(normal[axis]) == 1, 'Unsupported solid plane')
    return axis, origin[axis]


def _solid(geometry, step, features):
    """Check each result shell, including the levels where a cylindrical wall meets its caps."""
    from catre.cgm_check import counted
    def refs(tag, kind):
        return counted(tag, geometry.get(tag, kind).data)[0]

    tag = step.body
    for kind in (BODY, 0x65, 0x60):
        tag, = refs(tag, kind)
    faces = refs(tag, 0x61)
    _require(len(set(faces)) == len(faces) == len(step.cells), 'Unexpected solid face roster')
    planes, cylinders, incidence = {}, {}, defaultdict(list)
    for face in faces:
        surface, *loops = refs(face, 0x5f)
        carrier = geometry.records[surface]
        if carrier.kind == 0x27:
            planes[face] = _plane(geometry, carrier.data)
        else:
            x, y, _, axis, su, sv, radius, *_ = struct.unpack('<3dB7dB', geometry.get(surface, 0x28).data)
            _require((axis, su, sv) == (46, 1, 1) and len(loops) == 1, 'Unsupported cylindrical wall')
            cylinders[face] = (x, y, radius)
        for loop in loops:
            members = refs(loop, 0x62)
            _require(len(members) >= 5 and len(members) % 2 and members[-1] == surface, 'Invalid solid face loop')
            for edge in members[1:-1:2]:
                geometry.get(edge, 0x5e)
                incidence[edge].append(face)
    expected, _ = _expected(features)
    _match(planes.values(), [(axis, level) for axis, level, _ in expected], 'solid planes')
    caps = defaultdict(list)
    for sides in incidence.values():
        a, b = sides
        if b in cylinders:
            a, b = b, a
        if a in cylinders and b in planes:
            axis, level = planes[b]
            _require(axis == 2, 'Unexpected cylinder intersection')
            caps[a].append(level)
    actual = [(*xyz, *sorted(caps[face])) for face, xyz in cylinders.items()]
    _match(actual, list(walls(features))*2, 'solid half-cylinder trims')


def _features(doc, chain, features, provenance):
    from independent_relations_design import _axes, _hole, _same, _values
    if doc.sets:
        expected = skeleton(features, provenance)['sets']
        structure = []
        for group, target in zip(doc.sets, expected, strict=True):
            items = []
            for item, wanted in zip(group['items'], target['items'], strict=True):
                if wanted['type'] == 'point':
                    _require(item['type'] == 'point', 'Expected skeleton point')
                    item = item.copy()
                    _same(item.pop('at'), wanted.pop('at'), 'skeleton point')
                items.append(item)
            structure.append(dict(group, items=items))
        reader.compare(structure, expected)
    spec = doc.spec
    for i, (step, feature) in enumerate(zip(chain, features, strict=True)):
        if step.kind == 'Hole':
            _hole(spec, step, feature, features[0])
        else:
            sketch = spec.target(step.sketch)
            boss = i > 0 and step.kind == 'Pad'
            links, _, _, (ox, oy, _) = _axes(spec, sketch, feature.start if boss else None)
            members = [spec.target(n) for n, _ in links['_FtrList']]
            if feature.profile == 'box':
                corners = set()
                for line in (r for r in members if r.kind == '2DLine'):
                    x, y, dx, dy, lo, hi, _ = _values(spec, line, 7)
                    for role, t in (('StartPoint', lo), ('EndPoint', hi)):
                        point = spec.target(spec.links(line)[role])
                        px, py = _values(spec, point, 2)
                        _same((px, py), (x+dx*t, y+dy*t), 'line endpoint')
                        corners.add((ox+px, oy+py))
                w, h = feature.size
                _match(corners, [(feature.x+x, feature.y+y) for x in (-w/2, w/2) for y in (-h/2, h/2)], 'sketch corners')
            else:
                circle, = (r for r in members if r.kind == '2DCircle')
                x, y, _, radius, start, stop, _ = _values(spec, circle, 7)
                _same((ox+x, oy+y, radius, start, stop), (feature.x, feature.y, *feature.size, 0, math.tau), 'circle')
                if center := spec.links(circle).get('Center'):
                    _same(_values(spec, spec.target(center), 2), (x, y), 'circle center')
        _solid(doc.geometry, doc.history.by_feature[step.result], features[:i+1])


def checked_changes(original: bytes, edited: bytes, design: dict, parameter_links: dict, *, saved_graph=None, heading_ids=None) -> dict[str, float]:
    """Return changed source lengths in declared units, or raise ValueError.

    Supply the regenerated linked publication and its attach_design report.
    This checks supported feature and result geometry, not file origin or
    arbitrary CATIA edits. Require a separate checked_revision and STEP check.
    """
    try:
        before = read(original)
        after = read(edited) if saved_graph is None else saved_graph
        roots = parameter_links['parameters_mm']
        sources = {p['name']: p for p in design['parameters']}
        legacy = {name: name for name in roots}
        prefixed = {name: name if name.startswith('CS_') else 'CS_' + name for name in roots}
        fully_prefixed = {name: 'CS_' + name for name in roots}
        names = parameter_links.get('source_parameters', legacy)
        features, provenance = compile_design(design)
        if heading_ids is not None:
            mark_headings(provenance, heading_ids)
        _require(roots and roots.keys() <= sources.keys()
                 and (names in (legacy, prefixed, fully_prefixed)
                      or any(names == solid_names(features, provenance, parameter_links, **mode)[1]
                             for mode in naming_modes(provenance)))
                 and len({v.casefold() for v in names.values()}) == len(roots)
                 and set(names.values()) == before['parameters'].keys() == after['parameters'].keys(),
                 'Solid parameter names differ from the publication')
        changes, edits_mm = {}, {}
        for name, value in roots.items():
            source = sources[name]
            scale = _unit_scale(source)
            native = names[name]
            old = before['lengths'][before['parameters'][native]]['value_mm']
            new = after['lengths'][after['parameters'][native]]['value_mm']
            _require(old == value == source['value'] * scale, f'Stale original solid length: {name}')
            if new != old:
                changes[name] = _number(new / scale)
                _require(changes[name] != source['value'], f'Unresolvable length edit: {name}')
                edits_mm[native] = new
        _require(changes, 'No changed solid parameters')
        moved = verify_edit(original, edited, edits_mm)
        base, saved = reader.read(original), reader.read(edited)
        _require(bool(base.sets) == bool(saved.sets), 'Solid reference skeleton changed')
        if base.sets:
            provenance = replay_skeleton(features, provenance, base.sets)
        source_graph = dict(before, parameters={name: before['parameters'][native] for name, native in names.items()})
        chain = _baseline(original, base, source_graph, features, provenance, parameter_links)
        _require(any(b['target'] in moved and not b['datum'] for b in parameter_links['bindings']),
                 'Edited lengths did not move a solid dimension')
        same_catalog = base.spec.modern == saved.spec.modern
        _require(_structure(base, chain, same_catalog=same_catalog) == _structure(saved, chain, same_catalog=same_catalog),
                 'Solid features or history changed')
        _, updated, metadata, _ = revise_design(design, changes, link_report=parameter_links)
        if provenance.get('legacy_skeleton'):
            metadata['legacy_skeleton'] = True
        _features(base, chain, features, provenance)
        _features(saved, chain, updated, metadata)
        return changes
    except (KeyError, IndexError, struct.error, OverflowError) as exc:
        raise ValueError('Damaged or unsupported solid references') from exc
