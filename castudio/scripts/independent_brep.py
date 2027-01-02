"""Compare the claimed feature sequence with the actual STEP material using OCCT.

This checks the *input* to the independent writer. Only CATIA can validate
regeneration of the resulting document and its editable constraints.
"""
import math
from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.BRepGProp import BRepGProp
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.GProp import GProp_GProps
from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Line
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader
from OCP.TopAbs import TopAbs_COMPOUND, TopAbs_EDGE, TopAbs_FACE, TopAbs_IN, TopAbs_SOLID
from OCP.TopExp import TopExp
from OCP.TopTools import TopTools_IndexedMapOfShape
from OCP.TopoDS import TopoDS, TopoDS_Compound, TopoDS_Iterator
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Pnt2d


BOUNDARY_MM = 0.0001


def _body(shape):
    while shape.ShapeType() == TopAbs_COMPOUND:
        children = TopoDS_Iterator(shape)
        if not children.More():
            raise ValueError('Empty STEP body')
        # The iterator borrows the compound until traversal is complete.
        child = children.Value()
        children.Next()
        if children.More():
            raise ValueError('Expected one solid without other components')
        shape = child
    if shape.ShapeType() != TopAbs_SOLID or not BRepCheck_Analyzer(shape).IsValid():
        raise ValueError('Expected one valid solid')
    return shape


def _boolean(operation):
    if not operation.IsDone() or operation.Shape().IsNull() or not BRepCheck_Analyzer(operation.Shape()).IsValid():
        raise ValueError('Could not validate the solid Boolean result')
    return operation.Shape()


def _measure(shape, *, integrate_spans=False):
    props = GProp_GProps()
    if integrate_spans:
        # A cylindrical face split across many spline knots can bias the
        # default quadrature. Use the same adaptive integral on both solids.
        error = BRepGProp.VolumePropertiesGK_s(shape, props, 1e-10, True, True)
        if not 0 <= error <= 1e-8 or not props.Mass() > 0:
            raise ValueError('Could not integrate the closed surface')
    else:
        BRepGProp.VolumeProperties_s(shape, props, 1e-8)
    volume = props.Mass()
    BRepGProp.SurfaceProperties_s(shape, props, 1e-8)
    bounds = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, bounds, False, False)
    return volume, props.Mass(), *bounds.Get()


def _material_difference(a, b):
    diff = _boolean(BRepAlgoAPI_Cut(a, b))
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(diff, props, 1e-8)
    return abs(props.Mass())


def _boundary_samples(shape):
    edges = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, TopAbs_EDGE, edges)
    for index in range(1, edges.Extent()+1):
        edge = TopoDS.Edge_s(edges.FindKey(index))
        if BRep_Tool.Degenerated_s(edge):
            continue
        curve = BRepAdaptor_Curve(edge)
        start, end = curve.FirstParameter(), curve.LastParameter()
        # A closed rim's endpoints coincide. Sample its actual sweep, including
        # both ends of a partial arc, independently of where the seam lies.
        count = 4 if curve.GetType() == GeomAbs_Line else 72
        if curve.GetType() == GeomAbs_Circle:
            count = max(4, math.ceil((end-start)/math.radians(5)))
        yield curve.Value(start)
        for i in range(1, count):
            yield curve.Value(start + (end-start)*i/count)
        yield curve.Value(end)

    faces = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, TopAbs_FACE, faces)
    for index in range(1, faces.Extent()+1):
        face = TopoDS.Face_s(faces.FindKey(index))
        surface = BRepAdaptor_Surface(face)
        u0, u1 = surface.FirstUParameter(), surface.LastUParameter()
        v0, v1 = surface.FirstVParameter(), surface.LastVParameter()
        for i in range(1, 4):
            for j in range(1, 4):
                u, v = u0 + (u1-u0)*i/4, v0 + (v1-v0)*j/4
                if BRepClass_FaceClassifier(face, gp_Pnt2d(u, v), 1e-7).State() == TopAbs_IN:
                    yield surface.Value(u, v)


def _check_boundary(source, target):
    # Distance to a solid vanishes inside it. Use all its trimmed faces so
    # internal cavities count and artificial splits need no matching edge.
    boundary = TopoDS_Compound()
    builder = BRep_Builder()
    builder.MakeCompound(boundary)
    shells = TopoDS_Iterator(target)
    while shells.More():
        builder.Add(boundary, shells.Value())
        shells.Next()
    distance = BRepExtrema_DistShapeShape()
    distance.SetDeflection(1e-9)
    distance.LoadS2(boundary)
    for point in _boundary_samples(source):
        distance.LoadS1(BRepBuilderAPI_MakeVertex(point).Vertex())
        if not distance.Perform() or not distance.IsDone():
            raise ValueError('Could not measure STEP boundary distance')
        if not distance.Value() <= BOUNDARY_MM:
            raise ValueError('STEP and build disagree on boundary position')


def verify_target(data, target, smallest, *, integrate_spans=False):
    """Compare one valid constructed solid to a STEP file, including both trimmed boundaries."""
    target = _body(target)
    reader = STEPControl_Reader()
    with TemporaryDirectory() as folder:
        source = Path(folder) / 'source.step'
        source.write_bytes(data)
        if reader.ReadFile(str(source)) != IFSelect_RetDone:
            raise ValueError('Could not read the STEP data')
        reader.SetSystemLengthUnit(1.0)
        if reader.NbRootsForTransfer() != 1 or reader.TransferRoots() != 1:
            raise ValueError('Expected one complete STEP root')
        actual = _body(reader.OneShape())

    expected = _measure(target, integrate_spans=integrate_spans)
    observed = _measure(actual, integrate_spans=integrate_spans)
    if not all(math.isclose(a, b, rel_tol=1e-7, abs_tol=1e-6) for a, b in zip(expected, observed)):
        raise ValueError('STEP and build disagree on volume, area or placement')
    extra = _material_difference(actual, target)
    missing = _material_difference(target, actual)
    # A small, misplaced feature must not disappear into a large blank's relative error.
    limit = max(1e-6, min(expected[0], smallest)*1e-7)
    if not (extra <= limit and missing <= limit):
        raise ValueError('STEP and build have different material distribution')
    _check_boundary(actual, target)
    _check_boundary(target, actual)
    return dict(extra_mm3=extra, missing_mm3=missing, tolerance_mm3=limit)


def verify_material(data, features):
    target = None
    for i, item in enumerate(features):
        z = item.start
        if item.profile == 'box':
            width, depth = item.size
            corner = gp_Pnt(item.x-width/2, item.y-depth/2, z)
            tool = BRepPrimAPI_MakeBox(corner, width, depth, item.height).Shape()
        elif item.profile == 'cylinder':
            axis = gp_Ax2(gp_Pnt(item.x, item.y, z), gp_Dir(0, 0, 1))
            tool = BRepPrimAPI_MakeCylinder(axis, item.size[0], item.height).Shape()
        else:
            raise ValueError('Unsupported profile in material verification')
        if i == 0:
            target = tool
        elif item.kind == 'Pocket':
            target = _body(_boolean(BRepAlgoAPI_Cut(target, tool)))
        elif item.kind == 'Pad':
            target = _body(_boolean(BRepAlgoAPI_Fuse(target, tool)))
        else:
            raise ValueError('Unsupported operation in material verification')

    smallest = min(item.area * item.height for item in features)
    return verify_target(data, target, smallest)

