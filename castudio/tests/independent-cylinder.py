"""Exercise placed circular Pads with CATRE_CHECKOUT pointing to an isolated checkout.

--fixtures NEW_DIRECTORY writes one original per design, each with independent edit targets.
--cadflow also rebuilds the STEP inputs and edited references using CadFlow and checks
the inputs with OCCT. Neither mode starts CATIA.
"""
import argparse
from dataclasses import replace
import hashlib
import json
import math
import os
from pathlib import Path
from struct import pack
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).resolve().parents[1] / 'scripts'), os.environ['CATRE_CHECKOUT']]
from test_independent_design import node, record
import b33_datums_reader as reader
from b33_datums_design import skeleton
from b33_datums_part import attach, rebuild
from catre import curved_display, display, display_mesh
from catre.check_document import read_regions
from catre.construct import Block
from independent_design import compile_design
from independent_model import Feature, checked_build, resolve
import independent_placement
from independent_pockets import CircularCut, _verify_constructed
from independent_preview import attach as preview
from independent_relations import read
from independent_relations_writer import attach_design
from independent_revision import checked_revision
from independent_writer import generate


def design(values, graph):
    x, y, z, r, h = (values[k] for k in ('East', 'North', 'Level', 'Outer', 'Rise'))
    if graph:
        # Local X maps to world Y, local Y to world -X.
        pad = node('stock', 'make_cylinder_rsolid',
                   dict(radius=r, height=h, axis=[0, 0, 1], bottom_face_center=[y, x, z]))
        pad['frame'].update(x_axis=[0, 1, 0], y_axis=[-1, 0, 0])
        pad['direct_parameters'] = {'radius': 'Outer', 'height': 'Rise', 'bottom_face_center.0': 'North',
                                    'bottom_face_center.1': 'East', 'bottom_face_center.2': 'Level'}
        doc = record(pad)
    else:
        pad = node('stock', 'cylinder', dict(radius=r, height=h))
        pad['direct_parameters'] = dict(radius='Outer', height='Rise')
        move = node('place', 'translate', dict(x=x, y=y, z=z), 'stock')
        move['direct_parameters'] = dict(x='East', y='North', z='Level')
        doc = record(pad, move)
    for item in doc['nodes']:
        item['parameter_refs'] = {k: [v] for k, v in item['direct_parameters'].items()}
    doc['parameters'] = [dict(name=k, value=v) for k, v in values.items()]
    return doc


def target(values, graph):
    x, y, z, r, h = (values[k] for k in ('East', 'North', 'Level', 'Outer', 'Rise'))
    if graph:
        x = -x
    return dict(center_mm=[x, y], radius_mm=r, z_mm=[z, z+h], stock_bounds_mm=[x-r, y-r, z, x+r, y+r, z+h],
                volume_mm3=math.pi*r*r*h, area_mm2=math.tau*r*(r+h))


def check_display(raw, info, radius):
    regions = read_regions(raw)
    if radius*(1-math.cos(math.pi/48)) <= display.SAG:
        assert display.validate_cache(raw, regions)
        return
    n = info['display_half_steps']
    assert n > 24 and radius*(1-math.cos(math.pi/(2*n))) <= display.SAG
    if n > 60:
        from independent_pockets import _plate_mesh
        mesh = _plate_mesh(regions[20].payload, regions[23].payload, {radius:n}, round_stock=True)
    else:
        mesh = display_mesh.shell(regions[20].payload, regions[23].payload, sag=display.SAG)
    assert len(mesh[5]) == 4*n
    if 4*n > 256:
        from independent_preview import wide_plate_components
        _, scene, reps = wide_plate_components(mesh)
    else:
        _, scene, reps = curved_display.components(mesh)
    cache = read_regions(regions[36].payload)
    assert cache[12].payload == scene and cache[13].payload == reps
    coarse = read_regions(display.with_display(display.uncached(regions), variant='curved'))
    assert coarse[36].payload != regions[36].payload
    assert all(coarse[k].payload == region.payload for k, region in regions.items() if k != 36)


def checked_source(path, doc, expected):
    import cadflow as cad

    x, y = expected['center_mm']
    z, top = expected['z_mm']
    with cad.Model() as model:
        shape = model.translate(model.cylinder(expected['radius_mm'], top-z), x, y, z)
        assert shape.validate().ok and shape.topology['solids'] == 1
        assert math.isclose(shape.volume, expected['volume_mm3']) and math.isclose(shape.area, expected['area_mm2'])
        assert math.dist(shape.bbox, expected['stock_bounds_mm']) < 1e-5
        shape.export_step(str(path))
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    manifest = dict(design_record=doc, source_sha256=digest, volume_mm3=expected['volume_mm3'])
    features, meta, verification = checked_build(manifest, path, brep=True)
    tree = meta['native_tree']
    assert checked_build(dict(native_tree=tree, source_sha256=digest), path, brep=False)[0] == features
    wrong = dict(tree['nodes'][0], base=[x+1, y, z])
    for brep in (False, True):
        with unittest.TestCase().assertRaises(ValueError):
            checked_build(dict(native_tree=dict(version=1, nodes=[wrong]), source_sha256=digest), path, brep=brep)
    path.with_suffix('.json').write_text(json.dumps(manifest, allow_nan=False))
    return features, meta, verification


def exercise(folder, roots, graph, cadflow):
    doc = design(roots, graph)
    initial = target(roots, graph)
    verification = None
    if cadflow:
        features, meta, verification = checked_source(folder / 'input.step', doc, initial)
    else:
        features, meta = compile_design(doc)
    assert features == resolve(meta['native_tree'])
    raw, info = generate(features, provenance=meta)
    check_display(raw, info, roots['Outer'])
    display_cache = read_regions(raw)[36].payload
    assert info['operations'] == ['Pad'] and not info['catia_verified']
    assert math.isclose(info['volume_mm3'], initial['volume_mm3'])
    refs = skeleton(features, meta)
    raw = attach(preview(raw, features), refs)[0]
    data, report = attach_design(raw, features, meta)
    assert read_regions(data)[36].payload == display_cache
    reader.compare(reader.read(data).sets, refs['sets'])
    decoded = read(data)
    assert report['linkage'] == 'complete' and report['parameters_mm'] == roots
    assert report['formula_count'] == len(decoded['formulas']) == 11
    changes = [dict(Outer=roots['Outer']+1.25), dict(Level=roots['Level']+2.5),
               dict(East=roots['East']+1, North=roots['North']-1.5),
               dict(East=roots['East']+2, North=roots['North']+1, Level=roots['Level']-1,
                    Outer=roots['Outer']+.75, Rise=roots['Rise']+3)]
    trials = []
    for change in changes:
        values = roots | change
        edited = design(values, graph)
        checked_revision(doc, edited, change, link_report=report)
        expected = target(values, graph)
        x, y = expected['center_mm']
        low, high = expected['z_mm']
        assert compile_design(edited)[0] == [Feature('Pad', 'cylinder', (values['Outer'],), values['Rise'], x, y, low)]
        for rule in report['bindings']:
            terms = rule.get('terms', [rule])
            predicted = sum(values[t['name']]*t['scale'] for t in terms) + rule['offset_mm']
            field = tuple(rule['fields'])
            wanted = {('x',): x, ('y',): y, ('start',): low if rule['datum'] else -low,
                      ('start', 'height'): high, ('radius',): values['Outer']}[field]
            assert math.isclose(predicted, wanted-rule.get('axis_origin_mm', 0), abs_tol=1e-10)
        if cadflow:
            checked_source(folder / f'edit_{len(trials)+1}.step', edited, expected)
        trials.append(dict(changes_mm=change, **expected))
    crossing = dict(North=info['stock_origin_mm'][1]-1)
    with unittest.TestCase().assertRaisesRegex(ValueError, 'sketch offset'):
        checked_revision(doc, design(roots | crossing, graph), crossing, link_report=report)
    (folder / 'pilot.CATPart').write_bytes(data)
    result = dict(initial=initial, trials=trials, report=report, input_verification=verification,
                  sketch_origin_mm=info['stock_origin_mm'])
    (folder / 'targets.json').write_text(json.dumps(result, indent=2, allow_nan=False))
    print(folder.name, len(data), 'bytes', report['formula_count'], 'formulas', len(trials), 'edit targets')


def pocket_controls(case):
    origin = (0, 0, 4)
    datum = (-1000.1, -1234.5)
    base = Block(50, 40, 15)
    cut = CircularCut(base, 3, 5, .2, 1)
    plate = Feature('Pad', 'box', (base.width, base.depth), base.height, *origin)
    lower = Feature('Pocket', 'cylinder', (cut.radius,), cut.depth, cut.x, cut.y, origin[2])
    raw, _ = generate([plate, lower], pocket_origin=datum)
    cgm = read_regions(raw)[20].payload
    # The wall and its display are intact when just the private floor or
    # the planar opening curve is moved independently of the sketch.
    floor = pack('<3dB2d', 0, 0, origin[2]+cut.depth, 0xee, 1, 1)
    moved = pack('<3dB2d', 0, 0, cut.depth, 0xee, 1, 1)
    rim = pack('<3d', cut.x, cut.y, cut.radius)
    assert cgm.count(floor) == 1 and cgm.count(rim) == 2
    for old, new in [(floor, moved), (rim, pack('<3d', cut.x+1, cut.y, cut.radius))]:
        bad = rebuild(raw, {20: cgm.replace(old, new, 1)})
        with case.assertRaisesRegex(ValueError, 'Pocket cap mismatch'):
            _verify_constructed(bad, [cut], base, origin, datum)
    upper = replace(lower, x=10, start=14)
    through = replace(lower, x=-10, height=base.height)
    generate([plate, lower, through, upper], pocket_origin=datum)


def run(out, cadflow):
    for key, graph, roots in [
        ('raised', False, dict(East=32.25, North=-14.5, Level=7.75, Outer=12.375, Rise=31)),
        ('local', True, dict(East=19.7, North=8.125, Level=-36, Outer=8.25, Rise=13.5)),
        ('zero', False, dict(East=0, North=0, Level=0, Outer=23, Rise=7.125)),
        ('large', False, dict(East=-118.125, North=53.75, Level=12.5, Outer=96.75, Rise=42.25)),
    ]:
        folder = out / key
        folder.mkdir()
        exercise(folder, roots, graph, cadflow)
    stock = dict(op='cylinder', base=[1, 0, 0], axis=[0, 0, 1], dims=[3, 4])
    pad, = resolve(dict(version=1, nodes=[stock]))
    assert generate([pad])[1]['backend'] == 'PlacedCylinder'
    case = unittest.TestCase()
    bored = resolve(dict(version=1, nodes=[stock, dict(stock, dims=[1, 4]), dict(op='cut', inputs=[0, 1])]))
    case.assertEqual(bored, [pad, Feature('Pocket', 'cylinder', (1,), 4, 1)])
    case.assertEqual(generate(bored)[1]['operations'], ['Pad', 'Pocket'])
    for radius, x in [(80, 0), (80, 1), (280, -120.25), (300, 1), (320, 0), (1000, -5)]:
        raw, info = generate([replace(pad, size=(radius,), x=x)])
        check_display(raw, info, radius)
    with case.assertRaisesRegex(ValueError, 'display rim'):
        generate([replace(pad, size=(6000,))])
    for part in [pad, Feature('Pad', 'box', (50, 20), 15)]:
        with case.assertRaisesRegex(ValueError, 'bounding box clips'):
            generate([replace(part, x=3000000.24)])
    pocket_controls(case)
    # A displaced cap plane can leave the cylinder wall, spec and display mesh unchanged.
    journal = independent_placement.cylinder_journal

    def bad_cap(*args):
        j = journal(*args)
        i = next(i for i, row in enumerate(j.items) if row.name == 'top')
        row = j.items[i]
        j.items[i] = replace(row, data=row.data[:16] + bytes(8) + row.data[24:])
        return j

    with patch.object(independent_placement, 'cylinder_journal', bad_cap), case.assertRaisesRegex(ValueError, 'cap mismatch'):
        generate([pad])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fixtures', type=Path)
    parser.add_argument('--cadflow', action='store_true')
    args = parser.parse_args()
    if args.fixtures:
        args.fixtures.mkdir()
        run(args.fixtures.resolve(), args.cadflow)
    else:
        with TemporaryDirectory() as temp:
            run(Path(temp), args.cadflow)
