"""Read-only topology for an already transferred OCCT solid, in millimetres.

extract_solid returns live OCCT geometry, without meshing, fitting or healing.
Indices are zero based. A loop follows material-oriented edge occurrences.
Both curves use increasing native parameters; traverse backwards for sign -1.
A collapsed pole has one pcurve and no spatial curve or opposite half-edge.
inspect_solid returns just the JSON-safe inventory. Only prepare_solid may
interpolate replacement UV trims, on a private deep copy for analysis.
"""
from collections import Counter, defaultdict
from dataclasses import dataclass, field
import math
from io import BytesIO

from OCP import Standard
from OCP.BRep import BRep_Builder
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.ElSLib import ElSLib
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.GeomTools import GeomTools
from OCP.TColgp import TColgp_HArray1OfPnt2d
from OCP.TColStd import TColStd_HArray1OfReal
from OCP.gp import gp_Pnt, gp_Pnt2d, gp_Vec

from OCP.Adaptor3d import Adaptor3d_CurveOnSurface
from OCP.BOPAlgo import BOPAlgo_ArgumentAnalyzer
from OCP.BRep import BRep_Tool as Tool
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepClass3d import BRepClass3d, BRepClass3d_SolidClassifier
from OCP.BRepGProp import BRepGProp
from OCP.BRepTools import BRepTools, BRepTools_WireExplorer
from OCP.GProp import GProp_GProps
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAdaptor import GeomAdaptor_Curve, GeomAdaptor_Surface
from OCP.GeomLib import GeomLib_CheckCurveOnSurface
from OCP.TopAbs import (TopAbs_SOLID, TopAbs_SHELL, TopAbs_FACE, TopAbs_WIRE,
                        TopAbs_EDGE, TopAbs_VERTEX, TopAbs_FORWARD, TopAbs_REVERSED, TopAbs_OUT)
from OCP.TopExp import TopExp
from OCP.TopTools import TopTools_IndexedMapOfShape
from OCP.TopoDS import TopoDS, TopoDS_Iterator, TopoDS_Shape

# OCCT writes sampled SameParameter tolerances. Allow one nanometre of
# numerical discrepancy, but never let a loose tolerance hide a large gap.
_GEOMETRY_ERRORS = (Standard.Standard_Failure, Standard.Standard_ConstructionError,
                    Standard.Standard_DomainError, Standard.Standard_RangeError,
                    Standard.Standard_OutOfRange, Standard.Standard_NullObject,
                    Standard.Standard_NumericError, Standard.Standard_NoSuchObject)
FLOOR_MM = 1e-6
LIMIT_MM = 1e-4


@dataclass
class HalfEdge:
    edge: int
    face: int
    sign: int
    start: int
    end: int
    pcurve: object
    interval: tuple
    deviation_mm: float
    twin: int | None = None


@dataclass
class Edge:
    shape: object
    curve: object
    interval: tuple
    uses: list = field(default_factory=list)


@dataclass
class Loop:
    wire: object
    outer: bool
    halfedges: list


@dataclass
class Face:
    shape: object
    shell: int
    sign: int
    surface: object
    loops: list = field(default_factory=list)


@dataclass
class Topology:
    solid: object
    outer_shell: int
    shells: list = field(default_factory=list)
    faces: list = field(default_factory=list)
    edges: list = field(default_factory=list)
    vertices: list = field(default_factory=list)
    halfedges: list = field(default_factory=list)


class TrimDeviation(ValueError):
    """A face trim disagrees with its shared spatial edge."""


def _require(ok, message):
    if not ok:
        raise ValueError(message)


def check_straight_poles(points):
    # A clamped nonrational B-spline with strictly ordered collinear
    # control points traces a segment without doubling back.
    _require(2 <= len(points) <= 64, 'Unexpected linear spline size')
    start, end = points[0], points[-1]
    length = math.dist(start, end)
    _require(length >= .01, 'Short closed or degenerate spline')
    axis = tuple((b-a)/length for a,b in zip(start,end))
    previous = 0.
    for point in points[1:-1]:
        u = sum((v-a)*n for v,a,n in zip(point,start,axis))
        _require(previous < u < length and math.dist(point, tuple(a+u*n for a,n in zip(start,axis))) <= 1e-9,
                 'Spline is not a straight segment')
        previous = u


def _sign(shape):
    orientation = shape.Orientation()
    _require(orientation in (TopAbs_FORWARD, TopAbs_REVERSED), "Internal or external boundary")
    return 1 if orientation == TopAbs_FORWARD else -1


def _children(shape, kind):
    it = TopoDS_Iterator(shape)
    _require(it.More(), "Empty boundary")
    while it.More():
        child = it.Value()
        _require(child.ShapeType() == kind, "Unexpected boundary component")
        _sign(child)
        yield child
        it.Next()


def _finite(distance, limit, context):
    _require(0 <= distance <= limit, f"{context}: {distance:g} mm exceeds {limit:g} mm")


def _tol(shape):
    tol = Tool.Tolerance_s(shape)
    _finite(tol, LIMIT_MM, "Invalid shape tolerance")
    return max(FLOOR_MM, tol)


def _kind(adaptor):
    name = adaptor.GetType().name.removeprefix("GeomAbs_")
    name = name.replace("SurfaceOf", "").removesuffix("Surface").removesuffix("Curve")
    _require(name != "Other", "Unsupported geometry")
    return name.lower()


def _check_side(edge, face, pc, interval, start, end, sign):
    a, b = interval
    _require(math.isfinite(a) and math.isfinite(b) and a < b and interval == edge.interval,
             "Invalid or mismatched parameter ranges")
    limit = _tol(edge.shape)
    c2 = Geom2dAdaptor_Curve(pc, a, b)
    lifted = Adaptor3d_CurveOnSurface(c2, GeomAdaptor_Surface(face.surface))
    v0, v1 = (start, end) if sign == 1 else (end, start)
    for t, vertex in ((a, v0), (b, v1)):
        point = Tool.Pnt_s(vertex)
        _finite(lifted.Value(t).Distance(point), _tol(vertex) + limit, "PCurve endpoint")
        if edge.curve is not None:
            _finite(edge.curve.Value(t).Distance(point), _tol(vertex) + limit, "Edge endpoint")
    if edge.curve is None:
        _require(start.IsSame(end), "Collapsed edge has distinct vertices")
        # Degenerate poles have no 3D curve. Accept only an analytic isoline
        # whose singularity can be established from its carrier.
        _require(_kind(c2) == "line" and _kind(GeomAdaptor_Surface(face.surface)) in
                 ("sphere", "cone", "revolution", "torus"), "Unsupported collapsed edge")
        _require(abs(pc.Value(a).Y() - pc.Value(b).Y()) <= 1e-12, "Invalid pole trim")
        _require(abs(pc.Value(a).X() - pc.Value(b).X()) <= 2 * math.pi + 1e-10, "Repeated pole")
        dist = max(lifted.Value(a + (b-a)*i/4).Distance(Tool.Pnt_s(start)) for i in range(5))
    else:
        checker = GeomLib_CheckCurveOnSurface(GeomAdaptor_Curve(edge.curve, a, b))
        checker.Perform(lifted)
        _require(checker.IsDone(), "Could not verify PCurve")
        dist = checker.MaxDistance()
    _require(math.isfinite(dist) and dist >= 0, "Invalid PCurve distance")
    return dist


def _loop(data, face_id, wire, outer, edges, vertices):
    face = data.faces[face_id]
    order = []
    # A wire explorer can silently return only a connected subset.
    counts = Counter((edges.Add(e), _sign(e)) for e in _children(wire, TopAbs_EDGE))
    explorer = BRepTools_WireExplorer(wire, face.shape)
    while explorer.More():
        e = explorer.Current()
        sign = _sign(e)
        identity = (edges.FindIndex(e), sign)
        _require(counts[identity] > 0, "Unexpected wire occurrence")
        counts[identity] -= 1
        idx = identity[0] - 1
        if idx >= len(data.edges):
            data.edges.extend([None] * (idx + 1 - len(data.edges)))
        if data.edges[idx] is None:
            _require(Tool.SameRange_s(e) and Tool.SameParameter_s(e), "Unaligned edge parameters")
            _require(len(list(_children(e, TopAbs_VERTEX))) == 2, "Invalid edge endpoints")
            curve = Tool.Curve_s(e, 0., 0.)
            _require((curve is None) == Tool.Degenerated_s(e), "Missing or invalid 3D curve")
            data.edges[idx] = Edge(TopoDS.Edge_s(e.Oriented(TopAbs_FORWARD)), curve, Tool.Range_s(e))
        edge = data.edges[idx]
        start, end = TopExp.FirstVertex_s(e, True), TopExp.LastVertex_s(e, True)
        _require(not start.IsNull() and not end.IsNull(), "Missing vertex")
        # OCCT selects the second seam representation using both orientations.
        pc = Tool.CurveOnSurface_s(e, face.shape, 0., 0.)
        _require(pc is not None, "Missing PCurve")
        interval = Tool.Range_s(e, face.shape)
        deviation = _check_side(edge, face, pc, interval, start, end, sign)
        half = HalfEdge(idx, face_id, sign, vertices.Add(start)-1, vertices.Add(end)-1,
                        pc, interval, deviation)
        order.append(len(data.halfedges))
        edge.uses.append(len(data.halfedges))
        data.halfedges.append(half)
        explorer.Next()
    _require(not any(counts.values()), "Incomplete wire traversal")
    carrier = GeomAdaptor_Surface(face.surface)
    for i, j in zip(order, order[1:] + order[:1]):
        left, right = data.halfedges[i], data.halfedges[j]
        _require(left.end == right.start, "Open face loop")
        # Do not reduce modulo a period: a swapped seam can match perfectly
        # in 3D while connecting opposite sides of the trimmed UV domain.
        uv = left.pcurve.Value(left.interval[1 if left.sign > 0 else 0])
        next_uv = right.pcurve.Value(right.interval[0 if right.sign > 0 else 1])
        tol = 2 * _tol(TopoDS.Vertex_s(vertices.FindKey(left.end + 1)))
        _require(abs(uv.X() - next_uv.X()) <= carrier.UResolution(tol) and
                 abs(uv.Y() - next_uv.Y()) <= carrier.VResolution(tol), "Open UV loop")
    return Loop(wire, outer, order)


def _connected(nodes, links):
    remaining = set(nodes)
    _require(remaining, "Empty component")
    stack = [remaining.pop()]
    while stack:
        for other in links[stack.pop()]:
            if other in remaining:
                remaining.remove(other)
                stack.append(other)
    _require(not remaining, "Disconnected shell or non-manifold vertex")


def _pair(data):
    neighbors = defaultdict(set)
    halves = data.halfedges
    for edge in data.edges:
        if edge.curve is None:
            _require(len(edge.uses) == 1, "Repeated degenerate edge")
            continue
        _require(len(edge.uses) == 2, "Open or non-manifold edge")
        i, j = edge.uses
        a, b = halves[i], halves[j]
        _require(a.sign == -b.sign and (a.start, a.end) == (b.end, b.start), "Inconsistent half-edges")
        fa, fb = data.faces[a.face], data.faces[b.face]
        _require(fa.shell == fb.shell, "Shared edge between shells")
        if a.face == b.face:
            t = sum(edge.interval)/2
            _require(Tool.IsClosed_s(edge.shape, fa.shape) and
                     a.pcurve.Value(t).Distance(b.pcurve.Value(t)) > 1e-12, "Missing seam side")
        neighbors[a.face].add(b.face)
        neighbors[b.face].add(a.face)
        a.twin, b.twin = j, i
    # At each vertex, crossing an edge and following its next use must
    # form one cycle, even for a periodic edge whose endpoints coincide.
    fans = defaultdict(list)
    turns = defaultdict(set)
    shells = defaultdict(list)
    for i, face in enumerate(data.faces):
        shells[face.shell].append(i)
        for loop in face.loops:
            ids = [h for h in loop.halfedges if halves[h].twin is not None]
            _require(ids, "Loop contains only collapsed edges")
            for incoming, outgoing in zip(ids, ids[1:] + ids[:1]):
                fans[halves[outgoing].start].append(outgoing)
                turns[halves[incoming].twin].add(outgoing)
    for members in shells.values():
        _connected(members, neighbors)
    for members in fans.values():
        _connected(members, turns)


def _extract(shape, *, defer_deviation=False):
    _require(isinstance(shape, TopoDS_Shape) and not shape.IsNull() and shape.ShapeType() == TopAbs_SOLID, "Expected one solid")
    _sign(shape)
    solid = TopoDS.Solid_s(shape)
    _require(BRepCheck_Analyzer(solid).IsValid(), "Invalid solid")
    classifier = BRepClass3d_SolidClassifier(solid)
    classifier.PerformInfinitePoint(1e-7)
    _require(classifier.State() == TopAbs_OUT, "Inverted or unbounded solid")
    outer = BRepClass3d.OuterShell_s(solid)
    data = Topology(solid, -1)
    edges, vertices, faces = (TopTools_IndexedMapOfShape() for _ in range(3))
    for si, item in enumerate(_children(solid, TopAbs_SHELL)):
        shell = TopoDS.Shell_s(item)
        _require(Tool.IsClosed_s(shell), "Open shell")
        if shell.IsSame(outer):
            data.outer_shell = si
        data.shells.append(shell)
        for item in _children(shell, TopAbs_FACE):
            f = TopoDS.Face_s(item)
            _require(not faces.Contains(f), "Duplicate face")
            fi = faces.Add(f) - 1
            _tol(f)
            face = Face(f, si, _sign(f), Tool.Surface_s(f))
            _require(face.surface is not None, "Missing surface")
            data.faces.append(face)
            boundary = BRepTools.OuterWire_s(f)
            for w in _children(f, TopAbs_WIRE):
                face.loops.append(_loop(data, fi, TopoDS.Wire_s(w), w.IsSame(boundary), edges, vertices))
            _require(sum(loop.outer for loop in face.loops) == 1, "Ambiguous outer trim")
    _require(data.outer_shell >= 0, "Missing outer shell")
    data.vertices = [TopoDS.Vertex_s(vertices.FindKey(i+1)) for i in range(vertices.Extent())]
    _pair(data)
    # Report the largest mismatch rather than an arbitrary first edge.
    failed = [h for h in data.halfedges if h.deviation_mm > _tol(data.edges[h.edge].shape)]
    if failed and not defer_deviation:
        worst = max(failed, key=lambda h: h.deviation_mm)
        limit = _tol(data.edges[worst.edge].shape)
        raise TrimDeviation(f"PCurve deviation on face {worst.face}, edge {worst.edge} ({len(failed)} invalid sides): "
                            f"{worst.deviation_mm:g} mm exceeds {limit:g} mm")
    check = BOPAlgo_ArgumentAnalyzer()
    check.SetShape1(solid)
    check.SelfInterMode = True
    check.Perform()
    _require(not (check.HasFaulty() or check.HasErrors() or check.HasWarnings()), "Solid self-interference")
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(solid, props, 1e-8)
    _require(math.isfinite(props.Mass()) and props.Mass() > 0, "Invalid volume")
    return data


def extract_solid(shape):
    """Return native geometry and oriented connectivity. Treat handles as read-only."""
    try:
        return _extract(shape)
    except _GEOMETRY_ERRORS as exc:
        raise ValueError("OCCT could not validate this solid") from exc


def _inventory(data):
    return dict(faces=len(data.faces), edges=len(data.edges), shells=len(data.shells),
                vertices=len(data.vertices), loops=sum(len(f.loops) for f in data.faces),
                halfedges=len(data.halfedges),
                surfaces=dict(Counter(_kind(GeomAdaptor_Surface(f.surface)) for f in data.faces)),
                curves=dict(Counter(_kind(GeomAdaptor_Curve(e.curve)) if e.curve is not None
                                    else "degenerate" for e in data.edges)),
                pcurves=dict(Counter(_kind(Geom2dAdaptor_Curve(h.pcurve)) for h in data.halfedges)),
                seams=sum(h.twin is not None and data.halfedges[h.twin].face == h.face
                          for h in data.halfedges)//2,
                max_deviation_mm=max(h.deviation_mm for h in data.halfedges))

def inspect_solid(shape):
    """Return counts of unique spatial edges and all oriented trim occurrences."""
    try:
        return _inventory(extract_solid(shape))
    except _GEOMETRY_ERRORS as exc:
        raise ValueError("Could not classify solid geometry") from exc


# Analysis limits in mm. Charge every interpolation grid and independent
# validation grid, including rejected attempts, against a common solid budget.
_MAX_INITIAL_GAP = 0.02
_MAX_REPAIRS = 64
_MAX_POINTS = 250_000


def _uv(surface, point, seed):
    kind = surface.DynamicType().Name()
    if kind == "Geom_CylindricalSurface":
        u, v = ElSLib.Parameters_s(surface.Cylinder(), point)
    elif kind == "Geom_SphericalSurface":
        u, v = ElSLib.Parameters_s(surface.Sphere(), point)
        _require(abs(math.cos(v)) > 1e-8, "Ambiguous spherical pole")
    elif kind == "Geom_SurfaceOfRevolution":
        # Local least squares on the original chart, never a global search
        # that could jump to a different branch of the generating profile.
        u, v = seed.Coord()
        pos, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
        for _ in range(3):
            surface.D1(u, v, pos, du, dv)
            residual = gp_Vec(pos, point)
            aa, bb, ab = du.Dot(du), dv.Dot(dv), du.Dot(dv)
            det = aa*bb - ab*ab
            _require(det > max(1e-15, aa*bb*1e-12), "Singular revolution trim")
            u += (bb*du.Dot(residual) - ab*dv.Dot(residual))/det
            v += (aa*dv.Dot(residual) - ab*du.Dot(residual))/det
        _require(abs(v-seed.Y()) <= 0.01*(surface.Bounds()[3]-surface.Bounds()[2]),
                 "Ambiguous revolution branch")
    else:
        raise TrimDeviation("Unsupported surface for PCurve recovery")
    u += math.tau * round((seed.X()-u)/math.tau)
    _require(math.isfinite(v) and abs(u-seed.X()) <= 0.1, "Ambiguous periodic branch")
    return gp_Pnt2d(u, v)


def _interpolate(edge, surface, half, count):
    a, b = half.interval
    points = TColgp_HArray1OfPnt2d(1, count+1)
    params = TColStd_HArray1OfReal(1, count+1)
    previous = None
    for i in range(count+1):
        t = a + (b-a)*i/count if i < count else b
        point = edge.curve.Value(t)
        seed = half.pcurve.Value(t)
        if not surface.Value(*seed.Coord()).Distance(point) <= _MAX_INITIAL_GAP:
            raise TrimDeviation("Original trim exceeds recovery range")
        uv = _uv(surface, point, seed)
        _require(previous is None or abs(previous-uv.X()) < math.pi/2, "Discontinuous UV")
        previous = uv.X()
        distance = surface.Value(*uv.Coord()).Distance(point)
        if not distance <= Tool.Tolerance_s(edge.shape):
            raise TrimDeviation(f"3D edge off carrier by {distance:g} mm")
        points.SetValue(i+1, uv)
        params.SetValue(i+1, t)
    fit = Geom2dAPI_Interpolate(points, params, False, 1e-13)
    fit.Perform()
    _require(fit.IsDone(), "UV interpolation failed")
    return fit.Curve()


def _replacement(edge, surface, half, remaining):
    a, b = half.interval
    target = 0.95 * Tool.Tolerance_s(edge.shape)
    # Short knot spans on cylinder intersections can need one more grid.
    # Charge it to the same solid-wide budget and keep the edge tolerance.
    for count in (32, 64, 128, 256, 512, 1024, 2048, 4096, 8192):
        remaining -= count + 1
        _require(remaining >= 0, "PCurve recovery budget exceeded")
        pc = _interpolate(edge, surface, half, count)
        checker = GeomLib_CheckCurveOnSurface(GeomAdaptor_Curve(edge.curve, a, b))
        checker.Perform(Adaptor3d_CurveOnSurface(Geom2dAdaptor_Curve(pc, a, b),
                                                GeomAdaptor_Surface(surface)))
        _require(checker.IsDone(), "PCurve verification failed")
        if not 0 <= checker.MaxDistance() <= target:
            continue
        # Off-grid validation complements OCCT's numerical extremum search.
        steps = 4*count + 1
        remaining -= steps + 1
        _require(remaining >= 0, "PCurve recovery budget exceeded")
        for i in range(steps+1):
            t = a + (b-a)*i/steps
            gap = surface.Value(*pc.Value(t).Coord()).Distance(edge.curve.Value(t))
            if not 0 <= gap <= target:
                break
        else:
            return pc, remaining
    raise TrimDeviation("Cannot recover PCurve within original tolerance")


def _definition(geometry):
    if geometry is not None:
        stream = BytesIO()
        GeomTools.Write_s(geometry, stream)
        return stream.getvalue()


def _invariants(data, changed):
    return (
        data.outer_shell, len(data.shells),
        [(Tool.Pnt_s(v).Coord(), Tool.Tolerance_s(v)) for v in data.vertices],
        [(e.interval, e.uses, Tool.Tolerance_s(e.shape), _definition(e.curve)) for e in data.edges],
        [(f.shell, f.sign, Tool.Tolerance_s(f.shape), _definition(f.surface),
          [(loop.outer, loop.halfedges) for loop in f.loops]) for f in data.faces],
        [(h.edge, h.face, h.sign, h.start, h.end, h.twin, h.interval,
          None if i in changed else _definition(h.pcurve)) for i, h in enumerate(data.halfedges)])


def _prepare(shape):
    data = _extract(shape, defer_deviation=True)
    changed = {i for i,h in enumerate(data.halfedges)
               if h.deviation_mm > Tool.Tolerance_s(data.edges[h.edge].shape)}
    _require(len(changed) <= _MAX_REPAIRS, "Too many PCurves to recover")
    if changed:
        for i in changed:
            h = data.halfedges[i]
            edge, face = data.edges[h.edge], data.faces[h.face]
            if (h.deviation_mm > _MAX_INITIAL_GAP or edge.curve is None or h.twin is None
                    or data.halfedges[h.twin].face == h.face or Tool.IsClosed_s(edge.shape, face.shape)):
                raise TrimDeviation("Unsafe PCurve recovery on seam, pole or excessive gap")
        before = _invariants(data, changed)
        copy = BRepBuilderAPI_Copy(data.solid, True, False)
        remaining = _MAX_POINTS
        for i in sorted(changed):
            h = data.halfedges[i]
            edge, face = data.edges[h.edge], data.faces[h.face]
            pc, remaining = _replacement(edge, face.surface, h, remaining)
            target = TopoDS.Edge_s(copy.ModifiedShape(edge.shape))
            carrier = TopoDS.Face_s(copy.ModifiedShape(face.shape))
            _require(not target.IsSame(edge.shape), "Edge copy failed")
            BRep_Builder().UpdateEdge(target, pc, carrier, Tool.Tolerance_s(edge.shape))
        data = _extract(copy.Shape())
        _require(before == _invariants(data, changed), "Recovery changed protected geometry or topology")
        _require(all(h.deviation_mm <= Tool.Tolerance_s(data.edges[h.edge].shape)
                     for h in data.halfedges), "Recovered trim outside native tolerance")
    _require(BRepCheck_Analyzer(data.solid, True, False, True).IsValid(), "Exact solid check failed")
    return data.solid, dict(_inventory(data), repaired_pcurves=len(changed))


def prepare_solid(shape):
    """Return an analysis solid and inventory. Never alter the supplied solid."""
    try:
        return _prepare(shape)
    except _GEOMETRY_ERRORS as exc:
        raise ValueError("OCCT could not prepare solid trims") from exc
