"""Parameter regeneration is checked separately from editing a linked native CATPart."""
from copy import deepcopy
import unittest

from test_independent_design import combination, graph_rectangle, node, record, reverse_cut, shared
from independent_revision import checked_revision, revise_design


def polyline_pad(width=40, height=10, alignment=3):
    points = [[0,alignment,0], [width,alignment,0], [width,alignment+12,0], [0,alignment+12,0]]
    path = node('path','polyline',dict(points=points,closed=True))
    path['direct_parameters'] = {'points.1.0':'W', 'points.2.0':'W', 'points.0.1':'Y', 'points.1.1':'Y'}
    path['parameter_affines'] = {f'points.{i}.1':dict(parameter='Y',scale=1,offset_mm=12) for i in (2,3)}
    path['parameter_refs'] = {key:[name] for key,name in path['direct_parameters'].items()}
    path['parameter_refs'].update({key:['Y'] for key in path['parameter_affines']})
    prism = node('pad','extrude',dict(x=0,y=0,z=height),'path')
    prism.update(parameter_refs={'z':['T']}, direct_parameters={'z':'T'})
    design = record(path, prism)
    design['parameters'] = [dict(name='W',value=width),dict(name='T',value=height),dict(name='Y',value=alignment)]
    return design


class ProfileRevision(unittest.TestCase):
    def test_update_all_nested_uses_and_rebuild(self):
        source = polyline_pad()
        target = polyline_pad(60,14,-5)
        edits = {'W':60,'T':14,'Y':-5}
        revised, features, meta, details = revise_design(source, edits)
        self.assertEqual(revised, target)
        self.assertEqual((features[0].size, features[0].x, features[0].y), ((60,12),30,1))
        self.assertEqual(meta['features'][0]['bindings']['x']['scale'], .5)
        self.assertFalse(meta['bindings_partial'])
        self.assertEqual(len(details['changes']['Y']['uses']), 4)
        target['nodes'][0]['params']['points'][1][0] += 1e-14
        with self.assertRaisesRegex(ValueError,'datum-aligned'):
            checked_revision(source, target, edits)
        target['nodes'][0]['params']['points'][2][0] += 1e-14
        self.assertEqual(checked_revision(source, target, edits), details)
        target['nodes'][0]['params']['points'][1][2] += 1e-14
        with self.assertRaisesRegex(ValueError,'differs'):
            checked_revision(source, target, edits)

    def test_exclude_only_unproven_axis_and_keep_other_edits(self):
        source = polyline_pad()
        for key in ('parameter_refs','direct_parameters'):
            del source['nodes'][0][key]['points.2.0']
        _, features, meta, _ = revise_design(source, {'Y':8,'T':6})
        self.assertEqual((features[0].y, features[0].height), (14,6))
        self.assertEqual(meta['untraced_parameters'], ['W'])
        self.assertTrue(meta['bindings_partial'])
        with self.assertRaisesRegex(ValueError,'untracked'):
            revise_design(source, {'W':45,'Y':8})

    def test_reject_crossed_sides_and_reversed_travel_in_both_directions(self):
        for design, changes in [(graph_rectangle(), {'right':-60}), (polyline_pad(), {'W':-60}),
                                (polyline_pad(), {'T':-10}), (polyline_pad(height=-7), {'T':9})]:
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError,'direction changed'):
                revise_design(design, changes)
        self.assertEqual(revise_design(polyline_pad(height=-7), {'T':-9})[1][0].start, -9)
        with self.assertRaises(ValueError):
            revise_design(polyline_pad(), {'W':0})


class DesignRevision(unittest.TestCase):
    def test_combined_argument_rounding_does_not_relax_unedited_geometry(self):
        source, built = reverse_cut(), reverse_cut(feed=3)
        tool = built['nodes'][0]
        tool['params']['height'] += 1e-13
        checked_revision(source, built, {'Feed': 3})
        tool['params']['radius'] += 1e-13
        with self.assertRaisesRegex(ValueError, 'differs'):
            checked_revision(source, built, {'Feed': 3})
        tool['params']['radius'] = 2
        tool['params']['height'] += 1e-7
        with self.assertRaisesRegex(ValueError, 'differs'):
            checked_revision(source, built, {'Feed': 3})

    def test_simultaneous_edits_recompute_each_source_once_in_declared_units(self):
        source, target = reverse_cut(), reverse_cut(1.2, 5, 3)
        before = deepcopy(source)
        changes = {'Feed':3, 'Allowance':5, 'Stock':1.2}
        revised, features, meta, details = revise_design(source, changes)
        self.assertEqual(source, before)
        self.assertEqual(revised, target)
        self.assertEqual(checked_revision(source, target, dict(reversed(list(changes.items())))), details)
        self.assertEqual(details['affected_features'], [0,1])
        self.assertEqual((features[1].start, features[1].height), (16,6))
        self.assertEqual(meta['semantic_limits'][0]['parameter_intervals']['Feed']['upper'], 15.99)
        self.assertEqual(details['changes']['Stock']['unit'], 'cm')
        self.assertEqual(details['changes']['Allowance']['uses'], [
            dict(node='punch', path='height', before_mm=5, after_mm=7),
            dict(node='punch', path='bottom_face_center.2', before_mm=20, after_mm=23),
            dict(node='plate', path='depth', before_mm=16, after_mm=19)])
        self.assertEqual(revise_design(revised, {'Stock':1, 'Allowance':4, 'Feed':2})[0], before)
        with self.assertRaisesRegex(ValueError, 'through condition'):
            revise_design(source, {'Feed':14})

    def test_shared_tool_and_unedited_term_contribute_to_every_instance(self):
        source = shared(20, 12.7)
        source['parameters'][-1].update(unit='in', unit_scale=25.4, value=0.5)
        tool = source['nodes'][2]
        del tool['parameter_scales']
        tool.update(parameter_refs={'radius':['Diameter','Pitch'], 'height':['T','Overrun']},
                    parameter_combinations={'radius':combination(('Diameter',0.5), ('Pitch',0.05), offset=-1),
                                            'height':combination(('T',1), ('Overrun',1))})
        revised, features, meta, details = revise_design(source, {'Pitch':24, 'T':10})
        self.assertEqual([f.x for f in features[1:]], [-24,24])
        for feature in features[1:]:
            self.assertAlmostEqual(feature.size[0], 6.55)
            self.assertEqual(feature.height, 10)
        self.assertEqual(revised['nodes'][2]['params']['height'], 14)
        self.assertEqual(len(details['changes']['Pitch']['uses']), 3)
        self.assertEqual(len(details['changes']['T']['uses']), 2)
        self.assertTrue(meta['bindings_partial'])  # Overrun affects reach but has no native target.
        self.assertEqual(meta['semantic_limits'][0]['parameter_intervals']['Overrun']['lower'], 2)
        self.assertAlmostEqual(revise_design(revised, {'Diameter':0.6})[1][2].size[0], 7.82)

    def test_untraced_or_refs_only_use_blocks_entire_batch(self):
        source = reverse_cut()
        source['nodes'][-1]['untraced_parameters'] = ['Feed']
        with self.assertRaisesRegex(ValueError, 'untracked'):
            revise_design(source, {'Stock':1.1, 'Feed':3})
        del source['nodes'][-1]['untraced_parameters']
        del source['nodes'][0]['parameter_combinations']['height']
        before = deepcopy(source)
        with self.assertRaisesRegex(ValueError, 'unresolved'):
            revise_design(source, {'Stock':1.1, 'Allowance':5})
        self.assertEqual(source, before)
        self.assertEqual(revise_design(source, {'Stock':1.1})[1][1].start, 16)

    def test_rebuild_must_preserve_the_expression_even_when_values_match(self):
        target = reverse_cut(feed=3)
        rule = target['nodes'][0]['parameter_combinations']['height']
        rule['terms'][1]['scale'] = 2
        rule['offset_mm'] -= 3
        with self.assertRaisesRegex(ValueError, 'differs'):
            checked_revision(reverse_cut(), target, {'Feed':3})
        with self.assertRaisesRegex(ValueError, 'do not affect'):
            revise_design(reverse_cut(), {'Stock':1.1, 'Allowance':3, 'Feed':3})

    def test_coaxial_edit_cannot_silently_merge_a_pair_of_pockets(self):
        def double_cut(x):
            plate = node('stock','make_box_rsolid',dict(width=120,height=90,depth=16,bottom_face_center=[0,0,0]))
            drill = node('a','make_cylinder_rsolid',dict(radius=3,height=9,axis=[0,0,1],bottom_face_center=[x,20,0]))
            drill.update(parameter_refs={'bottom_face_center.0':['P']},direct_parameters={'bottom_face_center.0':'P'})
            head = node('b','make_cylinder_rsolid',dict(radius=6,height=4,axis=[0,0,1],bottom_face_center=[20,20,0]))
            design = record(plate,drill,head,node('cut','make_cut_rsolid',dict(tool_count=2),'stock','a','b'))
            design['parameters'] = [dict(name='P',value=x)]
            return design
        with self.assertRaisesRegex(ValueError,'counterbore'):
            checked_revision(double_cut(-20),double_cut(20),{'P':20})

    def test_all_uses_and_edit_history(self):
        source = shared(19, 7)
        before = deepcopy(source)
        info = checked_revision(source, shared(22, 8.5), {'Pitch':22, 'Diameter':8.5})
        self.assertEqual(source, before)
        self.assertEqual(info['affected_features'], [1, 2])
        self.assertEqual(len(info['changes']['Pitch']['uses']), 2)
        self.assertEqual(len(info['changes']['Diameter']['uses']), 1)  # one tool shared by both cuts
        revised, features, _, _ = revise_design(source, {'Width':10.4})
        self.assertEqual(features[0].size[0], 104)
        self.assertEqual(revised['nodes'][0]['params']['width'], 104)
        self.assertEqual(revise_design(revised, {'Width':10})[0], source)

    def test_unresolved_and_unrelated_edits(self):
        source = shared(19, 7)
        with self.assertRaisesRegex(ValueError,'unresolved'):
            revise_design(source, {'T':11})
        source['nodes'][0]['untraced_parameters'] = ['Pitch']
        with self.assertRaisesRegex(ValueError,'untracked'):
            revise_design(source, {'Pitch':22})
        for changes in [{}, {'Pitch':19}, {'Missing':8}, {'Diameter':True}, {'Pitch':float('nan')}]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                revise_design(source, changes)
        with self.assertRaisesRegex(ValueError,'differs'):
            checked_revision(shared(19, 7), shared(22, 9), {'Pitch':22})
        with self.assertRaisesRegex(ValueError,'differs'):
            target = shared(22, 7)
            target['nodes'][0]['label'] = 'unexpected source change'
            checked_revision(shared(19, 7), target, {'Pitch':22})

    def test_units_and_cut_semantics(self):
        stock = node('stock','box',dict(width=70,depth=70,height=12.7))
        stock.update(parameter_refs={'height':['Stock']}, direct_parameters={'height':'Stock'})
        placement = node('position','translate',dict(x=-35,y=-35,z=0),'stock')
        hole = node('drill','cylinder',dict(radius=4,height=25))
        source = record(stock, placement, hole, node('result','cut',{},'position','drill'))
        source['parameters'] = [dict(name='Stock',value=0.5,unit='in',unit_scale=25.4)]
        _, features, metadata, _ = revise_design(source, {'Stock':0.75})
        self.assertAlmostEqual(features[1].height, 19.05)
        self.assertTrue(metadata['features'][1]['through'])
        with self.assertRaisesRegex(ValueError,'through condition'):
            revise_design(source, {'Stock':1.0})


if __name__ == '__main__':
    unittest.main()
