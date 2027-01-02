"""Run with the desktop geometry runtime. No CATIA installation required."""
import math
import os
from pathlib import Path
import sys
import tempfile
import shutil

from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder, BRepPrimAPI_MakeBox
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Writer, STEPControl_AsIs

sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'plugins'/'coserve-catia'/'resources'))
from catia_spec import read_spec, verify_exchange, metrics


def cylinder(x,y,r,h=20):
    return BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(x,y,0),gp_Dir(0,0,1)),r,h).Shape()


def check(shape):
    writer = STEPControl_Writer()
    assert writer.Transfer(shape,STEPControl_AsIs)==IFSelect_RetDone
    assert writer.Write('input.step')==IFSelect_RetDone
    return read_spec()


original = Path.cwd()
with tempfile.TemporaryDirectory() as tmp:
    os.chdir(tmp)
    try:
        # Off-axis intersections exercise curved trims with different seam splits.
        # A tighter independent integration is a reference for mass properties.
        from OCP.BRepPrimAPI import BRepPrimAPI_MakeSphere
        from OCP.BRepGProp import BRepGProp
        from OCP.GProp import GProp_GProps
        blank = BRepPrimAPI_MakeSphere(80).Shape()
        cutter = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(66,0,-100),gp_Dir(0,0,1)),13,200).Shape()
        bored = BRepAlgoAPI_Cut(blank, cutter).Shape()
        _, mass, area, *_ = metrics(bored)
        for method, value in [(BRepGProp.VolumeProperties_s,mass),(BRepGProp.SurfaceProperties_s,area)]:
            props = GProp_GProps()
            method(bored, props, 1e-11)
            assert math.isclose(value,props.Mass(),rel_tol=1e-8), (value,props.Mass())
        stock = cylinder(0,0,82.5)
        flange = BRepAlgoAPI_Cut(stock,cylinder(0,0,40)).Shape()
        for i in range(8):
            angle = i*math.pi/4
            flange = BRepAlgoAPI_Cut(flange,cylinder(62.5*math.cos(angle),62.5*math.sin(angle),9)).Shape()
        spec = check(flange)
        assert spec['kind']=='round' and [p['diameter'] for p in spec['points']]==[80]+[18]*8
        assert spec['points'][1]['x']==62.5 and spec['points'][3]['y']==62.5
        shutil.copyfile('input.step','check.stp')
        verify_exchange()
        plate = BRepPrimAPI_MakeBox(90,60,20).Shape()
        for x,r in [(10,3),(50,6)]:
            plate = BRepAlgoAPI_Cut(plate,cylinder(x,25,r)).Shape()
        spec = check(plate)
        assert spec['kind']=='plate' and spec['cx']==45 and spec['cy']==30
        assert [p['diameter'] for p in spec['points']]==[6,12]
        forced = read_spec(complex_profiles=True, write_transfer=True, geometry_only=True)
        assert forced['kind']=='solid-copy'
        shutil.copyfile('transfer.stp','check.stp')
        verify_exchange(require_solid=True)
        mirrored = BRepPrimAPI_MakeBox(90,60,20).Shape()
        for x,r in [(10,3),(50,6)]:
            mirrored = BRepAlgoAPI_Cut(mirrored,cylinder(x,35,r)).Shape()
        check(mirrored)
        try:
            verify_exchange(require_solid=True)
        except ValueError as error:
            assert 'differs' in str(error)
        else:
            raise AssertionError('mirrored hole positions passed solid verification')
        check(flange)
        try:
            verify_exchange()
        except ValueError:
            pass
        else:
            raise AssertionError('wrong STEP round trip was accepted')
        writer = STEPControl_Writer()
        for body in (stock, BRepPrimAPI_MakeBox(gp_Pnt(200,0,0),30,20,10).Shape()):
            assert writer.Transfer(body,STEPControl_AsIs)==IFSelect_RetDone
        assert writer.Write('input.step')==IFSelect_RetDone
        assert read_spec() is None
        shutil.copyfile('input.step','check.stp')
        verify_exchange()
        blind = BRepAlgoAPI_Cut(stock,cylinder(0,0,40,10)).Shape()
        assert check(blind) is None and not Path('solid.stp').exists()
        notch = BRepAlgoAPI_Cut(stock,cylinder(82.5,0,5)).Shape()
        assert check(notch) is None
        print('PASS STEP flange, offset plate, multi-body, blind hole, notch and wrong-file rejection')
    finally:
        os.chdir(original)

# Equal area, bounds and zero volume do not imply equivalent surface geometry.
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakePolygon, BRepBuilderAPI_MakeFace
from OCP.TopoDS import TopoDS
with tempfile.TemporaryDirectory() as tmp:
    os.chdir(tmp)
    try:
        for side in (0,1):
            wire = BRepBuilderAPI_MakePolygon()
            for x,y in ((0,0),(50,0),(50*side,35)):
                wire.Add(gp_Pnt(x,y,0))
            wire.Close()
            assert check(BRepBuilderAPI_MakeFace(wire.Wire()).Shape()) is None
            if side==0:
                shutil.copyfile('input.step','check.stp')
                verify_exchange()
        try:
            verify_exchange()
        except ValueError as error:
            assert 'deviation' in str(error)
        else:
            raise AssertionError('mirrored open face passed')
        print('PASS mirrored surface rejected')
    finally:
        os.chdir(original)
