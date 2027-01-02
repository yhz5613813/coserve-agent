"""Read back workbench placements, shared definitions and their native STEP styles."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import cadflow as cad
from OCP.BRep import BRep_Builder
from OCP.BRepGProp import BRepGProp
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.GProp import GProp_GProps
from OCP.gp import gp_Pnt, gp_Trsf, gp_Vec
from OCP.IFSelect import IFSelect_RetDone
from OCP.Quantity import Quantity_Color, Quantity_TOC_sRGB
from OCP.STEPCAFControl import STEPCAFControl_Reader, STEPCAFControl_Writer
from OCP.STEPControl import STEPControl_AsIs
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDF import TDF_Label, TDF_LabelSequence
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS_Compound
from OCP.XCAFDoc import XCAFDoc_ColorSurf, XCAFDoc_ColorTool, XCAFDoc_DocumentTool, XCAFDoc_ShapeTool

SCRIPT = Path(__file__).resolve().parents[1] / 'export_assembly_step.py'
BLUE = (.2, .4, .6)
ORANGE = (.8, .3, .1)


def name(label):
    attr = TDataStd_Name()
    assert label.IsAttribute(attr.GetID_s()) and label.FindAttribute(attr.GetID_s(), attr)
    return attr.Get().ToExtString()


def components(label):
    children = TDF_LabelSequence()
    XCAFDoc_ShapeTool.GetComponents_s(label, children)
    return {name(child): child for child in children}


def definition(instance):
    label = TDF_Label()
    assert XCAFDoc_ShapeTool.GetReferredShape_s(instance, label)
    return label


def color(label):
    rgb = Quantity_Color()
    if XCAFDoc_ColorTool.GetColor_s(label, XCAFDoc_ColorSurf, rgb):
        return tuple(round(v, 6) for v in rgb.Values(Quantity_TOC_sRGB))


def center(label, parent=TopLoc_Location()):
    return solid_center(XCAFDoc_ShapeTool.GetShape_s(label).Moved(parent))


def solid_center(shape):
    # The default face integration can depend on compound traversal order.
    # All fixtures here are closed solids, so integrate closed shells separately.
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, props, OnlyClosed=True)
    return tuple(round(v, 6) for v in props.CentreOfMass().Coord())


class AssemblyExportTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)

    def export(self, placements):
        items = [dict(file=str(self.folder / file), position=[x, 0, 0], rotation=[0, 0, angle])
                 for file, x, angle in placements]
        (self.folder / 'components.json').write_text(json.dumps(items), encoding='utf-8')
        subprocess.run([sys.executable, '-B', str(SCRIPT)], cwd=self.folder, check=True, stdout=subprocess.DEVNULL)
        self.doc = TDocStd_Document(TCollection_ExtendedString('XCAF'))
        self.assertTrue(STEPCAFControl_Reader().Perform(str(self.folder / 'assembly.step'), self.doc))
        roots = TDF_LabelSequence()
        XCAFDoc_DocumentTool.ShapeTool_s(self.doc.Main()).GetFreeShapes(roots)
        root, = roots
        self.assertEqual(name(root), 'WB_ROOT')
        instances = components(root)
        self.assertEqual(set(instances), {f'WB_INSTANCE_{i}' for i in range(len(items))})
        return [instances[f'WB_INSTANCE_{i}'] for i in range(len(items))]

    def test_reordered_files_and_repeated_multicolor_part(self):
        with cad.Model() as model:
            box = model.box(2, 4, 6)
            box.export_step(str(self.folder / 'plain.step'))
            box.export_step(str(self.folder / 'blue.step'), colors=[BLUE])
            pair = model.compound([model.translate(box, 8, 0, 0), box])
            pair.export_step(str(self.folder / 'pair.step'), colors=[ORANGE, BLUE])
        placements = [('pair.step', 4, 90), ('plain.step', 20, 0), ('blue.step', 40, 0), ('pair.step', 60, 0)]
        for order in (placements, placements[::-1]):
            instances = self.export(order)
            self.assertTrue(definition(instances[0]).IsEqual(definition(instances[3])))
            for instance, (file, x, angle) in zip(instances, order):
                part = definition(instance)
                if file == 'pair.step':
                    self.assertEqual(name(part), 'WB_PART_0')
                    solids = TDF_LabelSequence()
                    XCAFDoc_ShapeTool.GetSubShapes_s(part, solids)
                    location = XCAFDoc_ShapeTool.GetLocation_s(instance)
                    actual = {center(s, location): color(s) for s in solids}
                    expected = {(2, 9, 3): ORANGE, (2, 1, 3): BLUE} if angle else {(69, 2, 3): ORANGE, (61, 2, 3): BLUE}
                    self.assertEqual(actual, expected)
                else:
                    self.assertEqual(center(instance), (x + 1, 2, 3))
                    self.assertEqual(color(part), BLUE if file == 'blue.step' else None)
        with cad.Model() as model:
            result = model.import_step(str(self.folder / 'assembly.step'))
            self.assertEqual(result.topology['solids'], 6)
            self.assertAlmostEqual(result.volume, 6 * 48)

    def test_nested_occurrence_styles_and_multiple_free_products(self):
        doc = TDocStd_Document(TCollection_ExtendedString('XCAF'))
        tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
        palette = XCAFDoc_DocumentTool.ColorTool_s(doc.Main())
        root = tool.NewShape()
        part = tool.AddShape(BRepPrimAPI_MakeBox(2, 4, 6).Shape(), False)
        for key, x, rgb in [('left', 7, BLUE), ('right', 14, ORANGE)]:
            transform = gp_Trsf()
            transform.SetTranslation(gp_Vec(x, 0, 0))
            instance = tool.AddComponent(root, part, TopLoc_Location(transform))
            TDataStd_Name.Set_s(instance, TCollection_ExtendedString(key))
            palette.SetColor(instance, Quantity_Color(*rgb, Quantity_TOC_sRGB), XCAFDoc_ColorSurf)
        tool.UpdateAssemblies()
        for filename in ('nested.step', 'multiple.step'):
            if filename == 'multiple.step':
                tool.AddShape(BRepPrimAPI_MakeBox(gp_Pnt(30, 0, 0), 2, 4, 6).Shape(), False)
            writer = STEPCAFControl_Writer()
            self.assertTrue(writer.Transfer(doc, STEPControl_AsIs))
            self.assertEqual(writer.Write(str(self.folder / filename)), IFSelect_RetDone)
        nested, multiple = self.export([('nested.step', 4, 90), ('multiple.step', 50, 0)])
        children = components(definition(nested))
        left, right = children['left'], children['right']
        self.assertTrue(definition(left).IsEqual(definition(right)))
        location = XCAFDoc_ShapeTool.GetLocation_s(nested)
        self.assertEqual((center(left, location), color(left)), ((2, 8, 3), BLUE))
        self.assertEqual((center(right, location), color(right)), ((2, 15, 3), ORANGE))
        products = TDF_LabelSequence()
        XCAFDoc_ShapeTool.GetComponents_s(definition(multiple), products)
        location = XCAFDoc_ShapeTool.GetLocation_s(multiple)
        self.assertCountEqual([center(product, location) for product in products], [(61.5, 2, 3), (81, 2, 3)])
        placed = XCAFDoc_ShapeTool.GetShape_s(multiple)
        solids = TopExp_Explorer(placed, TopAbs_SOLID)
        centers = []
        while solids.More():
            centers.append(solid_center(solids.Current()))
            solids.Next()
        self.assertCountEqual(centers, [(58, 2, 3), (65, 2, 3), (81, 2, 3)])
        self.assertEqual(solid_center(placed), (68, 2, 3))
        with cad.Model() as model:
            result = model.import_step(str(self.folder / 'assembly.step'))
            self.assertEqual(result.topology['solids'], 5)
            self.assertAlmostEqual(result.volume, 5 * 48)
            self.assertEqual(tuple(round(v, 6) for v in result.bbox), (0, 0, 0, 82, 16, 6))

    def test_rejects_external_products(self):
        doc = TDocStd_Document(TCollection_ExtendedString('XCAF'))
        tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
        root = tool.NewShape()
        part = tool.AddShape(BRepPrimAPI_MakeBox(2, 4, 6).Shape(), False)
        tool.AddComponent(root, part, TopLoc_Location())
        tool.UpdateAssemblies()
        writer = STEPCAFControl_Writer()
        self.assertTrue(writer.Transfer(doc, STEPControl_AsIs, 'external_'))
        self.assertEqual(writer.Write(str(self.folder / 'linked.step')), IFSelect_RetDone)
        items = [dict(file='linked.step', position=[0, 0, 0], rotation=[0, 0, 0])]
        (self.folder / 'components.json').write_text(json.dumps(items), encoding='utf-8')
        result = subprocess.run([sys.executable, '-B', str(SCRIPT)], cwd=self.folder, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('组件 STEP 包含外部文件引用', result.stderr)
        self.assertFalse((self.folder / 'assembly.step').exists())

    def test_centroid_control_without_step(self):
        # Same three equal-volume bodies in world coordinates, without XCAF or STEP.
        builder = BRep_Builder()
        boxes = [BRepPrimAPI_MakeBox(gp_Pnt(x, 0, 0), 2, 4, 6).Shape() for x in (57, 64, 80)]
        for order in (boxes, boxes[::-1]):
            compound = TopoDS_Compound()
            builder.MakeCompound(compound)
            for box in order:
                builder.Add(compound, box)
            self.assertEqual(solid_center(compound), (68, 2, 3))


if __name__ == '__main__':
    unittest.main()
