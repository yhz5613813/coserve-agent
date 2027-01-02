"""Offline V5 writer for Studio and standalone experiments. No CATIA session or project code execution.

Uses a desktop-managed runtime or a separate checkout of MLYengineering/catre at
08ee0785dff2818c22aef735969b19c8c355eb3d (Apache-2.0). Reads a matched
CAStudio publication, or a standalone v2 solid design with --solid-design.
Accepts one rectangular analytic sheet, full clamped spline
sheets, or a subset of axis-aligned pads and Z-directed
cuts, including translated rectangular and round blanks with independent circular cuts.
With --read-edits, supply the original STEP, manifest and link settings plus
--edited-catpart. Print only changed named values for --changes, without publishing.
Studio can link observed lengths to reference poles, never to the explicit sheet.
Edit readback and regeneration are standalone workflows. Keep their
CLI-only modules and the CATIA plugin external.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import stat
import subprocess
import sys
import zlib

REVISION = '08ee0785dff2818c22aef735969b19c8c355eb3d'


def _check_runtime(checkout, *, bundled):
    if not bundled:
        revision = subprocess.check_output(['git', '-C', str(checkout), 'rev-parse', 'HEAD'],
                                           env={'PATH': os.environ['PATH']}, text=True).strip()
        if revision != REVISION or not (checkout / 'catre' / '__init__.py').is_file():
            raise ValueError(f'Expected isolated catre checkout at {REVISION}')
        return

    expected = Path(__file__).resolve().parents[1] / 'resources' / 'catpart' / REVISION
    invalid = f'Invalid bundled CATPart runtime at revision {REVISION}'
    if checkout != expected or expected.resolve(strict=True) != expected:
        raise ValueError(invalid)
    # Reject redirected modules before adding this directory to the import path.
    for entry in checkout.rglob('*'):
        if entry.is_symlink() or entry.resolve(strict=True) != entry:
            raise ValueError(invalid)
    pin = REVISION.encode('ascii')
    if (not (checkout / 'catre' / '__init__.py').is_file() or not (checkout / 'tools').is_dir()
            or not (checkout / 'LICENSE').is_file() or not (checkout / 'PROVENANCE.txt').is_file()
            or (checkout / 'REVISION').read_bytes() not in (pin, pin + b'\n', pin + b'\r\n')):
        raise ValueError(invalid)


def _refusal_code(error, default='unsupported-profile'):
    """Only fixed identifiers cross the Studio process boundary."""
    return {
        'Expanded design exceeds offline limits': 'history-limit',
        'Upper rectangular blind cut is unsupported': 'upper-rectangular-pocket',
        'Unsupported coaxial upper cut': 'coaxial-cuts',
        'Unsupported coaxial cut combination': 'coaxial-cuts',
        'Pocket feature dictionary exceeds short references': 'feature-limit',
        'Stepped Pad feature dictionary exceeds short references': 'pad-limit',
        'Pocket cap exceeds the compact fan count': 'display-rank',
        'Invalid Pocket display rim': 'display-chord',
        'Outline exceeds compact CGM capacity or has an invalid edge count': 'outline-limit',
        'too many geometry records for the observed layout': 'geometry-record-limit',
        'Too many geometry records for independent sheets': 'geometry-record-limit',
        'Circle display exceeds the R21 rank limit': 'display-rank',
        'Circular display exceeds the R21 point limit': 'display-rank',
        '8-bit display rank limit': 'display-rank',
        'Circle display exceeds the R21 chord-error limit': 'display-chord',
        'Round display chord-error limit': 'display-chord',
        'Cylinder display chord-error limit': 'display-chord',
        'Collapsed cylinder display chord': 'display-chord',
        'radius exceeds the bounded display resolution': 'display-chord',
        'unsupported depth': 'pocket-depth',
        'Upper blind cut leaves less than 0.01 mm of stock': 'pocket-depth',
        'Lower blind cut leaves less than 0.01 mm of stock': 'pocket-depth',
        'A cut must enter the stock through an exterior face': 'pocket-depth',
        'pocket breaks perimeter': 'pocket-spacing',
        'Circular cut must fit strictly inside stock': 'pocket-spacing',
        'Overlapping or tangent circular cuts': 'pocket-spacing',
        'Circular cuts leave less than 0.01 mm of wall': 'pocket-spacing',
        'Circular cut must fit strictly inside circular stock with at least 0.01 mm of wall': 'pocket-spacing',
        'STEP and build disagree on boundary position': 'source-mismatch',
        'STEP and build disagree on volume, area or placement': 'source-mismatch',
        'STEP and build have different material distribution': 'source-mismatch',
        'Recorded volume disagrees with the feature tree': 'source-mismatch',
    }.get(str(error), default)


def workbench_reference(checkout):
    """Convert just the visible, verified solid of a bounded local attachment."""
    _check_runtime(checkout, bundled=True)
    sys.path.insert(0, str(checkout))
    from independent_face_solid import reference_step
    source = Path('reference.CATPart')
    if not 0 < source.stat().st_size <= 16 * 1024**2:
        raise ValueError('Unsupported reference size')
    data = source.read_bytes()
    result = reference_step(data)
    Path('reference.stp').write_bytes(result)
    print(json.dumps({'source': hashlib.sha256(data).hexdigest(), 'step': hashlib.sha256(result).hexdigest()}))


def workbench_step_solid(checkout, write, *, axis=False):
    """Isolated bundled entry. Never load code or design records from the STEP folder."""
    _check_runtime(checkout, bundled=True)
    sys.path.insert(0, str(checkout))
    from independent_step_solid import geometry_result, refusal_reason
    data = Path('source.step').read_bytes()
    report = {'source': hashlib.sha256(data).hexdigest()}
    try:
        design = None
        if axis:
            design = json.loads(Path('axis.json').read_bytes())
            if check_profile(design, checkout, True) not in ('axis-profile', 'primitive-profile'):
                raise ValueError('Expected a replayable primitive profile')
        result, closed = geometry_result(data, write=write, axis_design=design)
    except ValueError as error:
        report['supported'] = False
        if not write:
            mismatch = axis and _refusal_code(error) == 'source-mismatch'
            report['reason'] = 'source-mismatch' if mismatch else refusal_reason(data)
    else:
        report['supported'] = True
        if closed:
            report['explicitSolid'] = True
            report['geometryRelease'] = closed['geometry_release']
        if write:
            Path('result.CATPart').write_bytes(result)
            report['output'] = hashlib.sha256(result).hexdigest()
    print(json.dumps(report))


def check_profile(design, checkout, bundled):
    from independent_design import compile_design
    import independent_extended
    if isinstance(design, dict) and isinstance(design.get('nodes'), list) and len(design['nodes']) > 2048:
        return 'history-limit'
    extended = independent_extended.layout(design)
    if checkout:
        _check_runtime(checkout, bundled=bundled)
        sys.path.insert(0, str(checkout))
    try:
        if extended:
            if not checkout:
                return 'unsupported-profile'
            independent_extended.check(extended, design)
            return 'supported'
        features, _ = compile_design(design)
        if checkout:
            from independent_writer import check_capacity
            check_capacity(features)
    except ValueError as error:
        if bundled:
            ops = {n.get('op') for n in design['nodes']}
            if ops & {'fillet', 'make_fillet_rsolid'}:
                return 'primitive-profile'
            if (ops & {'make_polyline_wire', 'polyline', 'make_wire_from_edges_rwire', 'circle_profile',
                       'make_circle_wire', 'make_circle_face', 'make_rectangle_wire', 'make_rectangle_face'}
                    and ops & {'make_extrude_rsolid', 'extrude'}):
                # A non-rectangular prism with holes may exceed the outline
                # writer. Require independent graph replay before offering it.
                return 'primitive-profile'
        primitive = bundled and any(n['op'] in ('cylinder', 'make_cylinder_rsolid', 'box', 'make_box_rsolid')
                                    for n in design['nodes'])
        if primitive and str(error) in {
            'Cylinders must be vertical after placement',
            'Expected an axis parallel to a world datum',
            'Expected a fixed rotation about Z or a principal-axis quarter turn',
        }:
            return 'axis-profile'
        code = _refusal_code(error)
        # Only feature layout and dictionary limits may be reconsidered.
        # The geometry worker still replays every operation against the STEP.
        if primitive and (code in ('upper-rectangular-pocket', 'coaxial-cuts', 'feature-limit', 'pad-limit',
                                  'pocket-spacing', 'pocket-depth')
                          or str(error) in {
                              'Rectangular layouts require stock starting at Z=0',
                              'Expected one rectangular tool',
                              'Expected one rectangular boss on the stock top',
                              'Unsupported cut following a boss',
                              'Expected a recess followed by one to six circle pockets',
                              'A stepped Hole requires distinct diameters and a deeper blind pilot',
                          }):
            return 'primitive-profile'
        return code
    return 'supported'


def _unique_changes(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('Duplicate parameter in --changes or --set')
    return result


def _settings(items):
    pairs = []
    for item in items:
        name, sep, value = item.rpartition('=')
        if not sep or not name:
            raise ValueError('Expected --set NAME=VALUE in declared units')
        pairs.append((name, json.loads(value)))
    return _unique_changes(pairs)


def _unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('Duplicate field in build manifest or design record')
    return result


_DESIGN_MAX = 64 * 1024 * 1024
# Keep the complete projection in sync with server/design-storage.ts.
_SUMMARY_KEYS = ('source_sha256', 'design_status', 'trim', 'engine', 'parameters',
                 'id', 'source', 'sourceHash', 'revision', 'createdAt', 'artifacts', 'executable',
                 'template', 'schema_version', 'notebook_sha256', 'geometry_kind', 'volume_mm3',
                 'parameter_overrides', 'saved_parameter_overrides', 'cells', 'timings')


def _publication_bytes(path, limit):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit
            or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError('Expected a bounded regular publication file without links')
    with path.open('rb') as stream:
        if not os.path.samestat(info, os.fstat(stream.fileno())):
            raise ValueError('Publication file changed during open')
        data = stream.read(info.st_size + 1)
        if len(data) != info.st_size:
            raise ValueError('Publication size changed during read')
        return data


def _invalid_number(value):
    raise ValueError(f'Invalid JSON number in design archive: {value}')


def _read_manifest(path):
    data = _publication_bytes(path, _DESIGN_MAX)
    index = json.loads(data.decode('utf-8'), object_pairs_hook=_unique_fields)
    if not isinstance(index, dict) or 'design_archive' not in index:
        return index
    descriptor = index.pop('design_archive')
    fields = {'version', 'encoding', 'sha256', 'bytes', 'stored_bytes'}
    if index.get('trim') and isinstance(descriptor, dict) and 'retained' in descriptor:
        fields.add('retained')
    if (len(data) > 2 * 1024 * 1024 or type(descriptor) is not dict
            or set(descriptor) != fields
            or type(descriptor['version']) is not int or descriptor['version'] != 1 or descriptor['encoding'] != 'gzip'
            or type(descriptor['bytes']) is not int or not 0 < descriptor['bytes'] <= _DESIGN_MAX
            or type(descriptor['stored_bytes']) is not int or not 0 < descriptor['stored_bytes'] <= _DESIGN_MAX + 65536
            or not isinstance(index.get('source_sha256'), str)):
        raise ValueError('Invalid design archive descriptor')
    stored = _publication_bytes(path.with_name('studio-design.json.gz'), descriptor['stored_bytes'])
    if len(stored) != descriptor['stored_bytes'] or hashlib.sha256(stored).hexdigest() != descriptor['sha256']:
        raise ValueError('Design archive size or digest mismatch')
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
    try:
        raw = decoder.decompress(stored, descriptor['bytes'] + 1)
    except zlib.error as error:
        raise ValueError('Invalid gzip design archive') from error
    if len(raw) != descriptor['bytes'] or not decoder.eof or decoder.unused_data or decoder.unconsumed_tail:
        raise ValueError('Expected exactly one complete design archive of the declared size')
    del stored
    record = json.loads(raw.decode('utf-8'), object_pairs_hook=_unique_fields, parse_constant=_invalid_number)
    if not isinstance(record, dict) or 'design_archive' in record:
        raise ValueError('Invalid archived manifest')
    summary = {key: record[key] for key in _SUMMARY_KEYS if key in record}
    # Python equality alone treats false and 0 as identical, including in nested overrides.
    if summary != index or json.dumps(summary, sort_keys=True, allow_nan=False) != json.dumps(index, sort_keys=True):
        raise ValueError('Design archive does not match its publication')
    if 'retained' in descriptor:
        retained = descriptor['retained']
        capture = record.get('design_capture')
        if capture is None:
            capture = {}
        if (not isinstance(capture, dict) or not isinstance(capture.get('parameters', []), list)
                or not isinstance(retained, list) or not all(isinstance(key, str) for key in retained)
                or sorted(retained) != sorted(key for key in capture if key != 'parameters' or capture[key])):
            raise ValueError('Retained fields do not match the archived design capture')
    return record


def _link_spline(data, design, points, weights, basis, *, prepared=None, surface_names=None, include_points=False):
    from independent_spline_design import plan
    from independent_spline_relations import attach
    parameters, bindings = prepared if prepared is not None else plan(design, points, weights, basis)
    return _attach_spline_links(data, parameters, bindings, attach, surface_names=surface_names, include_points=include_points)


def _parameter_names(parameters):
    # V5 localizes bare catalog labels such as LENGTH when it loads a file.
    # Namespace all user lengths so the same editable name survives a reopen.
    return {key: 'CS_' + key for key in parameters}


def _attach_spline_links(data, parameters, bindings, attach, **options):
    from copy import deepcopy
    names = _parameter_names(parameters)
    bindings = deepcopy(bindings)
    for binding in bindings.values():
        for term in binding.get('terms', [binding]):
            term['name'] = names[term['name']]
    linked, report = attach(data, {names[k]: v for k, v in parameters.items()}, bindings, **options)
    report['source_parameters'] = names
    return linked, report


def _single_spline_path(design):
    """After match_spline or checked_links proved one leaf and unary placements."""
    inputs = {node['id']: node['inputs'] for node in design['nodes']}
    path = [design['root']]
    while inputs[path[-1]]:
        child, = inputs[path[-1]]
        path.append(child)
    return path


def _spline_sources(design, prepared, *, many, legacy=False):
    """Name only checked occurrences, using their actual reference-pole equations."""
    from b33_datums import NAME_BYTES
    from b33_datums_design import visible
    from independent_sheet_part import _surface_names

    nodes = {node['id']: node for node in design['nodes']}
    if many:
        parameters, bindings, matches = prepared
    else:
        parameters, bindings = prepared
        matches = [dict(path=_single_spline_path(design), step_face=1)]
    native = _parameter_names(parameters)
    drivers = [set() for _ in matches]
    for key, binding in bindings.items():
        roots = drivers[key[0]-1 if many else 0]
        roots.update(native[t['name']] for t in binding.get('terms', [binding]))
    names, sources, taken = [], [], set()
    rows = zip(_surface_names(len(matches)), matches, drivers, strict=True)
    for sheet, (base, match, roots) in enumerate(rows, 1):
        path = match['path']
        labels = [nodes[key].get('label') for key in path]
        # The last branching operation owns the group. Keep occurrence-local
        # placements and the leaf, including separate uses of the same leaf.
        start = max((i+1 for i, key in enumerate(path) if len(nodes[key]['inputs']) > 1), default=0)
        title = ' / '.join(label for label in labels[start:] if label) or (path[-1] if legacy else 'Spline')
        ordered = sorted(roots)
        alias = f'{base} - {title}'
        if ordered:
            dimensions = f"[{', '.join(ordered)}]"
            alias += ' ' + dimensions
            # Reserve the seven-byte suffix visible() adds for unsafe labels.
            if len((alias + ' poles').encode('utf-8')) > NAME_BYTES - 7:
                alias = f'{base} - {dimensions} {title}'
        names.append(visible(alias, json.dumps(path), taken))
        sources.append(dict(sheet=sheet, source_path=path, source_labels=labels,
                            step_face=match['step_face'], reference_drivers=ordered))
    return names, sources


def _ordered_set(patches, prepared, design, revision):
    """Keep Surface.N and its reference net together across STEP face permutations."""
    parameters, bindings, matches = prepared
    order = {node['id']: i for i, node in enumerate(design['nodes'])}
    indices = sorted(range(len(matches)), key=lambda i: tuple(order[k] for k in matches[i]['path']))
    sheet = {i+1: pos for pos, i in enumerate(indices, 1)}
    links = {(sheet[s], u, v, axis): rule for (s, u, v, axis), rule in bindings.items()}
    if revision:
        # Only the original STEP is known. An older CATPart may have used other numbering.
        rows = revision['sheets']
        revision['sheets'] = [rows[i] for i in indices]
        for pos, row in enumerate(revision['sheets'], 1):
            row.update(sheet=pos, step_face=row['sheet'], previous_step_face=row.pop('previous_sheet'))
    ordered = [dict(matches[i], step_face=i+1) for i in indices]
    return [patches[i] for i in indices], (parameters, dict(sorted(links.items())), ordered)


def _static_spline_name(record):
    """Use explicit labels on the matched single face, without claiming any drivers."""
    from b33_datums_design import visible

    if record.get('engine') != 'cadflow' or record.get('design_status') != 'captured':
        return None
    design = record['design_record']
    path = _single_spline_path(design)
    nodes = {node['id']: node for node in design['nodes']}
    labels = []
    for key in path:
        node = nodes[key]
        # Studio supplies no verified heading override for a surface variable.
        if node['id_source'] == 'name' and key != f"name:{node['label']}:{node['op']}":
            labels.append(node['label'])
    if labels:
        return visible('Surface - ' + ' / '.join(labels), json.dumps(path), set())


def _spline_document(filename, record, geometry, prepared, many, skeleton, revision=None, *,
                     saved_names=None, include_points=False, static_name=None):
    """Use the same ordering, reference names and formulas for comparison and publication."""
    names = None
    if prepared is not None:
        design = record['design_record']
        if many:
            geometry, prepared = _ordered_set(geometry, prepared, design, revision)
        names, sources = _spline_sources(design, prepared, many=many)
        if saved_names is not None and saved_names != names:
            # Replay only a complete prior namespace, never individual aliases from the file.
            names, sources = _spline_sources(design, prepared, many=many, legacy=True)
            if saved_names != names:
                raise ValueError('Spline surface names differ from the publication')
    elif static_name:
        names = [static_name]
    if many:
        from independent_spline_stream import build_many
        data, info = build_many(filename, geometry, reference_skeleton=skeleton, surface_names=names)
        if prepared is not None:
            from independent_spline_relations import attach_many
            parameters, bindings, _ = prepared
            data, info['parameter_links'] = _attach_spline_links(data, parameters, bindings, attach_many, surface_names=names)
    else:
        from independent_spline_stream import build
        points, weights, basis = geometry
        data, info = build(filename, points, weights=weights, basis=basis, reference_skeleton=skeleton, surface_names=names)
        info.update(u_degree=basis['u_degree'] if basis else len(points)-1,
                    v_degree=basis['v_degree'] if basis else len(points[0])-1,
                    sheet_parametric=False, catia_verified=False)
        if prepared is not None:
            data, info['parameter_links'] = _link_spline(data, design, points, weights, basis, prepared=prepared,
                                                         surface_names=names, include_points=include_points)
        elif include_points:
            from independent_spline_relations import reference_inventory
            info['reference_points'] = reference_inventory(data)
            info['surfaces'] = [dict(source_path=_single_spline_path(record['design_record']))]
            info['reference_issue'] = 'unsupported'
    if prepared is not None:
        for entry, source in zip(info['surfaces'], sources, strict=True):
            entry.update(source)
    if revision:
        info['revision'] = revision
    return data, info


def _design_features(design, changes):
    """Compile a standalone v2 solid, without asserting agreement with a STEP publication."""
    if changes is None:
        from independent_design import compile_design
        features, provenance = compile_design(design)
        return features, provenance, None
    from independent_revision import revise_design
    _, features, provenance, details = revise_design(design, changes)
    details.update(mode='standalone-design', edit_source='named-values')
    return features, provenance, details


def _studio_headings(workbench, manifest, provenance):
    """Only Studio stages this sidecar in the private working directory of the checked build."""
    if not workbench or manifest.resolve() != Path.cwd() / 'manifest.json':
        return None
    path = manifest.with_name('headings.json')
    if not path.is_file():
        return None
    from independent_solid_edits import mark_headings
    ids = json.loads(path.read_text(encoding='utf-8'))
    mark_headings(provenance, ids)
    return ids


def _studio_reference_links(manifest, record, geometry, *, approved=None):
    """Plan only after checked_workbench_sheet verified the publication and full static net."""
    from independent_spline_revision import checked_links

    if manifest.resolve() != Path.cwd() / 'manifest.json':
        return None
    path = Path.cwd() / 'reference-inputs.json'
    if path.is_symlink():
        raise ValueError('Expected a local reference input list')
    try:
        names = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return None
    declared = {p['name'] for p in record['design_record']['parameters']}
    if (type(names) is not list or any(type(name) is not str or name not in declared for name in names)
            or len(set(names)) != len(names)):
        raise ValueError('Expected unique declared reference input names')
    if not names:
        return None
    if approved is not None:
        approved.update(names)
    try:
        parameters, bindings = checked_links(record, geometry)
    except ValueError:
        # Static correspondence was proved independently. Motion may still be indeterminate.
        return None
    # A length must drive every coordinate it affects. A withheld equation therefore
    # excludes its other inputs, including their connections through further equations.
    neighbors = {name: set() for name in parameters}
    for rule in bindings.values():
        if 'terms' in rule:
            first, *rest = rule['terms']
            for term in rest:
                neighbors[first['name']].add(term['name'])
                neighbors[term['name']].add(first['name'])
    unsafe = parameters.keys() - set(names)
    pending = list(unsafe)
    while pending:
        for name in neighbors[pending.pop()] - unsafe:
            unsafe.add(name)
            pending.append(name)
    safe = {name: value for name, value in parameters.items() if name not in unsafe}
    if not safe:
        return None
    return safe, {key: rule for key, rule in bindings.items()
                  if all(term['name'] in safe for term in rule.get('terms', [rule]))}


def _published_report(output, data, fields):
    from catre.mounting_io import publish
    from catre.spec_stream import BUILD
    # Input OCCT checks and file readback do not compare a reopened CATIA model.
    stages = dict(generated=True, opened=False, parameterUpdated=False, reopened=False, geometryCompared=False)
    release = fields.get('base_release', BUILD.decode('ascii'))
    fields.update(format_release=release.removeprefix('V5').split('SP')[0], catia_verified=False,
                  cross_version_verified=False, verification_stages=stages)
    if fields.get('sheet_kind') == 'experimental_spline':
        fields['live_geometry'] = False
        if fields['sheets'] > 3:
            fields['offline_only'] = True
        else:
            # No larger set has the historical CATIA round-trip evidence.
            fields['historical_evidence'] = dict(scope='offline-spline-samples', installation='B33',
                                                 version='V5-6R2023 SP4', referenceEditsDriveSurface=False)
    report = json.dumps(fields, allow_nan=False)
    publish(output, data)
    return report


def export(checkout, step, manifest, output=None, *, positioned_pockets=False, brep=False, reference_skeleton=False, link_parameters=False,
           changes=None, target_step=None, target_manifest=None, pocket_origin=None, analytic_sheet=False, spline_sheet=False,
           spline_set=False, regenerate_spline=False, edited_catpart=None, read_edits=False, solid_design=False,
           workbench=False, shape_kind=None, legacy_capture=False, bundled=False):
    checkout = checkout.resolve(strict=True)
    if shape_kind in ('surface', 'spline-set') and (not brep or solid_design or analytic_sheet or spline_sheet or spline_set
            or positioned_pockets or pocket_origin is not None or link_parameters or regenerate_spline or read_edits
            or any(x is not None for x in (changes, edited_catpart, target_step, target_manifest))):
        raise ValueError('--shape-kind surface requires OCCT and accepts only an optional --reference-skeleton')
    if solid_design and (step is not None or brep or analytic_sheet or spline_sheet or spline_set or regenerate_spline
                         or read_edits or edited_catpart is not None or target_step is not None or target_manifest is not None):
        raise ValueError('--solid-design accepts only a standalone v2 solid record, solid options and optional named changes')
    if read_edits:
        if (edited_catpart is None or not link_parameters or not brep or analytic_sheet or regenerate_spline
                or any(x is not None for x in (output, changes, target_step, target_manifest))):
            raise ValueError('--read-edits requires --edited-catpart, --link-parameters and OCCT, without an output, '
                             'target publication, named changes, analytic sheet or --regenerate-spline')
    elif output is None:
        raise ValueError('An output CATPart is required unless using --read-edits')
    elif output.resolve().is_relative_to(checkout):
        raise ValueError('Choose an output outside the read-only checkout')
    record = (json.loads(manifest.read_text(encoding='utf-8'), object_pairs_hook=_unique_fields)
              if solid_design else _read_manifest(manifest))
    spline = spline_sheet or spline_set
    solid_edit = edited_catpart is not None and not spline
    if solid_edit and not read_edits and (not link_parameters or not brep or analytic_sheet or regenerate_spline
                                          or changes is not None or target_step is None or target_manifest is None):
        raise ValueError('Solid --edited-catpart requires --link-parameters, --target-step, --target-manifest and OCCT '
                         'without analytic sheets, spline regeneration or named changes')
    regenerate = regenerate_spline or (spline and edited_catpart is not None)
    if regenerate:
        if not spline or not link_parameters or target_step is not None or target_manifest is not None:
            raise ValueError('Spline regeneration requires a linked spline export without a target publication')
        if (changes is None) == (edited_catpart is None):
            raise ValueError('Supply named changes or one edited CATPart for spline regeneration')
    revision_requested = not (regenerate or solid_design) and any(path is not None for path in (changes, target_step, target_manifest))
    revision_info = prepared = None
    if spline:
        mode = '--spline-set' if spline_set else '--spline-sheet'
        if (not brep or (spline_sheet and spline_set) or analytic_sheet or positioned_pockets or pocket_origin is not None
                or (link_parameters and not reference_skeleton) or (revision_requested and not link_parameters)):
            raise ValueError(f'{mode} requires OCCT and excludes other geometry modes and solid options. '
                             'Links need --reference-skeleton. Revisions also require --link-parameters.')
    if revision_requested and not solid_edit and (changes is None or not target_step or not target_manifest or not brep):
        raise ValueError('Revision requires --changes or --set, --target-step, --target-manifest and OCCT verification')
    if changes is not None and not isinstance(changes, dict):
        changes = json.loads(changes.read_text(encoding='utf-8'), object_pairs_hook=_unique_changes)
    if revision_requested:
        target = _read_manifest(target_manifest)
    sys.dont_write_bytecode = True
    if workbench and shape_kind is None and brep and not (solid_design or spline or analytic_sheet):
        import independent_extended
        extended = independent_extended.layout(record.get('design_record'))
        if extended:
            if (reference_skeleton or positioned_pockets or pocket_origin is not None
                    or revision_requested or edited_catpart is not None):
                raise ValueError('This layout supports only a new solid without a reference skeleton')
            _check_runtime(checkout, bundled=bundled)
            sys.path.insert(0, str(checkout))
            data, info = independent_extended.export(extended, record, step)
            return _published_report(output, data, info)
    if shape_kind == 'spline-set':
        from independent_sheet_source import checked_workbench_set
        geometry, paths = checked_workbench_set(record, step)
    elif shape_kind == 'surface':
        from independent_sheet_source import checked_workbench_sheet
        requested = workbench and reference_skeleton
        weight_uses = [] if requested else None
        patch, geometry = checked_workbench_sheet(record, step, weight_uses=weight_uses)
    elif spline:
        if spline_set:
            from independent_sheet_source import checked_spline_set as checked_geometry
        else:
            from independent_sheet_source import checked_spline as checked_geometry
        geometry = checked_geometry(record, step)
        if revision_requested:
            from independent_spline_revision import checked_revision, checked_set_revision
            revise = checked_set_revision if spline_set else checked_revision
            new_geometry = checked_geometry(target, target_step)
            revision_info, prepared = revise(record, target, changes, geometry, new_geometry)
            record, geometry = target, new_geometry
        elif link_parameters and (not regenerate or edited_catpart is not None):
            from independent_spline_revision import checked_links, checked_set_links
            prepare = checked_set_links if spline_set else checked_links
            prepared = prepare(record, geometry)
    elif analytic_sheet:
        if not brep or positioned_pockets or pocket_origin or link_parameters or changes or target_step or target_manifest:
            raise ValueError('Analytic sheets require OCCT and cannot apply solid edits or parameter links')
        from independent_sheet_source import checked_sheet
        patch, corners = checked_sheet(record, step)
    else:
        settings = dict(positioned_pockets=positioned_pockets, pocket_origin=pocket_origin,
                        reference_skeleton=reference_skeleton, link_parameters=link_parameters)
        if solid_design:
            features, provenance, revision_info = _design_features(record, changes)
            verification = dict(method='design-record-only', independent_rebuild_checked=False, source_guards_checked=False)
        else:
            from independent_model import checked_build
            features, provenance, verification = checked_build(record, step, brep=brep)
            heading_ids = _studio_headings(workbench, manifest, provenance) if provenance else None
            if revision_requested:
                new_features, new_provenance, new_verification = checked_build(target, target_step, brep=True)
    _check_runtime(checkout, bundled=workbench and bundled)
    sys.path.insert(0, str(checkout))
    links = None
    if edited_catpart is not None:
        edited = edited_catpart.read_bytes()
        if spline:
            from b33_datums_reader import read as read_datums
            from independent_spline_edits import checked_changes
            # The in-memory archive needs a name. It is not part of the link or geometry comparison.
            saved_names = [row['name'] for row in read_datums(edited).unsupported]
            original, baseline = _spline_document('baseline.CATPart', record, geometry, prepared, spline_set, True,
                                                  saved_names=saved_names)
            links = baseline['parameter_links']
            changes = checked_changes(original, edited, record['design_record'], links)
        else:
            from independent_relations import read
            from independent_solid_edits import checked_changes, replay_skeleton
            saved = read(edited)
            baseline_sources = provenance
            if reference_skeleton:
                from b33_datums_reader import read as read_datums
                baseline_sources = replay_skeleton(features, provenance, read_datums(edited).sets)
            original, baseline = _solid_document(features, baseline_sources, saved_graph=saved, **settings)
            links = baseline['parameter_links']
            changes = checked_changes(original, edited, record['design_record'], links, saved_graph=saved, heading_ids=heading_ids)
    if regenerate:
        from independent_spline_update import checked_set_update, checked_update
        update = checked_set_update if spline_set else checked_update
        revision_info, prepared, revised = update(record, changes, geometry)
        if spline_set:
            from independent_spline_seams import check_seams
            revision_info['shared_edges_checked'] = check_seams(record, step, geometry, revised)
        geometry = revised
        revision_info.update(edit_source='catia-reference-dimensions' if edited_catpart is not None else 'named-values',
                             independent_rebuild_checked=False, source_guards_checked=False, intersheet_intersections_checked=False)
    if read_edits:
        return json.dumps(changes, allow_nan=False)

    if shape_kind == 'spline-set':
        from independent_spline_stream import build_many
        data, info = build_many(output.name, geometry, reference_skeleton=reference_skeleton)
        for entry, path in zip(info['surfaces'], paths, strict=True):
            entry['source_path'] = path
        info.update(shape_kind='surface', source_sha256=record['source_sha256'], parameter_linkage='none',
                    input_verification=dict(method='occt', faces=len(paths), design_checked=True),
                    reference_skeleton=reference_skeleton, live_geometry=False, full_history_restored=False,
                    edit_scope='reference-poles-only' if reference_skeleton else 'geometry-only')
        return _published_report(output, data, info)
    if shape_kind == 'surface':
        surface_name = 'Surface'
        if patch:
            from independent_sheet_part import build, pole_net
            skeleton = pole_net(geometry, lines=False) if reference_skeleton else None
            data, info = build(output.name, skeleton, analytic=patch)
            info['analytic'] = patch
        else:
            approved = set()
            prepared = _studio_reference_links(manifest, record, geometry, approved=approved) if requested else None
            # Only checked_workbench_sheet matched this design to the full STEP face.
            static_name = None if reference_skeleton else _static_spline_name(record)
            data, info = _spline_document(output.name, record, geometry, prepared, False, reference_skeleton,
                                          include_points=requested, static_name=static_name)
            if weight_uses:
                observed = [use for use in weight_uses if use['name'] in approved]
                if observed:
                    info['reference_weight_uses'] = observed
            if prepared is not None:
                info['reference_links'] = info.pop('parameter_links')
                info['reference_points'] = info['reference_links'].pop('reference_points')
            if prepared is not None or static_name:
                surface_name = info['surfaces'][0]['name']
        scope = 'reference-corners-only' if patch else 'reference-poles-only'
        info.update(shape_kind='surface', source_sha256=record['source_sha256'], parameter_linkage='none',
                    input_verification=dict(method='occt', faces=1, design_checked='design_record' in record),
                    surface_name=surface_name, reference_skeleton=reference_skeleton, live_geometry=False,
                    edit_scope=scope if reference_skeleton else 'geometry-only', full_history_restored=False,
                    cross_version_verified=False)
        return _published_report(output, data, info)
    if spline:
        data, info = _spline_document(output.name, record, geometry, prepared, spline_set, reference_skeleton, revision_info)
        if regenerate:
            info.update(input_verification='occt-source-only', live_geometry=False, full_history_restored=False,
                        catia_verified=False, cross_version_verified=False)
        else:
            info.update(source_sha256=record['source_sha256'],
                        input_verification='occt-full-domain-spline-set' if spline_set else 'occt-single-face')
        info['parameter_linkage'] = 'reference-poles-only' if link_parameters else 'none'
        return _published_report(output, data, info)
    if analytic_sheet:
        from independent_sheet_part import build, pole_net
        skeleton = pole_net(corners, lines=False) if reference_skeleton else None
        data, info = build(output.name, skeleton, analytic=patch)
        info.update(source_sha256=record['source_sha256'], input_verification='occt-single-face',
                    analytic=patch, parameter_linkage='none')
        return _published_report(output, data, info)
    if revision_requested:
        from independent_revision import checked_revision
        if solid_edit:
            # Undo only mm round-trip noise before the strict record comparison.
            sources = {p['name']: p for p in record['design_record']['parameters']}
            for parameter in target.get('design_record', {}).get('parameters', ()):
                name = parameter['name']
                if name not in changes:
                    continue
                source = sources[name]
                scale = source.get('unit_scale', 1)
                if parameter.get('unit', 'mm') != source.get('unit', 'mm') or parameter.get('unit_scale', 1) != scale:
                    continue
                target_mm = parameter['value'] * scale
                if target_mm != links['parameters_mm'][name] and abs(changes[name] * scale - target_mm) <= 4 * math.ulp(target_mm):
                    changes[name] = parameter['value']
        revision_info = checked_revision(record.get('design_record'), target.get('design_record'), changes, link_report=links)
        revision_info.update(previous_sha256=record['source_sha256'], previous_verification=verification,
                             mode='recompiled-new-document', edit_source='catia-solid-dimensions' if solid_edit else 'named-values')
        if solid_edit:
            revision_info.update(original_catpart_source='regenerated', edit_scope='named-dimensions-only',
                                 unrelated_manual_edits_preserved=False,
                                 edited_catpart_sha256=hashlib.sha256(edited).hexdigest())
        record, features, provenance, verification = target, new_features, new_provenance, new_verification
    data, info = _solid_document(features, provenance, allow_independent=workbench,
                                 legacy_capture=workbench and legacy_capture, **settings)
    if workbench:
        # Studio already holds the verified source graph. Returning its expanded
        # provenance a second time can overflow the pipe even for a small solid.
        # The writer's actual feature map, links and verification stay in the report.
        info.pop('design_provenance', None)
    if revision_info:
        info['revision'] = revision_info
    if not solid_design:
        info['source_sha256'] = record['source_sha256']
    info['input_verification'] = verification
    return _published_report(output, data, info)


def _history_features(spec, chain, edits, graph, links=None):
    """Join native dimensions to occurrences by serial, never by label or tool order."""
    from b33_datums import need

    rows, owners = [], {}
    for index, (step, edit) in enumerate(zip(chain, edits, strict=True)):
        need(edit['index'] == index and step.kind in ('Pad', 'Hole', 'Pocket'), 'Unexpected solid occurrence')
        name = spec.alias(spec.target(step.operation))
        row = dict(step=index + 1, kind=step.kind.lower(), sourceId=edit['operation_id'],
                   placements=list(reversed(edit['transform_ids'])), treeName=name, label=name, driverInputs=[])
        if edit['source_id'] != edit['operation_id']:
            row['primitiveId'] = edit['source_id']
        if edit['group_ids']:
            row['groupIds'] = edit['group_ids']
        if 'profile_source_ids' in edit:
            # The sketch inputs are folded into this occurrence. Its solid
            # placements and formula owners remain on the consuming operation.
            row['profileSources'] = [dict(sourceIds=edit['profile_source_ids'], placements=[])]
        if step.sketch is not None and (sketch_name := spec.alias(spec.target(step.sketch))):
            row['sketchName'] = sketch_name
        for serial in (step.operation, step.sketch):
            if serial is not None:
                need(serial not in owners, 'Ambiguous solid dimension owner')
                owners[serial] = index
        rows.append(row)

    if links is None:
        need(not graph['parameters'] and not graph['formulas'], 'Unexpected drivers in fixed history')
        return rows

    aliases, roots = links['source_parameters'], graph['parameters']
    need(aliases.keys() == links['parameters_mm'].keys() and len(aliases) == len(roots)
         and set(aliases.values()) == roots.keys(), 'Incomplete solid parameter aliases')
    formulas = graph['formulas']
    bindings = links['bindings']
    need(len(bindings) == len(formulas) and {b['target'] for b in bindings} == formulas.keys(),
         'Incomplete solid formula bindings')
    used = set()
    for binding in bindings:
        target = binding['target']
        formula, dimension = formulas[target], graph['lengths'][target]
        names = [term['name'] for term in binding.get('terms', [binding])]
        need(formula['serial'] == binding['relation'] and all(n in aliases for n in names)
             and formula['inputs'] == [roots[aliases[n]] for n in names], 'Solid formula source mismatch')
        datum = dimension['owner_kind'] in ('GSMPointCoord', 'GSMPlaneOffset')
        need(datum == binding['datum'], 'Solid datum binding mismatch')
        if datum:
            # Reference skeleton coordinates and planes do not drive the solid occurrence.
            continue
        index = owners.get(dimension['feature'])
        need(index is not None and index == binding['feature_index'], 'Solid formula occurrence mismatch')
        step = chain[index]
        kind, role = dimension['owner_kind'], dimension.get('role')
        evidence = dict(formula=formula['name'])
        if dimension['feature'] == step.sketch:
            if kind == 'ConstraintDYS' and role in ('Length', 'Radius', 'Offset'):
                # Length alone does not identify the constrained span or axis.
                evidence['target'] = dict(owner='sketch', dimension='constraint' if role == 'Length' else role.lower())
        elif step.kind == 'Hole':
            if (kind, role) in (('Hole', 'Diameter'), ('HoleLimit', 'Depth')):
                evidence['target'] = dict(owner='operation', dimension=role.lower())
        elif kind == 'Limit' and role in ('Length', 'Depth'):
            # A pad or pocket limit can combine start and height in one formula.
            limit = {'StartLimit': 'start-limit', 'EndLimit': 'end-limit'}.get(dimension.get('limit'))
            if limit:
                evidence['target'] = dict(owner='operation', dimension=limit)
        rows[index]['driverInputs'].extend(dict(name=n, **evidence) for n in names)
        used.update(names)
    need(used == aliases.keys(), 'Missing solid driver for source parameter')
    return rows


def _fixed_history(data, features, edits):
    """Only report an intact one-to-one history. Never rename an unlinked part."""
    from catre.lineage import confirmed
    import b33_datums_reader as reader
    from independent_relations import read

    # Optional readback must not narrow the existing geometry-only export scope.
    try:
        streams = reader.streams(data)
        chain = confirmed(streams['spec'], streams['history'])
        if len(chain) != len(features) or any(step.kind != feature.kind and
                (step.kind, feature.kind) != ('Hole', 'Pocket') for step, feature in zip(chain, features)):
            return None
        rows = _history_features(reader.Features(streams['spec']), chain, edits, read(data))
    except ValueError:
        return None
    if rows and all(row['treeName'].strip() for row in rows):
        return rows


def _name_solid(data, features, provenance, links, saved_roots, saved_graph=None, *, history=False):
    """Label existing records only. Never infer a driver from a displayed name."""
    from catre.check_document import read_regions
    from catre.lineage import confirmed
    import b33_datums_part as part
    import b33_datums_reader as reader
    from b33_datums import need, u32
    from b33_datums_design import visible
    from independent_relations import read
    from independent_solid_edits import naming_modes, solid_names

    previous = links['source_parameters']
    if saved_roots is not None and saved_roots == set(previous.values()):
        return data
    streams = reader.streams(data)
    chain = confirmed(streams['spec'], streams['history'])
    graph = read(data)
    source = reader.Features(streams['spec'])
    # A Hole positioning sketch can have no MMAlias field. Leave its record
    # intact. A present field still goes through the exact replacement checks.
    unnamed = {step.sketch for step in chain if step.kind == 'Hole' and step.sketch is not None
               and 'MMAlias' not in source.fields(source.target(step.sketch))}
    # Replay one complete naming generation. Equal root sets alone cannot identify
    # the owning sources or distinguish a renamed cut with no driver of its own.
    selected = None
    for mode in naming_modes(provenance):
        labels, aliases = solid_names(features, provenance, links, **mode)
        if saved_roots is not None and saved_roots != set(aliases.values()):
            continue
        display = {}
        taken = {s.casefold() for s in [*labels, *aliases.values()]}
        for step, label in zip(chain, labels, strict=True):
            display[step.operation] = label
            if step.sketch is not None and step.sketch not in unnamed:
                display[step.sketch] = visible(label + ' profile', step.sketch, taken)
        names = {graph['parameters'][previous[k]]: v for k, v in aliases.items()}
        if saved_graph is not None:
            if any(saved_graph['parameters'][name] != serial for serial, name in names.items()):
                continue
            if any(row['feature'] in display and row['label'] != display[row['feature']]
                   for row in saved_graph['lengths'].values()):
                continue
        for use in links['bindings']:
            label = labels[use['feature_index']]
            target = 'reference' if use['datum'] else ' + '.join(use['fields'])
            names[use['relation']] = visible(f'{label} - {target} formula', use['relation'], taken)
        if saved_graph is not None and any(names.get(row['serial']) != row['name'] for row in saved_graph['formulas'].values()):
            continue
        need(selected is None or selected[0] == aliases, 'Ambiguous solid parameter assignments')
        selected = selected or (aliases, display, names)
        if saved_roots is None:
            break
    need(selected is not None, 'Solid parameter names differ from the publication or its complete naming version cannot be recovered')
    aliases, display, names = selected
    spec, *_ = part.lift(streams['spec'], streams['product'])
    for serial, label in display.items():
        row = source.target(serial)
        # Solid and sketch display names are MMAlias fields, distinct from their catalog roles.
        lead, head, values, end = part.split_object(row.raw[0])
        prefix = spec.ref('MMAlias') + bytes.fromhex('d4c9e8c01237')
        old = prefix + spec.ref(source.alias(row))
        values = part.replace_once(values, old + b'\xfe', prefix + spec.ref(label) + b'\xfe', row.kind)
        spec.objects[serial-1] = part.join_object(lead, head, values, end)

    for serial, name in names.items():
        row = source.target(serial)
        lead, head, values, end = part.split_object(row.raw[0])
        prefix = head[:2] + spec.ref(row.kind)
        old = prefix + spec.ref(row.role)
        need(head.startswith(old + b'\xea' + u32(serial)), 'Unexpected parameter or relation header')
        spec.objects[serial-1] = part.join_object(lead, prefix + spec.ref(name) + head[len(old):], values, end)

    index = part.locate(read_regions(data), streams)
    output = part.rebuild(data, {index['spec']: spec.dump()})
    written = reader.read(output).spec
    need(all(written.alias(written.target(n)) == name for n, name in display.items()), 'Lost solid display label')
    graph['parameters'] = {aliases[k]: graph['parameters'][v] for k, v in previous.items()}
    for length in graph['lengths'].values():
        if length['feature'] in display:
            length['label'] = display[length['feature']]
    for name, serial in graph['parameters'].items():
        graph['lengths'][serial]['role'] = name
    for formula in graph['formulas'].values():
        formula['name'] = names[formula['serial']]
    checked = read(output)
    need(checked == graph, 'Solid naming changed dimensions or formulas')
    links['source_parameters'] = aliases
    if history:
        links['history_features'] = _history_features(written, chain, provenance['features'], checked, links)
    return output


def _solid_document(features, provenance, *, positioned_pockets, pocket_origin, reference_skeleton, link_parameters,
                    allow_independent=False, saved_roots=None, saved_graph=None, legacy_capture=False):
    """Use the same solid layout and native links for edit recovery and publication."""
    from independent_writer import generate
    if saved_graph is not None:
        saved_roots = saved_graph['parameters'].keys()

    data, info = generate(features, positioned_pockets=positioned_pockets, pocket_origin=pocket_origin,
                          provenance=provenance if link_parameters else None, thumbnail=True)
    info['parameter_linkage'] = 'none'
    if reference_skeleton:
        if not provenance:
            raise ValueError('Reference skeleton requires a matching v2 design record')
        from b33_datums_design import skeleton
        from b33_datums_part import attach
        data, references = attach(data, skeleton(features, provenance))
        info.update(references)
    if link_parameters:
        if not provenance:
            raise ValueError('Parameter linking requires a matching v2 design record')
        from independent_relations_writer import attach_design

        def root_names(parameters):
            # Replay only complete legacy namespaces, never per-root guesses.
            if saved_roots == parameters.keys():
                return {name: name for name in parameters}
            prefixed = _parameter_names(parameters)
            if saved_roots == set(prefixed.values()):
                return prefixed
            # Preserve existing prefixes unless doing so merges distinct roots.
            aliases = {k: k if k.startswith('CS_') else v for k, v in prefixed.items()}
            if len({v.casefold() for v in aliases.values()}) != len(parameters):
                return prefixed
            return aliases

        if legacy_capture:
            # Keep the verified history, but exclude obsolete roots from the relation plan.
            provenance = dict(provenance, bindings_partial=True,
                              untraced_parameters=[p['name'] for p in provenance['parameters']])
        data, links = attach_design(data, features, provenance,
                                    parameter_names=root_names if allow_independent or saved_roots is not None else None)
        if legacy_capture:
            for name in links['unavailable']:
                links['unavailable'][name] = 'obsolete or invalid design capture; regenerate the model to restore automatic links'
        if 'source_parameters' in links:
            data = _name_solid(data, features, provenance, links, saved_roots, saved_graph,
                               history=allow_independent and saved_roots is None and not legacy_capture
                               and links['native_constraints'])
        # attach_design returns the unchanged document only when no driver is proven.
        # Layout and geometry failures must still propagate, including in Studio.
        if not links['native_constraints'] and not allow_independent:
            raise ValueError(f"No complete driver could be linked: {links['unavailable']}")
        info.update(parameter_links=links, parameter_linkage=links['linkage'])
        provenance = dict(provenance, native_constraints=links['native_constraints'])
    if (allow_independent and saved_roots is None and provenance and provenance['kind'] == 'design_edits'
            and not provenance['native_constraints']):
        history = _fixed_history(data, features, provenance['features'])
        if history:
            info['history_features'] = history
    info['design_provenance'] = provenance
    return data, info


def main(*, workbench=False, bundled=False):
    parser = argparse.ArgumentParser(description=__doc__)
    if workbench:
        parser.add_argument('--legacy-capture', action='store_true')
    parser.add_argument('--catre', type=Path, required=True, help='Trusted isolated source checkout')
    parser.add_argument('--shape-kind', choices=['surface', 'spline-set'] if workbench else ['surface'],
                        help='Static sheet or a workbench set of independent full-domain splines.')
    parser.add_argument('--analytic-sheet', action='store_true',
                        help='Static planar or cylindrical rectangular face only. Optional corner points are independent.')
    parser.add_argument('--spline-sheet', action='store_true',
                        help='Lab only. Export one full-domain clamped spline face (one or more spans) as static geometry. Requires OCCT.')
    parser.add_argument('--spline-set', action='store_true',
                        help='Lab only. Export two or more full-domain spline faces as independent explicit sheets in one CATPart. '
                             'Each sheet keeps its boundary geometry without shared topology, sewing or solids. Requires OCCT.')
    inputs = parser.add_mutually_exclusive_group()
    inputs.add_argument('--solid-design', action='store_true',
                        help='Use DESIGN.v2.json OUTPUT.CATPart without a STEP or manifest. Accepts --set or --changes. '
                             'No independent geometry comparison or project code execution.')
    inputs.add_argument('--analytic-only', action='store_true',
                        help='Lab only. Use limited analytic checks in an environment without OCCT.')
    parser.add_argument('--positioned-pockets', action='store_true',
                        help='Require radius and XY constraints on each circular cut of a plain block')
    parser.add_argument('--pocket-origin', type=float, nargs=2, metavar=('X','Y'),
                        help='Fixed XY sketch origin in world mm for circular pockets and their circular stock. Reuse on revisions.')
    edits = parser.add_mutually_exclusive_group()
    edits.add_argument('--changes', type=Path, help='JSON mapping parameter names to new values in their declared units')
    edits.add_argument('--set', action='append', metavar='NAME=VALUE',
                       help='Repeat for each changed length in declared units. Spline revisions regenerate a new static sheet and linked reference net.')
    edits.add_argument('--edited-catpart', type=Path,
                       help='Read named dimensions using --link-parameters and the original export settings. Solid generation '
                            'requires --target-step and --target-manifest. Linked splines use reference lengths without a target. '
                            'Unrelated manual edits are not carried forward.')
    parser.add_argument('--read-edits', action='store_true',
                        help='Check --edited-catpart against the original publication and print JSON for --changes in declared '
                             'units. Requires OCCT and --link-parameters. Omit output, target files and --regenerate-spline.')
    parser.add_argument('--regenerate-spline', action='store_true',
                        help='Use checked affine links and named edits without a target STEP. Creates new explicit geometry, not live surfaces.')
    parser.add_argument('--target-step', type=Path, help='Independent CADFlow rebuild after the requested changes')
    parser.add_argument('--target-manifest', type=Path, help='Published manifest of the independent rebuild')
    parser.add_argument('--reference-skeleton', action='store_true',
                        help='Lab only. On splines, editable poles drive grid lines only, never the sheet. '
                             '--spline-set keeps all poles and reports lines below datum resolution as skipped_reference_lines.')
    parser.add_argument('--link-parameters', action='store_true',
                        help='Lab only. Link proven lengths to native dimensions. Spline links require --reference-skeleton '
                             'and drive only the reference net. See surfaces for embedded names and CADFlow paths.')
    parser.add_argument('source', type=Path, help='Published STEP, or standalone v2 JSON with --solid-design')
    parser.add_argument('manifest_or_output', type=Path, help='Build manifest, or new CATPart with --solid-design')
    parser.add_argument('output', type=Path, nargs='?', help='New CATPart for STEP generation. Omit with --solid-design or --read-edits.')
    args = parser.parse_args()
    if args.solid_design:
        if args.output is not None:
            parser.error('--solid-design expects DESIGN.v2.json OUTPUT.CATPart')
        step, manifest, output = None, args.source, args.manifest_or_output
    else:
        step, manifest, output = args.source, args.manifest_or_output, args.output
    try:
        print(export(args.catre, step, manifest, output, workbench=workbench, shape_kind=args.shape_kind,
                     legacy_capture=workbench and args.legacy_capture, bundled=bundled,
                     positioned_pockets=args.positioned_pockets, solid_design=args.solid_design,
                     brep=not (args.analytic_only or args.solid_design), analytic_sheet=args.analytic_sheet,
                     spline_sheet=args.spline_sheet, spline_set=args.spline_set,
                     reference_skeleton=args.reference_skeleton, changes=_settings(args.set) if args.set else args.changes,
                     regenerate_spline=args.regenerate_spline, edited_catpart=args.edited_catpart, read_edits=args.read_edits,
                     target_step=args.target_step, target_manifest=args.target_manifest, link_parameters=args.link_parameters,
                     pocket_origin=tuple(args.pocket_origin) if args.pocket_origin is not None else None))
    except ModuleNotFoundError as exc:
        if workbench:
            parser.error('CATPart export refused: runtime')
        parser.error(f'CATPart export refused: runtime module unavailable: {exc.name}')
    except (ValueError, OSError, subprocess.CalledProcessError) as exc:
        if workbench:
            if (not isinstance(exc, ValueError) or str(exc).startswith(
                    ('Invalid bundled CATPart runtime', 'Expected isolated catre checkout at '))):
                parser.error('CATPart export refused: runtime')
            code = _refusal_code(exc, 'writer-refused')
            parser.error(f'CATPart export refused: {code}')
        parser.error(f'CATPart export refused: {exc}')


if __name__ == '__main__':
    main()
