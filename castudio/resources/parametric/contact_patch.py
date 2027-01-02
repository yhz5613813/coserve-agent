"""Shared boundary of a pair already measured as touching."""
from OCP.BOPAlgo import BOPAlgo_Builder
from OCP.Standard import Standard_Failure

import cad_inspect as cad


def _shared(left, right, kind):
    indexed = cad.TopTools_IndexedMapOfShape()
    cad.TopExp.MapShapes_s(left, kind, indexed)
    return [part for part in cad._shapes(right, kind) if indexed.Contains(part)]


def _source_faces(split, bodies, part, faces):
    """Trace one shared fragment to unique input faces in pair order."""
    ids = cad.TopTools_IndexedMapOfShape()
    for face in faces:
        ids.Add(face)
    pair = []
    for body in bodies:
        sources = [face for face in cad._shapes(body, cad.TopAbs_FACE)
                   if face.IsSame(part) or any(piece.IsSame(part) for piece in split.Modified(face))]
        if len(sources) != 1 or not ids.Contains(sources[0]):
            return None
        pair.append(ids.FindIndex(sources[0]) - 1)
    return pair


def contact_patch(left, right, *, faces=None):
    """Return total area in mm² and optional file-local, zero-based faces of the largest patch."""
    unknown = dict(kind="unknown", areaMm2=None)
    try:
        # One general fuse splits both boundaries into matching, unique parts.
        split = BOPAlgo_Builder()
        split.SetNonDestructive(True)
        for body in (left, right):
            if body.IsNull() or body.ShapeType() != cad.TopAbs_SOLID:
                return unknown
            if len(cad._shapes(body, cad.TopAbs_FACE)) > 96 or len(cad._shapes(body, cad.TopAbs_EDGE)) > 384:
                return unknown
            split.AddArgument(body)
        split.Perform()
        if split.HasErrors() or split.HasWarnings():
            return unknown
        solids = cad._shapes(split.Shape(), cad.TopAbs_SOLID)
        if len(solids) != 2 or any(len(split.Modified(body)) > 1 for body in (left, right)):
            return unknown
        if not cad.BRepCheck_Analyzer(split.Shape()).IsValid():
            return unknown

        for kind, prop, label in ((cad.TopAbs_FACE, "area", "face"), (cad.TopAbs_EDGE, "length", "edge")):
            parts = _shared(*solids, kind)
            if parts:
                values = [cad._finite(cad.measure_shape_mass_rtuple(part, prop)[0]) for part in parts]
                if min(values) <= 0:
                    return unknown
                result = dict(kind=label, areaMm2=cad._finite(sum(values)) if label == "face" else 0.0)
                if label == "face" and faces is not None:
                    largest = parts[values.index(max(values))]
                    pair = _source_faces(split, (left, right), largest, faces)
                    if pair:
                        result["facePair"] = pair
                return result
        if _shared(*solids, cad.TopAbs_VERTEX):
            return dict(kind="point", areaMm2=0.0)
    except (ValueError, Standard_Failure, RuntimeError):
        return unknown
    return unknown
