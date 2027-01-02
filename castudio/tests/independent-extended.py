"""Exercise Studio's v2 selection, coordinate semantics and conservative refusals."""
import importlib.util
import os
import sys
import unittest

from test_independent_design import node, record

sys.path.insert(0, os.environ['CATRE_CHECKOUT'])
import independent_extended as ext
from independent_outline_source import check


def angle_section():
    points = [[4,2,0],[24,2,0],[24,6,0],[11,6,0],[11,16,0],[4,16,0]]
    return record(node('wire','polyline',dict(points=points, closed=True)),
                  node('face','face',{},'wire'),
                  node('make','extrude',dict(x=0,y=0,z=8),'face'))


class Extended(unittest.TestCase):
    def test_concave_profile_orientation_and_source(self):
        design = angle_section()
        self.assertEqual(ext.layout(design), 'outline')
        points = design['nodes'][0]['params']['points']
        points.reverse()
        placed = record(*design['nodes'], node('end','translate',dict(x=-5,y=18,z=0),'make'))
        ring,h,v,evidence,reverse = check(placed)
        self.assertFalse(reverse)
        self.assertEqual((ring[0],h,v), ((-1,20),8,1200))
        self.assertEqual(evidence, dict(sourceId='make',placements=['end'],
                         profileSources=[dict(sourceIds=['face','wire'],placements=[])]))
        for p in points:
            p[2] = 8
        design['nodes'][-1]['params']['z'] = -8
        self.assertTrue(check(design)[-1])

    def test_split_sides_across_seam_and_concave_corner(self):
        design = angle_section()
        expected = check(design)
        points = design['nodes'][0]['params']['points']
        points.insert(0,[4,9,0])
        points.insert(4,[17,6,0])
        points.insert(4,[20,6,0])
        self.assertEqual(check(design),expected)
        points.reverse()
        self.assertEqual(check(design),expected)

    def test_split_rectangle_and_explicit_closure(self):
        design = angle_section()
        points = design['nodes'][0]['params']['points']
        points[:] = [[0,0,0],[2,0,0],[5,0,0],[5,4,0],[0,4,0]]
        self.assertEqual(ext.layout(design),'outline')
        self.assertEqual(check(design)[2],160)
        points.pop(1)
        points.append(points[0])
        self.assertIsNone(ext.layout(design))

    @unittest.skipUnless(importlib.util.find_spec('OCP'), 'needs OCCT')
    def test_split_step_against_native_pad(self):
        import hashlib
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
        from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
        from OCP.gp import gp_Pnt, gp_Vec
        from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
        from independent_outline_source import export

        design = angle_section()
        points = design['nodes'][0]['params']['points']
        points.insert(1,[14,2,0])
        polygon = BRepBuilderAPI_MakePolygon()
        for point in points:
            polygon.Add(gp_Pnt(*point))
        polygon.Close()
        face = BRepBuilderAPI_MakeFace(polygon.Wire(), True).Face()
        writer = STEPControl_Writer()
        writer.Transfer(BRepPrimAPI_MakePrism(face,gp_Vec(0,0,8)).Shape(),STEPControl_AsIs)
        with TemporaryDirectory() as folder:
            step = Path(folder)/'split.step'
            writer.Write(str(step))
            manifest = dict(design_record=design, design_status='captured',
                            source_sha256=hashlib.sha256(step.read_bytes()).hexdigest())
            raw, info = export(manifest,step)
            self.assertTrue(raw)
            self.assertEqual(info['outline_edges'],6)
            for key in ('extra_mm3','missing_mm3'):
                self.assertEqual(info['input_verification'][key],0)
            points[3][1] += 1
            points[4][1] += 1
            with self.assertRaises(ValueError):
                export(manifest,step)

    def test_invalid_splits(self):
        for extra in ([[4,2,0]], [[9,2,0],[7,2,0]], [[9,2.000000001,0]],
                      [[9,2,0],[9,10,0],[15,10,0],[15,2,0]]):
            design = angle_section()
            design['nodes'][0]['params']['points'][1:1] = extra
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                check(design)

    def test_outline_does_not_replace_other_operations(self):
        wire,face,pad = angle_section()['nodes']
        for change in (node('cut','cut',{},'make','make'),node('raised','translate',dict(x=1,y=1,z=1),'make')):
            with self.assertRaises(ValueError):
                check(record(wire,face,pad,change))
        wire['params']['points'][2][2] = .01
        with self.assertRaises(ValueError):
            check(record(wire,face,pad))

    def test_graph_extrusion_distance(self):
        wire,face,pad = angle_section()['nodes']
        wire.update(op='make_polyline_wire')
        face.update(op='make_face_from_wire_rface',params=dict(normal=[0,0,1]))
        pad.update(op='make_extrude_rsolid',params=dict(direction=[0,0,1],distance=8))
        self.assertEqual(check(record(wire,face,pad))[2], 1200)
        for bad in (None,'8',True):
            pad['params']['distance']=bad
            with self.assertRaises(ValueError):
                check(record(wire,face,pad))

    def test_nested_pads_keep_boolean_ownership(self):
        design = record(node('first','cylinder',dict(radius=12,height=7)),
                        node('next','cylinder',dict(radius=8,height=3)),
                        node('support','translate',dict(x=1,y=0,z=7),'next'),
                        node('joined','union',{},'first','support'),
                        node('final','translate',dict(x=3,y=5,z=2),'joined'))
        self.assertEqual(ext.layout(design),'shaft')
        features,sources = ext.check('shaft',design)
        self.assertEqual(sources,[dict(sourceId='first',placements=['final']),
                                  dict(sourceId='joined',primitiveId='next',placements=['final','support'])])
        self.assertEqual((features[1].x,features[1].y,features[1].start), (4,5,9))
        design['nodes'][2]['params']['x'] = 4
        with self.assertRaises(ValueError):
            ext.check('shaft',design)


if __name__ == '__main__':
    unittest.main()
