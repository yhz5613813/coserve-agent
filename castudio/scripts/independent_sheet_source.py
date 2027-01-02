"""Recover bounded analytic or full-domain spline faces from a matched CAStudio publication."""
import hashlib
import math
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Curve2d, BRepAdaptor_Surface
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepTools import BRepTools
from OCP.GCPnts import GCPnts_AbscissaPoint
from OCP.Geom import Geom_BSplineSurface, Geom_BezierSurface
from OCP.GeomAbs import (GeomAbs_BSplineCurve, GeomAbs_BezierCurve, GeomAbs_Circle,
                         GeomAbs_Cylinder, GeomAbs_Line, GeomAbs_Plane)
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader
from OCP.StepShape import StepShape_Face
from OCP.TopAbs import (TopAbs_COMPOUND, TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD,
                        TopAbs_REVERSED, TopAbs_SHELL, TopAbs_WIRE)
from OCP.TopExp import TopExp, TopExp_Explorer
from OCP.TopoDS import TopoDS, TopoDS_Iterator
from OCP.TopTools import TopTools_IndexedMapOfShape
from OCP.gp import gp_Dir, gp_Vec


def _only(shape, kind):
    entries = TopoDS_Iterator(shape)
    if not entries.More():
        raise ValueError(f'Empty {kind}')
    item = entries.Value()
    entries.Next()
    if entries.More():
        raise ValueError(f'Expected one child in {kind}')
    return item


def _transfer(data, *, multiple=False):
    reader = STEPControl_Reader()
    with TemporaryDirectory() as folder:
        source = Path(folder) / 'source.step'
        source.write_bytes(data)
        if reader.ReadFile(str(source)) != IFSelect_RetDone:
            raise ValueError('Cannot read sheet STEP')
        # TransferRoots reports root completeness, not individual skipped faces.
        model = reader.StepModel()
        count = sum(isinstance(model.Value(i), StepShape_Face) for i in range(1, model.NbEntities()+1))
        if multiple and count < 2:
            raise ValueError('Expected at least two STEP faces before transfer')
        # Even without a net each face and each of the three datum planes
        # needs 33 CGM records. Reject impossible sets before STEP transfer.
        if multiple and 33*(count+3) >= 65536:
            raise ValueError('Too many geometry records for independent sheets')
        if not multiple and count != 1:
            raise ValueError('Expected one STEP face before transfer')
        reader.SetSystemLengthUnit(1.0)
        if reader.NbRootsForTransfer() != 1 or reader.TransferRoots() != 1:
            raise ValueError('Expected one complete STEP root')
        shape = reader.OneShape()
    if shape.IsNull():
        raise ValueError('Empty STEP transfer')
    return shape, count


def _face(data):
    shape, _ = _transfer(data)
    while shape.ShapeType() in (TopAbs_COMPOUND, TopAbs_SHELL):
        shape = _only(shape, 'sheet')
    if shape.ShapeType() != TopAbs_FACE or not BRepCheck_Analyzer(shape).IsValid():
        raise ValueError('Expected a single valid open face')
    return TopoDS.Face_s(shape)


def _published_data(record, step):
    data = step.read_bytes()
    # Normal builds omit geometry_kind. The explicit sheet option still requires
    # a matching STEP and checks the actual transferred topology separately.
    if not isinstance(record, dict) or record.get('geometry_kind', 'surface') != 'surface' or record.get('source_sha256') != hashlib.sha256(data).hexdigest():
        raise ValueError('Expected the matching CAStudio surface build')
    return data


def _published_face(record, step):
    return _face(_published_data(record, step))


def _trim_poles(curve):
    """Return the complete control polygon of the active PCurve interval."""
    first, last = curve.FirstParameter(), curve.LastParameter()
    if curve.GetType() == GeomAbs_Line:
        return [curve.Value(first), curve.Value(last)]
    if curve.GetType() == GeomAbs_BSplineCurve:
        spline = curve.BSpline()
        if (spline.IsPeriodic() or not spline.FirstParameter() <= first < last <= spline.LastParameter()
                or any(spline.Multiplicity(i) != spline.Degree()+1 for i in (1, spline.NbKnots()))):
            raise ValueError('Unsupported spline boundary interval')
        if (first, last) != (spline.FirstParameter(), spline.LastParameter()):
            spline = spline.Copy()
            spline.Segment(first, last, 0.)
            if (spline.FirstParameter(), spline.LastParameter()) != (first, last):
                raise ValueError('Cannot isolate the spline boundary interval')
    elif curve.GetType() == GeomAbs_BezierCurve and (first, last) == (0., 1.):
        spline = curve.Bezier()
    else:
        raise ValueError('Expected linear or spline UV boundaries')
    indices = range(1, spline.NbPoles()+1)
    if not all(0 < spline.Weight(i) < math.inf for i in indices):
        raise ValueError('Expected positive finite UV boundary weights')
    return [spline.Pole(i) for i in indices]


def _full_boundary(face, surface, tolerance):
    # Check directed sides on the forward face. UV bounds and even the four
    # corners alone cannot distinguish an inward bow from the complete side.
    face = TopoDS.Face_s(face.Oriented(TopAbs_FORWARD))
    wire = _only(face, 'spline face')
    if wire.ShapeType() != TopAbs_WIRE:
        raise ValueError('Expected a single spline boundary')
    u0, u1, v0, v1 = surface.Bounds()
    du, dv = u1-u0, v1-v0
    if not (0 < du < math.inf and 0 < dv < math.inf):
        raise ValueError('Invalid spline domain')
    bounds = ((u0, u1), (v0, v1))

    # Compare to the actual endpoints before scaling. Normalizing first
    # can round a short trim at the high end of a narrow span to 1.
    def at_corner(p, corner):
        return math.hypot((p[0]-bounds[0][corner[0]])/du, (p[1]-bounds[1][corner[1]])/dv) <= tolerance

    corners = [(0, 0), (1, 0), (1, 1), (0, 1)]
    sides = set(zip(corners, corners[1:]+corners[:1]))
    edges = TopExp_Explorer(wire, TopAbs_EDGE)
    while edges.More():
        edge = TopoDS.Edge_s(edges.Current())
        if (edge.Orientation() not in (TopAbs_FORWARD, TopAbs_REVERSED) or BRep_Tool.Degenerated_s(edge)
                or BRep_Tool.IsClosed_s(edge, face) or not BRep_Tool.SameParameter_s(edge)
                or not BRep_Tool.SameRange_s(edge) or BRep_Tool.CurveOnSurface_s(edge, face, 0., 0.) is None):
            raise ValueError('Unsupported spline boundary edge')
        # The transferred BRep was checked using its own modeling tolerances.
        # A straight UV side alone cannot certify a loose 3D edge.
        for shape in (face, edge, TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge)):
            if not BRep_Tool.Tolerance_s(shape) <= 1e-4:
                raise ValueError('Spline boundary exceeds the 0.0001 mm tolerance')
        poles = _trim_poles(BRepAdaptor_Curve2d(edge, face))
        if edge.Orientation() == TopAbs_REVERSED:
            poles.reverse()
        uv = [(p.X(), p.Y()) for p in poles]
        side = next(((a, b) for a, b in sides if at_corner(uv[0], a) and at_corner(uv[-1], b)), None)
        if side is None:
            raise ValueError('Expected four full-domain spline sides')
        a, b = side
        fixed = 0 if a[0] == b[0] else 1
        moving = 1-fixed
        # Positive weights and ordered abscissae keep the entire curve on
        # this side without excursions or retracing between sample points.
        if (not all(abs(p[fixed]-bounds[fixed][a[fixed]]) <= tolerance*(du, dv)[fixed] for p in uv)
                or not all((q[moving]-p[moving])*(b[moving]-a[moving]) >= 0 for p, q in zip(uv, uv[1:]))):
            raise ValueError('Expected an untrimmed isoparametric spline side')
        sides.remove(side)
        edges.Next()
    if sides:
        raise ValueError('Incomplete spline boundary')


def _axis_sensitivity(degree, knots, mults, count):
    """Bound the derivative factor in normalized parameters, including short spans."""
    if (len(knots) < 2 or len(knots) != len(mults) or mults[0] != degree+1 or mults[-1] != degree+1
            or any(not 1 <= m <= degree for m in mults[1:-1]) or sum(mults) != count+degree+1):
        raise ValueError('Expected clamped spline knots and matching pole count')
    width = knots[-1]-knots[0]
    if not (all(map(math.isfinite, knots)) and 0 < width < math.inf):
        raise ValueError('Invalid spline knot domain')
    shortest = min(b-a for a, b in zip(knots, knots[1:]))/width
    if shortest <= 1e-12:
        raise ValueError('Spline knots must increase with resolved spans above 1e-12 of the domain')
    return degree/shortest


def _spline_net(face):
    # The one-argument overload applies the accumulated face location.
    surface = BRep_Tool.Surface_s(face)
    if not isinstance(surface, (Geom_BSplineSurface, Geom_BezierSurface)):
        raise ValueError('Expected a B-spline or Bezier surface')
    if (face.Orientation() not in (TopAbs_FORWARD, TopAbs_REVERSED) or surface.IsUPeriodic()
            or surface.IsVPeriodic() or surface.IsUClosed() or surface.IsVClosed()):
        raise ValueError('Expected an oriented open nonperiodic spline')
    u, v = surface.UDegree(), surface.VDegree()
    if not (1 <= u <= 25 and 1 <= v <= 25):
        raise ValueError('Expected spline degrees from 1 through 25')
    nu, nv = surface.NbUPoles(), surface.NbVPoles()
    basis = None
    su, sv = u, v
    if isinstance(surface, Geom_BSplineSurface):
        ui, vi = range(1, surface.NbUKnots()+1), range(1, surface.NbVKnots()+1)
        uk, vk = [surface.UKnot(i) for i in ui], [surface.VKnot(i) for i in vi]
        um, vm = [surface.UMultiplicity(i) for i in ui], [surface.VMultiplicity(i) for i in vi]
        su = _axis_sensitivity(u, uk, um, nu)
        sv = _axis_sensitivity(v, vk, vm, nv)
        if len(uk) > 2 or len(vk) > 2:
            basis = dict(u_degree=u, v_degree=v, u_knots=uk, v_knots=vk, u_mults=um, v_mults=vm)
    rows, cols = range(1, nu+1), range(1, nv+1)
    points = [[surface.Pole(i, j).Coord() for j in cols] for i in rows]
    weights = [[surface.Weight(i, j) for j in cols] for i in rows]
    if (not all(math.isfinite(x) for row in points for p in row for x in p)
            or not all(0 < w < math.inf for row in weights for w in row)):
        raise ValueError('Expected finite spline poles and positive finite weights')
    # Bound sensitivity in normalized UV by differentiating A/W. Each
    # homogeneous difference contributes at most twice the weighted diameter.
    diameter = math.hypot(*(max(axis)-min(axis) for axis in zip(*(p for row in points for p in row))))
    sensitivity = 2*(su+sv)*diameter*(max(map(max, weights))/min(map(min, weights)))
    if not math.isfinite(sensitivity):
        raise ValueError('Cannot bound spline boundary displacement')
    tolerance = min(1e-12, 1e-7/max(1., sensitivity))
    _full_boundary(face, surface, tolerance)
    if face.Orientation() == TopAbs_REVERSED:
        points.reverse()
        weights.reverse()
        if basis is not None:
            # The carrier normalizes the domain. Negating the reversed axis
            # preserves every interval without adding a large origin twice.
            reflected = [-k for k in reversed(uk)]
            basis['u_knots'] = reflected
            basis['u_mults'] = um[::-1]
            _axis_sensitivity(u, reflected, basis['u_mults'], nu)
    return points, weights, basis


def checked_spline(record, step):
    """Return oriented U-major world-mm poles, weights and the multi-span basis (None for one span)."""
    return _spline_net(_published_face(record, step))


def _sheet_faces(shape):
    """Visit every occurrence with its accumulated location and orientation."""
    if shape.Orientation() not in (TopAbs_FORWARD, TopAbs_REVERSED):
        raise ValueError('Ambiguous sheet orientation')
    if shape.ShapeType() == TopAbs_FACE:
        yield TopoDS.Face_s(shape)
        return
    if shape.ShapeType() not in (TopAbs_COMPOUND, TopAbs_SHELL):
        raise ValueError('Expected only faces, shells or compounds of sheets')
    children = TopoDS_Iterator(shape, True, True)
    if not children.More():
        raise ValueError('Empty sheet container')
    while children.More():
        yield from _sheet_faces(children.Value())
        children.Next()


def _check_set_manifest(record, size):
    """Check CAStudio publication fields after matching the STEP digest."""
    engine = record.get('engine')
    volume = record.get('volume_mm3', 0)
    if type(volume) not in (int, float) or volume != 0:
        raise ValueError('Expected a CADFlow surface publication without solid volume')
    if engine == 'cadflow':
        # server/builds.ts publishes an unversioned manifest. The STEP may
        # have been renamed since publication, so match its content and size.
        artifacts = record.get('artifacts')
        if ('schema_version' in record or not isinstance(record.get('sourceHash'), str)
                or not re.fullmatch('[0-9a-f]{64}', record['sourceHash']) or not isinstance(artifacts, list)
                or not any(isinstance(item, dict) and isinstance(item.get('path'), str)
                           and item['path'].lower().endswith(('.step', '.stp'))
                           and item.get('hash') == record['source_sha256'] and item.get('size') == size
                           for item in artifacts)):
            raise ValueError('Expected a CADFlow build publication listing the matching STEP artifact')
    elif not (isinstance(engine, str) and re.fullmatch(r'cadflow \S+', engine)
              and type(record.get('schema_version')) is int and record['schema_version'] == 1
              and record.get('geometry_kind') == 'surface' and 'volume_mm3' in record
              and isinstance(record.get('template'), str) and record['template'].strip()
              and isinstance(record.get('notebook_sha256'), str) and re.fullmatch('[0-9a-f]{64}', record['notebook_sha256'])
              and isinstance(record.get('parameters'), dict) and isinstance(record.get('parameter_overrides'), dict)
              and isinstance(record.get('cells'), list)):
        raise ValueError('Expected a CADFlow notebook surface publication with schema version 1')


def checked_spline_set(record, step):
    """Return all oriented world-mm grids from one complete, zero-solid STEP publication."""
    data = _published_data(record, step)
    _check_set_manifest(record, len(data))
    shape, expected = _transfer(data, multiple=True)
    faces = list(_sheet_faces(shape))
    if len(faces) != expected or not BRepCheck_Analyzer(shape).IsValid():
        raise ValueError('STEP face count changed or invalid sheet topology after transfer')
    patches = []
    seen = TopTools_IndexedMapOfShape()
    for index, face in enumerate(faces, 1):
        if seen.Add(face) != index:
            raise ValueError('Repeated STEP face occurrence')
        try:
            patches.append(_spline_net(face))
        except ValueError as exc:
            raise ValueError(f'Spline face {index}: {exc}') from exc
    return patches


def checked_workbench_set(record, step):
    """Prove a unique design occurrence for each independent full-domain face."""
    from functools import partial
    from independent_spline_design import plan_many
    from independent_spline_revision import _checked_links
    if record.get('engine') != 'cadflow' or record.get('design_status') != 'captured':
        raise ValueError('Expected a captured CADFlow workbench design')
    patches = checked_spline_set(record, step)
    _, _, matches = _checked_links(record, partial(plan_many, static=True), patches)
    return patches, [match['path'] for match in matches]


def checked_workbench_sheet(record, step, *, weight_uses=None):
    """Bind one STEP snapshot to the workbench artifact before selecting its carrier."""
    data = _published_data(record, step)
    if record.get('engine') != 'cadflow':
        raise ValueError('Expected a published CADFlow workbench sheet')
    _check_set_manifest(record, len(data))
    face = _face(data)
    if face.Orientation() not in (TopAbs_FORWARD, TopAbs_REVERSED):
        raise ValueError('Ambiguous sheet orientation')
    if BRepAdaptor_Surface(face).GetType() in (GeomAbs_Plane, GeomAbs_Cylinder):
        patch, corners = _analytic(face)
        if 'design_record' not in record:
            if record.get('geometry_kind') != 'surface' or record.get('design_status', 'missing') != 'missing':
                raise ValueError('Expected an explicit analytic surface publication')
            return patch, corners
        if patch['kind'] != 'plane':
            raise ValueError('Cannot verify a cylindrical design record')
        geometry = corners
    else:
        patch = None
        geometry = _spline_net(face)
    if record.get('design_status') != 'captured':
        raise ValueError('Expected a captured surface design')
    from functools import partial
    from independent_spline_design import match_rectangle, match_spline
    from independent_spline_revision import _checked_links
    planner = match_rectangle if patch else partial(match_spline, weight_uses=weight_uses)
    _checked_links(record, planner, geometry)
    return patch, geometry


def checked_sheet(record, step):
    return _analytic(_published_face(record, step))


def _analytic(face):
    surface = BRepAdaptor_Surface(face)
    kind = surface.GetType()
    if kind not in (GeomAbs_Cylinder, GeomAbs_Plane):
        raise ValueError('Only planar and cylindrical sheets are supported')
    wire = _only(face, 'face')
    if wire.ShapeType() != TopAbs_WIRE:
        raise ValueError('Expected a single outer boundary')
    sides = []
    it = TopExp_Explorer(wire, TopAbs_EDGE)
    while it.More():
        curve = BRepAdaptor_Curve(TopoDS.Edge_s(it.Current()))
        sides.append((curve, curve.Value(curve.FirstParameter()), curve.Value(curve.LastParameter())))
        it.Next()
    if len(sides) != 4:
        raise ValueError('Expected four boundary edges')
    if kind == GeomAbs_Plane:
        # The STEP plane axes need not be parallel to the trims.
        if any(c.GetType() != GeomAbs_Line for c, _, _ in sides):
            raise ValueError('Expected straight plane boundaries')
        _, a, b = sides[0]
        x = gp_Dir(gp_Vec(a, b))
        axes = surface.Plane().Position()
        normal = axes.XDirection().Crossed(axes.YDirection())
        if face.Orientation() != TopAbs_FORWARD:
            normal.Reverse()
        y = normal.Crossed(x)
        heights = [gp_Vec(a, point).Dot(gp_Vec(y)) for _, start, end in sides for point in (start, end)]
        height = max(heights) - min(heights)
        width = a.Distance(b)
        origin = a.Translated(gp_Vec(y).Multiplied(min(heights)))
        spec = dict(kind='plane', width=width, height=height)
        corners = [[origin.Translated(gp_Vec(x).Multiplied(u).Added(gp_Vec(y).Multiplied(v)))
                    for v in (0., height)] for u in (0., width)]
    else:
        cylinder = surface.Cylinder()
        axes = cylinder.Position()
        u0, u1, v0, v1 = BRepTools.UVBounds_s(face)
        if (face.Orientation() == TopAbs_FORWARD) != axes.Direct() or not 0 < u1-u0 < math.tau:
            raise ValueError('Expected an outward cylindrical patch shorter than a full turn')
        origin = axes.Location().Translated(gp_Vec(axes.Direction()).Multiplied(v0))
        x = gp_Dir(gp_Vec(origin, surface.Value(u0, v0)))
        axis = axes.Direction()
        if not axes.Direct():
            axis.Reverse()
            origin = axes.Location().Translated(gp_Vec(axes.Direction()).Multiplied(v1))
            v0, v1 = v1, v0
        y = axis.Crossed(x)
        width, height = cylinder.Radius()*(u1-u0), abs(v1-v0)
        spec = dict(kind='cylinder', radius=cylinder.Radius(), width=width, height=height)
        corners = [[surface.Value(u, v) for v in (v0, v1)] for u in (u0, u1)]
    # UV bounds alone would accept a diagonal cut or a complementary arc.
    unmatched = {(0, 1), (0, 2), (1, 3), (2, 3)}
    for curve, start, end in sides:
        pair = tuple(sorted(i for point in (start, end) for i, ref in enumerate(corners[0]+corners[1])
                            if point.Distance(ref) <= 1e-7))
        if pair not in unmatched:
            raise ValueError('Not a rectangular trim')
        unmatched.remove(pair)
        across = pair[1] - pair[0] == 2
        arc = across and kind == GeomAbs_Cylinder
        if curve.GetType() != (GeomAbs_Circle if arc else GeomAbs_Line) or abs(GCPnts_AbscissaPoint.Length_s(curve) - (width if across else height)) > 1e-7:
            raise ValueError('Boundary differs from the analytic patch')
        if arc:
            axis_point = origin if pair[0] == 0 else origin.Translated(gp_Vec(axis).Multiplied(height))
            if (curve.Circle().Location().Distance(axis_point) > 1e-7 or abs(curve.Circle().Radius() - spec['radius']) > 1e-7
                    or not curve.Circle().Axis().Direction().IsParallel(axis, 1e-10)):
                raise ValueError('Unexpected arc center or radius')
    spec.update(origin=origin.Coord(), x_axis=x.Coord(), y_axis=y.Coord())
    return spec, [[p.Coord() for p in row] for row in corners]

