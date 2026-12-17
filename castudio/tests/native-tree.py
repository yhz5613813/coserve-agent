"""Run via FreeCADCmd from the native export integration test."""
from pathlib import Path
import math
import FreeCAD as App
import Part

root = Path.cwd()
V = App.Vector
if not (root/"plate.FCStd").exists():
    plate = Part.makeBox(154,92,7,V(-77,-46,0))
    for x in (-40,40):
        plate = plate.cut(Part.makeCylinder(6,9,V(x,0,-1)))
    plate.exportStep(str(root/"plate.step"))
    rings = [Part.Wire([Part.makeCircle(r,V(0,0,z))]) for z,r in [(0,30),(30,18),(60,30)]]
    Part.makeLoft(rings,False).exportStep(str(root/"loft.step"))
    Part.makeLoft(rings,True).exportStep(str(root/"solid.step"))
    Part.makeSphere(10).exportStep(str(root/"sphere.step"))
else:
    doc = App.openDocument(str(root/"plate.FCStd"))
    assert doc.Pad.Length.Value == 7
    assert doc.Hole.Diameter.Value == doc.Hole001.Diameter.Value == 12
    doc.Hole.Diameter = 18
    doc.recompute()
    doc.saveAs(str(root/"edited.FCStd"))
    App.closeDocument(doc.Name)
    doc = App.openDocument(str(root/"edited.FCStd"))
    assert doc.Hole.Diameter.Value == 18 and doc.Hole001.Diameter.Value == 12
    assert doc.Body.Shape.isValid()
    volume = doc.Body.Shape.Volume
    assert abs(volume - 7*(154*92-math.pi*(81+36))) < 1e-4
    doc.Pad.Length = 11
    doc.recompute()
    assert abs(doc.Body.Shape.Volume-volume*11/7)<1e-4
    App.closeDocument(doc.Name)
    doc = App.openDocument(str(root/"loft.FCStd"))
    initial = doc.Loft.Shape.Area
    assert abs(doc.Section001.Radius.Value-18)<1e-5
    doc.Section001.Radius = 24
    doc.recompute()
    doc.saveAs(str(root/"reshaped.FCStd"))
    App.closeDocument(doc.Name)
    doc = App.openDocument(str(root/"reshaped.FCStd"))
    area = doc.Loft.Shape.Area
    assert doc.Section001.Radius.Value == 24 and doc.Loft.Shape.isValid() and abs(initial-area)>1
    App.closeDocument(doc.Name)
    doc = App.openDocument(str(root/"solid.FCStd"))
    original = doc.Loft.Shape.Volume
    doc.Section001.Radius = 24
    doc.recompute()
    assert doc.Loft.Shape.isValid() and len(doc.Loft.Shape.Solids)==1 and doc.Loft.Shape.Volume>original
    (root/"verified.txt").write_text(f"plate={volume} loft={initial} -> {area} solid={original} -> {doc.Loft.Shape.Volume}")
    App.closeDocument(doc.Name)
