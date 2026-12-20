"""Extract editable profiles from a STEP solid. Only validated geometry is sent to V5."""
import json
import math
import sys
from pathlib import Path

from OCP.Bnd import Bnd_Box
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepGProp import BRepGProp
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.GProp import GProp_GProps
from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Plane
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader, STEPControl_Writer, STEPControl_AsIs
from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID, TopAbs_EDGE, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopTools import TopTools_IndexedMapOfShape
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt


def entities(shape, kind):
    items = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, kind, items)
    return items


def volume(shape):
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, props)
    return props.Mass()


def profile(solid):
    box = Bnd_Box()
    BRepBndLib.AddOptimal_s(solid, box, False, False)
    x0, y0, z0, x1, y1, z1 = box.Get()
    length, width, height = x1-x0, y1-y0, z1-z0
    cx, cy = (x0+x1)/2, (y0+y1)/2
    if min(length, width, height) <= 1e-6 or abs(z0) > 1e-6:
        return
    circles = set()
    for face in entities(solid, TopAbs_FACE):
        surface = BRepAdaptor_Surface(TopoDS.Face_s(face))
        if surface.GetType() == GeomAbs_Plane:
            continue
        if surface.GetType() != GeomAbs_Cylinder:
            return
        cylinder = surface.Cylinder()
        if abs(cylinder.Axis().Direction().Z()) < 0.999999999:
            return
        c = cylinder.Location()
        circles.add(tuple(round(v, 8) for v in (c.X(), c.Y(), cylinder.Radius())))
    outer = next((c for c in circles if math.dist(c, (cx, cy, length/2)) < 1e-6 and abs(width-length)<1e-6), None)

    def tool(x, y, radius):
        return BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(x,y,0),gp_Dir(0,0,1)), radius, height).Shape()

    if outer:
        circles.remove(outer)
        rebuilt = tool(*outer)
    else:
        rebuilt = BRepPrimAPI_MakeBox(gp_Pnt(x0,y0,0),length,width,height).Shape()
    if len(circles) > 128:
        return
    xs = sorted({x for x,y,r in circles})
    ys = sorted({y for x,y,r in circles})
    points = []
    for x,y,r in sorted(circles, key=lambda c: (c[1],c[0])):
        distance = math.hypot(x-cx,y-cy)
        margin = outer[2]-distance if outer else min(x-x0,x1-x,y-y0,y1-y)
        if margin <= r or any(math.hypot(x-p['x'],y-p['y']) <= r+p['diameter']/2 for p in points):
            return
        rebuilt = BRepAlgoAPI_Cut(rebuilt,tool(x,y,r)).Shape()
        angle = math.degrees(math.atan2(y-cy,x-cx)) % 360
        label = ('Center bore' if distance < 1e-6 else f'Bolt hole {angle:.2f} deg PCD {2*distance:g}') if outer else f'Through hole R{ys.index(y)+1:02} C{xs.index(x)+1:02}'
        points.append(dict(x=x,y=y,diameter=2*r,label=label))
    # Volume alone cannot distinguish a blind cut, notch or displaced hole.
    for a,b in ((rebuilt,solid),(solid,rebuilt)):
        cut = BRepAlgoAPI_Cut(a,b)
        if not cut.IsDone() or not abs(volume(cut.Shape())) <= max(1e-7,volume(solid)*1e-9):
            return
    if outer:
        points.sort(key=lambda p: (math.hypot(p['x']-cx,p['y']-cy)>1e-6, math.atan2(p['y']-cy,p['x']-cx) % math.tau))
    return dict(kind='round' if outer else 'plate', LENGTH=length, WIDTH=width, THICKNESS=height,
                cx=cx, cy=cy, points=points)


def read_shape(filename):
    reader = STEPControl_Reader()
    if reader.ReadFile(filename) != IFSelect_RetDone:
        return
    reader.SetSystemLengthUnit(1.0)
    if not reader.NbRootsForTransfer() or reader.TransferRoots()!=reader.NbRootsForTransfer():
        return
    shape = reader.OneShape()
    if not shape.IsNull() and BRepCheck_Analyzer(shape).IsValid() and entities(shape,TopAbs_FACE).Extent():
        return shape


def metrics(shape):
    props = GProp_GProps()
    BRepGProp.SurfaceProperties_s(shape, props)
    box = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape,box,False,False)
    solids = entities(shape, TopAbs_SOLID)
    return (solids.Extent(),sum(abs(volume(s)) for s in solids),props.Mass(),*box.Get())


def verify_skin(a, b):
    """Check trimmed surface interiors and boundaries in both directions."""
    from OCP.BRep import BRep_Tool
    from OCP.BRepClass import BRepClass_FaceClassifier
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_SHELL, TopAbs_IN, TopAbs_ON
    from OCP.gp import gp_Pnt2d
    for kind in (TopAbs_FACE, TopAbs_SHELL):
        if entities(a,kind).Extent()!=entities(b,kind).Extent():
            raise ValueError('Changed face or shell count')
    tolerance = 1e-4
    for source,target in ((a,b),(b,a)):
        def check(point):
            vertex = BRepBuilderAPI_MakeVertex(point).Vertex()
            dist = BRepExtrema_DistShapeShape(vertex,target)
            if not dist.IsDone() or not dist.Value() <= tolerance:
                raise ValueError('Surface deviation exceeds 0.0001 mm')
        vertices = entities(source,TopAbs_VERTEX)
        for i in range(1,vertices.Extent()+1):
            check(BRep_Tool.Pnt_s(TopoDS.Vertex_s(vertices.FindKey(i))))
        faces = entities(source,TopAbs_FACE)
        for i in range(1,faces.Extent()+1):
            face = TopoDS.Face_s(faces.FindKey(i))
            surface = BRepAdaptor_Surface(face)
            u0,u1,v0,v1 = BRepTools.UVBounds_s(face)
            samples = 0
            for j in range(9):
                for k in range(9):
                    u,v = u0+(u1-u0)*j/8,v0+(v1-v0)*k/8
                    if BRepClass_FaceClassifier(face,gp_Pnt2d(u,v),1e-7).State() in (TopAbs_IN,TopAbs_ON):
                        check(surface.Value(u,v))
                        samples += 1
            if not samples:
                raise ValueError('Could not sample trimmed face')


def verify_exchange():
    original, exchanged = read_shape('input.step'), read_shape('check.stp')
    source, result = metrics(original), metrics(exchanged)
    if not all(math.isclose(a,b,rel_tol=1e-5,abs_tol=1e-5) for a,b in zip(source,result)):
        raise ValueError('CATIA exchange changed body count, volume, area or bounds')

    if not source[0] or entities(original,TopAbs_FACE).Extent() > sum(
            entities(entities(original,TopAbs_SOLID).FindKey(i),TopAbs_FACE).Extent()
            for i in range(1,source[0]+1)):
        verify_skin(original, exchanged)
    if '--history' in sys.argv:
        if source[0] != 1:
            raise ValueError('Expected one solid')
        for a, b in ((original, exchanged), (exchanged, original)):
            diff = BRepAlgoAPI_Cut(a, b)
            if not diff.IsDone() or abs(volume(diff.Shape())) > max(1e-6, source[1]*1e-7):
                raise ValueError('Boolean replay changed geometry')


def read_spec(geometry_only=False):
    shape = read_shape('input.step')
    if shape is None:
        return
    solids = entities(shape, TopAbs_SOLID)
    if solids.Extent()==1:
        solid = solids.FindKey(1)
        if all(entities(shape,k).Extent()==entities(solid,k).Extent() for k in (TopAbs_FACE,TopAbs_EDGE,TopAbs_VERTEX)):
            shape = solid
            if not geometry_only:
                spec = profile(solid)
                if spec:
                    return spec
    # Strip external references and assembly metadata before native STEP import.
    writer = STEPControl_Writer()
    if writer.Transfer(shape,STEPControl_AsIs)==IFSelect_RetDone and writer.Write('solid.stp')==IFSelect_RetDone:
        return dict(kind='geometry')


if __name__ == '__main__':
    if '--verify' in sys.argv:
        verify_exchange()
    else:
        Path('spec.json').write_text(json.dumps(read_spec('--geometry' in sys.argv),allow_nan=False),encoding='ascii')
