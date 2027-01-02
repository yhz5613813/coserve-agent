"""Offline stock and pocket frames. Use --pilot NEW_DIRECTORY for native edit targets."""
import json
import math
import os
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from b33_datums_design import skeleton
from independent_design import compile_design
from independent_model import Feature
from independent_relations import _evaluate, read, verify_edit
from independent_revision import checked_revision, revise_design
from test_independent_design import combination, node, record, upright_cut

CHECKOUT = os.environ.get('CATRE_CHECKOUT')
if CHECKOUT:
    sys.path.insert(0, str(Path(CHECKOUT).resolve()))
    from b33_datums_part import attach
    from independent_relations_writer import attach_design
    from independent_writer import generate
    from independent_preview import attach as preview
    import b33_datums_reader as reader
    from catre.links import vector
    from tools.bore56 import trims
    from tools.solver77 import trace


def translated_record(Width=108, Depth=72, Shift=6, Pitch=46, *, reverse=False):
    raw = node('blank', 'box', dict(width=Width, depth=Depth, height=18))
    raw.update(parameter_refs={'width':['Width'], 'depth':['Depth']},
               direct_parameters={'width':'Width', 'depth':'Depth'})
    place = node('datum', 'translate', dict(x=Shift-33, y=13, z=3), 'blank')
    place.update(parameter_refs={'x':['Shift']},
                 parameter_affines={'x':dict(parameter='Shift', scale=1, offset_mm=-33)})
    first = node('bore', 'cylinder', dict(radius=4, height=22))
    left = node('pierce', 'translate', dict(x=Shift-10, y=36, z=1), 'bore')
    left.update(parameter_refs={'x':['Shift']},
                parameter_affines={'x':dict(parameter='Shift', scale=1, offset_mm=-10)})
    second = node('mill', 'cylinder', dict(radius=6, height=10))
    right = node('recess', 'translate', dict(x=Pitch, y=63, z=14), 'mill')
    right.update(parameter_refs={'x':['Pitch']}, direct_parameters={'x':'Pitch'})
    tools = ['recess', 'pierce'] if reverse else ['pierce', 'recess']
    source = record(raw, place, first, left, second, right, node('one', 'cut', {}, 'datum', tools[0]),
                    node('two', 'cut', {}, 'one', tools[1]))
    source['parameters'] = [dict(name=k, value=v) for k, v in
                            dict(Width=Width, Depth=Depth, Shift=Shift, Pitch=Pitch).items()]
    return source


def translated(*args, **options):
    return compile_design(translated_record(*args, **options))


def targets(Width, Depth, Shift, Pitch):
    """Analytic world coordinates for edits of the initial document, independent of its graph."""
    x = Shift-33
    return dict(stock_bounds_mm=[x, 13, 3, x+Width, 13+Depth, 21],
                cuts_mm=[dict(x=Shift-10, y=36, radius=4, z=[3, 21]), dict(x=Pitch, y=63, radius=6, z=[14, 21])],
                volume_mm3=Width*Depth*18 - math.pi*(16*18+36*7),
                area_mm2=2*(Width*Depth+18*(Width+Depth)) + math.pi*(2*4*18-2*16+2*6*7),
                sketch_origins_mm=[[27,49,0], [-40,5,0], [-40,5,0]],
                stock_corner_offsets_mm=[27-x, 36],
                axes_mm=[dict(label=label, low=[a,b,c], high=[a,b,d], plane_z=d)
                         for label,a,b,c,d in [('datum', x+Width/2, 13+Depth/2, 3, 21),
                                               ('pierce', Shift-10, 36, 3, 21), ('recess', Pitch, 63, 14, 21)]])


def pilot(out):
    features, meta = translated()
    base, info = generate(features, pocket_origin=(-40,5))
    data, report = attach_design(attach(preview(base, features), skeleton(features, meta))[0], features, meta)
    roots = dict(Width=108, Depth=72, Shift=6, Pitch=46)
    if (report['parameters_mm'] != roots or report['linkage'] != 'complete'
            or report['skeleton_linkage'] != 'complete' or info['volume_mm3'] != targets(**roots)['volume_mm3']):
        raise ValueError('Missing pilot targets or incomplete dependencies')
    changes = [dict(Width=124), dict(Depth=84), dict(Shift=14), dict(Pitch=27),
               dict(Width=96, Depth=66, Shift=2, Pitch=34)]
    trials = [dict(changes_mm=c, **targets(**(roots | c))) for c in changes]
    out.mkdir()
    with (out / 'pilot.CATPart').open('xb') as file:
        file.write(data)
    with (out / 'targets.json').open('x') as file:
        json.dump(dict(initial=targets(**roots), trials=trials, report=report), file, indent=2, allow_nan=False)
    print(out, len(data), report['formula_count'])


def design_record(travel, *, grouped=False, reverse=False, width=80):
    plate = node('blank', 'make_box_rsolid', dict(width=width, height=50, depth=16, bottom_face_center=[42,15,-4]))
    cutters = []
    for key, sign, y, top, depth in [('blind', 1, 25, 12, 7), ('open', -1, 5, 18, 28)]:
        x = 42+sign*(travel-8)
        cut = node(key, 'make_cylinder_rsolid', dict(radius=3, height=depth, axis=[0,0,-1], bottom_face_center=[x,y,top]))
        cut.update(parameter_refs={'bottom_face_center.0':['Travel'], 'radius':['Radius']},
                   direct_parameters={'radius':'Radius'},
                   parameter_affines={'bottom_face_center.0':dict(parameter='Travel', scale=sign, offset_mm=42-sign*8)})
        cutters.append(cut)
    if reverse:
        cutters.reverse()
    names = [item['id'] for item in cutters]
    if grouped:
        cutters.append(node('tools', 'make_union_rsolid', dict(input_count=len(names)), *names))
        names = ['tools']
    source = record(plate, *cutters, node('result', 'make_cut_rsolid', dict(tool_count=len(names)), 'blank', *names))
    source['parameters'] = [dict(name='Travel', value=travel), dict(name='Radius', value=3)]
    return source


def design(travel, **options):
    return compile_design(design_record(travel, **options))


@unittest.skipUnless(CHECKOUT, 'set CATRE_CHECKOUT to the isolated generator')
class FixedOrigin(unittest.TestCase):
    def test_rotated_cut_has_independent_solid_and_reference_targets(self):
        features, meta = compile_design(upright_cut())
        raw, _ = generate(features, positioned_pockets=True, provenance=meta)
        raw, _ = attach(preview(raw, features), skeleton(features, meta))
        data, links = attach_design(raw, features, meta)
        self.assertEqual(links['skeleton_parameters'], ['Gauge'])
        self.assertEqual(links['skeleton_linkage'], 'partial')
        self.assertEqual(meta['semantic_limits'][0]['conditional_reach_parameters'], ['Gauge'])
        bindings = links['bindings']
        self.assertCountEqual([(b['feature_index'], b['datum']) for b in bindings],
                              [(0,False), (0,True), (1,False), (1,True)])
        self.assertEqual({b['target'] for b in bindings}, set(read(data)['formulas']))
        self.assertEqual(len({b['target'] for b in bindings}), len(bindings))
        doc = reader.read(data)
        self.assertFalse(doc.unsupported)
        self.assertCountEqual(doc.driven, [b['target'] for b in bindings if b['datum']])
        reader.compare(doc.sets, skeleton(features, meta)['sets'])

    def test_original_support_rejects_crossing_but_allows_a_new_document(self):
        source = translated_record()
        features, meta = compile_design(source)
        raw, info = generate(features, pocket_origin=(-40, 5))
        self.assertEqual(info['stock_origin_mm'], [27, 49])
        _, report = attach_design(attach(raw, skeleton(features, meta))[0], features, meta)
        self.assertEqual(report['formula_count'], 13)
        self.assertFalse(report['limits_enforced_in_catia'])
        limit, = [l for l in report['semantic_limits'] if l.get('field') == 'corner_x']
        self.assertEqual((limit['axis_origin_mm'], limit['axis_side'], limit['min_exclusive_mm']), (27, -1, .01))
        for shift in (59.99, 60, 65):
            with self.subTest(shift=shift), self.assertRaisesRegex(ValueError, 'corner_x sketch offset'):
                revise_design(source, {'Shift':shift}, link_report=report)
        details = checked_revision(source, translated_record(Shift=65), {'Shift':65})
        self.assertFalse(details['sketch_offsets_checked'])
        for change in [dict(Width=124), dict(Depth=84), dict(Shift=14), dict(Pitch=27),
                       dict(Width=96, Depth=66, Shift=2, Pitch=34)]:
            details = checked_revision(source, translated_record(**change), change, link_report=report)
            self.assertTrue(details['sketch_offsets_checked'])

    def test_pocket_travel_uses_the_exported_axis_and_joint_mm_inputs(self):
        source = design_record(11)
        source['parameters'].append(dict(name='Move', value=0, unit='cm', unit_scale=10))
        cut = source['nodes'][1]
        cut['parameter_refs']['bottom_face_center.0'].append('Move')
        del cut['parameter_affines']
        cut['parameter_combinations'] = {'bottom_face_center.0':combination(('Travel',1), ('Move',1), offset=34)}
        features, meta = compile_design(source)
        _, report = attach_design(generate(features)[0], features, meta)
        for move in (-.099, -.2):
            with self.subTest(move=move), self.assertRaisesRegex(ValueError, 'Feature 1 x sketch offset'):
                revise_design(source, {'Travel':9, 'Move':move}, link_report=report)
        _, fixed = attach_design(generate(features, pocket_origin=(2, -10))[0], features, meta)
        new = revise_design(source, {'Travel':9, 'Move':-.2}, link_report=fixed)[1]
        self.assertEqual(new[1].x, 41)

    def test_zero_center_does_not_erase_model_corner_drivers(self):
        stock = node('stock', 'box', dict(width=100, depth=60, height=10))
        stock.update(parameter_refs={'width':['Width']}, direct_parameters={'width':'Width'})
        position = node('place', 'translate', dict(x=-50, y=-30, z=0), 'stock')
        position.update(parameter_refs={'x':['Shift']},
                        parameter_affines={'x':dict(parameter='Shift', scale=1, offset_mm=-50)})
        source = record(stock, position)
        source['parameters'] = [dict(name='Width', value=100), dict(name='Shift', value=0)]
        features, meta = compile_design(source)
        base, info = generate(features, provenance=meta)
        self.assertEqual(info['backend'], 'PlacedPad')
        _, report = attach_design(base, features, meta)
        self.assertEqual(report['unavailable'], {})
        self.assertCountEqual([(b['name'], b['fields'], b['scale']) for b in report['bindings']],
                              [('Width', ['width'], 1), ('Shift', ['x','width'], -1)])
        revised = revise_design(source, {'Width':40, 'Shift':2}, link_report=report)[1]
        self.assertEqual(revised[0].x, -28)

    def test_fixed_center_at_world_zero_drives_half_width(self):
        stock = node('stock', 'make_box_rsolid', dict(width=100, height=60, depth=10, bottom_face_center=[0,0,0]))
        stock.update(parameter_refs={'width':['Width']}, direct_parameters={'width':'Width'})
        source = record(stock)
        source['parameters'] = [dict(name='Width', value=100)]
        features, meta = compile_design(source)
        base, info = generate(features, provenance=meta)
        self.assertEqual(info['backend'], 'PlacedPad')
        _, report = attach_design(base, features, meta)
        self.assertCountEqual([(b['fields'], b['scale']) for b in report['bindings']],
                              [(['width'], 1), (['x','width'], .5)])
        self.assertEqual(revise_design(source, {'Width':40}, link_report=report)[1][0].x, 0)

    def test_fold_only_relative_roundoff_and_keep_centered_width(self):
        for scale, x in ((.1+.2, 30), (0, 0)):
            stock = node('stock', 'make_box_rsolid', dict(width=60, height=60, depth=10,
                                                           bottom_face_center=[x,2,0]))
            stock.update(parameter_refs={'width':['W'], 'bottom_face_center.1':['Fine']},
                         parameter_affines={'width':dict(parameter='W', scale=.6, offset_mm=0),
                                            'bottom_face_center.1':dict(parameter='Fine', scale=1e-17, offset_mm=2)})
            if scale:
                stock['parameter_refs']['bottom_face_center.0'] = ['W']
                stock['parameter_affines']['bottom_face_center.0'] = dict(parameter='W', scale=scale, offset_mm=0)
            source = record(stock)
            source['parameters'] = [dict(name='W', value=100), dict(name='Fine', value=0)]
            features, meta = compile_design(source)
            _, report = attach_design(generate(features)[0], features, meta)
            anchors = [b for b in report['bindings'] if b['fields'] == ['x', 'width']]
            self.assertEqual([b['scale'] for b in report['bindings'] if b['name'] == 'Fine'], [-1e-17])
            if scale:
                self.assertEqual(anchors, [])
                self.assertFalse(any(l.get('field') == 'corner_x' for l in report['semantic_limits']))
            else:
                self.assertEqual([b['scale'] for b in anchors], [.3])

    def test_corner_dimensions_and_independent_cuts(self):
        for reverse in (False, True):
            features, meta = translated(reverse=reverse)
            base, _ = generate(features, pocket_origin=(-40,5))
            sketch = trace(base)[0]
            offsets = [d for d in sketch['dimensions'] if d['type'] == 33]
            self.assertEqual([d['mm'] for d in offsets], [54, 36])
            self.assertEqual([d['targets'][0] for d in offsets], sketch['axes'][:0:-1])
            self.assertEqual(offsets[0]['targets'][1], offsets[1]['targets'][1])
            data, report = attach_design(attach(base, skeleton(features, meta))[0], features, meta)
            self.assertEqual(report['unavailable'], {})
            self.assertEqual(report['skeleton_linkage'], 'complete')
            relations = read(data)['formulas']
            self.assertNotIn(offsets[1]['length'], relations)
            corner, = [b for b in report['bindings'] if b['target'] == offsets[0]['length']]
            self.assertEqual((corner['name'], corner['scale'], corner['offset_mm']), ('Shift', -1, 60))
            for name, axis in [('Width','x'), ('Depth','y')]:
                uses = [(b['fields'][0], t['scale']) for b in report['bindings']
                        for t in b.get('terms', [b]) if t['name'] == name]
                self.assertCountEqual(uses,
                                      [('width' if name == 'Width' else 'length', 1), (axis,.5), (axis,.5)])
            self.assertEqual([b['feature_index'] for b in report['bindings']
                              if b.get('name') == 'Pitch' and not b['datum']], [1 if reverse else 2])

    def test_opposite_corner_has_identical_distances_but_cannot_drive_the_low_corner(self):
        features, meta = translated()
        data, _ = generate(features)
        sketch = trace(data)[0]
        spec = reader.Features(reader.streams(data)['spec'])
        low = sketch['children'][-1]
        opposite, = {r.serial for r in spec.rows.values() if r.kind == '2DPoint'
                     and r.parents[0] == sketch['sketch']} - {
                         p for line in spec.rows.values() if line.kind == '2DLine' and low in spec.links(line).values()
                         for p in spec.links(line).values()}
        for dimension in sketch['dimensions']:
            if dimension['type'] == 33:
                direction, point = dimension['targets']
                row = spec.target(dimension['constraint']).links
                data = data.replace(row, row.replace(vector(direction, point), vector(direction, opposite)))
        data = data.replace(vector(*sketch['children']), vector(*sketch['children'][:-1], opposite))
        self.assertEqual(trace(data)[0]['children'][-1], opposite)
        with self.assertRaisesRegex(ValueError, 'invalid sketch offset target'):
            attach_design(data, features, meta)

    def test_joint_equations_against_world_targets_in_original_supports(self):
        features, meta = translated()
        base, _ = generate(features, pocket_origin=(-40,5))
        data, report = attach_design(attach(base, skeleton(features, meta))[0], features, meta)
        graph = read(data)
        changed = dict(Width=96, Depth=66, Shift=2, Pitch=34)
        expected = targets(**changed)
        inputs = {serial: changed[name] for name, serial in graph['parameters'].items()}
        for use in report['bindings']:
            index = use['feature_index']
            field = use['fields'][0]
            if use['datum']:
                value = expected['axes_mm'][index]['low'][('x','y').index(field)]
            elif index:
                value = expected['cuts_mm'][index-1]['x'] - expected['sketch_origins_mm'][index][0]
            else:
                value = {'width':96, 'length':66, 'x':expected['stock_corner_offsets_mm'][0]}[field]
            formula = graph['formulas'][use['target']]
            self.assertTrue(_evaluate(formula['body'], [inputs[n] for n in formula['inputs']], value, max_error_mm=1e-6), use)

    def test_reversed_extent_and_swapped_frame(self):
        stock = node('raw', 'box', dict(width=60, depth=84, height=12))
        stock['frame'].update(origin=[41,-18,2], x_axis=[0,1,0], y_axis=[-1,0,0])
        stock.update(parameter_refs={'depth':['Extent']}, direct_parameters={'depth':'Extent'})
        tool = node('tool', 'cylinder', dict(radius=2, height=9))
        tool['frame'].update(origin=[18,5,15], y_axis=[0,-1,0], z_axis=[0,0,-1])
        rec = record(stock, tool, node('cut','cut',{},'raw','tool'))
        rec['parameters'] = [dict(name='Extent', value=84)]
        features, meta = compile_design(rec)
        raw, _ = generate(features)
        self.assertEqual((features[1].start, features[1].height), (6, 8))
        _, report = attach_design(attach(raw, skeleton(features, meta))[0], features, meta)
        self.assertEqual(report['unavailable'], {})
        self.assertCountEqual([(b['fields'], b['scale'], b['offset_mm']) for b in report['bindings']],
                              [(['width'], 1, 0), (['x','width'], 1, -42), (['x'], -.5, 41), (['x'], -.5, 41)])
        with self.assertRaisesRegex(ValueError, 'corner_x sketch offset -2'):
            revise_design(rec, {'Extent':40}, link_report=report)

    def linked(self, travel, origin, **options):
        features, meta = design(travel, **options)
        raw, info = generate(features, pocket_origin=origin)
        self.assertEqual(info['pocket_origin_mm'], list(origin))
        self.assertEqual(sorted((tuple(t['xy']), t['radius'], tuple(t['trim_z'])) for t in trims(raw)),
                         sorted(((f.x, f.y), f.size[0], (f.start, f.start+f.height)) for f in features[1:]))
        data, report = attach_design(attach(raw, skeleton(features, meta))[0], features, meta)
        self.assertEqual(report['unavailable'], {})
        self.assertEqual(report['parameters_mm'], {'Travel':travel, 'Radius':3})
        graph = read(data)
        for b in report['bindings']:
            if b['datum'] or b['name'] != 'Travel':
                continue
            tool = features[b['feature_index']]
            self.assertEqual(graph['lengths'][b['target']]['value_mm'], abs(tool.x-origin[0]))
        return data

    def test_shared_driver_crosses_stock_center(self):
        for grouped, reverse in [(False, False), (True, True)]:
            base = self.linked(8, (2, -10), grouped=grouped, reverse=reverse)
            for travel in (4, 13):
                target = self.linked(travel, (2, -10), grouped=grouped, reverse=reverse)
                changed = verify_edit(base, target, {'Travel': travel})
                lengths = read(target)['lengths']
                self.assertCountEqual([lengths[n]['role'] for n in changed], ['Offset']*2 + ['X']*4)

    def test_absolute_origin_does_not_follow_stock_width(self):
        for width in (80, 98):
            self.linked(11, (92, 46), width=width)

    def test_default_avoids_center_coincidence(self):
        features, meta = design(8)
        data, info = generate(features)
        self.assertEqual(info['pocket_origin_mm'], [2, -10])
        _, report = attach_design(data, features, meta)
        self.assertEqual(report['unavailable'], {})
        self.assertEqual(report['parameters_mm'], {'Radius':3, 'Travel':8})

    def test_zero_world_coordinates_acquire_distinct_datum_lengths(self):
        features, meta = translated(Width=54, Shift=6, Pitch=0)
        raw, _ = generate(features)
        base = attach(raw, skeleton(features, meta))[0]
        data, report = attach_design(base, features, meta)
        graph = read(data)
        self.assertEqual(report['unavailable'], {})
        axes = [b['target'] for b in report['bindings'] if b['datum'] and b['fields'] == ['x']
                and graph['lengths'][b['target']]['value_mm'] == 0]
        self.assertEqual(len(set(axes)), 4)
        self.assertTrue(set(axes) <= graph['formulas'].keys())

    def test_invalid_origin_and_unusable_offsets(self):
        features, _ = design(8)
        for origin in [False, 'lower_left', (), (1,), (0, 0, 0), (True, 1), ('0', 1),
                       (float('nan'), 3), (1, float('inf')), (42, 0), (41.995, 0), (-100000, 0)]:
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                generate(features, pocket_origin=origin)

    def test_no_fallback_for_other_feature_layouts(self):
        stock = Feature('Pad', 'box', (80, 60), 20)
        pocket = Feature('Pocket', 'cylinder', (3,), 14)
        for tools in [[], [Feature('Hole','cylinder',(3,),8)], [Feature('Pad','box',(20, 30),7,start=20)],
                      [Feature('Pocket','box',(12, 8),6)], [pocket, Feature('Pocket','cylinder',(5,),5)]]:
            with self.subTest(tools=tools), self.assertRaises(ValueError):
                generate([stock, *tools], pocket_origin=(-40, -30))
        for flag in ('native_holes', 'legacy_layout'):
            with self.subTest(flag=flag), self.assertRaises(ValueError):
                generate([stock, pocket], pocket_origin=(-40, -30), **{flag: True})


if __name__ == '__main__':
    if sys.argv[1:2] == ['--pilot']:
        pilot(Path(sys.argv[2]))
    else:
        unittest.main()
