"""Whole-assembly overlap and contact-group counts, plus one envelope row per solid.

Repeated placements share one measurement: two pairs count as the same family only when
both shapes and their relative offset agree, so a mirrored or rotated neighbor is measured
on its own. Every count says how many pairs were covered. An overlap or a separate group is
a measured fact. Whether a fit, weld mark or sliding clearance is intended stays unknown.
"""
from collections import defaultdict
from itertools import combinations
import json
import math
import sys
from time import monotonic

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.GeomAbs import GeomAbs_Line
from OCP.Standard import Standard_Failure
from OCP.TopAbs import TopAbs_EDGE, TopAbs_VERTEX
from OCP.TopoDS import TopoDS

import cad_inspect as cad
from change_evidence import _common_volume


MAX_BODIES = 1024
OVERLAP_MM3 = 1
GROUP_GAP_MM = 0.25
TOP_OVERLAPS = 4
TOP_GROUPS = 6


def _spans(a, b):
    return [min(x, y) - max(u, v) for x, y, u, v in zip(a["max"], b["max"], a["min"], b["min"])]


def _gap(a, b):
    return math.hypot(*(min(0, s) for s in _spans(a, b)))


def _shape(body, box):
    """Translation-invariant signature. Vertices tell opposite slants of equal size apart."""
    points = sorted({tuple(round(v - o, 2) for v, o in zip(BRep_Tool.Pnt_s(TopoDS.Vertex_s(v)).Coord(), box["min"]))
                     for v in cad._shapes(body, TopAbs_VERTEX)})
    return tuple(round(s, 2) for s in box["size"]), len(cad._shapes(body, cad.TopAbs_FACE)), tuple(points)


def _long_edge(body):
    """Unit direction and length of the longest straight edge, if any."""
    best, axis = 0, None
    for shape in cad._shapes(body, TopAbs_EDGE):
        curve = BRepAdaptor_Curve(TopoDS.Edge_s(shape))
        if curve.GetType() != GeomAbs_Line:
            continue
        length = curve.LastParameter() - curve.FirstParameter()
        if length > best:
            best, axis = length, curve.Line().Direction().Coord()
    if axis is None:
        return None
    sign = -1 if max(axis, key=abs) < 0 else 1
    return [round(sign * v, 3) + 0.0 for v in axis]


def layout(model, bounds):
    """One compact row per solid: envelope, longest straight direction."""
    return [dict(min=[round(v, 2) for v in box["min"]], max=[round(v, 2) for v in box["max"]], dir=_long_edge(body))
            for body, box in zip(model.bodies, bounds)]


def structure(model, bounds, seconds):
    deadline = monotonic() + seconds
    shapes = [_shape(body, box) for body, box in zip(model.bodies, bounds)]
    records = {}
    for i, shape in enumerate(shapes):
        if shape not in records:
            records[shape] = cad._body_record(model, i, model.bodies[i])["volume_mm3"]
    volumes = [records[shape] for shape in shapes]
    boxes = [v is not None and math.isclose(v, math.prod(b["size"]), rel_tol=1e-7) for v, b in zip(volumes, bounds)]

    families = defaultdict(list)
    crossing = unknown = 0
    for i, j in combinations(range(len(bounds)), 2):
        spans = _spans(bounds[i], bounds[j])
        if min(spans) < -GROUP_GAP_MM:
            continue
        cross = min(spans) > 1e-6
        crossing += cross
        if volumes[i] is None or volumes[j] is None:
            unknown += cross
            continue
        a, b = (i, j) if shapes[i] <= shapes[j] else (j, i)
        offset = tuple(round(v - u, 2) for u, v in zip(bounds[a]["min"], bounds[b]["min"]))
        families[not cross, shapes[a], shapes[b], offset].append((i, j))

    parent = list(range(len(bounds)))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def link(pairs):
        for i, j in pairs:
            parent[root(i)] = root(j)

    def distance(i, j):
        if boxes[i] and boxes[j]:
            return _gap(bounds[i], bounds[j])
        solver = BRepExtrema_DistShapeShape(model.bodies[i], model.bodies[j])
        if not solver.IsDone():
            raise ValueError("distance unavailable")
        return solver.Value()

    # Widest families first: each measurement then settles the most pairs.
    ordered = sorted(families.items(), key=lambda f: -len(f[1]))
    overlaps, covered, measured = [], 0, 0
    for (apart, *_), pairs in ordered:
        if apart or monotonic() >= deadline:
            continue
        i, j = pairs[0]
        try:
            volume = math.prod(_spans(bounds[i], bounds[j])) if boxes[i] and boxes[j] \
                else _common_volume(model.bodies[i], model.bodies[j])
        except (ValueError, Standard_Failure, RuntimeError):
            unknown += len(pairs)
            continue
        measured += 1
        covered += len(pairs)
        if volume > 0:
            link(pairs)
        if volume > OVERLAP_MM3:
            overlaps.append((volume, pairs))

    unlinked = 0
    for _, pairs in ordered:
        if all(root(i) == root(j) for i, j in pairs):
            continue
        try:
            if monotonic() >= deadline:
                raise ValueError("time limit")
            if distance(*pairs[0]) <= GROUP_GAP_MM:
                link(pairs)
        except (ValueError, Standard_Failure, RuntimeError):
            unlinked += 1

    groups = defaultdict(list)
    for i in range(len(bounds)):
        groups[root(i)].append(i)
    ranked = sorted(groups.values(), key=lambda g: (-len(g), g[0]))
    rows = []
    for group in ranked[:TOP_GROUPS] if len(ranked) > 1 else []:
        inside = set(group)
        closest = sorted((_gap(bounds[i], bounds[j]), i, j) for i in group for j in range(len(bounds)) if j not in inside)
        best = (math.inf,)
        for bound, i, j in closest[:12]:
            if monotonic() >= deadline or bound >= best[0]:
                break
            try:
                best = min(best, (distance(i, j), i, j))
            except (ValueError, Standard_Failure, RuntimeError):
                continue
        rows.append(dict(solids=len(group), ids=[i + 1 for i in group[:6]],
                         **({"nearest": dict(pair=[best[1] + 1, best[2] + 1], gapMm=round(best[0], 3))} if len(best) > 1 else {})))

    overlaps.sort(key=lambda o: -o[0])
    return dict(
        overlaps=dict(pairs=sum(len(p) for _, p in overlaps), totalMm3=round(sum(v * len(p) for v, p in overlaps), 1),
                      checkedPairs=covered, candidatePairs=crossing, measuredPairs=measured, unknown=unknown,
                      complete=covered == crossing,
                      top=[dict(pair=[p[0][0] + 1, p[0][1] + 1], mm3=round(v, 1), same=len(p)) for v, p in overlaps[:TOP_OVERLAPS]]),
        groups=dict(count=len(ranked), gapMm=GROUP_GAP_MM, complete=not unlinked and None not in volumes, items=rows))


def facts(after, seconds):
    metadata, model = cad.load_step(after)
    if not metadata["input_units"] or not 0 < len(model.bodies) <= MAX_BODIES:
        return dict(unavailable="missing units, no solids or too many solids")
    bounds = [cad._bbox(body) for body in model.bodies]
    return dict(structure=structure(model, bounds, seconds), layout=layout(model, bounds))


if __name__ == "__main__":
    print(json.dumps(facts(**json.loads(sys.stdin.buffer.read().decode("utf-8"))), allow_nan=False, separators=(",", ":")))
