"""Portable adapter tests. No writer checkout, CAD installation or desktop is needed."""
from copy import deepcopy
import hashlib
from itertools import permutations, product
import json
import math
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from independent_design import compile_design
from independent_model import MIN_WEB_MM, SNAP_MM, Feature, checked_build, counterbore, resolve, separate_depths, volume
from independent_step import _expected, walls
from independent_revision import revise_design
from b33_datums import resolve as resolve_datums
from b33_datums_design import skeleton


def node(key, op, args, *inputs):
    return dict(id=key, id_source='name', label=key, op=op, inputs=list(inputs), params=args,
                frame=dict(origin=[0,0,0], x_axis=[1,0,0], y_axis=[0,1,0], z_axis=[0,0,1]),
                parameter_refs={})


def record(*nodes):
    return dict(version=2, engine='GraphSession' if nodes[0]['op'].startswith('make_') else 'Model',
                nodes=list(nodes), parameters=[], root=nodes[-1]['id'])


def centered():
    return [node('raw', 'box', dict(width=100, depth=60, height=9)),
            node('stock', 'translate', dict(x=-50, y=-30, z=0), 'raw')]


def upright_cut():
    blank = node('blank', 'box', dict(width=48, depth=9, height=32))
    blank.update(parameter_refs={'depth':['Gauge']}, direct_parameters={'depth':'Gauge'})
    drill = node('drill', 'cylinder', dict(radius=2, height=14))
    drill['frame'].update(origin=[16,-2,12], y_axis=[0,0,-1], z_axis=[0,1,0])
    cut = node('bore', 'cut', {}, 'blank', 'drill')
    turn = node('turn', 'rotate', dict(origin=[3,6,4], axis=[-1,0,0], degrees=-90), 'bore')
    design = record(blank, drill, cut, turn)
    design['parameters'] = [dict(name='Gauge', value=9)]
    return design


def shared(pitch, diameter):
    raw, stock = centered()
    raw.update(parameter_refs={'width': ['Width'], 'height': ['T']}, direct_parameters={'width': 'Width', 'height': 'T'})
    tool = node('tool', 'cylinder', dict(radius=diameter/2, height=13))
    tool.update(parameter_refs={'radius': ['Diameter'], 'height': ['T','Overrun']},
                parameter_scales={'radius': dict(parameter='Diameter', op='divide', constant=2)})
    left = node('left', 'translate', dict(x=-pitch, y=5, z=-2), 'tool')
    left.update(parameter_refs={'x': ['Pitch']}, parameter_scales={'x': dict(parameter='Pitch', op='multiply', constant=-1)})
    right = node('right', 'translate', dict(x=pitch, y=5, z=-2), 'tool')
    right.update(parameter_refs={'x': ['Pitch']}, direct_parameters={'x': 'Pitch'})
    r = record(raw, stock, tool, left, node('first', 'cut', {}, 'stock', 'left'),
               right, node('second', 'cut', {}, 'first', 'right'))
    r['parameters'] = [dict(name='Width', value=10, unit='cm', unit_scale=10),
                       dict(name='T', value=9), dict(name='Overrun', value=4),
                       dict(name='Pitch', value=pitch), dict(name='Diameter', value=diameter)]
    return r


def combination(*pairs, offset=0):
    return dict(terms=[dict(parameter=name, scale=scale) for name, scale in pairs], offset_mm=offset)


def shared_reach(pitch):
    raw, stock = centered()
    raw['params']['height'] = 20
    raw.update(parameter_refs={'height':['T']}, direct_parameters={'height':'T'})
    tool = node('bit', 'cylinder', dict(radius=2, height=20+pitch))
    tool.update(parameter_refs={'height':['T','P']},
                parameter_combinations={'height':combination(('T',1), ('P',1))})
    move = node('place', 'translate', dict(x=pitch, y=4, z=-5), 'bit')
    move.update(parameter_refs={'x':['P']}, direct_parameters={'x':'P'})
    r = record(tool, raw, stock, move, node('remove', 'cut', {}, 'stock', 'place'))
    r['parameters'] = [dict(name='T', value=20), dict(name='P', value=pitch)]
    return r


def reverse_cut(stock=1, allowance=4, feed=2):
    # The cutter starts 1 mm above the moving top. Its travel shares one stock driver.
    base = node('plate', 'make_box_rsolid', dict(width=80, height=50, depth=10*stock+allowance+2,
                                                bottom_face_center=[1,2,3]))
    base.update(parameter_refs={'depth':['Stock','Allowance']},
                parameter_combinations={'depth':combination(('Stock',1), ('Allowance',1), offset=2)})
    tool = node('punch', 'make_cylinder_rsolid', dict(radius=2, height=allowance+feed-1, axis=[0,0,-1],
                                                    bottom_face_center=[-6,7,10*stock+allowance+6]))
    tool.update(parameter_refs={'height':['Allowance','Feed'], 'bottom_face_center.2':['Stock','Allowance']},
                parameter_combinations={'height':combination(('Allowance',1), ('Feed',1), offset=-1),
                                        'bottom_face_center.2':combination(('Stock',1), ('Allowance',1), offset=6)})
    r = record(tool, base, node('remove', 'make_cut_rsolid', dict(tool_count=1), 'plate', 'punch'))
    r['parameters'] = [dict(name='Stock', value=stock, unit='cm', unit_scale=10, label='Stock thickness'),
                       dict(name='Allowance', value=allowance), dict(name='Feed', value=feed)]
    return r


def graph_rectangle():
    # Mixed orientation and order, with an independently recorded use at each endpoint.
    a, b, c, d = [-7,-4,0], [13,-4,0], [13,6,0], [-7,6,0]
    lines = []
    for key, start, end in [('ab',a,b), ('dc',d,c), ('cb',c,b), ('da',d,a)]:
        line = node(key, 'make_line_redge', dict(start=start.copy(), end=end.copy()))
        line['frame'].update(origin=[4,-3,9], x_axis=[0,1,0], y_axis=[-1,0,0])
        for field, point in line['params'].items():
            if point[0] == b[0]:
                line['parameter_refs'][field+'.0'] = ['right']
                line.setdefault('direct_parameters', {})[field+'.0'] = 'right'
        lines.append(line)
    wire = node('outline', 'make_wire_from_edges_rwire', dict(edge_count=4), *(n['id'] for n in lines))
    face = node('face', 'make_face_from_wire_rface', dict(normal=[0,0,1]), 'outline')
    pad = node('prism', 'make_extrude_rsolid', dict(direction=[0,0,-3], distance=5), 'face')
    design = record(*lines, wire, face, pad)
    design['parameters'] = [dict(name='right', value=13)]
    return design


def clipped_profile():
    circle = node('ring','circle_profile',dict(center=[5,5,-1],normal=[0,0,1],radius=3))
    circle.update(parameter_refs={'radius':['R'],'center.2':['R'],'center.0':['X']},
                  direct_parameters={'radius':'R','center.0':'X'})
    design = record(*centered(), circle, node('tool','extrude',dict(x=0,y=0,z=12),'ring'),
                    node('remove','cut',{},'stock','tool'))
    design['parameters'] = [dict(name='R',value=3),dict(name='X',value=5)]
    return design


class ProfileExtrusions(unittest.TestCase):
    def test_direct_graph_rectangle_uses_local_plane_axes_before_frame(self):
        for shape, axis, sign in product(('make_rectangle_face','make_rectangle_wire'), range(3), (-1,1)):
            normal = [0,0,0]
            normal[axis] = sign
            profile = node('rect',shape,dict(width=26,height=14,center=[1,2,3],normal=normal))
            profile['frame'].update(origin=[5,6,7], x_axis=[0,1,0], y_axis=[-1,0,0])
            profile.update(parameter_refs={'width':['W']}, direct_parameters={'width':'W'})
            prism = node('pad','make_extrude_rsolid',dict(direction=normal,distance=8),'rect')
            prism['frame'].update(x_axis=[0,1,0], y_axis=[-1,0,0])
            design = record(profile, prism)
            design['parameters'] = [dict(name='W',value=26)]
            expected = [Feature('Pad','box',(26,8),14,3,7+4*sign,3),
                        Feature('Pad','box',(8,26),14,3-4*sign,7,3),
                        Feature('Pad','box',(26,14),8,3,7,10 if sign > 0 else 2)]
            with self.subTest(shape=shape, normal=normal):
                features, meta = compile_design(design)
                self.assertEqual(features, [expected[axis]])
                field = 'length' if axis == 1 else 'width'
                self.assertEqual(meta['features'][0]['bindings'][field]['name'], 'W')
                with self.assertRaises(ValueError):
                    revise_design(design, {'W':-60})

    def test_direct_graph_wire_and_face_profiles(self):
        points = [[-12,-7,0],[12,-7,0],[12,7,0],[-12,7,0]]
        outline = node('outline','make_polyline_wire',dict(points=points,closed=True))
        face = node('surface','make_face_from_wire_rface',dict(normal=[0,0,1]),'outline')
        stock = node('stock','make_extrude_rsolid',dict(direction=[0,0,1],distance=6),'surface')
        for op in ('make_circle_face','make_circle_wire'):
            rim = node('rim',op,dict(radius=2,center=[4,1,-3],normal=[0,0,-1]))
            tool = node('drill','make_extrude_rsolid',dict(direction=[0,0,1],distance=12),'rim')
            cut = node('cut','make_cut_rsolid',dict(tool_count=1),'stock','drill')
            cut['role'] = 'hole'
            design = record(outline, face, stock, rim, tool, cut)
            self.assertEqual(compile_design(design)[0],
                             [Feature('Pad','box',(24,14),6),Feature('Pocket','cylinder',(2,),6,4,1)])
            rim['params']['normal'] = [1,0,0]
            with self.assertRaisesRegex(ValueError, 'perpendicular'):
                compile_design(design)

    def test_graph_rectangle_world_extents_and_endpoint_bindings(self):
        design = graph_rectangle()
        features, meta = compile_design(design)
        self.assertEqual(features, [Feature('Pad','box',(10,20),5,3,0,4)])
        pad, = meta['features']
        self.assertEqual((pad['operation_id'], pad['profile_kind'], pad['profile_id']), ('prism','rectangle','face'))
        self.assertEqual(pad['profile_source_ids'], ['face','outline','ab','dc','cb','da'])
        self.assertEqual(pad['bindings']['length']['offset_mm'], 7)
        self.assertEqual(pad['bindings']['y']['scale'], .5)
        self.assertFalse(meta['bindings_partial'])
        revised, changed, _, _ = revise_design(design, {'right':17})
        self.assertEqual(changed, [Feature('Pad','box',(10,24),5,3,2,4)])
        self.assertEqual(revised['nodes'][2]['params']['end'][0], 17)

    def test_inconsistent_endpoint_driver_is_excluded_across_the_part(self):
        design = graph_rectangle()
        design['nodes'][0].update(parameter_refs={}, direct_parameters={})
        design['nodes'][-1].update(parameter_refs={'distance':['right']},
                                  parameter_affines={'distance':dict(parameter='right', scale=1, offset_mm=-8)})
        _, meta = compile_design(design)
        self.assertEqual(meta['untraced_parameters'], ['right'])
        self.assertTrue(meta['bindings_partial'])
        self.assertEqual(meta['features'][0]['bindings'], {})
        with self.assertRaisesRegex(ValueError, 'untracked'):
            revise_design(design, {'right':15})

    def test_corner_conflict_preserves_independent_levels_in_both_directions(self):
        points = [[0,0,0],[24,0,0],[24,18,0],[0,18,0]]
        for start, step in product(range(4), (1,-1)):
            order = [(start + step*i) % 4 for i in range(4)]
            loop = node('loop','polyline',dict(points=[points[i] for i in order],closed=True))
            direct = {f'points.{order.index(i)}.0':name for i,name in [(0,'B'),(1,'A'),(2,'A')]}
            loop.update(parameter_refs={k:[v] for k,v in direct.items()}, direct_parameters=direct)
            design = record(loop, node('pad','extrude',dict(x=0,y=0,z=5),'loop'))
            design['parameters'] = [dict(name='A',value=24),dict(name='B',value=0)]
            with self.subTest(order=order):
                _, meta = compile_design(design)
                self.assertEqual(meta['untraced_parameters'], ['B'])
                bindings = meta['features'][0]['bindings']
                self.assertEqual({k:(v['name'],v['scale']) for k,v in bindings.items()},
                                 {'width':('A',1),'x':('A',.5)})
                self.assertEqual(revise_design(design, {'A':28})[1], [Feature('Pad','box',(28,18),5,14,9)])
                with self.assertRaisesRegex(ValueError, 'untracked'):
                    revise_design(design, {'B':1})

    def test_shared_coordinate_term_survives_a_conflicting_corner_term(self):
        design = graph_rectangle()
        edge = design['nodes'][0]
        edge['parameter_refs']['end.0'] = ['right','extra']
        del edge['direct_parameters']['end.0']
        edge['parameter_combinations'] = {'end.0':combination(('right',1),('extra',1),offset=-2)}
        design['parameters'].append(dict(name='extra',value=2))
        for order in (['ab','dc','cb','da'], ['da','cb','dc','ab']):
            design['nodes'][4]['inputs'] = order
            _, meta = compile_design(design)
            self.assertEqual(meta['untraced_parameters'], ['extra'])
            self.assertEqual(meta['features'][0]['bindings']['length']['name'], 'right')
            self.assertEqual(revise_design(design, {'right':17})[1], [Feature('Pad','box',(10,24),5,3,2,4)])

    def test_clipped_profile_start_blocks_the_same_radius_parameter(self):
        design = clipped_profile()
        features, meta = compile_design(design)
        self.assertEqual(features[1], Feature('Pocket','cylinder',(3,),9,5,5))
        cut = meta['features'][1]
        self.assertTrue(cut['through'] and cut['clipped'])
        self.assertEqual(meta['untraced_parameters'], ['R'])
        self.assertNotIn('radius', cut['bindings'])
        self.assertEqual(cut['bindings']['x']['name'], 'X')
        with self.assertRaisesRegex(ValueError, 'untracked'):
            revise_design(design, {'R':4})
        self.assertEqual(revise_design(design, {'X':8})[1][1].x, 8)

    def test_model_polyline_cutter_and_nested_point_dependencies(self):
        points = [[-6,-3,0],[-6,3,0],[6,3,0],[6,-3,0],[-6,-3,0]]
        path = node('loop','polyline',dict(points=points,closed=False))
        path.update(parameter_refs={'points.2.0':['side']}, direct_parameters={'points.2.0':'side'})
        face = node('surface','face',{},'loop')
        tool = node('tool','extrude',dict(x=0,y=0,z=5),'surface')
        tool.update(parameter_refs={'z':['depth']}, direct_parameters={'z':'depth'})
        design = record(*centered(), path, face, tool, node('window','cut',{},'stock','tool'))
        design['parameters'] = [dict(name='side',value=6),dict(name='depth',value=5)]
        features, meta = compile_design(design)
        self.assertEqual(features[1], Feature('Pocket','box',(12,6),5))
        self.assertEqual(meta['untraced_parameters'], ['side'])
        self.assertEqual(meta['features'][1]['source_bindings']['loop']['parameter_refs'], path['parameter_refs'])
        self.assertEqual(revise_design(design, {'depth':6})[1][1].height, 6)

    def test_model_shared_circle_and_reversed_local_extrusion(self):
        circle = node('ring','circle_profile',dict(center=[2,0,0],normal=[1,0,0],radius=3))
        circle['frame'].update(origin=[0,4,9], x_axis=[0,0,1], z_axis=[-1,0,0])
        circle.update(parameter_refs={'radius':['R']}, direct_parameters={'radius':'R'})
        tool = node('tool','extrude',dict(x=-6,y=0,z=0),'ring')
        tool['frame'] = circle['frame']
        design = record(*centered(), circle, tool,
                        node('left','translate',dict(x=-13,y=0,z=0),'tool'),
                        node('first','cut',{},'stock','left'),
                        node('right','translate',dict(x=17,y=0,z=0),'tool'),
                        node('second','cut',{},'first','right'))
        design['nodes'][-1]['role'] = 'hole'
        design['parameters'] = [dict(name='R',value=3)]
        features, meta = compile_design(design)
        self.assertEqual(features[1:], [Feature('Pocket','cylinder',(3,),4,x,4,5) for x in (-13,17)])
        self.assertEqual([(f['operation_id'],f['source_id'],f['profile_kind'],f['through'],f['clipped'])
                          for f in meta['features'][1:]], [(k,'tool','circle',False,True) for k in ('first','second')])
        self.assertEqual([f.size for f in revise_design(design, {'R':4})[1][1:]], [(4,),(4,)])
        tool.update(parameter_refs={'y':['tilt']}, direct_parameters={'y':'tilt'})
        design['parameters'].append(dict(name='tilt',value=0))
        self.assertEqual(compile_design(design)[1]['untraced_parameters'], ['tilt'])

    def test_graph_circle_reverse_pad_and_untraced_control(self):
        edge = node('rim','make_circle_redge',dict(radius=4,normal=[0,0,1],center=[2,8,11]))
        edge.update(parameter_refs={'radius':['R']}, direct_parameters={'radius':'R'})
        wire = node('wire','make_wire_from_edges_rwire',dict(edge_count=1),'rim')
        wire['untraced_parameters'] = ['R']
        design = record(edge, wire, node('pad','make_extrude_rsolid',dict(direction=[0,0,-2],distance=6),'wire'))
        design['parameters'] = [dict(name='R',value=4)]
        features, meta = compile_design(design)
        self.assertEqual(features, [Feature('Pad','cylinder',(4,),6,2,8,5)])
        self.assertEqual(meta['features'][0]['unbound_fields'], ['radius'])

    def test_reject_invalid_loops_and_non_normal_sweeps(self):
        a, b, c, d = [0,0,0], [8,0,0], [8,3,0], [0,3,0]
        for points, closed in [([a,b,c],True), ([a,b,c,d],False), ([a,c,b,d],True),
                               ([a,b,c,[0,3,1e-12]],True), ([a,b,c,b],True),
                               ([a,b,c,[4,4,0],d],True), ([a,b,[8,2,0],[7,3,0]],True)]:
            with self.subTest(points=points), self.assertRaises(ValueError):
                compile_design(record(node('p','polyline',dict(points=points,closed=closed)),
                                      node('e','extrude',dict(x=0,y=0,z=3),'p')))
        for change in [lambda n: n[0].update(op='make_three_point_arc_redge'),
                       lambda n: n[4].update(inputs=['ab','cb','dc','ab']),
                       lambda n: n[4]['params'].update(edge_count=3),
                       lambda n: n[-1]['params'].update(direction=[1,0,0]),
                       lambda n: n[-1]['params'].update(direction=[0,1e-15,1]),
                       lambda n: n[-1]['params'].update(distance=-1),
                       lambda n: n[-1].update(inputs=['ab'])]:
            design = graph_rectangle()
            change(design['nodes'])
            with self.subTest(change=change), self.assertRaises(ValueError):
                compile_design(design)


class IndependentDesign(unittest.TestCase):
    def test_box_frames_match_world_corner_extrema(self):
        box = node('blank', 'box', dict(width=11, depth=17, height=23))
        origin = [5,-8,13]
        for indices in permutations(range(3)):
            for signs in product((-1,1), repeat=3):
                x, y, z = [[sign * int(i == j) for j in range(3)] for i, sign in zip(indices, signs)]
                if [x[1]*y[2]-x[2]*y[1], x[2]*y[0]-x[0]*y[2], x[0]*y[1]-x[1]*y[0]] != z:
                    continue
                box['frame'].update(origin=origin, x_axis=x, y_axis=y, z_axis=z)
                end = [o + 11*a + 17*b + 23*c for o,a,b,c in zip(origin,x,y,z)]
                w, d, h = [abs(a-b) for a,b in zip(origin,end)]
                expected = Feature('Pad','box',(w,d),h,(5+end[0])/2,(-8+end[1])/2,min(13,end[2]))
                with self.subTest(frame=box['frame']):
                    self.assertEqual(compile_design(record(box))[0], [expected])

    def test_sideways_assembly_preserves_history_reach_and_reference_planes(self):
        design = upright_cut()
        features, meta = compile_design(design)
        self.assertEqual(features, [Feature('Pad','box',(48,32),9,24,-6,-2),
                                    Feature('Pocket','cylinder',(2,),9,16,-2,-2)])
        self.assertEqual(meta['semantic_limits'][0]['tool_z_mm'], [-4,10])
        self.assertEqual(meta['sources'], {n['id']: n for n in design['nodes']})
        self.assertEqual([e['transform_ids'] for e in meta['features']], [['turn'], ['turn']])
        self.assertEqual([e['bindings']['height']['name'] for e in meta['features']], ['Gauge','Gauge'])
        _, changed, proof, _ = revise_design(design, {'Gauge':11})
        self.assertEqual([f.height for f in changed], [11,11])
        (_, refs), = resolve_datums(skeleton(changed, proof))
        self.assertEqual([r.name for r in refs if r.kind == 'line'], ['blank axis','drill axis'])
        self.assertEqual([r.key for r in refs if r.kind == 'line'], ['turn/blank.axis','bore/turn/drill.axis'])
        self.assertEqual([r.shape[0] for r in refs if r.kind == 'plane'], [(24,-6,9),(16,-2,9)])
        self.assertEqual(len({r.key for r in refs}), len(refs))
        with self.assertRaisesRegex(ValueError, 'vertical'):
            compile_design(record(design['nodes'][1]))

    def test_y_rotation_and_reflection_rebase_graph_box_drivers(self):
        blank = node('blank', 'make_box_rsolid', dict(width=18,height=26,depth=7,bottom_face_center=[5,4,3]))
        blank.update(parameter_refs={'width':['W'],'depth':['D']}, direct_parameters={'width':'W','depth':'D'})
        turn = node('turn', 'make_rotate_rshape', dict(origin=[2,1,4],axis=[0,1,0],angle=90), 'blank')
        flip = node('flip', 'make_mirror_rshape', dict(plane_origin=[6,0,0],plane_normal=[1,0,0]), 'turn')
        design = record(blank,turn,flip)
        design['parameters'] = [dict(name='W',value=18),dict(name='D',value=7)]
        features, meta = compile_design(design)
        self.assertEqual(features, [Feature('Pad','box',(7,26),18,7.5,4,-8)])
        bindings = meta['features'][0]['bindings']
        self.assertEqual(bindings['x'], dict(name='D',unit_scale=1,scale=-.5,offset_mm=11))
        self.assertEqual(bindings['start'], dict(name='W',unit_scale=1,scale=-.5,offset_mm=1))

    def test_unknown_operation_dependency_removes_a_partial_root_not_the_geometry(self):
        record = shared(20, 9)
        original = compile_design(record)[0]
        record['nodes'][-1]['untraced_parameters'] = ['Width']
        features, metadata = compile_design(record)
        self.assertEqual(features, original)
        self.assertTrue(metadata['bindings_partial'])
        self.assertEqual(metadata['untraced_parameters'], ['Width'])
        self.assertNotIn('width', metadata['features'][0]['bindings'])
        self.assertIn('height', metadata['features'][0]['bindings'])
        record['nodes'][-1]['untraced_parameters'] = ['absent']
        with self.assertRaises(ValueError):
            compile_design(record)

    def test_shared_tool_and_edited_named_parameters(self):
        for pitch, diameter in [(20, 9), (25, 12)]:
            r = shared(pitch, diameter)
            before = deepcopy(r)
            features, sidecar = compile_design(r)
            self.assertEqual(r, before)
            self.assertEqual(features, [Feature('Pad','box',(100,60),9),
                                        Feature('Pocket','cylinder',(diameter/2,),9,-pitch,5),
                                        Feature('Pocket','cylinder',(diameter/2,),9,pitch,5)])
            self.assertEqual(features, resolve(sidecar['native_tree']))
            self.assertEqual(json.loads(json.dumps(sidecar, allow_nan=False)), sidecar)
            self.assertFalse(sidecar['native_constraints'])
            base, left, right = sidecar['features']
            self.assertEqual(base['bindings']['width'], dict(name='Width', unit_scale=10, scale=1))
            self.assertEqual(left['transform_ids'], ['left'])
            self.assertEqual(right['transform_ids'], ['right'])
            self.assertEqual([left['operation_id'], right['operation_id']], ['first', 'second'])
            for sign, edit in [(-1,left), (1,right)]:
                self.assertEqual(edit['source_id'], 'tool')
                self.assertTrue(edit['clipped'])
                self.assertEqual(edit['bindings'], dict(height=base['bindings']['height'],
                                                        x=dict(name='Pitch', unit_scale=1, scale=sign),
                                                        radius=dict(name='Diameter', unit_scale=1, scale=0.5)))
                self.assertTrue(edit['through'] and edit['bindings_partial'])
                self.assertEqual(edit['field_parameters']['height'], ['T'])
                self.assertEqual(sidecar['semantic_limits'][edit['index']-1]['parameters'], ['Overrun','T'])
                self.assertEqual(sidecar['semantic_limits'][edit['index']-1]['parameter_intervals'],
                                 {'Overrun': None, 'T': None})
                self.assertNotIn('max_stock_height_mm', sidecar['semantic_limits'][edit['index']-1])
                self.assertEqual(edit['source_bindings']['tool']['parameter_refs']['height'], ['T','Overrun'])
            r['nodes'][2]['parameter_scales']['radius']['constant'] = 7
            self.assertEqual(left['source_bindings']['tool']['parameter_scales']['radius']['constant'], 2)

    def test_graph_local_axes_and_reversed_blind_cutter(self):
        base = node('base', 'make_box_rsolid', dict(width=60,height=100,depth=10,bottom_face_center=[0,0,0]))
        base['frame'].update(x_axis=[0,1,0], y_axis=[-1,0,0])
        base.update(parameter_refs={'width':['width']}, direct_parameters={'width':'width'})
        tool = node('drill', 'make_cylinder_rsolid', dict(radius=3,height=13,axis=[0,0,-2],bottom_face_center=[0,0,6]))
        tool.update(parameter_refs={'bottom_face_center.2':['depth']}, direct_parameters={'bottom_face_center.2':'depth'})
        move = node('shift', 'make_translate_rshape', dict(vector=[4,12,0]), 'drill')
        move['frame'].update(origin=[90,20,30], x_axis=[0,1,0], y_axis=[-1,0,0])
        move.update(parameter_refs={'vector.1':['offset']}, direct_parameters={'vector.1':'offset'})
        r = record(base, tool, move, node('bore','make_cut_rsolid',dict(tool_count=1),'base','shift'))
        r['parameters'] = [dict(name='width',value=60), dict(name='depth',value=6), dict(name='offset',value=12)]
        features, meta = compile_design(r)
        self.assertEqual(features, [Feature('Pad','box',(100,60),10), Feature('Pocket','cylinder',(3,),6,-12,4)])
        self.assertEqual(meta['features'][0]['bindings']['length']['name'], 'width')
        self.assertEqual(meta['features'][1]['bindings']['height']['name'], 'depth')
        self.assertEqual(meta['features'][1]['bindings']['x']['scale'], -1)

    def test_grouped_counterbore_and_centered_boss(self):
        tool = node('pilot','cylinder',dict(radius=3,height=7))
        head = node('head','cylinder',dict(radius=6,height=4))
        group = node('both','union',{},'head','pilot')
        at = node('position','translate',dict(x=16,y=-4,z=-1),'both')
        r = record(*centered(), tool, head, group, at, node('cut','cut',{},'stock','position'))
        features, info = compile_design(r)
        self.assertEqual(features[1:], [Feature('Pocket','cylinder',(6,),3,16,-4), Feature('Pocket','cylinder',(3,),6,16,-4)])
        self.assertEqual([f['source_id'] for f in info['features']], ['raw','head','pilot'])
        self.assertEqual(info['features'][2]['operation_id'], 'cut')
        self.assertEqual(info['features'][2]['group_ids'], ['both'])
        boss = node('boss','box',dict(width=30,depth=18,height=4))
        top = node('top','translate',dict(x=-15,y=-9,z=9),'boss')
        pads, _ = compile_design(record(*centered(),boss,top,node('add','union',{},'stock','top')))
        self.assertEqual(pads[1], Feature('Pad','box',(30,18),4,start=9))

    def test_quarter_turn_mirror_and_scale_retain_only_exact_drivers(self):
        r = shared(20, 10)
        turn = node('turn', 'rotate', dict(degrees=90,axis=[0,0,1],origin=[0,0,0]), 'second')
        mirror = node('reflect', 'mirror', dict(normal=[0,1,0],origin=[0,0,0]), 'turn')
        scale = node('grow', 'scale', dict(factor=2,center=[0,0,0]), 'reflect')
        r['nodes'].extend([turn,mirror,scale])
        r['root'] = 'grow'
        features, info = compile_design(r)
        self.assertEqual(features[0].size, (120,200))
        self.assertEqual(features[1], Feature('Pocket','cylinder',(10,),18,-10,40))
        self.assertEqual(info['features'][1]['bindings']['y']['scale'], 2)
        self.assertEqual(info['features'][1]['bindings']['radius']['scale'], 1)
        self.assertNotIn('x', info['features'][1]['bindings'])

    def test_clipped_length_is_partial_but_fixed_frame_offset_is_affine(self):
        r = shared(20, 9)
        r['nodes'][2]['parameter_refs']['height'] = ['Length']
        r['nodes'][2]['direct_parameters'] = {'height': 'Length'}
        r['parameters'].append(dict(name='Length',value=13))
        r['nodes'][2]['frame']['origin'][0] = 4
        _, info = compile_design(r)
        left = info['features'][1]
        self.assertEqual(left['values_mm']['x'], -16)
        self.assertEqual(left['source_bindings']['tool']['direct_parameters']['height'], 'Length')
        self.assertEqual(left['bindings']['height'], info['features'][0]['bindings']['height'])
        self.assertEqual(left['bindings']['x'], dict(name='Pitch', unit_scale=1, scale=-1, offset_mm=4))
        self.assertEqual(left['unbound_fields'], [])
        self.assertEqual(info['semantic_limits'][0]['parameters'], ['Length','T'])
        self.assertTrue(left['bindings_partial'])
        self.assertTrue(info['bindings_partial'])

    def test_affine_unit_conversion_shared_instances_and_offsets(self):
        for d in (0.3, 0.4):
            r = shared(20, 9)
            tool = r['nodes'][2]
            r['parameters'][-1].update(value=d, unit='in', unit_scale=25.4)
            radius = d*25.4/2 + 1.25
            tool['params']['radius'] = math.nextafter(radius, math.inf)
            del tool['parameter_scales']
            tool['parameter_affines'] = {'radius': dict(parameter='Diameter', scale=0.5, offset_mm=1.25)}
            left = r['nodes'][3]
            del left['parameter_scales']
            left.update(parameter_affines={'x': dict(parameter='Pitch', scale=-1, offset_mm=3)})
            left['params']['x'] = -17
            tool['frame']['origin'][0] = 2
            r['nodes'].append(node('grow','scale',dict(factor=2,center=[0,0,0]),'second'))
            r['root'] = 'grow'
            features, meta = compile_design(r)
            self.assertEqual([f.x for f in features[1:]], [-30, 44])
            self.assertEqual(meta['features'][1]['bindings']['x'], dict(name='Pitch', unit_scale=1, scale=-2, offset_mm=10))
            for edit in meta['features'][1:]:
                self.assertEqual(edit['bindings']['radius'], dict(name='Diameter', unit_scale=25.4, scale=1, offset_mm=2.5))
                self.assertAlmostEqual(edit['values_mm']['radius'], radius*2)
                self.assertEqual(edit['source_bindings']['tool']['parameter_affines'], tool['parameter_affines'])
            tool['parameter_affines']['radius']['scale'] = 0
            self.assertEqual(meta['features'][1]['source_bindings']['tool']['parameter_affines']['radius']['scale'], 0.5)

    def test_upper_entry_affine_floor_and_stock_depth(self):
        for floor in (4, 6):
            drill = node('drill','cylinder',dict(radius=3,height=10))
            move = node('move','translate',dict(x=-7,y=8,z=floor),'drill')
            move.update(parameter_refs={'z':['D']}, parameter_affines={'z':dict(parameter='D',scale=-1,offset_mm=9)})
            r = record(*centered(), drill, move, node('cut','cut',{},'stock','move'))
            r['parameters'] = [dict(name='D',value=(9-floor)/10,unit='cm',unit_scale=10)]
            features, meta = compile_design(r)
            self.assertEqual(features[1], Feature('Pocket','cylinder',(3,),9-floor,-7,8,floor))
            self.assertEqual(resolve(meta['native_tree']), features)
            edit = meta['features'][1]
            self.assertEqual(edit['values_mm']['start'], floor)
            self.assertEqual(edit['bindings']['start'], dict(name='D', unit_scale=10, scale=-1, offset_mm=9))
            self.assertEqual(edit['bindings']['height'], dict(name='D', unit_scale=10, scale=1))
            self.assertTrue(edit['clipped'])
            self.assertTrue(meta['bindings_partial'])
            self.assertEqual(meta['semantic_limits'][0]['conditional_reach_parameters'], ['D'])

    def test_reverse_upper_entry_cancels_shared_top_only_with_matching_drivers(self):
        base = node('base','make_box_rsolid',dict(width=60,height=50,depth=10,bottom_face_center=[0,0,0]))
        base.update(parameter_refs={'depth':['T']}, direct_parameters={'depth':'T'})
        tool = node('drill','make_cylinder_rsolid',dict(radius=2,height=4,axis=[0,0,-1],bottom_face_center=[1,2,10]))
        tool.update(parameter_refs={'height':['D'],'bottom_face_center.2':['T']},
                    direct_parameters={'height':'D','bottom_face_center.2':'T'})
        r = record(base, tool, node('cut','make_cut_rsolid',dict(tool_count=1),'base','drill'))
        r['parameters'] = [dict(name='T',value=10),dict(name='D',value=4)]
        features, meta = compile_design(r)
        self.assertEqual(features[1], Feature('Pocket','cylinder',(2,),4,1,2,6))
        edit = meta['features'][1]
        self.assertFalse(edit['clipped'])
        self.assertEqual(edit['bindings'], dict(height=dict(name='D', unit_scale=1, scale=1),
                                                start=dict(terms=[dict(name='T', unit_scale=1, scale=1),
                                                                  dict(name='D', unit_scale=1, scale=-1)], offset_mm=0)))
        self.assertEqual(edit['unbound_fields'], [])
        self.assertFalse(edit['bindings_partial'])
        intervals = meta['semantic_limits'][0]['parameter_intervals']
        self.assertEqual(intervals['T'], dict(unit='mm', lower=4+MIN_WEB_MM, upper=None,
                                              lower_inclusive=True, upper_inclusive=False))
        self.assertEqual(intervals['D'], dict(unit='mm', lower=SNAP_MM, upper=10-MIN_WEB_MM,
                                              lower_inclusive=False, upper_inclusive=True))
        # Matching the top by value alone does not establish a shared T driver.
        del tool['direct_parameters']['bottom_face_center.2'], tool['parameter_refs']['bottom_face_center.2']
        _, meta = compile_design(r)
        self.assertEqual(meta['features'][1]['bindings'], dict(
            start=dict(name='D', unit_scale=1, scale=-1, offset_mm=10),
            height=dict(terms=[dict(name='T', unit_scale=1, scale=1), dict(name='D', unit_scale=1, scale=1)],
                        offset_mm=-10)))
        self.assertEqual(meta['features'][1]['unbound_fields'], [])

        tool['direct_parameters']['bottom_face_center.2'] = 'T'
        tool['parameter_refs']['bottom_face_center.2'] = ['T']
        tool['params']['height'] = r['parameters'][1]['value'] = 0.1
        features, meta = compile_design(r)
        self.assertEqual(features[1].height, 10-9.9)
        self.assertEqual(meta['features'][1]['bindings']['height']['name'], 'D')

    def test_mixed_units_shared_terms_and_reverse_cut_intervals(self):
        design = reverse_cut()
        features, meta = compile_design(design)
        self.assertEqual(features[1], Feature('Pocket','cylinder',(2,),4,-6,7,15))
        base, cut = meta['features']
        stock = dict(name='Stock', unit_scale=10, scale=1)
        allowance = dict(name='Allowance', unit_scale=1, scale=1)
        self.assertEqual(base['bindings']['height'], dict(terms=[stock, allowance], offset_mm=2))
        self.assertEqual(cut['bindings']['start'], dict(terms=[stock, dict(name='Feed', unit_scale=1, scale=-1)], offset_mm=7))
        self.assertEqual(cut['bindings']['height'], dict(terms=[allowance, dict(name='Feed', unit_scale=1, scale=1)], offset_mm=-2))
        self.assertFalse(meta['bindings_partial'])
        self.assertEqual(cut['source_bindings']['punch']['parameter_combinations'], design['nodes'][0]['parameter_combinations'])
        self.assertEqual(meta['semantic_limits'][0]['parameter_intervals'], {
            'Stock': dict(unit='cm', lower=(MIN_WEB_MM-2)/10, upper=None, lower_inclusive=True, upper_inclusive=False),
            'Allowance': dict(unit='mm', lower=SNAP_MM, upper=None, lower_inclusive=False, upper_inclusive=False),
            'Feed': dict(unit='mm', lower=SNAP_MM-2, upper=14-MIN_WEB_MM, lower_inclusive=False, upper_inclusive=True)})
        self.assertEqual(json.loads(json.dumps(meta, allow_nan=False)), meta)

    def test_corner_shift_mirror_and_scale_combine_each_source_once(self):
        raw, shift = centered()
        raw.update(parameter_refs={'width':['Width','Trim']},
                   parameter_combinations={'width':combination(('Width',1), ('Trim',-2), offset=12)})
        shift.update(parameter_refs={'x':['Trim','Width']},
                     parameter_combinations={'x':combination(('Trim',2), ('Width',-0.5), offset=-12)})
        mirror = node('across', 'mirror', dict(origin=[4,0,0],normal=[-1,0,0]), 'stock')
        mirror.update(parameter_refs={'origin.0':['Width','Trim']},
                      parameter_combinations={'origin.0':combination(('Width',0.1), ('Trim',-1))})
        grow = node('factor', 'scale', dict(center=[4,0,0],factor=2), 'across')
        r = record(raw, shift, mirror, grow)
        r['parameters'] = [dict(name='Width', value=10, unit='cm', unit_scale=10), dict(name='Trim', value=6)]
        features, meta = compile_design(r)
        self.assertEqual(features[0], Feature('Pad','box',(200,120),18,12))
        self.assertEqual(meta['features'][0]['bindings']['x'], dict(
            terms=[dict(name='Width', unit_scale=10, scale=0.4), dict(name='Trim', unit_scale=1, scale=-6)], offset_mm=8))
        self.assertFalse(meta['bindings_partial'])
        r['nodes'], r['root'] = [raw, shift], 'stock'
        edit = compile_design(r)[1]['features'][0]
        self.assertEqual(edit['bindings']['x'], dict(name='Trim', scale=1, unit_scale=1, offset_mm=-6))
        self.assertEqual(edit['field_parameters']['x'], ['Trim'])

    def test_partial_dependencies_never_become_shortened_combinations(self):
        r = reverse_cut()
        r['nodes'][-1]['untraced_parameters'] = ['Stock']
        _, meta = compile_design(r)
        base, cut = meta['features']
        self.assertTrue(meta['bindings_partial'])
        self.assertEqual(base['unbound_fields'], ['height'])
        self.assertEqual(cut['unbound_fields'], ['start'])
        self.assertNotIn('start', cut['bindings'])
        self.assertEqual(cut['field_parameters']['start'], ['Feed','Stock'])
        self.assertIsNone(meta['semantic_limits'][0]['parameter_intervals']['Stock'])
        self.assertIn('height', cut['bindings'])
        r = reverse_cut()
        del r['nodes'][0]['parameter_combinations']['height']
        r['parameters'][2].update(unit='deg')
        _, meta = compile_design(r)
        cut = meta['features'][1]
        self.assertTrue(cut['bindings_partial'])
        self.assertEqual(set(cut['unbound_fields']), {'height','start'})
        self.assertEqual(cut['field_parameters']['start'], ['Allowance','Feed','Stock'])
        self.assertEqual(cut['bindings'], {})
        self.assertIsNone(meta['semantic_limits'][0]['parameter_intervals']['Feed'])

    def test_cancelled_transform_does_not_turn_rounding_into_an_offset(self):
        raw, shift = centered()
        raw['params']['width'] = math.nextafter(100, math.inf)
        raw.update(parameter_refs={'width':['W','Gap']},
                   parameter_combinations={'width':combination(('W',1), ('Gap',-2), offset=12)})
        shift.update(parameter_refs={'x':['W','Gap']},
                     parameter_combinations={'x':combination(('W',-0.5), ('Gap',1), offset=-6)})
        move = node('move','translate',dict(x=6,y=0,z=0),'stock')
        move.update(parameter_refs={'x':['Gap']}, direct_parameters={'x':'Gap'})
        r = record(raw, shift, move)
        r['parameters'] = [dict(name='W', value=100), dict(name='Gap', value=6)]
        edit = compile_design(r)[1]['features'][0]
        self.assertEqual(edit['bindings']['x'], dict(name='Gap', unit_scale=1, scale=1))

    def test_combinations_require_complete_ordered_length_evidence(self):
        for change in (
            lambda n: n.update(parameter_combinations=None),
            lambda n: n.update(direct_parameters={'depth':'Stock'}),
            lambda n: n.update(parameter_refs={}),
            lambda n: n['parameter_refs']['depth'].reverse(),
            lambda n: n['parameter_refs'].update(depth=['Stock','Stock']),
            lambda n: n['parameter_refs'].update(depth=['Stock','Missing']),
            lambda n: n['parameter_combinations'].update(width=combination(('Stock',1), ('Allowance',1))),
            lambda n: n['parameter_combinations']['depth'].pop('offset_mm'),
            lambda n: n['parameter_combinations']['depth'].update(extra=1),
            lambda n: n['parameter_combinations']['depth'].update(offset_mm=True),
            lambda n: n['parameter_combinations']['depth'].update(offset_mm=float('inf')),
            lambda n: n['parameter_combinations']['depth']['terms'].pop(),
            lambda n: n['parameter_combinations']['depth']['terms'][1].update(parameter='Stock'),
            lambda n: n['parameter_combinations']['depth']['terms'][1].update(scale=0),
            lambda n: n['parameter_combinations']['depth']['terms'][1].update(scale=True),
            lambda n: n['parameter_combinations']['depth']['terms'][1].update(scale=float('nan')),
            lambda n: n['parameter_combinations']['depth']['terms'][1].update(extra=0),
            lambda n: n['params'].update(depth=16.001),
        ):
            r = reverse_cut()
            change(r['nodes'][1])
            with self.subTest(change=change), self.assertRaises(ValueError):
                compile_design(r)
        for unit, scale in [('deg',1), ('ft',1)]:
            r = reverse_cut()
            r['parameters'][2].update(unit=unit, unit_scale=scale)
            with self.assertRaisesRegex(ValueError, 'unit scale'):
                compile_design(r)

    def test_combination_arity_and_cancellation_tolerance(self):
        for count in (1, 2, 16, 17):
            raw, shift = centered()
            r = record(raw, shift)
            names = [f'p{i}' for i in range(count)]
            r['parameters'] = [dict(name=name, value=10000) for name in names]
            terms = [(name, 1 if i % 2 == 0 else -1) for i, name in enumerate(names)]
            rule = combination(*terms, offset=100-(count%2)*10000)
            raw.update(parameter_refs={'width':names}, parameter_combinations={'width':rule})
            if count in (1, 17):
                with self.assertRaises(ValueError):
                    compile_design(r)
                continue
            raw['params']['width'] = 100+1e-8
            binding = compile_design(r)[1]['features'][0]['bindings']['width']
            self.assertEqual([term['name'] for term in binding['terms']], names)
            raw['params']['width'] = 100+1e-6
            with self.assertRaisesRegex(ValueError, 'disagrees'):
                compile_design(r)

    def test_boss_support_compares_coefficients_independently_of_reference_order(self):
        base = node('block','make_box_rsolid',dict(width=60,height=42,depth=15,bottom_face_center=[0,0,0]))
        base.update(parameter_refs={'depth':['a','b']},
                    parameter_combinations={'depth':combination(('a',1), ('b',2))})
        boss = node('pad','make_box_rsolid',dict(width=21,height=13,depth=4,bottom_face_center=[0,0,15]))
        boss.update(parameter_refs={'bottom_face_center.2':['b','a']},
                    parameter_combinations={'bottom_face_center.2':combination(('b',2), ('a',1))})
        r = record(base, boss, node('join','make_union_rsolid',dict(input_count=2),'block','pad'))
        r['parameters'] = [dict(name='a',value=5), dict(name='b',value=5)]
        _, meta = compile_design(r)
        self.assertTrue(meta['semantic_limits'][0]['source_tracks_support'])
        self.assertFalse(meta['bindings_partial'])
        boss['parameter_combinations']['bottom_face_center.2'] = combination(('b',1), ('a',2))
        _, meta = compile_design(r)
        self.assertFalse(meta['semantic_limits'][0]['source_tracks_support'])
        self.assertEqual(meta['features'][1]['unbound_fields'], ['start'])
        self.assertEqual(meta['features'][1]['field_parameters']['start'], ['a','b'])

    def test_length_combination_cannot_drive_orientation_or_scale(self):
        r = reverse_cut()
        tool = r['nodes'][0]
        tool['parameter_refs']['axis.2'] = ['Feed','Allowance']
        tool['parameter_combinations']['axis.2'] = combination(('Feed',0.5), ('Allowance',-0.5))
        with self.assertRaisesRegex(ValueError, 'fixed axis'):
            compile_design(r)
        scale = node('scale', 'scale', dict(factor=2,center=[0,0,0]), 'stock')
        scale.update(parameter_refs={'factor':['Allowance','Feed']},
                     parameter_combinations={'factor':combination(('Allowance',1), ('Feed',-1))})
        with self.assertRaisesRegex(ValueError, 'fixed positive scale'):
            compile_design(dict(record(*centered(), scale), parameters=r['parameters']))

    def test_feet_and_reference_only_source_are_distinguished(self):
        r = shared(20,9)
        r['parameters'][-1].update(value=0.025, unit='ft', unit_scale=304.8)
        tool = r['nodes'][2]
        del tool['parameter_scales']
        tool['parameter_affines'] = {'radius': dict(parameter='Diameter',scale=0.5,offset_mm=0.69)}
        tool['parameter_refs']['height'] = ['Diameter']
        _, meta = compile_design(r)
        edit = meta['features'][1]
        self.assertEqual(edit['bindings']['radius'], dict(name='Diameter', unit_scale=304.8, scale=0.5, offset_mm=0.69))
        self.assertTrue(edit['bindings_partial'])
        self.assertEqual(edit['bindings']['height']['name'], 'T')
        r['parameters'][-1].update(unit='deg', unit_scale=1)
        with self.assertRaisesRegex(ValueError, 'unit scale'):
            compile_design(r)

    def test_rejects_inconsistent_affines_and_tiny_false_zero(self):
        for rule in [None, dict(parameter='Pitch',scale=1,offset_mm=0),
                     dict(parameter='Diameter',scale=0,offset_mm=4.5),
                     dict(parameter='Diameter',scale=0.5,offset_mm=1e-7),
                     dict(parameter='Diameter',scale=False,offset_mm=4.5),
                     dict(parameter='Diameter',scale=1,offset_mm=float('inf')),
                     dict(parameter='Diameter',scale=0.5,offset_mm=0,other=0)]:
            r = shared(20,9)
            del r['nodes'][2]['parameter_scales']
            r['nodes'][2]['parameter_affines'] = {'radius': rule}
            with self.subTest(rule=rule), self.assertRaises(ValueError):
                compile_design(r)
        r = shared(20,9)
        r['nodes'][2]['parameter_affines'] = {'radius':dict(parameter='Diameter',scale=0.5,offset_mm=0)}
        with self.assertRaisesRegex(ValueError, 'binding paths'):
            compile_design(r)
        r = shared(20,9)
        r['nodes'][3]['params']['x'] = 1e-16
        del r['nodes'][3]['parameter_scales']
        r['nodes'][3]['parameter_affines'] = {'x':dict(parameter='Pitch',scale=1,offset_mm=-20)}
        with self.assertRaisesRegex(ValueError, 'disagrees'):
            compile_design(r)

    def test_preserves_cut_order_without_fixed_hole_count_and_checks_intersections(self):
        drill = node('drill','cylinder',dict(radius=0.5,height=9))
        nodes = [*centered(), drill]
        previous = 'stock'
        for i in range(8):
            nodes.append(node(f'p{i}','translate',dict(x=-35+i*10,y=15,z=0),'drill'))
            nodes.append(node(f'c{i}','cut',{},previous,f'p{i}'))
            previous = f'c{i}'
        features, _ = compile_design(record(*nodes))
        self.assertEqual([f.x for f in features[1:]], list(range(-35,36,10)))
        recess = node('rect','box',dict(width=20,depth=18,height=3))
        at = node('at','translate',dict(x=-10,y=-9,z=0),'rect')
        r = record(*nodes[:5], recess, at, node('cut','cut',{},'c0','at'))
        features, _ = compile_design(r)
        self.assertEqual([f.profile for f in features], ['box','cylinder','box'])
        nodes[3]['params'].update(x=0,y=0)
        with self.assertRaisesRegex(ValueError, 'Intersecting'):
            compile_design(r)
        nodes[3]['params'].update(x=20,z=6)
        with self.assertRaisesRegex(ValueError, 'Upper entry'):
            compile_design(r)
        drill['params']['height'] = 1
        with self.assertRaisesRegex(ValueError, 'enter the stock'):
            compile_design(record(*nodes[:5]))

    def test_world_placement_preserves_translated_blank_and_both_entries(self):
        for z in (-5, 17):
            base = node('base','make_box_rsolid',dict(width=60,height=40,depth=12,bottom_face_center=[100,-80,z]))
            base.update(parameter_refs={'bottom_face_center.2':['Z']}, direct_parameters={'bottom_face_center.2':'Z'})
            lower = node('lower','make_cylinder_rsolid',dict(radius=2,height=4,axis=[0,0,1],bottom_face_center=[80,-80,z-1]))
            lower.update(parameter_refs={'height':['Depth'],'bottom_face_center.2':['Z']},
                         direct_parameters={'height':'Depth'},
                         parameter_affines={'bottom_face_center.2':dict(parameter='Z',scale=1,offset_mm=-1)})
            upper = node('upper','make_cylinder_rsolid',dict(radius=3,height=10,axis=[0,0,1],bottom_face_center=[120,-85,z+5]))
            upper.update(parameter_refs={'bottom_face_center.2':['Z']},
                         parameter_affines={'bottom_face_center.2':dict(parameter='Z',scale=1,offset_mm=5)})
            through = node('through','make_cylinder_rsolid',dict(radius=1,height=14,axis=[0,0,-1],bottom_face_center=[100,-80,z+13]))
            r = record(base,lower,upper,through,node('cut','make_cut_rsolid',dict(tool_count=3),'base','lower','upper','through'))
            r['parameters'] = [dict(name='Z',value=z),dict(name='Depth',value=4)]
            features, meta = compile_design(r)
            self.assertEqual(features,[Feature('Pad','box',(60,40),12,100,-80,z),
                                       Feature('Pocket','cylinder',(2,),3,80,-80,z),
                                       Feature('Pocket','cylinder',(3,),7,120,-85,z+5),
                                       Feature('Pocket','cylinder',(1,),12,100,-80,z)])
            self.assertEqual(features, resolve(meta['native_tree']))
            pad, low, high, full = meta['features']
            for edit in (pad, low, full):
                self.assertEqual(edit['bindings']['start'],dict(name='Z',unit_scale=1,scale=1))
            self.assertEqual(low['bindings']['height'],dict(name='Depth',unit_scale=1,scale=1,offset_mm=-1))
            self.assertEqual(high['bindings']['start'],dict(name='Z',unit_scale=1,scale=1,offset_mm=5))
            self.assertEqual(high['values_mm']['start'],z+5)
            self.assertNotIn('height', high['bindings'])
            self.assertTrue(all(edit['clipped'] for edit in (low, high, full)))
            lower['params']['bottom_face_center'][0] = 72
            with self.assertRaisesRegex(ValueError, 'strictly inside'):
                compile_design(r)

    def test_corner_based_blank_and_shifted_counterbore(self):
        blank = node('raw','box',dict(width=100,depth=60,height=8))
        self.assertEqual(compile_design(record(blank))[0], [Feature('Pad','box',(100,60),8,50,30)])
        pilot = node('pilot','cylinder',dict(radius=2,height=7))
        head = node('head','cylinder',dict(radius=4,height=3))
        group = node('pair','union',{},'pilot','head')
        move = node('place','translate',dict(x=50,y=30,z=0),'pair')
        with self.assertRaisesRegex(ValueError, 'Translated stock'):
            compile_design(record(blank,pilot,head,group,move,node('cut','cut',{},'raw','place')))

    def test_rejects_forged_bindings_dangling_inputs_and_unsupported_stock(self):
        changes = [
            lambda r: r.update(version=1),
            lambda r: r.update(root='first'),
            lambda r: r['parameters'].append(dict(name='T',value=9)),
            lambda r: r['parameters'][0].update(unit_scale=1),
            lambda r: r['nodes'][2]['params'].update(radius=True),
            lambda r: r['nodes'][2]['params'].update(radius=float('nan')),
            lambda r: r['nodes'][2]['params'].update(radius=7),
            lambda r: r['nodes'][2]['parameter_scales']['radius'].update(constant=0),
            lambda r: r['nodes'][2].update(direct_parameters={'radius':'Diameter'}),
            lambda r: r['nodes'][2]['parameter_refs'].update(radius=['T']),
            lambda r: r['nodes'][3].update(inputs=['second']),
            lambda r: r['nodes'][3].update(inputs=['unknown']),
            lambda r: r['nodes'][3].update(id='raw'),
            lambda r: r['nodes'][4].update(op='intersect'),
            lambda r: r['nodes'][4].update(role='boss'),
            lambda r: r['nodes'][1]['params'].update(x=0),
            lambda r: r['nodes'][1]['frame'].update(y_axis=[1,0,0]),
            lambda r: r['nodes'][3]['params'].update(z=9),
            lambda r: r['nodes'][0].update(op='import_step'),
        ]
        for change in changes:
            r = shared(20, 9)
            change(r)
            with self.subTest(change=change), self.assertRaises(ValueError):
                compile_design(r)
        for r in [shared(2,10), shared(49,10)]:
            with self.assertRaises(ValueError):
                compile_design(r)
        placed = record(node('round','cylinder',dict(radius=3,height=4)),
                        node('offset','translate',dict(x=1,y=-7,z=2),'round'))
        self.assertEqual(compile_design(placed)[0], [Feature('Pad','cylinder',(3,),4,1,-7,2)])

    def test_rejects_unbounded_tool_expansion_before_materialization(self):
        nodes = [node('0','cylinder',dict(radius=4,height=8))]
        for i in range(1,80):
            nodes.append(node(str(i),'union',{},str(i-1),str(i-1)))
        with self.assertRaisesRegex(ValueError, 'Expanded design'):
            compile_design(record(*nodes))

    def test_through_depth_follows_stock_only_inside_tool_interval(self):
        for sign in (1,-1):
            base = node('base','make_box_rsolid',dict(width=80,height=45,depth=20,bottom_face_center=[7,2,4]))
            base.update(parameter_refs={'depth':['T']}, direct_parameters={'depth':'T'})
            tool = node('cutting','make_cylinder_rsolid',dict(radius=3,height=60,axis=[0,0,sign],
                                                             bottom_face_center=[12,-2,0 if sign == 1 else 60]))
            r = record(base, tool, node('cut','make_cut_rsolid',dict(tool_count=1),'base','cutting'))
            r['parameters'] = [dict(name='T',value=2,unit='cm',unit_scale=10)]
            for t in (20,30,56,57):
                base['params']['depth'] = t
                r['parameters'][0]['value'] = t/10
                features, meta = compile_design(r)
                cut, limit = meta['features'][1], meta['semantic_limits'][0]
                self.assertEqual(features[1].height, min(t,56))
                self.assertEqual(limit['stock_z_mm'], [4,4+t])
                self.assertEqual(limit['tool_z_mm'], [0,60])
                self.assertEqual(limit['parameters'], ['T'])
                self.assertEqual(cut['through'], t <= 56)
                self.assertEqual(meta['bindings_partial'], t <= 56)
                self.assertEqual(limit['conditional_reach_parameters'], ['T'] if t <= 56 else [])
                if t <= 56:
                    self.assertEqual(limit['kind'], 'through')
                    self.assertEqual(limit['max_stock_height_mm'], 56)
                    self.assertEqual(limit['parameter_intervals']['T'], dict(
                        unit='cm', lower=0, upper=5.6, lower_inclusive=False, upper_inclusive=True))
                    self.assertEqual(cut['bindings']['height'], dict(name='T',unit_scale=10,scale=1))
                else:
                    self.assertEqual(limit['kind'], 'blind_bottom')
                    self.assertNotIn('height', cut['bindings'])
            self.assertEqual(meta['sources'], {n['id']:n for n in r['nodes']})
            base['frame']['origin'][0] = 5
            self.assertEqual(meta['sources']['base']['frame']['origin'][0], 0)

    def test_position_cannot_mask_a_conditional_through_cut(self):
        for pitch in (15, 5, 3):
            features, meta = compile_design(shared_reach(pitch))
            cut, limit = meta['features'][1], meta['semantic_limits'][0]
            self.assertEqual((features[1].x, features[1].height), (pitch, min(20, 15+pitch)))
            self.assertEqual(cut['bindings']['x']['name'], 'P')
            self.assertEqual(cut['bindings_partial'], pitch >= 5)
            self.assertEqual(limit['conditional_reach_parameters'], ['P'] if pitch >= 5 else [])
            if pitch >= 5:
                self.assertEqual(limit['parameter_intervals']['P']['lower'], 5)
                self.assertEqual(cut['bindings']['height']['name'], 'T')
            else:
                self.assertEqual(cut['field_parameters']['height'], ['P','T'])

    def test_untraced_reach_is_not_a_known_clearance_condition(self):
        r = shared_reach(15)
        r['nodes'][3].update(parameter_refs={}, direct_parameters={})
        r['nodes'][0]['untraced_parameters'] = ['P']
        _, meta = compile_design(r)
        self.assertTrue(meta['features'][1]['bindings_partial'])
        self.assertEqual(meta['semantic_limits'][0]['conditional_reach_parameters'], [])
        self.assertIsNone(meta['semantic_limits'][0]['parameter_intervals']['P'])

    def test_through_reach_implied_by_positive_stock_thickness(self):
        r = shared_reach(15)
        tool = r['nodes'][0]
        del tool['parameter_combinations']
        tool['parameter_refs']['height'] = ['T']
        for scale, offset, conditional in [(1, 5, False), (3, 5, False), (3, 4, True), (-1, 45, True)]:
            tool['params']['height'] = 20*scale+offset
            tool['parameter_affines'] = {'height':dict(parameter='T', scale=scale, offset_mm=offset)}
            _, meta = compile_design(r)
            self.assertEqual(meta['bindings_partial'], conditional)
            self.assertEqual(meta['semantic_limits'][0]['conditional_reach_parameters'], ['T'] if conditional else [])

    def test_blind_entry_reach_depends_on_travel_relative_to_stock(self):
        stock = node('base','make_box_rsolid',dict(width=80, height=45, depth=20, bottom_face_center=[0,0,3]))
        tool = node('tool','make_cylinder_rsolid',dict(radius=2, bottom_face_center=[-4,0,13]))
        tool.update(parameter_refs={'bottom_face_center.2':['Level']}, direct_parameters={'bottom_face_center.2':'Level'})
        r = record(stock, tool, node('cut','make_cut_rsolid',dict(tool_count=1),'base','tool'))
        r['parameters'] = [dict(name='Level', value=13)]
        for sign in (-1, 1):
            for travel in (16, 20):
                tool['params'].update(axis=[0,0,sign], height=travel)
                features, meta = compile_design(r)
                self.assertEqual(features[1].height, 10)
                self.assertTrue(meta['bindings_partial'])
                self.assertEqual(meta['semantic_limits'][0]['conditional_reach_parameters'], ['Level'])
                self.assertEqual(meta['features'][1]['bindings']['height']['scale'], -sign)
        # A known floor cannot determine reach when travel also depends on Level by an unknown rule.
        tool['parameter_refs']['height'] = ['Level']
        _, meta = compile_design(r)
        self.assertTrue(meta['bindings_partial'])
        self.assertEqual(meta['semantic_limits'][0]['conditional_reach_parameters'], [])
        self.assertIsNone(meta['semantic_limits'][0]['parameter_intervals']['Level'])

    def test_shortening_tool_and_growing_stock_share_the_through_limit(self):
        raw, stock = centered()
        raw.update(parameter_refs={'height':['T']}, direct_parameters={'height':'T'})
        tool = node('drill','cylinder',dict(radius=4,height=30))
        tool.update(parameter_refs={'height':['T']},
                    parameter_affines={'height':dict(parameter='T',scale=-1,offset_mm=40)})
        move = node('locate','translate',dict(x=7,y=0,z=-2),'drill')
        r = record(tool, raw, stock, move, node('remove','cut',{},'stock','locate'))
        for t in (10,19,25):
            r['parameters'] = [dict(name='T',value=t)]
            raw['params']['height'], tool['params']['height'] = t, 40-t
            features, meta = compile_design(r)
            self.assertEqual(features, resolve(meta['native_tree']))
            self.assertEqual(features[1].height, min(t,38-t))
            limit = meta['semantic_limits'][0]
            self.assertNotIn('max_stock_height_mm', limit)
            self.assertEqual(limit['kind'], 'through' if t <= 19 else 'blind_bottom')
            if t <= 19:
                self.assertEqual(limit['parameter_intervals']['T'], dict(
                    unit='mm', lower=0, upper=19, lower_inclusive=False, upper_inclusive=True))
            else:
                self.assertEqual(limit['parameter_intervals']['T'], dict(
                    unit='mm', lower=(38+MIN_WEB_MM)/2, upper=38-SNAP_MM,
                    lower_inclusive=True, upper_inclusive=False))

    def test_shared_lateral_and_axial_placement_constrains_both_faces(self):
        tool = node('punch','cylinder',dict(radius=2,height=40))
        shift = node('shift','translate',dict(x=10,y=3,z=-10),'punch')
        shift.update(parameter_refs={'x':['P'],'z':['P']}, direct_parameters={'x':'P'},
                     parameter_affines={'z':dict(parameter='P',scale=1,offset_mm=-20)})
        r = record(*centered(),tool,shift,node('cut','cut',{},'stock','shift'))
        for p in (-12,-11,10,20,25):
            r['parameters'] = [dict(name='P',value=p)]
            shift['params'].update(x=p,z=p-20)
            features, meta = compile_design(r)
            self.assertEqual(features[1].x, p)
            limit = meta['semantic_limits'][0]
            self.assertNotIn('max_stock_height_mm', limit)
            if -11 <= p <= 20:
                self.assertEqual(limit['kind'], 'through')
                self.assertEqual(limit['conditional_reach_parameters'], ['P'])
                self.assertEqual(limit['parameter_intervals']['P'], dict(
                    unit='mm', lower=-11, upper=20, lower_inclusive=True, upper_inclusive=True))
            else:
                self.assertEqual(limit['kind'], 'blind_bottom' if p < -11 else 'blind_top')

    def test_translated_stock_against_fixed_reverse_tool(self):
        base = node('blank','make_box_rsolid',dict(width=70,height=40,depth=10,bottom_face_center=[3,-5,4]))
        base.update(parameter_refs={'depth':['T'],'bottom_face_center.2':['B']},
                    direct_parameters={'depth':'T','bottom_face_center.2':'B'})
        drill = node('drill','make_cylinder_rsolid',dict(radius=2,height=8,axis=[0,0,-1],bottom_face_center=[2,3,16]))
        r = record(base,drill,node('cut','make_cut_rsolid',dict(tool_count=1),'blank','drill'))
        r['parameters'] = [dict(name='T',value=1,unit='cm',unit_scale=10),dict(name='B',value=4)]
        _, meta = compile_design(r)
        limit = meta['semantic_limits'][0]
        self.assertEqual(limit['kind'], 'blind_top')
        self.assertEqual(limit['parameter_intervals']['T'], dict(
            unit='cm', lower=(4+SNAP_MM)/10, upper=1.2, lower_inclusive=False, upper_inclusive=True))
        self.assertEqual(limit['parameter_intervals']['B'], dict(
            unit='mm', lower=-2+SNAP_MM, upper=6, lower_inclusive=False, upper_inclusive=True))
        base['params']['depth'], r['parameters'][0]['value'] = 13, 1.3
        with self.assertRaisesRegex(ValueError, 'enter the stock'):
            compile_design(r)
        base['params']['depth'], r['parameters'][0]['value'] = 6, .6
        base['params']['bottom_face_center'][2] = r['parameters'][1]['value'] = 9
        _, meta = compile_design(r)
        limit = meta['semantic_limits'][0]
        self.assertEqual(limit['kind'], 'through')
        self.assertNotIn('max_stock_height_mm', limit)
        self.assertEqual(limit['parameter_intervals']['B'], dict(
            unit='mm', lower=8, upper=10, lower_inclusive=True, upper_inclusive=True))
        base['untraced_parameters'] = ['B']
        self.assertIsNone(compile_design(r)[1]['semantic_limits'][0]['parameter_intervals']['B'])

    def test_boss_world_z_and_support_requires_matching_driver(self):
        base = node('base','make_box_rsolid',dict(width=80,height=52,depth=20,bottom_face_center=[0,0,0]))
        base.update(parameter_refs={'depth':['T']}, direct_parameters={'depth':'T'})
        boss = node('boss','make_box_rsolid',dict(width=23,height=14,depth=9,bottom_face_center=[0,0,20]))
        r = record(base, boss, node('join','make_union_rsolid',dict(input_count=2),'base','boss'))
        r['parameters'] = [dict(name='T',value=20),dict(name='Level',value=20)]
        for driver in (None,'Level','T'):
            if driver:
                boss.update(parameter_refs={'bottom_face_center.2':[driver]},direct_parameters={'bottom_face_center.2':driver})
            features, meta = compile_design(r)
            pad, limit = meta['features'][1], meta['semantic_limits'][0]
            self.assertEqual((features[1].start, features[1].height), (20,9))
            self.assertEqual(pad['values_mm']['start'], 20)
            self.assertIn((11.5,7,29), _expected(features)[1])
            self.assertEqual(limit['source_tracks_support'], driver == 'T')
            self.assertEqual(meta['bindings_partial'], driver != 'T')
            self.assertEqual(pad['unbound_fields'], [] if driver == 'T' else ['start'])
            self.assertEqual('start' in pad['bindings'], driver == 'T')
        boss['untraced_parameters'] = ['Level']
        _, meta = compile_design(r)
        self.assertFalse(meta['semantic_limits'][0]['source_tracks_support'])
        self.assertEqual(meta['untraced_parameters'], ['Level'])
        del boss['untraced_parameters']
        boss['params']['bottom_face_center'][2] = 20.000001
        boss.update(parameter_refs={}, direct_parameters={})
        with self.assertRaisesRegex(ValueError,'stock top'):
            compile_design(r)

    def test_opposed_blind_web_order_and_world_placement(self):
        for z in (0, -17.3, 33.6):
            base = node('base','make_box_rsolid',dict(width=40,height=35,depth=20,bottom_face_center=[9,-7,z]))
            lower = node('lower','make_cylinder_rsolid',dict(radius=3,height=9,axis=[0,0,-1],bottom_face_center=[6,-5,z+8]))
            for offset in (0,1.5):
                for web in (1.25,0.01,0.009999,0,-0.25):
                    upper = node('upper','make_cylinder_rsolid',dict(radius=4,height=13,axis=[0,0,1],
                                                                    bottom_face_center=[6+offset,-5,z+8+web]))
                    for order in (('upper','lower'),('lower','upper')):
                        with self.subTest(z=z, offset=offset, web=web, order=order):
                            r = record(base,lower,upper,node('cut','make_cut_rsolid',dict(tool_count=2),'base',*order))
                            if web < 0.01:
                                with self.assertRaises(ValueError):
                                    compile_design(r)
                                continue
                            features, meta = compile_design(r)
                            a, b = features[1:]
                            self.assertTrue(separate_depths(a.start,a.height,b.start,b.height))
                            self.assertIsNone(counterbore(features))
                            self.assertEqual([e['source_id'] for e in meta['features'][1:]], list(order))
                            self.assertEqual([e['through'] for e in meta['features'][1:]], [False,False])
                            self.assertAlmostEqual(volume(features), 40*35*20-math.pi*(9*8+16*(12-web)))
                            self.assertEqual(len(list(walls(features))), 2)

    def test_decimal_face_and_axis_coincidences_report_only_actual_snaps(self):
        base = node('base','make_box_rsolid',dict(width=40,height=40,depth=.2,bottom_face_center=[0,0,.1]))
        tool = node('drill','make_cylinder_rsolid',dict(radius=1,height=.15,axis=[0,0,1],bottom_face_center=[1,0,.15]))
        r = record(base,tool,node('cut','make_cut_rsolid',dict(tool_count=1),'base','drill'))
        for z, length, sign, kind in [(.15,.15,1,'blind_top'),(.3,.25,-1,'through'),
                                      (.1,.2,1,'through'),(.25,.15,-1,'blind_bottom')]:
            tool['params'].update(bottom_face_center=[1,0,z],height=length,axis=[0,0,sign])
            features, meta = compile_design(r)
            self.assertEqual(meta['semantic_limits'][0]['kind'], kind)
            self.assertEqual(features, resolve(meta['native_tree']))
            if z == .3:
                self.assertEqual(features[1].height,.2)
                self.assertEqual(meta['snaps'][0]['field'],'tool_max_z')
                self.assertGreater(meta['snaps'][0]['delta_mm'],0)
        tool['params'].update(bottom_face_center=[1,0,.3-1e-7],height=.25)
        with self.assertRaisesRegex(ValueError,'less than'):
            compile_design(r)
        for z, sign in ((.3,1),(.1+1e-15,-1)):
            tool['params'].update(bottom_face_center=[1,0,z],axis=[0,0,sign])
            with self.assertRaisesRegex(ValueError,'enter the stock'):
                compile_design(r)

        base['params'].update(bottom_face_center=[0,0,0],depth=8)
        tool['params'].update(bottom_face_center=[.1+.2,0,0],height=6,axis=[0,0,1])
        head = node('head','make_cylinder_rsolid',dict(radius=2,height=3,axis=[0,0,1],bottom_face_center=[.3,0,0]))
        r = record(base,tool,head,node('cut','make_cut_rsolid',dict(tool_count=2),'base','drill','head'))
        features, meta = compile_design(r)
        self.assertIsNotNone(counterbore(features))
        self.assertEqual(meta['snaps'], [dict(feature_index=2,field='x',source_mm=.3,
                                             resolved_mm=.1+.2,delta_mm=(.1+.2)-.3)])
        head['params']['bottom_face_center'][0] += 1e-7
        with self.assertRaisesRegex(ValueError,'Overlapping'):
            compile_design(r)

    def test_failed_capture_cannot_fall_back_to_native_tree(self):
        step = Mock()
        step.read_bytes.return_value = b'input'
        tree = compile_design(record(*centered()))[1]['native_tree']
        manifest = dict(source_sha256=hashlib.sha256(b'input').hexdigest(), native_tree=tree)
        with patch('independent_step.check_step') as check:
            for status in ('missing','unavailable','failed','invalid','too-large','captured'):
                with self.subTest(status=status), self.assertRaisesRegex(ValueError,'design record'):
                    checked_build(dict(manifest,design_status=status),step,brep=False)
            check.assert_not_called()
            self.assertIsNone(checked_build(manifest,step,brep=False)[1])
            tree['nodes'][0]['base'][0] = 1e-15
            _, _, verification = checked_build(manifest,step,brep=False)
            self.assertEqual(verification['snaps'][0]['delta_mm'], -1e-15)


if __name__ == '__main__':
    unittest.main()
