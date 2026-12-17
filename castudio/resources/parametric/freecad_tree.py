"""FreeCADCmd worker. Only geometry crosses the project boundary, never project Python."""
import math
from pathlib import Path

import FreeCAD as App
import Part
import Sketcher

root = Path.cwd()
V = App.Vector
tol = 1e-5


def require(ok):
    if not ok:
        raise ValueError("unsupported geometry")


def plate(doc, source):
    b = source.BoundBox
    holes = []
    for face in source.Faces:
        surface = face.Surface
        if isinstance(surface, Part.Plane):
            continue
        require(isinstance(surface, Part.Cylinder) and abs(surface.Axis.z) > 0.99999999)
        c = surface.Center
        key = (c.x, c.y, surface.Radius)
        if not any(math.dist(key, h) < tol for h in holes):
            holes.append(key)
    require(len(holes) <= 128)
    require(abs(source.Volume - (b.XLength*b.YLength - sum(math.pi*r*r for x,y,r in holes))*b.ZLength) < tol*source.Volume)
    body = doc.addObject("PartDesign::Body", "Body")
    sketch = body.newObject("Sketcher::SketchObject", "Sketch")
    sketch.Placement = App.Placement(V(b.XMin,b.YMin,b.ZMin), App.Rotation())
    corners = [V(0,0,0), V(b.XLength,0,0), V(b.XLength,b.YLength,0), V(0,b.YLength,0)]
    for i in range(4):
        sketch.addGeometry(Part.LineSegment(corners[i], corners[(i+1)%4]))
    for i in range(4):
        sketch.addConstraint(Sketcher.Constraint("Coincident",i,2,(i+1)%4,1))
        sketch.addConstraint(Sketcher.Constraint("Vertical" if i%2 else "Horizontal",i))
    sketch.addConstraint(Sketcher.Constraint("Coincident",0,1,-1,1))
    sketch.addConstraint(Sketcher.Constraint("Distance",0,b.XLength))
    sketch.addConstraint(Sketcher.Constraint("Distance",1,b.YLength))
    pad = body.newObject("PartDesign::Pad","Pad")
    pad.Profile = sketch
    pad.Length = b.ZLength
    sketch.Visibility = False
    doc.recompute()
    last = pad
    for x,y,r in sorted(holes):
        center = body.newObject("Sketcher::SketchObject","Centers")
        center.Placement = App.Placement(V(b.XMin,b.YMin,b.ZMin),App.Rotation())
        center.setExpression("Placement.Base.z", "Pad.Length + (%s mm)" % b.ZMin)
        center.addGeometry(Part.Circle(V(x-b.XMin,y-b.YMin,0),V(0,0,1),r))
        center.addConstraint(Sketcher.Constraint("DistanceX",0,3,x-b.XMin))
        center.addConstraint(Sketcher.Constraint("DistanceY",0,3,y-b.YMin))
        hole = body.newObject("PartDesign::Hole","Hole")
        hole.Profile = center
        hole.Diameter = 2*r
        hole.setExpression("Depth", "Pad.Length + 1 mm")
        center.Visibility = last.Visibility = False
        last = hole
        doc.recompute()
    doc.recompute()
    result = body.Shape
    require(result.isValid() and len(result.Solids)==1)
    require(source.cut(result).Volume + result.cut(source).Volume < max(1e-6, source.Volume*1e-7))
    return body


def loft(doc, source):
    # Recover three horizontal circular sections of a single skin. Reject other surfaces.
    solid = bool(source.Solids)
    skins = [f for f in source.Faces if not isinstance(f.Surface, Part.Plane)]
    require(len(skins)==1 and len(source.Faces)==(3 if solid else 1))
    face = skins[0]
    u0,u1,v0,v1 = face.ParameterRange
    def point(t,s):
        return face.valueAt(u0+(u1-u0)*t,v0+(v1-v0)*s)
    swap = abs(point(1,0).z-point(0,0).z) > tol
    sections = []
    for t in (0,0.5,1):
        points = [point(t,i/24) if swap else point(i/24,t) for i in range(25)]
        require((points[0]-points[-1]).Length < tol)
        circle = Part.Arc(points[0],points[8],points[16]).toShape().Curve
        c = circle.Center
        require(all(abs(p.z-c.z)<tol and abs((p-c).Length-circle.Radius)<tol for p in points))
        ring = doc.addObject("Part::Circle","Section")
        ring.Radius = circle.Radius
        ring.Placement = App.Placement(c,App.Rotation())
        ring.Visibility = False
        sections.append(ring)
    feature = doc.addObject("Part::Loft","Loft")
    feature.Sections = sections
    feature.Solid = solid
    doc.recompute()
    shape = feature.Shape
    require(shape.isValid() and abs(shape.Area-source.Area)<source.Area*1e-5)
    if solid:
        require(len(shape.Solids)==1 and abs(shape.Volume-source.Volume)<source.Volume*1e-5)
    skin = next(f for f in shape.Faces if not isinstance(f.Surface, Part.Plane))
    for a,b in ((face,skin),(skin,face)):
        for p in a.tessellate(max(0.05,source.BoundBox.DiagonalLength/100))[0]:
            require(Part.Vertex(p).distToShape(b)[0]<tol)
    return feature


source = Part.read(str(root/"input.step"))
doc = App.newDocument("CoServe")
try:
    require(source.isValid())
    if source.Solids:
        require(len(source.Solids)==1 and len(source.Faces)==len(source.Solids[0].Faces))
        solid = source.Solids[0]
        curved = any(not isinstance(f.Surface,(Part.Plane,Part.Cylinder)) for f in solid.Faces)
        result = loft(doc,solid) if curved else plate(doc,solid)
    else:
        result = loft(doc,source)
    result.Visibility = True
    doc.recompute()
    require(all(obj.isValid() for obj in doc.Objects))
    doc.saveAs(str(root/"model.FCStd"))
except ValueError:
    (root/"unsupported").touch()
finally:
    App.closeDocument(doc.Name)
