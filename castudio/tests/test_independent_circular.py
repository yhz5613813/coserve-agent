"""Portable v2 placement, clipping and edit tests for circular Pads."""
import cmath
from copy import deepcopy
import json
import math
import os
from pathlib import Path
import unittest

from test_independent_design import centered, node, record
from independent_design import compile_design
from independent_model import Feature, checked_build, counterbore, resolve, volume
from independent_revision import checked_revision, revise_design


def pattern(angles, turn, *, reach=18, diameter=4, outer=32, pivot=4.75):
    raw = node('raw', 'cylinder', dict(radius=outer, height=16))
    raw.update(parameter_refs={'radius':['Outer']}, direct_parameters={'radius':'Outer'})
    pilot = node('pilot', 'cylinder', dict(radius=6, height=16))
    drill = node('drill', 'cylinder', dict(radius=diameter/2, height=19))
    drill.update(parameter_refs={'radius':['D']},
                 parameter_scales={'radius':dict(parameter='D', op='divide', constant=2)})
    feed = node('feed', 'translate', dict(x=reach, y=-2, z=-1), 'drill')
    feed.update(parameter_refs={'x':['Reach']}, direct_parameters={'x':'Reach'})
    nodes = [raw, pilot, node('open', 'cut', {}, 'raw', 'pilot'), drill, feed]
    previous = 'open'
    for index, degrees in enumerate(angles):
        placed = node(f'r{index}', 'rotate', dict(degrees=degrees, axis=[0,0,-1], origin=[0,0,3]), 'feed')
        cut = node(f'c{index}', 'cut', {}, previous, placed['id'])
        cut['role'] = 'hole'
        nodes.extend((placed, cut))
        previous = cut['id']
    shift = node('shift', 'translate', dict(x=-14, y=23, z=-6), previous)
    spin = node('spin', 'rotate', dict(degrees=turn, axis=[0,0,1], origin=[pivot,-7,11]), 'shift')
    spin.update(parameter_refs={'origin.0':['Pivot']}, direct_parameters={'origin.0':'Pivot'})
    design = record(*nodes, shift, spin)
    design['parameters'] = [dict(name=name, value=value, unit='mm', unit_scale=1)
                            for name, value in [('Outer',outer), ('D',diameter), ('Reach',reach), ('Pivot',pivot)]]
    return design


def opposed(bottom, depth, order):
    def cylinder(key, radius, length, z, sign):
        return node(key, 'make_cylinder_rsolid', dict(radius=radius, height=length, axis=[0,0,sign],
                                                     bottom_face_center=[-11,7,z]))

    stock = cylinder('pad', 22, 19, bottom, 1)
    lower = cylinder('lower', 6, depth+2, bottom-2, 1)
    lower.update(parameter_refs={'height':['Depth']},
                 parameter_affines={'height':dict(parameter='Depth', scale=1, offset_mm=2)})
    upper = cylinder('upper', 4.25, 9, bottom+21, -1)
    design = record(stock, lower, upper, node('cut', 'make_cut_rsolid', dict(tool_count=2), 'pad', *order))
    design['parameters'] = [dict(name='Depth', value=depth)]
    return design


class CircularDesign(unittest.TestCase):
    def test_inverse_rotations_drop_pivot_dependency(self):
        for angle in (12.34, 37., 57.25):
            part = node('stock', 'cylinder', dict(radius=15, height=8))
            turns = []
            for i, theta in enumerate((angle, -angle)):
                rotation = node(f'r{i}', 'rotate', dict(degrees=theta, axis=[0,0,1], origin=[7,0,0]),
                                'r0' if i else 'stock')
                rotation.update(parameter_refs={'origin.0':['Pivot']}, direct_parameters={'origin.0':'Pivot'})
                turns.append(rotation)
            design = record(part, *turns)
            design['parameters'] = [dict(name='Pivot', value=7, unit='mm', unit_scale=1.)]
            _, meta = compile_design(design)
            self.assertFalse(meta['features'][0]['bindings'])

    def test_composite_rotation_cancels_only_the_orthogonal_driver(self):
        stock = node('stock', 'cylinder', dict(radius=40, height=12))
        drill = node('drill', 'cylinder', dict(radius=3, height=16))
        move = node('move', 'translate', dict(x=20, y=0, z=-2), 'drill')
        move.update(parameter_refs={'x':['Reach']}, direct_parameters={'x':'Reach'})
        parameters = [dict(name='Reach', value=2, unit='cm', unit_scale=10)]

        def rotated_hole(angles):
            nodes = [stock, drill, move]
            for i, angle in enumerate(angles):
                turn = dict(degrees=angle, axis=[0,0,1], origin=[i/10,-i/10,0])
                nodes.append(node(f'r{i}', 'rotate', turn, nodes[-1]['id']))
            design = record(*nodes, node('cut', 'cut', {}, 'stock', nodes[-1]['id']))
            design['parameters'] = parameters
            return compile_design(design)[1]['features'][1]

        for angles in ((89,1), (5,)*18, (30,30,30)):
            with self.subTest(angles=angles):
                hole = rotated_hole(angles)
                self.assertNotIn('x', hole['bindings'])
                self.assertNotIn('x', hole['field_parameters'])
                self.assertAlmostEqual(hole['bindings']['y']['scale'], 1)
        self.assertTrue(math.isclose(rotated_hole((1e-15,))['bindings']['y']['scale'], math.radians(1e-15)))

        move['params']['y'] = 20*1e-17
        move.update(parameter_refs={'x':['Reach'], 'y':['Reach']},
                    parameter_scales={'y':dict(parameter='Reach', op='multiply', constant=1e-17)})
        y = rotated_hole((-1e-16,))['bindings']['y']
        self.assertTrue(math.isclose(y['scale'], 1e-17 - math.radians(1e-16)))

        move['params']['y'] = 0
        move.update(parameter_refs={'x':['Reach'], 'y':['Fine']},
                    parameter_scales={'y':dict(parameter='Fine', op='multiply', constant=1e-17)})
        parameters.append(dict(name='Fine', value=0, unit='mm', unit_scale=1))
        for delta in (0, -1e-8, 1e-8):
            with self.subTest(delta=delta):
                hole = rotated_hole((30,30,30 + delta))
                x, y = hole['bindings']['x'], hole['bindings']['y']
                if delta == 0:
                    self.assertEqual(hole['field_parameters'], {'x':['Fine'], 'y':['Reach']})
                    self.assertTrue(math.isclose(x['scale'], -1e-17))
                    self.assertEqual((x['unit_scale'], y['unit_scale']), (1, 10))
                else:
                    for binding, name, scale in [(x, 'Reach', 1), (y, 'Fine', 1e-17)]:
                        terms = {t['name']:t['scale'] for t in binding['terms']}
                        self.assertAlmostEqual(terms[name]/scale, -math.sin(math.radians(delta)), delta=1e-15)

    @unittest.skipUnless(os.environ.get('CATIA_VARIANTS'), 'set CATIA_VARIANTS to the generated variants suite')
    def test_rebound_step_rejects_moved_radial_holes_at_unchanged_volume(self):
        case = Path(os.environ['CATIA_VARIANTS']) / 'radial_pair'
        step = case / 'changed.step'
        checked_build(json.loads((case / 'changed.json').read_text()), step, brep=False)
        with self.assertRaisesRegex(ValueError, 'STEP cylindrical trims disagree'):
            checked_build(json.loads((case / 'rebound.json').read_text()), step, brep=False)

    def test_shared_rotations_and_post_cut_placement_follow_the_graph(self):
        for count, turn, reach in [(1,-123.7,12), (4,398.125,17), (9,-731.6,23), (13,90,28)]:
            angles = [13.3 + i*360/count + (-1)**i*2 for i in range(count)]
            with self.subTest(count=count, turn=turn):
                design = pattern(angles, turn, reach=reach, outer=reach+10)
                features, info = compile_design(design)
                self.assertEqual(resolve(info['native_tree']), features)
                self.assertFalse(info['bindings_partial'])
                self.assertEqual(len(features), count+2)
                pivot = complex(4.75, -7)
                center = pivot + (complex(-14, 23)-pivot)*cmath.rect(1, math.radians(turn))
                for feature in features[:2]:
                    self.assertAlmostEqual(feature.x, center.real)
                    self.assertAlmostEqual(feature.y, center.imag)
                for i, degrees in enumerate(angles):
                    point = center + complex(reach, -2)*cmath.rect(1, math.radians(turn-degrees))
                    hole, edit = features[i+2], info['features'][i+2]
                    self.assertAlmostEqual(hole.x, point.real)
                    self.assertAlmostEqual(hole.y, point.imag)
                    self.assertEqual((hole.start, hole.height, hole.size), (-6,16,(2,)))
                    self.assertEqual((edit['source_id'], edit['operation_id']), ('drill', f'c{i}'))
                    self.assertEqual(edit['transform_ids'], ['feed', f'r{i}', 'shift', 'spin'])
                    self.assertEqual(edit['field_parameters']['x'], ['Pivot','Reach'])
                    self.assertEqual(edit['field_parameters']['y'], ['Pivot','Reach'])
                    self.assertTrue(edit['through'])
                self.assertAlmostEqual(volume(features), math.pi*((reach+10)**2-36-count*4)*16)

    def test_revisions_move_the_pivot_and_all_uses_of_one_tool(self):
        angles = (10.2,-95.3,463.125)
        source = pattern(angles, 46.75)
        before = deepcopy(source)
        target = pattern(angles, 46.75, reach=20, diameter=5.5, outer=37, pivot=-3)
        changes = dict(Reach=20, D=5.5, Outer=37, Pivot=-3)
        details = checked_revision(source, target, changes)
        self.assertEqual(source, before)
        self.assertEqual(details['affected_features'], list(range(5)))
        self.assertEqual(len(details['changes']['D']['uses']), 1)
        self.assertEqual(details['changes']['Pivot']['uses'][0]['path'], 'origin.0')
        original = compile_design(source)[1]
        moved = compile_design(target)[0]
        for edit, feature in zip(original['features'][2:], moved[2:], strict=True):
            for field in ('x', 'y'):
                binding = edit['bindings'][field]
                value = sum(changes[t['name']]*t['scale'] for t in binding['terms']) + binding['offset_mm']
                self.assertAlmostEqual(value, getattr(feature, field))
        for change in [dict(Outer=19), dict(Reach=5), dict(D=25), dict(D=0)]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                revise_design(source, change)

    def test_opposite_concentric_blind_pockets_keep_a_web_in_either_order(self):
        for bottom in (-29.75,0,12.5):
            for order in [('lower','upper'), ('upper','lower')]:
                design = opposed(bottom, 5, order)
                features, meta = compile_design(design)
                self.assertIsNone(counterbore(features))
                expected = {'lower':Feature('Pocket','cylinder',(6,),5,-11,7,bottom),
                            'upper':Feature('Pocket','cylinder',(4.25,),7,-11,7,bottom+12)}
                self.assertEqual(features[1:], [expected[k] for k in order])
                self.assertEqual([limit['kind'] for limit in meta['semantic_limits']],
                                 ['blind_bottom' if key == 'lower' else 'blind_top' for key in order])
                self.assertAlmostEqual(volume(features), math.pi*(22**2*19-36*5-4.25**2*7))
                self.assertEqual(revise_design(design, {'Depth':11.99})[0], opposed(bottom, 11.99, order))
                for depth in (11.991,12,14):
                    with self.subTest(depth=depth), self.assertRaisesRegex(ValueError, 'Overlapping'):
                        revise_design(design, {'Depth':depth})

    def test_stock_rotation_precedes_fixed_cuts_and_cannot_change_entry_on_edit(self):
        stock = node('stock', 'cylinder', dict(radius=25, height=12))
        stock.update(parameter_refs={'height':['H']}, direct_parameters={'height':'H'})
        offset = node('offset', 'translate', dict(x=5, y=10, z=-3), 'stock')
        spin = node('spin', 'rotate', dict(degrees=60, axis=[0,0,1], origin=[-5,10,4]), 'offset')
        through = node('through', 'cylinder', dict(radius=2, height=16))
        bore = node('bore', 'translate', dict(x=0, y=18, z=-4), 'through')
        opened = node('opened', 'cut', {}, 'spin', 'bore')
        tool = node('tool', 'cylinder', dict(radius=3, height=11))
        seat = node('seat', 'translate', dict(x=-10, y=20, z=5), 'tool')
        design = record(stock, offset, spin, through, bore, opened, tool, seat,
                        node('done', 'cut', {}, 'opened', 'seat'))
        design['parameters'] = [dict(name='H', value=12)]
        _, features, info, _ = revise_design(design, {'H':14})
        self.assertAlmostEqual(features[0].x, 0)
        self.assertAlmostEqual(features[0].y, 10+5*math.sqrt(3))
        self.assertEqual(features[1:], [Feature('Pocket','cylinder',(2,),14,0,18,-3),
                                        Feature('Pocket','cylinder',(3,),6,-10,20,5)])
        self.assertEqual(info['features'][2]['bindings']['height']['offset_mm'], -8)
        with self.assertRaisesRegex(ValueError, 'through condition'):
            revise_design(design, {'H':16})

    def test_direct_tree_rejects_edge_contact_and_intersecting_or_nested_cuts(self):
        stock = dict(op='cylinder', base=[-3,4,5], axis=[0,0,1], dims=[15,10])
        hole = dict(stock, dims=[2,8])
        for x, y in [(0,0), (4,0), (1,2), (5,12), (10,10)]:
            tool = dict(hole, base=[x-3,y+4,5], dims=[2,5])
            with self.subTest(x=x,y=y), self.assertRaises(ValueError):
                resolve(dict(version=1, nodes=[stock,hole,tool,dict(op='cut',inputs=[0,1,2])]))
        for op, tool in [('union', hole), ('cut', dict(hole, op='box', dims=[2,2,2]))]:
            with self.assertRaisesRegex(ValueError, 'independent circular'):
                resolve(dict(version=1, nodes=[stock,tool,dict(op=op, inputs=[0,1])]))

    def test_non_quarter_turn_is_profile_specific_and_requires_a_constant_z_angle(self):
        tool = node('tool', 'cylinder', dict(radius=3, height=10))
        move = node('move', 'translate', dict(x=12, y=0, z=-1), 'tool')
        spin = node('spin', 'rotate', dict(degrees=-39.25, axis=[0,0,1], origin=[0,0,0]), 'move')
        design = record(*centered(), tool, move, spin, node('cut', 'cut', {}, 'stock', 'spin'))
        self.assertAlmostEqual(compile_design(design)[0][1].y, 12*math.sin(math.radians(-39.25)))
        spin['inputs'] = ['stock']
        with self.assertRaisesRegex(ValueError, 'quarter turns'):
            compile_design(record(*centered(), spin))
        spin['inputs'] = ['move']
        spin['params']['axis'] = [1,0,0]
        with self.assertRaisesRegex(ValueError, 'fixed rotation'):
            compile_design(design)
        spin['params']['axis'] = [0,0,1]
        spin['parameter_refs'] = {'degrees':['A']}
        design['parameters'] = [dict(name='A',value=-39.25)]
        with self.assertRaisesRegex(ValueError, 'fixed rotation'):
            compile_design(design)


if __name__ == '__main__':
    unittest.main()
