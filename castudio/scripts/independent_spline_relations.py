"""Lab-only length equations for fresh spline reference nets. The sheets stay explicit."""
import struct

from b33_datums import need
import b33_datums_reader as reader
from independent_relations import _read
from independent_relations_writer import _attach
from independent_sheet_part import inspect_sheet, inspect_sheets
from independent_spline_stream import _check_many, _reference_nets, _spline


def _poles(doc):
    """Read the two clamped bases and Cartesian poles of the compact spline carrier."""
    ids = inspect_sheet(doc)
    need(ids['kind'] == 'spline' and doc.geometry.modern and not doc.hidden and not doc.history.last,
         'expected a visible compact spline sheet without a solid')
    return _patch(doc.geometry.get(ids['carrier'], 0x34).data)[0]


def _patch(data):
    """Decode the compact generator's clamped axes, Cartesian poles and optional weights."""
    return _patch_and_tail(data)[0]


def _patch_and_tail(data):
    """Return the decoded patch and the remaining domain and flags verbatim."""
    at, counts, basis = 0, [], {}
    for axis in ('u', 'v'):
        degree, at = reader.Geometry.scalar(data, at)
        count, at = reader.Geometry.scalar(data, at)
        need(1 <= degree <= 25 and 2 <= count <= 100, f'invalid {axis} spline basis')
        flag = data[at]
        knots = struct.unpack_from(f'<{count}d', data, at+1)
        at += 1 + 8*count
        if flag == 12:
            need(count == 2 or degree == 3, f'unsupported implicit {axis} multiplicities')
            mults = [degree+1] + [1]*(count-2) + [degree+1]
        else:
            need(flag == 4, f'unknown {axis} knot encoding')
            mults = []
            for _ in range(count):
                mult, at = reader.Geometry.scalar(data, at)
                mults.append(mult)
            need(mults[0] == mults[-1] == degree+1 and all(1 <= m <= degree for m in mults[1:-1]),
                 f'invalid {axis} multiplicities')
        counts.append(sum(mults)-degree-1)
        basis[axis+'_degree'], basis[axis+'_knots'], basis[axis+'_mults'] = degree, knots, mults
    nu, nv = counts
    rational, at = reader.Geometry.scalar(data, at)
    need(rational in (0, 1) and nu*nv <= 100, 'unsupported spline control net')
    points = [[struct.unpack_from('<3d', data, at+24*(i*nv+j)) for j in range(nv)] for i in range(nu)]
    at += 24*nu*nv
    weights = None
    if rational:
        weights = []
        for _ in range(nu):
            omitted = data[at]
            at += 1
            if omitted:
                need(omitted == 1 and nv >= 2 and data[at:at+2] == b'\x01\x00', 'unsupported weight omission')
                at += 2
            row = struct.unpack_from(f'<{nv-omitted}d', data, at)
            at += 8*len(row)
            need(not omitted or all(w == row[0] for w in row), 'ambiguous weight omission')
            weights.append((row[0], *row) if omitted else row)
    return (points, weights, basis), data[at:]


def _many_nets(data, surface_names):
    # build_many emits one carrier per sheet in patch order. Verify the actual
    # Sheet roster and history against that order, even for coincident patches.
    geometry = reader.Geometry(reader.streams(data)['geometry'])
    carriers = [r for r in geometry.records.values() if r.kind == 0x34]
    need(geometry.modern and len(carriers) >= 2, 'expected multiple compact spline sheets')
    patches = [_patch(r.data) for r in carriers]
    skeleton, details = _reference_nets(patches, surface_names=surface_names)
    doc, sheets = _check_many(data, [_spline(*patch) for patch in patches], skeleton, surface_names=surface_names)
    need([s['carrier'] for s in sheets] == [r.tag for r in carriers], 'unexpected sheet carrier order')
    groups = {group['name']: group['items'] for group in doc.sets}
    nets = [(groups[info['reference_sets'][0]], len(points[0]))
            for (points, _, _), info in zip(patches, details, strict=True)]
    return doc, nets


def _single_net(data, surface_names):
    doc = reader.read(data)
    points = _poles(doc)
    need(doc.sets[-1:] == [dict(name='Sheet', items=[])] and not doc.driven, 'expected a fresh sheet')
    inspect_sheets(doc, surface_names=surface_names)
    skeleton, _ = _reference_nets([(points, None, None)], surface_names=surface_names)
    reader.compare(doc.sets[:-1], skeleton['sets'])
    return doc, [(doc.sets[0]['items'], len(points[0]))]


def _point_names(nets):
    (items, nv), = nets
    return [[point['name'] for point in items[start:start+nv]] for start in range(0, len(items), nv)]


def reference_inventory(data):
    """Read the finished static carrier's datum aliases in carrier UV order."""
    doc, nets = _single_net(data, None)
    graph = _read(doc.spec)
    need(not graph['parameters'] and not graph['formulas'], 'expected an unlinked reference net')
    _targets(doc, graph, nets)
    return _point_names(nets)


def _targets(doc, graph, nets):
    # The checked set roster follows carrier order. Resolve the definition and
    # its three existing LENGTH links even when several coordinates are equal.
    targets = {}
    for sheet, (items, nv) in enumerate(nets, 1):
        for index, point in enumerate(items):
            u, v = divmod(index, nv)
            feature = doc.spec.target(int(point['id']))
            owner = doc.spec.target(doc.spec.links(feature)['TypeObject'])
            for axis, (serial, _) in zip('XYZ', doc.spec.links(owner)['Values'], strict=True):
                dimension = graph['lengths'][serial]
                need(dimension['feature'] == feature.serial and dimension['role'] == axis,
                     f'{serial}: wrong pole coordinate owner or axis')
                key = (u+1, v+1, axis) if len(nets) == 1 else (sheet, u+1, v+1, axis)
                targets[key] = serial
    need(len(targets) == len(graph['lengths']) and set(targets.values()) == graph['lengths'].keys(),
         'unexpected or shared dimensions in the pole nets')
    return targets


def attach(data, parameters_mm, bindings, *, surface_names=None, include_points=False):
    """Return (CATPart bytes, report) for one-based (u, v, 'X'|'Y'|'Z') bindings.

    Pass the bytes from independent_spline_stream.build with reference_skeleton=True.
    Values use independent_relations_writer.attach's single or multi-input equations
    in world millimetres. Invalid targets, stale values and broken links raise
    ValueError. No file is written and no native update is performed.
    """
    return _link(data, parameters_mm, bindings, many=False, surface_names=surface_names, include_points=include_points)


def attach_many(data, values_mm, bindings, *, surface_names=None):
    """Bind one part-wide parameter set to independent build_many reference nets.

    Keys are one-based (sheet, u, v, axis) in the original patch order. Equations
    use the same world-mm format as attach. Only the datum coordinates are driven.
    Return (bytes, report) with a sheet index on each binding, or raise ValueError.
    """
    return _link(data, values_mm, bindings, many=True, surface_names=surface_names)


def _link(data, parameters_mm, bindings, *, many, surface_names, include_points=False):
    need(type(bindings) is dict and bindings, 'expected nonempty pole bindings')
    try:
        if many:
            doc, nets = _many_nets(data, surface_names)
        else:
            doc, nets = _single_net(data, surface_names)
        graph = _read(doc.spec)
        targets = _targets(doc, graph, nets)
        for key in bindings:
            need(type(key) is tuple and len(key) == (4 if many else 3)
                 and all(type(i) is int for i in key[:-1]) and type(key[-1]) is str and key in targets,
                 f'unknown pole coordinate {key!r}')
        by_serial = {targets[key]: binding for key, binding in bindings.items()}
        output, decoded = _attach(data, parameters_mm, by_serial, graph, sheet=doc)
    except (KeyError, IndexError, struct.error, OverflowError) as exc:
        raise ValueError('damaged or unsupported spline relation data') from exc

    records = []
    for key, binding in bindings.items():
        u, v, axis = key[-3:]
        target = targets[key]
        record = dict(binding, u=u, v=v, axis=axis, target=target, relation=decoded['formulas'][target]['serial'])
        if many:
            record['sheet'] = key[0]
        records.append(record)
    report = dict(parameters_mm=parameters_mm, bindings=records, formula_count=len(records),
                  combined_formula_count=sum('terms' in b for b in records),
                  native_constraints=True, stored_values_verified=True, catia_verified=False,
                  sheet_parametric=False, sheet_follows_datums=False)
    if include_points:
        # _attach rereads the finished part and requires identical sets, including
        # aliases and order. Use the same roster and V stride as _targets.
        report['reference_points'] = _point_names(nets)
    return output, report
