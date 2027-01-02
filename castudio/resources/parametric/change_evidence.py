"""Opt-in STEP evidence. Only the host supplies validated paths via UTF-8 stdin.

Indices start at one in each file. Centers are bounding-box midpoints in mm.
Signatures describe measured geometry, not persistent IDs or proof of equality.
Automatic coverage concerns bbox overlaps exceeding 1e-6 mm on all three axes,
excluding simple touches. checkedPairs includes unknown attempts. complete
requires a determinate result for every candidate.
connections samples geometric relationships only. Clearances may be intentional.
beforePair follows pair order through inferred matches, never persistent indices.
Partial mapping covers only the samples with a measured beforePair.
contactPatch and beforeContactPatch describe their respective files. facePair
uses zero-based inspection face numbers for one largest shared fragment.
weakenedContact means measured face support became an edge or point.
Explicit contacts may include localSections (signed line gaps, not seating area)
and passages (adjacent full cylindrical walls only). Axial offsets start at
startMm along axis. Empty spans need no fastener unless the design requires one.
Occupants may be intentional fits. No inference about threads or fastening.
coaxialOverlap compares measured common volume to the smaller full cylinder
over the shared axial span. Radii follow pair order. Fit intent stays unknown.
"""
from collections import Counter, defaultdict
from itertools import combinations
import json
import math
import sys
from time import monotonic

from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder
from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Plane
from OCP.gp import gp_Ax2, gp_Dir, gp_Lin, gp_Pnt, gp_Vec
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.IntCurveSurface import IntCurveSurface_In, IntCurveSurface_Out
from OCP.Standard import Standard_Failure
from OCP.TopAbs import TopAbs_IN, TopAbs_REVERSED
from OCP.TopoDS import TopoDS

import cad_inspect as cad
from contact_patch import contact_patch


SAMPLE_LIMIT = 24
MAX_PAIRS = 8
MAX_AUTO_PAIRS = 96
AUTO_SECONDS = 6
MAX_BODIES = 512
MAX_FACES = 6000


def _rounded(values):
    return tuple(round(cad._finite(x), 5) for x in values)


def _summary(index, bounds):
    center = [(a + b) / 2 for a, b in zip(bounds["min"], bounds["max"])]
    return dict(index=index, center=_rounded(center), size=_rounded(bounds["size"]))


def _cylinders(body, full=False):
    for shape in cad._shapes(body, cad.TopAbs_FACE):
        face = TopoDS.Face_s(shape)
        surface = BRepAdaptor_Surface(face)
        if surface.GetType() != GeomAbs_Cylinder:
            continue
        cylinder = surface.Cylinder()
        direction = cylinder.Axis().Direction().Coord()
        first, last = surface.FirstVParameter(), surface.LastVParameter()
        # Mid-span on the finite axis distinguishes coaxial features and is
        # invariant to which end the exporter used as the parameter origin.
        center = tuple(x + d * (first + last) / 2 for x, d in zip(cylinder.Location().Coord(), direction))
        sign = -1 if max(direction, key=abs) < 0 else 1
        axis = tuple(sign * d for d in direction)
        radius, span, inward = cylinder.Radius(), last - first, face.Orientation() == TopAbs_REVERSED
        if not full:
            yield _rounded(center), _rounded(axis), round(radius, 5), round(span, 5), inward
        elif math.isclose(cad.measure_shape_mass_rtuple(face, "area")[0], math.tau * radius * span, rel_tol=1e-8):
            # Trimmed cylinders (including slot ends) do not establish round bores.
            yield gp_Pnt(*center), gp_Dir(*axis), radius, span, inward


def _snapshot(model):
    signatures, cylinders = [], Counter()
    for i, body in enumerate(model.bodies):
        record = cad._body_record(model, i, body)
        if record["volume_mm3"] is None:
            raise ValueError("invalid or open solid")
        summary = _summary(i + 1, record["bbox_mm"])
        features = tuple(sorted(_cylinders(body)))
        cylinders.update(features)
        key = (summary["center"], summary["size"], _rounded(record["centroid_mm"]),
               _rounded([record["volume_mm3"], record["surface_area_mm2"]]), features)
        signatures.append((key, summary))
    return signatures, cylinders


def _unmatched(items, other):
    remaining = Counter(key for key, _ in other)
    unmatched = []
    for key, summary in items:
        if remaining[key]:
            remaining[key] -= 1
        else:
            unmatched.append(summary)
    return unmatched


def _feature_delta(delta):
    radii = Counter()
    for (_, _, radius, _, inward), count in delta.items():
        radii[radius, inward] += count
    groups = [dict(radius_mm=r, inward=inward, count=count)
              for (r, inward), count in radii.most_common(SAMPLE_LIMIT)]
    samples = [dict(center=center, axis=axis, radius_mm=r, span_mm=span, inward=inward)
               for center, axis, r, span, inward in sorted(delta.elements())[:SAMPLE_LIMIT]]
    return dict(count=sum(delta.values()), samples=samples, by_radius=groups)


def _correspondence(old, new, removed, added):
    # Only pair unique signatures or reciprocal, unambiguous edit candidates.
    counts = Counter(key for key, _ in old)
    current = Counter(key for key, _ in new)
    previous = {key: item["index"] for key, item in old if counts[key] == current[key] == 1}
    matches = {item["index"]: previous[key] for key, item in new if key in previous}
    constrained = len(removed) != len(added) or len(removed) > SAMPLE_LIMIT

    def footprints(items):
        groups = defaultdict(list)
        for item in items:
            for axis in range(3):
                footprint = tuple((item["center"][k], item["size"][k]) for k in range(3) if k != axis)
                groups[axis, footprint].append(item)
        return groups

    # Large edits and additions need local evidence independent of the
    # displayed sample. Reject split/merge groups and ambiguous repetitions.
    forward, reverse = defaultdict(list), defaultdict(list)
    if constrained:
        prior, current_groups = footprints(removed), footprints(added)
        for key, group in prior.items():
            others = current_groups.get(key, ())
            if len(group) != len(others):
                continue
            axis = key[0]
            for first in group:
                for second in others:
                    i, j = first["index"], second["index"]
                    offset = abs(first["center"][axis] - second["center"][axis])
                    resize = abs(first["size"][axis] - second["size"][axis])
                    if not resize:
                        # Translation preserves volume and area. An unchanged
                        # envelope alone cannot identify a replacement.
                        if not offset or old[i-1][0][3] != new[j-1][0][3]:
                            continue
                    # Centered resize or one fixed end, at snapshot precision.
                    elif offset and not math.isclose(2 * offset, resize, rel_tol=0, abs_tol=3e-5):
                        continue
                    forward[i].append(second)
                    reverse[j].append(first)

    def nearest(body, candidates):
        scores = []
        for other in candidates:
            difference = sum(a != b for a, b in zip(body["size"], other["size"]))
            if difference <= 1:
                score = math.dist(body["center"] + body["size"], other["center"] + other["size"])
                scores.append((score, other["index"]))
        scores.sort()
        if scores and (len(scores) == 1 or scores[0][0] != scores[1][0]):
            return scores[0][1]

    best = {b["index"]: nearest(b, forward[b["index"]] if constrained else added) for b in removed}
    for body in added:
        index = nearest(body, reverse[body["index"]] if constrained else removed)
        if (best.get(index) == body["index"] and counts[old[index-1][0]] == 1
                and current[new[body["index"]-1][0]] == 1):
            matches[body["index"]] = index
    return matches


def _split_clearance(removed, added, new):
    """Locate a former envelope replaced by disjoint spans. No identity or prior contact is implied."""
    if not removed or not 2 <= len(added) <= SAMPLE_LIMIT or len(removed) > SAMPLE_LIMIT:
        return
    changed = {item["index"] for item in added}
    for base in removed:
        for axis in range(3):
            pieces = [p for p in added if all(
                (p["center"][k], p["size"][k]) == (base["center"][k], base["size"][k]) if k != axis else
                abs(p["center"][k] - base["center"][k]) * 2 + p["size"][k] <= base["size"][k] + 2e-5
                for k in range(3))]
            if len(pieces) < 2:
                continue
            spans = sorted((p["center"][axis] - p["size"][axis]/2, p["center"][axis] + p["size"][axis]/2) for p in pieces)
            if any(left[1] > right[0] + 2e-5 for left, right in zip(spans, spans[1:])):
                continue
            gaps = []
            for _, body in new:
                if body["index"] in changed or any(abs(a-b)*2 > u+v+2e-5 for a,b,u,v in
                        zip(base["center"], body["center"], base["size"], body["size"])):
                    continue
                c, r = body["center"][axis], body["size"][axis] / 2
                gap = min(max(lo-c-r, c-r-hi) for lo, hi in spans)
                if gap > 2e-5:
                    gaps.append((gap, body["index"]))
            if gaps:
                distance, example = min(gaps)
                return dict(before=base["index"], pieces=[p["index"] for p in pieces], axis="XYZ"[axis],
                            count=len(gaps), example=example, boxGapMm=round(distance, 5))


def _compare(before, after, matches=None, edited=None):
    old, removed = _snapshot(before)
    new, added = _snapshot(after)
    before_only = _unmatched(old, new)
    after_only = _unmatched(new, old)
    changes = dict(status="measured", before_count=len(old), matched_count=len(old) - len(before_only),
                   before_only=dict(count=len(before_only), samples=before_only[:SAMPLE_LIMIT]),
                   after_only=dict(count=len(after_only), samples=after_only[:SAMPLE_LIMIT]),
                   cylinders_removed=_feature_delta(removed - added), cylinders_added=_feature_delta(added - removed),
                   basis="Rounded signatures and cylindrical faces. beforePair infers reciprocal geometry matches, "
                         "requiring a shared two-axis footprint for large or unequal edit sets. Identity is unverified.")
    split = _split_clearance(before_only, after_only, new)
    if split:
        changes["splitClearance"] = split
    # Equal overall spans can hide a large cut. Compare only unique envelopes.
    if before_only and after_only:
        prior = Counter(key[:2] for key, _ in old)
        current = Counter(key[:2] for key, _ in new)
        volumes = {key[:2]: (body["index"], key[3][0]) for key, body in old if prior[key[:2]] == 1}
        reductions = []
        for key, body in new:
            box = key[:2]
            if current[box] == 1 and box in volumes:
                index, volume = volumes[box]
                if 0 < key[3][0] < volume / 2:
                    reductions.append(dict(before=index, after=body["index"], beforeMm3=volume, afterMm3=key[3][0]))
        if reductions:
            changes["majorReductions"] = dict(count=len(reductions),
                example=max(reductions, key=lambda x: x["beforeMm3"] - x["afterMm3"]))
    if 0 < len(after_only) <= SAMPLE_LIMIT:
        # A changed envelope can come from rotating a flat piece.
        changes["changedFacesAllPlanar"] = all(
            BRepAdaptor_Surface(TopoDS.Face_s(face)).GetType() == GeomAbs_Plane
            for item in after_only
            for face in cad._shapes(after.bodies[item["index"] - 1], cad.TopAbs_FACE))
        changes["sameVolumeAreaPairs"] = Counter(k[3] for k, _ in old) == Counter(k[3] for k, _ in new)
    if matches is not None:
        matches.update(_correspondence(old, new, before_only, after_only))
        if edited is not None:
            edited.update(item["index"] for item in after_only if item["index"] in matches)
    return changes


def _common_volume(left, right):
    common = BRepAlgoAPI_Common(left, right)
    if not common.IsDone() or common.Shape().IsNull() or not cad.BRepCheck_Analyzer(common.Shape()).IsValid():
        raise ValueError("intersection unavailable")
    volume = sum(cad._volume_properties(solid)[0] for solid in cad._shapes(common.Shape(), cad.TopAbs_SOLID))
    if volume < 0:
        raise ValueError("invalid intersection volume")
    return volume


def _contact(model, pair, valid):
    result = dict(pair=pair, status="unknown", distance_mm=None, intersection_mm3=None)
    if max(pair) > len(model.bodies):
        return dict(result, reason="index outside current solids")
    try:
        for index in pair:
            if index not in valid:
                valid[index] = cad._body_record(model, index - 1, model.bodies[index - 1])["volume_mm3"] is not None
            if not valid[index]:
                return dict(result, reason="invalid or open solid")
        left, right = (model.bodies[i - 1] for i in pair)
        distance = BRepExtrema_DistShapeShape(left, right)
        if not distance.IsDone():
            return dict(result, reason="distance unavailable")
        result["distance_mm"] = cad._finite(distance.Value())
        if result["distance_mm"] > 1e-6:
            return dict(result, status="separated", intersection_mm3=0.0)
        volume = _common_volume(left, right)
        return dict(result, status="overlap" if volume > 0 else "touching", intersection_mm3=volume)
    except (ValueError, Standard_Failure, RuntimeError):
        return dict(result, reason="OCCT contact measurement failed")


def _line_hits(body, point, axis, lo, hi):
    solver = IntCurvesFace_ShapeIntersector()
    solver.Load(body, 1e-7)
    solver.Perform(gp_Lin(point, axis), lo, hi)
    if not solver.IsDone():
        raise ValueError("line intersection unavailable")
    return [(cad._finite(solver.WParameter(i)), solver.Transition(i), solver.State(i))
            for i in range(1, solver.NbPnt() + 1)]


def _local_sections(bodies, boxes):
    # Curved layers can be taller than they are wide. Sample along the largest
    # relative center shift, requiring actual face-interior entries and exits.
    spans = _spans(*boxes)
    left, right = boxes

    def offset(i):
        shift = abs(left["min"][i] + left["max"][i] - right["min"][i] - right["max"][i])
        return shift / (left["size"][i] + right["size"][i]), -spans[i]

    normal = max(range(3), key=offset)
    along = max((i for i in range(3) if i != normal), key=spans.__getitem__)
    origin = [max(b["min"][i] for b in boxes) + spans[i] / 2 for i in range(3)]
    origin[normal] = 0
    axis = gp_Dir(*(int(i == normal) for i in range(3)))
    samples = []
    for fraction in (-0.4, -0.2, 0, 0.2, 0.4):
        point = origin.copy()
        point[along] += fraction * spans[along]
        intervals = []
        for body, box in zip(bodies, boxes):
            hits = _line_hits(body, gp_Pnt(*point), axis, box["min"][normal]-1, box["max"][normal]+1)
            if [h[1:] for h in hits] != [(IntCurveSurface_In, TopAbs_IN), (IntCurveSurface_Out, TopAbs_IN)]:
                break
            intervals.append([h[0] for h in hits])
        if len(intervals) == 2:
            a, b = intervals
            samples.append(dict(pointMm=_rounded(point), intervalsMm=list(map(_rounded, intervals)),
                                signedGapMm=round(max(a[0], b[0]) - min(a[1], b[1]), 5)))
    return dict(axis="XYZ"[normal], attempted=5, samples=samples)


def _coaxial(line, feature):
    center, direction, _, span, _ = feature
    return (line.Direction().IsParallel(direction, 1e-8) and line.Distance(center) <= 1e-6
            and line.Distance(center.Translated(gp_Vec(direction) * (span / 2))) <= 1e-6)


def _simple_wall(body):
    if len(cad._shapes(body, cad.TopAbs_FACE)) == 3:
        walls = list(_cylinders(body, full=True))
        if len(walls) == 1 and not walls[0][-1]:
            return walls[0]


def _nested_span(first, second):
    center, axis, radius, length, _ = first
    other, _, r2, depth, _ = second
    if abs(radius-r2) <= 1e-6 or not _coaxial(gp_Lin(center, axis), second):
        return 0
    offset = abs(gp_Vec(center, other).Dot(gp_Vec(axis)))
    return min(length, depth, (length+depth)/2 - offset)


def _describe_coaxial_overlap(model, check, walls=None):
    """Annotate measured overlaps of simple cylinders without another Boolean."""
    if check["status"] != "overlap":
        return
    try:
        if walls is None:
            walls = [_simple_wall(model.bodies[i-1]) for i in check["pair"]]
        if not all(walls):
            return
        radius, r2 = (wall[2] for wall in walls)
        span = _nested_span(*walls)
        if span > 1e-6 and math.isclose(check["intersection_mm3"], math.pi * min(radius, r2)**2 * span, rel_tol=1e-6):
            check["coaxialOverlap"] = dict(radiiMm=_rounded([radius, r2]), axialOverlapMm=round(span, 5),
                                            note="Possible nested solids. Bore and fit intent unknown.")
    except (ValueError, Standard_Failure, RuntimeError):
        check["detailWarning"] = "cylinder measurement unavailable"


def _passage(model, bounds, pair, first, second, valid, budget, deadline):
    center, axis, radius, length, _ = first
    other, _, r2, depth, _ = second
    if gp_Vec(center, other).Dot(gp_Vec(axis)) < 0:
        axis = axis.Reversed()
    start = center.Translated(gp_Vec(axis) * (-length / 2))
    line = gp_Lin(start, axis)
    total = length + depth
    site = dict(startMm=_rounded(start.Coord()), axis=_rounded(axis.Coord()),
                radiiMm=_rounded([radius, r2]), spansMm=_rounded([length, depth]), status="unknown")
    frame = gp_Ax2(start, axis)
    rim = start.Translated(gp_Vec(frame.XDirection()) * (max(radius, r2) + 1e-4))
    probe = BRepPrimAPI_MakeCylinder(frame, min(radius, r2), total).Shape()
    for i, lo, hi in zip(pair, (0, length), (length, total)):
        body = model.bodies[i-1]
        # A blind end can coincide with the end of the cylindrical wall.
        if _line_hits(body, start, axis, -1e-6, total+1e-6):
            return dict(site, reason="axis meets layer surface (possible blind end)", solid=i)
        hits = _line_hits(body, rim, axis, lo-1e-6, hi+1e-6)
        if (len(hits) != 2 or any(abs(t - end) > 1e-6 or transition != expected or state != TopAbs_IN
                for (t, transition, state), end, expected in zip(hits, (lo, hi), (IntCurveSurface_In, IntCurveSurface_Out)))):
            return dict(site, reason="shared rim material unconfirmed", solid=i)
        if _common_volume(probe, body) > 1e-6:
            return dict(site, reason="layer material in passage", solid=i)

    box = cad._bbox(probe)
    occupants, outside = [], []
    for i, other_box in enumerate(bounds, 1):
        if i in pair or min(_spans(box, other_box)) < -1e-6:
            continue
        if monotonic() >= deadline or budget["solids"] <= 0:
            return dict(site, reason="probe limit")
        budget["solids"] -= 1
        body = model.bodies[i-1]
        if i not in valid:
            valid[i] = cad._body_record(model, i-1, body)["volume_mm3"] is not None
        if not valid[i]:
            return dict(site, reason="invalid neighboring solid", solid=i)
        volume = _common_volume(probe, body)
        shafts = []
        for feature in _cylinders(body, full=True):
            middle, _, r, span, inward = feature
            if inward or not _coaxial(line, feature):
                continue
            offset = gp_Vec(start, middle).Dot(gp_Vec(axis))
            lo, hi = offset - span/2, offset + span/2
            overlap = max(0, min(total, hi) - max(0, lo))
            shaft = dict(solid=i, radiusMm=round(r, 5), rangeMm=_rounded([lo, hi]), overlapMm=round(overlap, 5))
            if overlap > 1e-6 and volume > 1e-6:
                shafts.append(shaft)
            elif volume <= 1e-6 and min(abs(hi), abs(lo-total)) <= 1e-6:
                outside.append(shaft)
        if volume > 1e-6:
            occupants.append(dict(solid=i, volumeMm3=round(volume, 6), coaxial=shafts[:2], cylinderCount=len(shafts)))
    status = "empty"
    if occupants:
        status = "blocked" if any(not item["coaxial"] for item in occupants) else "coaxialOccupant"
    occupants.sort(key=lambda item: bool(item["coaxial"]))
    return dict(site, status=status, occupants=occupants[:2], occupantCount=len(occupants),
                outsideCylinders=outside[:2], outsideCount=len(outside))


def _compare_contact(check, old, matches, old_valid, deadline):
    """Attach only observed changes. A fit's acceptability requires design intent."""
    pair = check["pair"]
    if not all(i in matches for i in pair) or monotonic() >= deadline:
        check.update(kind="unknown", beforeStatus="unknown")
        return
    previous = [matches[i] for i in pair]
    prior = _contact(old, previous, old_valid)
    now, then = check["status"], prior["status"]
    check.update(beforePair=previous, beforeStatus=then, beforeDistanceMm=prior["distance_mm"])
    if then == "touching" and monotonic() < deadline:
        check["beforeContactPatch"] = contact_patch(*(old.bodies[i-1] for i in previous), faces=old.faces)
    if then == "overlap":
        check["beforeIntersectionMm3"] = prior["intersection_mm3"]
    if "unknown" in (now, then):
        check["kind"] = "unknown"
    elif now == "separated":
        check["kind"] = "remainingGap" if then == "separated" else "lostContact"
    elif now == "overlap" and then != "overlap":
        check["kind"] = "newOverlap"
    elif now == then == "touching":
        before = check.get("beforeContactPatch", {}).get("kind", "unknown")
        after = check.get("contactPatch", {}).get("kind", "unknown")
        if "unknown" in (before, after):
            check["kind"] = "unknown"
        elif before == "face" and after in ("edge", "point"):
            check["kind"] = "weakenedContact"


def _selected_details(model, bounds, contacts, valid, old, matches, compare):
    deadline = monotonic() + AUTO_SECONDS
    old_valid = {}
    budget = dict(sites=SAMPLE_LIMIT, solids=MAX_AUTO_PAIRS)
    for contact in contacts:
        if contact["status"] == "unknown":
            continue
        pair = contact["pair"]
        bodies = [model.bodies[i-1] for i in pair]
        try:
            if monotonic() >= deadline:
                contact["detailWarning"] = "detail time limit"
                continue
            if contact["status"] == "touching":
                contact["contactPatch"] = contact_patch(*bodies, faces=model.faces)
            if compare:
                _compare_contact(contact, old, matches, old_valid, deadline)
                if monotonic() >= deadline:
                    contact["detailWarning"] = "detail time limit"
                    continue
            _describe_coaxial_overlap(model, contact)
            contact["localSections"] = _local_sections(bodies, [bounds[i-1] for i in pair])
            left, right = [[f for f in _cylinders(body, full=True) if f[-1]] for body in bodies]
            if not left or not right:
                continue
            if len(left) * len(right) > MAX_AUTO_PAIRS ** 2:
                contact["detailWarning"] = "cylinder pairing limit"
                continue
            sites = []
            for first in left:
                line = gp_Lin(first[0], first[1])
                for second in right:
                    if (_coaxial(line, second)
                            and abs(first[0].Distance(second[0]) - (first[3]+second[3])/2) <= 1e-6):
                        sites.append((first, second))
            samples = []
            for first, second in sites:
                if budget["sites"] <= 0 or monotonic() >= deadline:
                    break
                budget["sites"] -= 1
                try:
                    samples.append(_passage(model, bounds, pair, first, second, valid, budget, deadline))
                except (ValueError, Standard_Failure, RuntimeError):
                    samples.append(dict(status="unknown", centerMm=_rounded(first[0].Coord()),
                                        reason="passage measurement failed"))
            counts = Counter(s["status"] for s in samples)
            measured = len(samples) - counts["unknown"]
            contact["passages"] = dict(candidateCount=len(sites), measuredCount=measured,
                                       uncheckedCount=len(sites)-measured, counts=dict(counts),
                                       withOutsideCylinder=sum(bool(s.get("outsideCount")) for s in samples),
                                       samples=samples)
        except (ValueError, Standard_Failure, RuntimeError):
            contact["detailWarning"] = "local geometry unavailable"


def _usable(metadata, model):
    return (bool(metadata["input_units"]) and 0 < len(model.bodies) <= MAX_BODIES
            and len(model.faces) <= MAX_FACES)


def _separating_gaps(bounds):
    """Only an empty interval across every body proves separation on that axis."""
    result = []
    for i, axis in enumerate("XYZ"):
        spans = sorted((box["min"][i], box["max"][i]) for box in bounds)
        end = spans[0][1]
        gaps = []
        for lo, hi in spans[1:]:
            if lo - end > 0.001:
                gaps.append({"axis": axis, "from": end, "to": lo, "gapMm": lo - end})
            end = max(end, hi)
        result.extend(sorted(gaps, key=lambda g: -g["gapMm"])[:3])
    return result


def _wall_hints(model, indices, deadline):
    """Local ranking hints only. A failed solid cannot establish a correspondence."""
    walls = {}
    for i in indices:
        if monotonic() >= deadline:
            break
        try:
            wall = _simple_wall(model.bodies[i-1])
            if wall:
                walls[i] = wall
        except (ValueError, Standard_Failure, RuntimeError):
            continue
    return walls


def _wall_key(wall):
    center, axis, radius, length, _ = wall
    return _rounded((*center.Coord(), *axis.Coord(), radius, length))


def _interface_samples(model, bounds, changes, deadline, valid, old, matches, focused, edited):
    candidates = []
    for (i, a), (j, b) in combinations(enumerate(bounds, 1), 2):
        if all(min(a["max"][k], b["max"][k]) - max(a["min"][k], b["min"][k]) > 1e-6 for k in range(3)):
            candidates.append([i, j])

    walls = _wall_hints(model, {i for pair in candidates for i in pair}, deadline)
    # Local signatures can still guide sampling when a different solid
    # invalidates the comparison. Never use them for beforePair or mapping.
    delta = changes["after_only"] if changes and changes["status"] == "measured" else None
    changed = {item["index"] for item in delta["samples"]} if delta else set()
    moved = changed
    if old is not None and len(walls) >= 2 and (not delta or delta["count"] > len(changed)):
        prior = _wall_hints(old, range(1, len(old.bodies)+1), deadline)
        fixed = {_wall_key(w) for w in prior.values()}
        moved = {i for i, w in walls.items() if _wall_key(w) not in fixed}

    targets = edited | changed | set(sorted(focused)[:SAMPLE_LIMIT])
    old_bounds = {i: cad._bbox(old.bodies[j-1]) for i, j in matches.items()} if targets else {}
    sizes = [_rounded(box["size"]) for box in bounds]
    families = Counter()
    ranked = []
    for pair in candidates:
        if monotonic() >= deadline:
            break
        i, j = pair
        span = _nested_span(walls[i], walls[j]) if i in walls and j in walls else 0
        nested = span > 1e-6
        active = nested and ((i in moved) != (j in moved))
        targeted = not targets.isdisjoint(pair)
        possible_new = (targeted and i in old_bounds and j in old_bounds
                        and min(_spans(old_bounds[i], old_bounds[j])) <= 1e-6)
        priority = (not focused.issuperset(pair), not possible_new, not targeted, not active, not nested)
        family = priority, tuple(sorted((sizes[i - 1], sizes[j - 1])))
        if nested:
            family += (_rounded(walls[i][1].Coord()), round(span, 5))
        ranked.append((priority, family, families[family], max(0, span), pair))
        families[family] += 1

    # Give similar interfaces a second sample, then diversify across families.
    def rank(item):
        priority, family, position, span, pair = item
        return priority, position // 2, families[family] == 1, -span, pair

    ranked.sort(key=rank)

    checks = []
    connections = None
    for priority, _, _, _, pair in ranked[:MAX_AUTO_PAIRS]:
        if monotonic() >= deadline:
            break
        outside, _, untargeted, _, _ = priority
        if outside and untargeted and old_bounds and connections is None:
            connections = _connections(model, bounds, valid, checks, deadline, old, matches, targets, focused, old_bounds)
            if monotonic() >= deadline:
                break
        checks.append(_contact(model, pair, valid))
        if monotonic() < deadline:
            _describe_coaxial_overlap(model, checks[-1], [walls.get(i) for i in pair])
    if connections is None:
        connections = _connections(model, bounds, valid, checks, deadline, old, matches, targets, focused, old_bounds)
    counts = Counter(check["status"] for check in checks)
    n = len(bounds)
    coverage = dict(totalPairs=n * (n - 1) // 2, candidatePairs=len(candidates), checkedPairs=len(checks),
                    overlaps=counts["overlap"], unknown=counts["unknown"],
                    complete=len(checks) == len(candidates) and not counts["unknown"])
    nested = [c for c in checks if "coaxialOverlap" in c][:2]
    checks.sort(key=lambda c: (not focused.issuperset(c["pair"]), c not in nested, c["status"] != "overlap"))
    return checks[:4], coverage, connections


def _spans(a, b):
    return [min(x, y) - max(u, v) for x, y, u, v in zip(a["max"], b["max"], a["min"], b["min"])]


def _nearby(bounds, focused):
    # Disjoint bbox groups guarantee separation even when no single axis
    # separates the whole assembly. Within a group, boxes can hide clearances.
    group = list(range(len(bounds) + 1))
    gaps = []
    for (i, a), (j, b) in combinations(enumerate(bounds, 1), 2):
        spans = _spans(a, b)
        if min(spans) < -1e-6:
            gaps.append((math.hypot(*(min(0, s) for s in spans)), i, j))
        elif group[i] != group[j]:
            group = [group[i] if g == group[j] else g for g in group]
    sizes = Counter(group)
    # Prioritize the closest bridge between the largest distinct groups.
    def priority(item):
        distance, i, j = item
        a, b = group[i], group[j]
        return (i not in focused or j not in focused, 0 if a == b else -sizes[a] * sizes[b], distance)

    gaps.sort(key=priority)
    return [(i, j) for _, i, j in gaps[:4]]


def _connections(model, bounds, valid, checks, deadline, old, matches, targets, focused, old_bounds):
    if monotonic() >= deadline:
        return []
    measured = {tuple(c["pair"]): c for c in checks}
    samples = []
    if old is None or not targets:
        # Include clearances inside overlapping boxes as well as between groups.
        separated = sorted((p for p, c in measured.items() if c["status"] == "separated"),
                           key=lambda p: (not focused.issuperset(p), measured[p]["distance_mm"]))
        candidates = _nearby(bounds, focused) + separated[:2]
    else:
        lost, gained, support, gaps = [], [], [], []
        for position, i in enumerate(sorted(targets.intersection(matches))):
            if monotonic() >= deadline:
                return []
            for j in matches:
                if i == j or (j in targets and j < i):
                    continue
                pair = tuple(sorted((i, j)))
                spans = _spans(old_bounds[i], old_bounds[j])
                current = _spans(bounds[i-1], bounds[j-1])
                check = measured.get(pair, {})
                prior_near = min(spans) >= -1e-6
                if prior_near and (min(current) < -1e-6 or check.get("status") == "separated"):
                    lost.append((j in targets, -math.prod(sorted(spans)[1:]), pair))
                elif check.get("status") == "overlap":
                    gained.append((min(spans) > 1e-6, prior_near and math.prod(current) <= math.prod(spans),
                                   -check["intersection_mm3"], pair))
                elif prior_near and (check.get("status") == "touching" or -1e-6 <= min(current) <= 1e-6):
                    # A box can collapse to a line or point even at zero distance.
                    # Only the shared B-rep below establishes contact dimension.
                    support.append((j in targets, sorted(current)[1] > 1e-6, -math.prod(sorted(spans)[1:]), pair))
                elif check.get("status") == "separated":
                    gaps.append((check["distance_mm"], pair))
                elif position < SAMPLE_LIMIT and min(current) < -1e-6:
                    gaps.append((math.hypot(*(min(0, s) for s in current)), pair))
        lost = [item[-1] for item in sorted(lost)]
        gained = [item[-1] for item in sorted(gained)]
        support = [item[-1] for item in sorted(support)]
        gaps = [p for _, p in sorted(gaps)]
        candidates = (support[:2] + lost[:2] + gained[:3] + support[2:] + lost[2:] + gained[3:] + gaps)

    old_valid = {}
    if focused:
        candidates.sort(key=lambda p: (not focused.issuperset(p), focused.isdisjoint(p)))
    for pair in candidates[:MAX_PAIRS]:
        if monotonic() >= deadline:
            break
        check = measured.get(pair) or _contact(model, list(pair), valid)
        if old is None or not targets:
            if check["status"] in ("separated", "unknown"):
                samples.append(dict(check, kind="gap" if check["status"] == "separated" else "unknown"))
            continue
        sample = dict(check)
        if check["status"] == "touching" and monotonic() < deadline:
            sample["contactPatch"] = contact_patch(*(model.bodies[i-1] for i in pair), faces=model.faces)
        _compare_contact(sample, old, matches, old_valid, deadline)
        if "kind" in sample or sample["status"] == "touching":
            samples.append(sample)
    samples.sort(key=lambda s: s.get("kind") not in ("weakenedContact", "lostContact", "newOverlap"))
    return samples


def _aligned_boxes(bounds, focus):
    """Short selectors for repeated placements. Matching boxes alone cannot identify a component."""
    rows = {}
    for i, box in enumerate(bounds, 1):
        size = _rounded(box["size"])
        origin = _rounded(box["min"])
        for axis in range(3):
            key = (size, axis, origin[:axis]+origin[axis+1:])
            rows.setdefault(key, []).append((origin[axis], i))
    hints = []
    for (size, axis, _), row in rows.items():
        if len(row) < 3:
            continue
        row.sort()
        pitch = row[1][0] - row[0][0]
        if pitch <= 0 or any(abs(b[0]-a[0]-pitch) > 2e-5 for a, b in zip(row, row[1:])):
            continue
        ids = [i for _, i in row]
        # Prefer spatially separable instances over overlapping envelopes of large slanted parts.
        hints.append((focus.isdisjoint(ids), size[axis] >= pitch, -max(size), -len(ids),
                      dict(axis="XYZ"[axis], pitchMm=round(pitch, 5), size=size, count=len(ids), ids=ids[:12])))
    hints.sort(key=lambda hint: hint[:-1])
    return [item[-1] for item in hints[:4]]


def evidence(after, before=None, pairs=None, focusBounds=None):
    """Optional flat XYZ min/max bounds prioritize local samples without filtering coverage."""
    if pairs is None:
        pairs = []
    if not isinstance(pairs, list) or len(pairs) > MAX_PAIRS:
        raise ValueError("Expected at most eight solid pairs")
    for pair in pairs:
        if (not isinstance(pair, list) or len(pair) != 2 or
                any(type(i) is not int or i < 1 for i in pair) or pair[0] == pair[1]):
            raise ValueError("Expected distinct positive one-based solid indices")

    metadata, model = cad.load_step(after)
    usable = _usable(metadata, model)
    bounds = [cad._bbox(body) for body in (model.bodies if usable else model.bodies[:SAMPLE_LIMIT])]
    result = dict(body_count=len(model.bodies), bbox_mm=cad._bbox(model.root), contacts=[])
    indices = list(range(1, len(bounds) + 1))
    reason = "missing units, no solids or geometry exceeds measurement limits"
    if usable:
        result["separatingGaps"] = _separating_gaps(bounds)
        valid = {}
        result["contacts"] = [_contact(model, pair, valid) for pair in pairs]
        if pairs:
            result["detailBasis"] = (
                "Local sections sample lines only, not seating area. Passages cover adjacent full round walls "
                "only, from startMm along axis in pair order. Empty does not require a fastener. Outside cylinders "
                "end at the mouth. Blocked means material in the bore without an identified coaxial outer wall. "
                "Occupants may be intentional fits. Missing or unchecked details are unknown.")
    else:
        result["warning"] = reason
        result["contacts"] = [dict(pair=p, status="unknown", distance_mm=None, intersection_mm3=None,
                                   reason=reason) for p in pairs]
    changes = old_model = None
    matches, edited = {}, set()
    if before is not None:
        changes = dict(status="unknown", reason=reason)
        if usable:
            old_metadata, old_model = cad.load_step(before)
            if _usable(old_metadata, old_model):
                try:
                    changes = _compare(old_model, model, matches, edited)
                except (ValueError, Standard_Failure, RuntimeError):
                    changes = dict(status="unknown", reason="invalid solid or OCCT measurement failed")
            else:
                old_model = None
    if usable and pairs:
        _selected_details(model, bounds, result["contacts"], valid, old_model, matches, before is not None)
    if usable and not pairs and len(bounds) > 1:
        deadline = monotonic() + AUTO_SECONDS
        focused = set()
        if focusBounds is not None:
            region = dict(min=focusBounds[:3], max=focusBounds[3:])
            focused = {i for i in indices if min(_spans(bounds[i-1], region)) >= -1e-6}
        result["interfaceSamples"], result["coverage"], connections = _interface_samples(
            model, bounds, changes, deadline, valid, old_model, matches, focused, edited)
        mapping = "none"
        if changes:
            if len(matches) == len(bounds) == changes.get("before_count"):
                mapping = "inferred"
            else:
                mapping = "partial" if any("beforePair" in sample for sample in connections) else "unknown"
        result["connections"] = dict(mapping=mapping, timedOut=monotonic() >= deadline, samples=connections)
        if len(indices) > SAMPLE_LIMIT:
            # Keep the offending bodies locatable without expanding the catalog.
            focus = {i for item in result["interfaceSamples"] for i in item["pair"]}
            focus.update(i for item in connections for i in item["pair"])
            if changes and "splitClearance" in changes:
                split = changes["splitClearance"]
                focus.update((split["example"], split["pieces"][0]))
            indices.sort(key=lambda i: (i not in focused, i not in focus))
            rows = _aligned_boxes(bounds, focused)
            if rows:
                result["alignedBoxes"] = rows
    result["bodies"] = [_summary(i, bounds[i-1]) for i in indices[:SAMPLE_LIMIT]]
    result["changes"] = changes
    return result


def projected_groups(after, projection):
    """Read signed spans in the candidate STEP's solid order, without scanning contacts."""
    import cadflow

    meta, indexed = cad.load_step(after)
    count = len(indexed.bodies)
    result = dict(body_count=count, bodies=[], contacts=[], projection=projection)
    if not _usable(meta, indexed) or not hasattr(cadflow.Model, "measure_along"):
        result["warning"] = "Projection unavailable: check STEP units, geometry limits and CADFlow measure_along support"
        return result
    with cadflow.Model() as model:
        # Both readers use STEPControl roots and TopExp's one-based solid map.
        solids = model.subshapes(model.import_step(str(after)), 2)
        if len(solids) != count:
            raise ValueError("STEP solid indexing differs between readers")
        def selected(ids):
            parts = [solids[i-1] for i in ids]
            return parts[0] if len(parts) == 1 else model.compound(parts)
        result["projection_mm"] = model.measure_along(
            selected(projection["first"]), selected(projection["second"]), projection["direction"])
    return result


if __name__ == "__main__":
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    report = projected_groups(request["after"], request["projection"]) if "projection" in request else evidence(**request)
    print(json.dumps(report, allow_nan=False, separators=(",", ":")))
