"""Recover named length edits for a separate, checked CADFlow spline rebuild."""
from collections import Counter
from fractions import Fraction
import math
import struct

import b33_datums_reader as reader
from independent_design import _number, _require, _unit_scale
from independent_relations import read, verify_edit


def _support(payload):
    from independent_spline_relations import _patch_and_tail

    (points, weights, basis), tail = _patch_and_tail(payload)
    if weights is not None:
        _require(all(math.isfinite(w) and w > 0 for row in weights for w in row), 'Invalid spline weights')
        # Only one common factor cancels in the rational surface. Compare
        # exact ratios of the stored doubles, including across row boundaries.
        pivot = Fraction(weights[0][0])
        weights = [[Fraction(w) / pivot for w in row] for row in weights]
        if all(w == 1 for row in weights for w in row):
            weights = None
    return points, weights, basis, tail


def _sheet_structure(doc):
    from b33_datums import BODY

    rows = doc.spec.rows
    bodies = [row for row in rows.values() if row.kind == 'HybridBody']
    _require(len(bodies) == 1 and not bodies[0].links and 'ResultOUT' not in doc.spec.fields(bodies[0]),
             'Expected one empty main body without added features')
    history = doc.history
    features = {r.serial for r in rows.values() if r.kind in ('GSMPlane', 'GSMPoint', 'GSMLine', 'GSMBiDim')}
    _require(len(history.steps) == len(features) and history.by_feature.keys() == features,
             'Unexpected feature history in reference document')
    geometry = {tag for tag, record in doc.geometry.records.items() if record.kind == BODY}
    _require(len(geometry) == len(features) and geometry == {s.body for s in history.steps.values()},
             'Unexpected geometry body in reference document')
    return Counter(r.kind for r in rows.values())


def _carriers(data):
    from independent_sheet_part import inspect_sheets
    from independent_spline_stream import _check_patch

    doc = reader.read(data)
    structure = _sheet_structure(doc)
    sheets = inspect_sheets(doc, saved=True)
    _require(not doc.history.last and [s['object'] for s in sheets] == [r['object'] for r in doc.unsupported],
             'Expected only independent reference sheets and their datum nets')
    _require(len({s['carrier'] for s in sheets}) == len(sheets), 'Shared spline support')
    supports = []
    for sheet in sheets:
        data = doc.geometry.get(sheet['carrier'], 0x34).data
        support = _support(data)
        spans = tuple(support[2][axis+'_knots'][-1] for axis in 'uv')
        box = struct.pack('<6f', *doc.geometry.body(sheet['body'])[1])
        _check_patch(doc.geometry, sheet, 0x34, data, box, spans)
        supports.append(support)
    return structure, supports


def checked_changes(original, edited, design, parameter_links):
    """Return changed source values in declared units, or raise ValueError.

    Supply CATPart bytes regenerated from the checked publication, the saved
    CATPart bytes, the original design_record and the regenerated parameter_links.
    Only the latter's reference lengths are candidates for a new publication.
    Matching references and static spline supports cannot establish file origin
    or validate arbitrary CATIA features, trims or other edits.
    """
    before, after = read(original), read(edited)
    names = parameter_links['source_parameters']
    parameters = {p['name']: p for p in design['parameters']}
    _require(names and names.keys() <= parameters.keys() and all(alias == 'CS_' + k for k, alias in names.items())
             and set(names.values()) == before['parameters'].keys() == after['parameters'].keys(),
             'Spline parameter names differ from the publication')
    _require({b['target'] for b in parameter_links['bindings']} == before['formulas'].keys(),
             'Spline formula targets differ from the publication')
    changes, edits_mm = {}, {}
    for name, alias in names.items():
        source = parameters[name]
        scale = _unit_scale(source)
        old = before['lengths'][before['parameters'][alias]]['value_mm']
        new = after['lengths'][after['parameters'][alias]]['value_mm']
        _require(old == source['value'] * scale == parameter_links['parameters_mm'][alias],
                 f'Stale original spline length: {name}')
        if new != old:
            changes[name] = _number(new / scale)
            _require(changes[name] != source['value'], f'Unresolvable length edit: {name}')
            edits_mm[alias] = new
    _require(changes, 'No changed spline parameters')
    try:
        moved = verify_edit(original, edited, edits_mm)
        inputs = {before['parameters'][alias] for alias in edits_mm}
        _require(any(inputs.intersection(before['formulas'][i]['inputs']) for i in moved),
                 'Edited lengths did not move a driven pole')
        _require(_carriers(original) == _carriers(edited), 'Explicit spline supports differ from the publication')
    except (KeyError, IndexError, struct.error, OverflowError) as exc:
        raise ValueError('Damaged or unsupported spline references') from exc
    return changes
