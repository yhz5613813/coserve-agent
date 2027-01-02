"""Bundled R21 preflight and OCCT-backed workbench publication of placed rectangular tools."""
from dataclasses import replace
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import sys
from tempfile import TemporaryDirectory
import unittest

from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt

from test_independent_design import node, record
from independent_design import compile_design
from independent_revision import revise_design


def design(layout, x=82.25, y=55.5, origin=(60, 40)):
    base = node('base', 'make_box_rsolid', dict(width=120, height=80, depth=12, bottom_face_center=[*origin, 0]))
    base.update(parameter_refs={'depth':['Gauge']}, direct_parameters={'depth':'Gauge'})
    boss = layout == 'K7'
    height = 5 if layout in ('blind','K12') else 6 if boss else 14
    rect = node('rect', 'make_box_rsolid', dict(width=24, height=16, depth=height,
                                                bottom_face_center=[x, y, 12 if boss else 0]))
    rect.update(parameter_refs={'bottom_face_center.0':['Shift']}, direct_parameters={'bottom_face_center.0':'Shift'})
    if boss:
        rect['parameter_refs']['bottom_face_center.2'] = ['Gauge']
        rect['direct_parameters']['bottom_face_center.2'] = 'Gauge'
    nodes = [base, rect]
    if layout in ('K6A', 'K6B', 'K12'):
        # Would hit a fictitious opening at the center of the stock.
        nodes.append(node('drill','make_cylinder_rsolid',dict(radius=3,height=14,axis=[0,0,1],
                                                              bottom_face_center=[*origin,0])))
        first, second = ('drill','rect') if layout == 'K6B' else ('rect','drill')
        nodes.append(node('first','make_cut_rsolid',dict(tool_count=1),'base',first))
        nodes.append(node('second','make_cut_rsolid',dict(tool_count=1),'first',second))
    elif boss:
        nodes.append(node('boss','make_union_rsolid',dict(input_count=2),'base','rect'))
    else:
        nodes.append(node('cut','make_cut_rsolid',dict(tool_count=1),'base','rect'))
    source = record(*nodes)
    source['parameters'] = [dict(name='Gauge',value=12), dict(name='Shift',value=x)]
    return source


def write_step(path, layout):
    shape = BRepPrimAPI_MakeBox(gp_Pnt(0,0,0),120,80,12).Shape()
    if layout == 'K7':
        boss = BRepPrimAPI_MakeBox(gp_Pnt(70.25,47.5,12),24,16,6).Shape()
        shape = BRepAlgoAPI_Fuse(shape,boss).Shape()
    else:
        depth = 6 if layout in ('blind','K12') else 15
        tool = BRepPrimAPI_MakeBox(gp_Pnt(70.25,47.5,-1),24,16,depth).Shape()
        shape = BRepAlgoAPI_Cut(shape,tool).Shape()
        if layout in ('K6A','K6B','K12'):
            hole = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(60,40,-1),gp_Dir(0,0,1)),3,15).Shape()
            shape = BRepAlgoAPI_Cut(shape,hole).Shape()
    writer = STEPControl_Writer()
    assert writer.Transfer(shape,STEPControl_AsIs) == IFSelect_RetDone
    assert writer.Write(str(path)) == IFSelect_RetDone


class Rectangles(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        work = TemporaryDirectory()
        cls.addClassCleanup(work.cleanup)
        cls.root = Path(work.name).resolve()
        cli = cls.root / 'scripts' / 'experimental-catpart.py'
        cli.parent.mkdir()
        shutil.copyfile(Path(__file__).resolve().parents[1] / 'scripts' / cli.name, cli)
        cls.writer = runpy.run_path(str(cli))
        cls.checkout = cls.root / 'resources' / 'catpart' / cls.writer['REVISION']
        shutil.copytree(os.environ['CATRE_CHECKOUT'], cls.checkout, symlinks=True)
        sys.path.insert(0, str(cls.checkout))

    def test_workbench(self):
        for layout in ('K5','blind','K7','K6A','K6B','K12'):
            with self.subTest(layout=layout):
                source = design(layout)
                self.assertEqual(self.writer['check_profile'](source,self.checkout,True), 'supported')
                step = self.root / (layout+'.step')
                write_step(step,layout)
                manifest = step.with_suffix('.json')
                manifest.write_text(json.dumps(dict(source_sha256=hashlib.sha256(step.read_bytes()).hexdigest(),
                                                    design_record=source)))
                output = step.with_suffix('.CATPart')
                report = json.loads(self.writer['export'](self.checkout,step,manifest,output,workbench=True,
                                    bundled=True,brep=True,reference_skeleton=True,link_parameters=True))
                self.assertEqual(report['input_verification']['method'], 'occt')
                self.assertEqual(report['backend'], 'K5' if layout == 'blind' else layout)
                self.assertTrue(report['reference_skeleton'])
                self.assertFalse(report['catia_verified'])
                links = report['parameter_links']
                self.assertIn('Gauge',links['parameters_mm'])
                self.assertNotIn('Shift',links['parameters_mm'])
                self.assertIn('Shift',links['unavailable'])
                from independent_relations import read
                from independent_solid_edits import _features
                from catre.lineage import confirmed
                from b33_datums_reader import read as read_part, streams
                data = output.read_bytes()
                self.assertTrue(read(data)['formulas'])
                native = streams(data)
                chain = confirmed(native['spec'],native['history'])
                features, edits = compile_design(source)
                self.assertEqual([s.kind for s in chain], [f.kind for f in features])
                _features(read_part(data),chain,features,edits)
                _, moved, _, _ = revise_design(source, {'Shift':87.5})
                self.assertEqual(moved[2 if layout == 'K6B' else 1].x,87.5)
                # The shared rim and the end face must be in the final body,
                # even after formula and skeleton streams have been attached.
                from catre.cgm_check import counted, face_cycles, lift, objects, payload
                from catre.check_document import read_regions
                from catre.scope import read_graph
                regions = read_regions(data)
                book = objects(regions[20].payload)
                scopes = read_graph(regions[23].payload)[0]
                body, = (s.body for s in scopes.values() if s.feature == chain[-1].result)
                for kind in (91,101,96):
                    (body,), _ = counted(body,payload(book,body,kind))
                faces, _ = counted(body,payload(book,body,97))
                corners = {p for face in faces for plane, loop in face_cycles(book,face)
                           if book[plane][0] == 39 for _,_,_,curve,_ in loop if book[curve][0] == 24
                           for p in lift(book,plane,curve)}
                levels = (12,18) if layout == 'K7' else (0,5) if layout in ('K12','blind') else (0,12)
                self.assertEqual(corners, {(x,y,z) for x in (0,120) for y in (0,80) for z in (0,12)}
                                 | {(x,y,z) for x in (70.25,94.25) for y in (47.5,63.5) for z in levels})

    def test_centered_and_translated_frames(self):
        from independent_writer import generate
        from independent_model import Feature
        base = Feature('Pad','box',(100,64),12)
        window = Feature('Pocket','box',(18,14),12)
        recess = replace(window,height=5)
        boss = replace(window,kind='Pad',height=6,start=12)
        hole = Feature('Pocket','cylinder',(3,),12,-34,-18)
        for backend, tools in [('K5',[window]), ('K7',[boss]), ('K6A',[window,hole]),
                               ('K6B',[hole,window]), ('K12',[recess,hole])]:
            with self.subTest(backend=backend):
                _, report = generate([base,*tools])
                self.assertEqual(report['backend'],backend)
                self.assertNotIn('rectangle_origin_mm',report)
                moved = [replace(f,x=-25.125,y=17.75) if f.profile == 'box' else f for f in tools]
                _, report = generate([base,*moved], thumbnail=True)
                self.assertEqual(report['rectangle_origin_mm'][:2],[-25.125,17.75])

    def test_multiple_pockets_and_intermediate_bounds(self):
        from independent_model import Feature
        from independent_writer import generate
        from catre.cgm_check import counted, objects, payload
        from catre.check_document import read_regions
        from catre.scope import read_graph
        from struct import unpack_from
        stock = Feature('Pad', 'box', (140,100), 12, -85.5, 50)
        recess = Feature('Pocket', 'box', (32,20), 5, -55, 75)
        holes = [Feature('Pocket', 'cylinder', (3,), depth, x, y)
                 for depth,x,y in [(12,-85.5,50), (4,-128,22), (7,-110,84)]]
        data, report = generate([stock, recess, *holes], thumbnail=True)
        self.assertEqual(report['backend'], 'K12')
        regions = read_regions(data)
        book = objects(regions[20].payload)
        from catre.lineage import confirmed
        history = regions[23].payload
        steps = confirmed(regions[16].payload, history)
        scopes = {s.feature:s for s in read_graph(history)[0].values()}
        self.assertEqual(len(steps),5)
        for step in steps:
            body = scopes[step.result].body
            _, tail = counted(body,payload(book,body,91))
            lo, hi, bottom, top, z0, z1 = unpack_from('<6f', tail, 5)
            self.assertTrue(lo < -155.5 < -15.5 < hi < 0 and bottom < 0 < 100 < top and z0 < 0 < 12 < z1)

    def test_wrong_step_position(self):
        step = self.root / 'wrong.step'
        write_step(step,'K5')
        manifest = step.with_suffix('.json')
        manifest.write_text(json.dumps(dict(source_sha256=hashlib.sha256(step.read_bytes()).hexdigest(),
                                            design_record=design('K5', x=83.25))))
        output = step.with_suffix('.CATPart')
        with self.assertRaisesRegex(ValueError,'STEP and build'):
            self.writer['export'](self.checkout,step,manifest,output,workbench=True,bundled=True,brep=True)
        self.assertFalse(output.exists())

    def test_rejections(self):
        for source in [design('K5',108), design('K7',y=72), design('K12',60,40), design('K6B',75,40)]:
            self.assertNotEqual(self.writer['check_profile'](source,self.checkout,True), 'supported')


if __name__ == '__main__':
    unittest.main()
