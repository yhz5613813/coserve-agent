"""File-local face evidence and explicit engineering checks on a STEP B-rep."""
import math
import re
import numpy as np
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepLProp import BRepLProp_SLProps
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_Sphere
from OCP.IntCurveSurface import IntCurveSurface_In, IntCurveSurface_Out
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


def section_depths(probe, check):
    """Ordered boundaries from an exterior datum, including internal voids."""
    ray = gp_Lin(gp_Pnt(*check["origin"]), gp_Dir(*unit(check["direction"])))
    probe.Perform(ray, 0., 1e10)
    if not probe.IsDone() or not probe.NbPnt() or probe.NbPnt() % 2:
        raise ValueError("Need complete section crossings from outside the solid")
    depths = []
    for i in range(1, probe.NbPnt() + 1):
        depth = probe.WParameter(i)
        transition = IntCurveSurface_In if i % 2 else IntCurveSurface_Out
        if (probe.State(i) != TopAbs_IN or probe.Transition(i) != transition
                or depth - (depths[-1] if depths else 0) <= 1e-7):
            raise ValueError("Ambiguous section: boundary, tangent or overlapping solids")
        depths.append(depth)
    return depths


def dimension(check, unit_name):
    """Interpret only a single explicit callout. Never infer limits from precision."""
    target, tol = check.get("target"), check.get("tolerance")
    if "annotation" not in check:
        return target, None if tol is None else (-tol, tol)
    text = check["annotation"].strip().replace("−", "-")
    n = r"(?:\d+(?:\.\d+)?|\.\d+)"
    match = re.fullmatch(rf"([Ø⌀ΦφR]?)\s*({n})\s*(mm|°)?\s*(?:±\s*({n})|([+-]{n}|0)\s*/\s*([+-]{n}|0))?\s*(mm|°)?", text)
    if not match:
        raise ValueError("Unsupported or ambiguous dimension callout")
    symbol, raw, suffix, symmetric, upper, lower, end = match.groups()
    expected = {"diameter": "Ø", "radius": "R"}.get(check["kind"], "")
    if (("Ø" if symbol in ("⌀", "Φ", "φ") else symbol) != expected
            or any(s and s != ("°" if unit_name == "deg" else "mm") for s in (suffix, end))
            or (unit_name == "deg" and not (suffix or end))):
        raise ValueError("Callout symbol or unit conflicts with measurement")
    nominal = float(raw)
    if not math.isfinite(nominal) or (target is not None and target != nominal):
        raise ValueError("Conflicting dimension target")
    if symmetric or upper:
        limits = (-float(symmetric), float(symmetric)) if symmetric else (float(lower), float(upper))
        if (not all(map(math.isfinite, limits)) or limits[0] > limits[1]
                or (tol is not None and limits != (-tol, tol))):
            raise ValueError("Conflicting dimension limits")
        return nominal, limits
    return nominal, None if tol is None else (-tol, tol)


def measure(faces, records, check):
    def face_id(key):
        i = check[key]
        if type(i) is not int or not 0 <= i < len(faces):
            raise ValueError("Unknown face")
        return i

    a = face_id("a")
    kind = check["kind"]
    if kind in ("diameter", "radius"):
        record = records[a]
        evidence = check.get("evidence", "")
        if re.search(r"孔|bore|hole", evidence, re.I) and not record.get("bore_candidate"):
            raise ValueError("Hole needs a full inward cylinder; verify partial or split faces separately")
        if re.search(r"圆角|fillet", evidence, re.I) and record.get("sweep_deg", 360) >= 359.999:
            raise ValueError("Full cylinder cannot establish a fillet")
        return (2 if kind == "diameter" else 1) * records[a]["radius_mm"]
    if kind in ("profile", "tangent", "normal_angle"):
        # A ray from an explicit section station selects the trimmed surface.
        origin, direction = gp_Pnt(*check["origin"]), gp_Dir(*unit(check["direction"]))
        ray = gp_Lin(origin, direction)
        def hit(i):
            probe = IntCurvesFace_ShapeIntersector()
            probe.Load(faces[i], 1e-7)
            probe.Perform(ray, 0., 1e10)
            if not probe.IsDone() or probe.NbPnt() != 1:
                raise ValueError("Section ray needs one intersection per face")
            if kind == "normal_angle" and probe.State(1) != TopAbs_IN:
                raise ValueError("Ambiguous surface boundary")
            props = BRepLProp_SLProps(BRepAdaptor_Surface(faces[i]), probe.UParameter(1),
                                      probe.VParameter(1), 1, 1e-7)
            return probe.WParameter(1), props
        distance, first = hit(a)
        if kind == "profile":
            return distance
        if kind == "normal_angle":
            if not first.IsNormalDefined():
                raise ValueError("Undefined surface normal")
            n = np.asarray(first.Normal().Coord())
            if faces[a].Orientation() == TopAbs_REVERSED:
                n = -n
            return angle(n, unit(check["normal"]), oriented=True)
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
    if kind == "plane_distance":
        planes = [BRepAdaptor_Surface(faces[i]) for i in (a, b)]
        if a == b or any(p.GetType() != GeomAbs_Plane for p in planes):
            raise ValueError("Need two distinct planar faces")
        p, q = (s.Plane() for s in planes)
        if not p.Axis().Direction().IsParallel(q.Axis().Direction(), 1e-10):
            raise ValueError("Nonparallel dimension planes")
        return p.Distance(q.Location())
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


def inspect_features(shapes, bbox, checks, trusted, root):
    faces = [TopoDS.Face_s(shape) for shape in shapes]
    records, results = [], []
    for i, face in enumerate(faces):
        surface = BRepAdaptor_Surface(face)
        record = {"face": i, "surface": surface.GetType().name, "bbox_mm": bbox(face)}
        if surface.GetType() == GeomAbs_Sphere:
            record.update(radius_mm=surface.Sphere().Radius())
        if surface.GetType() == GeomAbs_Cylinder:
            cylinder = surface.Cylinder()
            sweep = math.degrees(surface.LastUParameter() - surface.FirstUParameter())
            record.update(sweep_deg=sweep, bore_candidate=bool(sweep >= 359.999 and face.Orientation() == TopAbs_REVERSED))
            record.update(axis=cylinder.Axis().Direction().Coord(), origin_mm=cylinder.Location().Coord(),
                          radius_mm=cylinder.Radius())
        records.append(record)
    probe = None
    for check in checks:
        item = {"request": check, "status": "unknown"}
        results.append(item)
        try:
            ready = trusted and check.get("evidence") and check.get("toleranceSource")
            expect = check.get("expect")
            # A re-check copied from an earlier STEP is valid only while each face number still names the same kind of surface.
            if expect is not None and (expect["faces"] != len(records) or any(
                    not 0 <= check[name] < len(records) or records[check[name]]["surface"] != surface
                    for name, surface in expect["surfaces"].items())):
                item["reason"] = "Face numbering changed since the checked version"
                continue
            if check["kind"] == "section":
                if probe is None:
                    probe = IntCurvesFace_ShapeIntersector()
                    probe.Load(root, 1e-7)
                depths = section_depths(probe, check)
                item.update(depths=depths, unit="mm")
                expected = check.get("depths")
                tol = check.get("tolerance")
                if not expected or tol is None or not ready:
                    item["reason"] = "Need valid solid, section depths, datum evidence and sourced tolerance"
                elif len(expected) != len(depths):
                    item.update(status="fail", reason="Different number of section boundaries")
                else:
                    errors = [x - y for x, y in zip(depths, expected)]
                    worst = max(map(abs, errors))
                    item.update(errors=errors, maxDeviation=worst, status="pass" if worst <= tol else "fail")
                continue
            value = float(measure(faces, records, check))
            if not math.isfinite(value):
                raise ValueError("Undefined measurement")
            item.update(actual=value, unit="deg" if check["kind"] in ("axis_angle", "tangent", "normal_angle") else "mm")
            target, limits = dimension(check, item["unit"])
            if target is not None:
                item.update(target=target, deviation=value - target)
            if ready and target is not None and limits is not None:
                item["limits"] = limits
                item["status"] = "pass" if target + limits[0] <= value <= target + limits[1] else "fail"
            else:
                item["reason"] = "Need valid solid, units, target, evidence and sourced tolerance"
        except (ValueError, KeyError, TypeError) as error:
            item["reason"] = str(error)
    return {"checks": results, "faces": records}
