"""File-local face evidence and explicit engineering checks on a STEP B-rep."""
import math
import numpy as np
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepLProp import BRepLProp_SLProps
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.TopAbs import TopAbs_IN, TopAbs_REVERSED
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Lin, gp_Pnt, gp_Dir


def unit(x):
    v = np.array(x, dtype=float)
    if v.shape != (3,) or not np.isfinite(v).all() or not np.linalg.norm(v):
        raise ValueError("Expected a nonzero direction")
    return v / np.linalg.norm(v)


def angle(a, b, *, oriented=False):
    dot = np.dot(a, b)
    return math.degrees(math.atan2(np.linalg.norm(np.cross(a, b)), dot if oriented else abs(dot)))


def locate_anchors(shape, anchors):
    """Reacquire the first surface along each datum ray on the new B-rep."""
    probe = IntCurvesFace_ShapeIntersector()
    probe.Load(shape, 1e-7)
    points = []
    for anchor in anchors:
        ray = gp_Lin(gp_Pnt(*anchor["point"]), gp_Dir(*unit(anchor["direction"])))
        probe.Perform(ray, 0., 1e10)
        if not probe.IsDone() or not probe.NbPnt() or probe.State(1) != TopAbs_IN:
            raise ValueError(f'{anchor["name"]}: ray missed or hit a boundary')
        if probe.NbPnt() > 1 and probe.WParameter(2) - probe.WParameter(1) <= 1e-7:
            raise ValueError(f'{anchor["name"]}: overlapping surfaces')
        points.append(probe.Pnt(1).Coord())
    return points


def measure(faces, records, check):
    def face_id(key):
        i = check[key]
        if type(i) is not int or not 0 <= i < len(faces):
            raise ValueError("Unknown face")
        return i

    a = face_id("a")
    kind = check["kind"]
    if kind == "diameter":
        return 2 * records[a]["radius_mm"]
    if kind in ("profile", "tangent"):
        # A ray from an explicit section station selects the trimmed surface.
        origin, direction = gp_Pnt(*check["origin"]), gp_Dir(*unit(check["direction"]))
        ray = gp_Lin(origin, direction)
        def hit(i):
            probe = IntCurvesFace_ShapeIntersector()
            probe.Load(faces[i], 1e-7)
            probe.Perform(ray, 0., 1e10)
            if not probe.IsDone() or probe.NbPnt() != 1:
                raise ValueError("Section ray needs one intersection per face")
            props = BRepLProp_SLProps(BRepAdaptor_Surface(faces[i]), probe.UParameter(1),
                                      probe.VParameter(1), 1, 1e-7)
            return probe.WParameter(1), props
        distance, first = hit(a)
        if kind == "profile":
            return distance
        b = face_id("b")
        other, second = hit(b)
        if abs(distance - other) > 1e-7 or not first.IsNormalDefined() or not second.IsNormalDefined():
            raise ValueError("No regular common seam point")
        # Surface derivatives omit the topological orientation of the face.
        def normal(i, props):
            n = np.asarray(props.Normal().Coord())
            return -n if faces[i].Orientation() == TopAbs_REVERSED else n
        return angle(normal(a, first), normal(b, second), oriented=True)
    b = face_id("b")
    if kind == "gap":
        gap = BRepExtrema_DistShapeShape(faces[a], faces[b])
        if not gap.IsDone():
            raise ValueError("Separation unavailable")
        return gap.Value()
    if kind == "alignment":
        # Signed separation of face bounding-box centres on a named world axis.
        axis = ("x", "y", "z").index(check["axis"])
        def centre(i):
            box = records[i]["bbox_mm"]
            return (box["min"][axis] + box["max"][axis]) / 2
        return centre(b) - centre(a)
    if kind not in ("axis_angle", "axis_distance"):
        raise ValueError("Unknown check")
    u, v = records[a]["axis"], records[b]["axis"]
    if kind == "axis_angle":
        return angle(u, v)
    delta = np.subtract(records[b]["origin_mm"], records[a]["origin_mm"])
    normal = np.cross(u, v)
    # Within 0.01 degrees, use B's reference point on the axis. The infinite
    # lines can intersect far outside the parts despite a local offset.
    if np.linalg.norm(normal) <= math.sin(math.radians(0.01)):
        return np.linalg.norm(np.cross(delta, u))
    return abs(np.dot(delta, unit(normal)))


def inspect_features(shapes, bbox, checks, trusted):
    faces = [TopoDS.Face_s(shape) for shape in shapes]
    records, results = [], []
    for i, face in enumerate(faces):
        surface = BRepAdaptor_Surface(face)
        record = {"face": i, "surface": surface.GetType().name, "bbox_mm": bbox(face)}
        if surface.GetType() == GeomAbs_Cylinder:
            cylinder = surface.Cylinder()
            record.update(axis=cylinder.Axis().Direction().Coord(), origin_mm=cylinder.Location().Coord(),
                          radius_mm=cylinder.Radius())
        records.append(record)
    for check in checks:
        item = {"request": check, "status": "unknown"}
        results.append(item)
        try:
            value = float(measure(faces, records, check))
            if not math.isfinite(value):
                raise ValueError("Undefined measurement")
            item.update(actual=value, unit="deg" if check["kind"] in ("axis_angle", "tangent") else "mm")
            if isinstance(check.get("target"), (int, float)):
                item["deviation"] = value - check["target"]
            tol = check.get("tolerance")
            if trusted and "deviation" in item and isinstance(tol, (int, float)) and tol >= 0 and check.get("evidence") and check.get("toleranceSource"):
                item["status"] = "pass" if abs(item["deviation"]) <= tol else "fail"
            else:
                item["reason"] = "Need valid solid, units, target, evidence and sourced tolerance"
        except (ValueError, KeyError, TypeError) as error:
            item["reason"] = str(error)
    return {"faces": records, "checks": results}
