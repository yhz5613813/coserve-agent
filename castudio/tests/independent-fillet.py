"""K8 end-to-end tests. Set CATRE_CHECKOUT and expose OCP on PYTHONPATH."""
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path[:0] = [str(Path(__file__).resolve().parents[1] / 'scripts'), os.environ['CATRE_CHECKOUT']]
from test_independent_design import node, record
from independent_fillet import check, export


def design(x, y, index, graph=False, radius=2.5):
    w, d, h = 2*abs(x), 2*abs(y), 13
    start, end = [x, y, h], [x, y, 0]
    center = [x, y, h/2]
    if graph:
        box = node('blank', 'make_box_rsolid', dict(width=w, height=d, depth=h, bottom_face_center=[0,0,0]))
        geo = dict(mode='geo_exact', kind='edge', metadata_geo=dict(edge_index=3), geom_type='LINE',
                   bbox=dict(min=end, max=start), length=h, center=center, start=start, end=end)
        select = node('side', 'make_select_redge', dict(target_kind='edge', geo_selector=geo), 'blank')
        hint = dict(kind='edge', tags=['edge.boundary'], length=h, start=start, end=end)
        edge = dict(graph_id='g', node_id='s', output_slot=0., kind='EDGE', topo_id='edge_edge_0', selector_hint=hint)
        args = dict(radius=radius, edge_count=1, selected_edges=[edge], selected_edge_node_ids=['s'])
        doc = record(box, select, node('blend', 'make_fillet_rsolid', args, 'blank', 'side'))
    else:
        box = node('blank', 'box', dict(width=w, depth=d, height=h))
        shift = node('move', 'translate', dict(x=-w/2, y=-d/2, z=0), 'blank')
        edge = dict(index=index, center=center, length=h, endpoints=[start,end])
        args = dict(radius=radius, edges=[index], edge_indices=None, selected_edges=[edge])
        doc = record(box, shift, node('blend', 'fillet', args, 'move'))
    doc['parameters'] = [dict(name='R', value=radius)]
    doc['nodes'][-1].update(parameter_refs={'radius':['R']}, direct_parameters={'radius':'R'})
    return doc


def fixture(folder, doc, index):
    from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.STEPControl import STEPControl_Writer, STEPControl_AsIs
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedMapOfShape
    from OCP.TopoDS import TopoDS
    from OCP.gp import gp_Pnt

    dims = doc['nodes'][0]['params']
    w = dims['width']
    d, h = (dims['height'], dims['depth']) if doc['engine'] == 'GraphSession' else (dims['depth'], dims['height'])
    r = doc['nodes'][-1]['params']['radius']
    body = BRepPrimAPI_MakeBox(gp_Pnt(-w/2,-d/2,0), gp_Pnt(w/2,d/2,h)).Shape()
    edges = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(body, TopAbs_EDGE, edges)
    op = BRepFilletAPI_MakeFillet(body)
    op.Add(r, TopoDS.Edge_s(edges.FindKey(index+1)))
    op.Build()
    step = Path(folder)/'input.step'
    writer = STEPControl_Writer()
    assert writer.Transfer(op.Shape(), STEPControl_AsIs) == IFSelect_RetDone
    assert writer.Write(str(step)) == IFSelect_RetDone
    return dict(design_record=doc, design_status='captured', engine='cadflow', geometry_kind='solid',
                volume_mm3=(w*d-(1-math.pi/4)*r*r)*h,
                source_sha256=hashlib.sha256(step.read_bytes()).hexdigest()), step


class Fillet(unittest.TestCase):
    def test_isolated_route(self):
        # The service's menu preflight cannot load OCCT or the preview renderer.
        probe = """
import json, sys
sys.path[:0] = sys.argv[1:3]
from independent_extended import layout, check
for doc in json.load(sys.stdin):
    kind = layout(doc)
    assert kind == 'fillet'
    plan = check(kind, doc)
    assert plan.finish_id == doc['root'] and plan.pad_id == doc['nodes'][0]['id']
    assert plan.corner == ('-X-Y' if doc['engine'] == 'GraphSession' else '+X+Y')
    doc['nodes'][-1]['inputs'][0] = doc['root']
    try:
        check(kind, doc)
    except ValueError:
        pass
    else:
        raise AssertionError('Accepted a finish referencing itself')
assert sys.flags.isolated and sys.flags.no_site and not {'numpy', 'OCP'}.intersection(sys.modules)
"""
        docs = [design(39,23,6), design(-30.5,-19.5,0,True)]
        scripts = Path(__file__).resolve().parents[1] / 'scripts'
        subprocess.run([sys.executable, '-B', '-I', '-S', '-c', probe, str(scripts),
                        str(Path(os.environ['CATRE_CHECKOUT']).resolve())],
                       cwd=scripts, input=json.dumps(docs), text=True, check=True)

    def test_selection(self):
        for key, value in [('edge_count',2), ('selected_edges',[]), ('selected_edge_node_ids',[]),
                           ('radius',True), ('other',0)]:
            doc = design(-31,-17,0,True)
            doc['nodes'][-1]['params'][key] = value
            with self.assertRaises(ValueError):
                check(doc)
        doc = design(-31,-17,0,True)
        doc['nodes'][1]['params']['geo_selector']['center'][0] = 31
        with self.assertRaises(ValueError):
            check(doc)
        doc = design(-31,-17,0,True)
        base, selection, finish = doc['nodes']
        selection['id_source'] = 'auto'
        del selection['label']
        geo = selection['params']['geo_selector']
        geo['metadata_geo'] = {'tag':'boundary'}
        finish['params']['selected_edges'][0]['node_id'] = 'source-runtime-id'
        hint = finish['params']['selected_edges'][0]['selector_hint']
        hint['tags'] = []
        del geo['bbox'], geo['geom_type'], geo['start'], geo['end'], hint['start'], hint['end']
        hint['center'] = list(geo['center'])
        self.assertEqual(check(doc).corner, '-X-Y')
        hint['center'][0] *= -1
        with self.assertRaises(ValueError):
            check(doc)
        hint['center'] = list(geo['center'])
        selection['inputs'] = [finish['id']]
        with self.assertRaises(ValueError):
            check(doc)
        for change in (dict(inputs=['blank']), dict(op='chamfer'), dict(frame={}), dict(role='hole')):
            doc = design(-31,-17,0)
            doc['nodes'][-1].update(change)
            with self.assertRaises(ValueError):
                check(doc)
        doc = design(-31,-17,0)
        doc['nodes'].append(node('later','translate',dict(x=1,y=0,z=0),'blend'))
        doc['root'] = 'later'
        with self.assertRaises(ValueError):
            check(doc)

    def test_replay_requires_the_recorded_edge_on_its_owner(self):
        from independent_step_solid import geometry_result

        with TemporaryDirectory() as folder:
            doc = design(-30.5,-19.5,0,graph=True)
            _, source = fixture(folder, doc, 0)
            self.assertTrue(geometry_result(source.read_bytes(), write=True, axis_design=doc)[0])
            doc['nodes'][1]['params']['geo_selector']['length'] += 1
            with self.assertRaises(ValueError):
                geometry_result(source.read_bytes(), write=False, axis_design=doc)

    def test_native(self):
        from catre.check_document import read_regions
        from catre.lineage import confirmed
        for x,y,index in [(-30.5,-19.5,0),(-22,15,2),(31,-18,4),(40,28,6)]:
            with self.subTest(index=index), TemporaryDirectory() as folder:
                doc = design(x,y,index,graph=index==0)
                if index == 0:
                    doc['parameters'] = []
                    doc['nodes'][-1]['parameter_refs'] = {}
                    del doc['nodes'][-1]['direct_parameters']
                self.assertEqual(check(doc).endpoints, ((x,y,0), (x,y,13)))
                build, step = fixture(folder, doc, index)
                if index == 0:
                    del build['volume_mm3']
                data, info = export(build, step)
                regions = read_regions(data)
                self.assertIn('CATPreview', [v.name for v in regions.values()])
                self.assertEqual([s.kind for s in confirmed(regions[16].payload, regions[23].payload)], ['Pad','EdgeFillet'])
                self.assertEqual(info['expected_history'], ['Sketch_Block','Pad_Block','Round_Edge'])
                self.assertEqual([row['sourceId'] for row in info['history_features']], ['blank','blend'])
                self.assertEqual(info['history_features'][0]['placements'], [] if index==0 else ['move'])
                self.assertEqual(info['display_arc_steps'], 24)
                self.assertLessEqual(info['measured_sag_mm'], info['display_sag_mm'])
                self.assertEqual(info['parameter_linkage'], 'none')
                if index == 0:
                    self.assertNotIn('parameter_links', info)
                else:
                    self.assertIs(info['parameter_links']['native_constraints'], False)
                    self.assertEqual(list(info['parameter_links']['unavailable']), ['R'])
                self.assertTrue(info['offline_only'])
                self.assertFalse(info['reference_skeleton'])
                self.assertEqual(info['input_verification']['method'], 'occt')

    def test_reject(self):
        with TemporaryDirectory() as folder:
            build, step = fixture(folder, design(-30,-17,0), 0)
            for change in (dict(source_sha256=''), dict(volume_mm3=10), dict(design_status='rejected'),
                           dict(geometry_kind='surface'), dict(design_record=design(30,-17,4)),
                           dict(design_record=design(-30,-17,4))):
                with self.assertRaises(ValueError):
                    export(dict(build, **change), step)
            large, step = fixture(folder, design(-300,-280,0,radius=220), 0)
            with self.assertRaisesRegex(ValueError, 'sag'):
                check(large['design_record'])
            with self.assertRaisesRegex(ValueError, 'sag'):
                export(large, step)


if __name__ == '__main__':
    unittest.main()
