"""Keep STEP styles and nested occurrences on each file's shared XCAF definition.

WB_PART uses the first placement's index. WB_INSTANCE names each placement
independently for the workbench's final name substitution.
"""
import json
import math
from pathlib import Path

from OCP.gp import gp_Intrinsic_XYZ, gp_Quaternion, gp_Trsf, gp_Vec
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPCAFControl import STEPCAFControl_Reader, STEPCAFControl_Writer
from OCP.STEPConstruct import STEPConstruct_ExternRefs
from OCP.STEPControl import STEPControl_AsIs
from OCP.StepShape import StepShape_ShapeDefinitionRepresentation
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDF import TDF_LabelSequence
from OCP.TDocStd import TDocStd_Document
from OCP.TopLoc import TopLoc_Location
from OCP.XCAFDoc import XCAFDoc_DocumentTool

components = json.loads(Path('components.json').read_text(encoding='utf-8'))
doc = TDocStd_Document(TCollection_ExtendedString('XCAF'))
tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
root = tool.NewShape()
TDataStd_Name.Set_s(root, TCollection_ExtendedString('WB_ROOT'))
definitions = {}
for i, item in enumerate(components):
    key = item['file']
    if key not in definitions:
        reader = STEPCAFControl_Reader()
        reader.SetColorMode(True)
        if reader.ReadFile(key) != IFSelect_RetDone:
            raise ValueError('无法读取组件 STEP')
        # Only files listed in components.json may be opened. XCAF transfer
        # resolves external products automatically, so reject them first.
        references = STEPConstruct_ExternRefs(reader.ChangeReader().WS())
        references.LoadExternRefs()
        if references.NbExternRefs():
            raise ValueError('组件 STEP 包含外部文件引用，请提供包含全部几何的单文件 STEP')
        if not reader.Transfer(doc):
            raise ValueError('无法读取组件 STEP')
        # Earlier files are already referenced by root. Only this file's
        # products and the workbench root are free in the shared document.
        free = TDF_LabelSequence()
        tool.GetFreeShapes(free)
        products = [label for label in free if not label.IsEqual(root)]
        if not products:
            raise ValueError('组件 STEP 缺少几何体')
        if len(products) == 1:
            definition, = products
        else:
            definition = tool.NewShape()
            for product in products:
                tool.AddComponent(definition, product, TopLoc_Location())
        TDataStd_Name.Set_s(definition, TCollection_ExtendedString(f'WB_PART_{i}'))
        definitions[key] = definition
    rotation = gp_Quaternion()
    rotation.SetEulerAngles(gp_Intrinsic_XYZ, *map(math.radians, item['rotation']))
    transform = gp_Trsf()
    transform.SetRotation(rotation)
    transform.SetTranslationPart(gp_Vec(*item['position']))
    occurrence = tool.AddComponent(root, definitions[key], TopLoc_Location(transform))
    TDataStd_Name.Set_s(occurrence, TCollection_ExtendedString(f'WB_INSTANCE_{i}'))

tool.UpdateAssemblies()
writer = STEPCAFControl_Writer()
writer.SetNameMode(True)
writer.SetColorMode(True)
if not writer.Transfer(doc, STEPControl_AsIs):
    raise RuntimeError('装配 STEP 转换失败')
# XCAF names PRODUCT and NAUO. Some readers show the linked representation instead.
model = writer.Writer().Model()
for index in range(1, model.NbEntities() + 1):
    entity = model.Value(index)
    if isinstance(entity, StepShape_ShapeDefinitionRepresentation):
        definition = entity.Definition().PropertyDefinition().Definition().ProductDefinition()
        if definition:
            entity.UsedRepresentation().SetName(definition.Formation().OfProduct().Name())
if writer.Write('assembly.step') != IFSelect_RetDone:
    raise RuntimeError('写入装配 STEP 失败')

