"""Container layer: bytes <-> segments.

Contract (checked by eval):
- serialize(parse(data)) == data  (byte-identical)
- eval computes coverage itself: share of bytes in segments whose kind != 'unknown'.

Baseline: if catpart-parser (Apache-2.0, github.com/MadManJohnSmith/catpart-parser) is
installed, its documented span plan (catpart.rewrite.plan_rewrite) is used:
re-serialised spans carry a payload, documented opaque spans are 'carried:<kind>',
undocumented gaps are 'unknown'. Without it: one 'unknown' segment.
The agent improves this: more re-serialised spans, fewer carried/unknown bytes.
"""
from __future__ import annotations
from .model import Segment

try:  # optional upstream baseline
    from catpart.rewrite import plan_rewrite  # type: ignore
except Exception:  # noqa: BLE001
    plan_rewrite = None


def parse(data: bytes) -> list[Segment]:
    if plan_rewrite is None:
        return [Segment(offset=0, length=len(data), kind="unknown", raw=data)]
    try:
        plan = plan_rewrite(data)
    except Exception:  # noqa: BLE001  (non-CATIA input, parser refusal)
        return [Segment(offset=0, length=len(data), kind="unknown", raw=data)]
    segs: list[Segment] = []
    for sp in plan.spans:
        payload = getattr(sp, "payload", None)
        mode = "reser" if payload is not None else "carried"
        segs.append(Segment(offset=sp.start, length=sp.end - sp.start, kind=f"{mode}:{sp.kind}",
                            raw=data[sp.start:sp.end], meta={"payload": payload}))
    for g in getattr(plan, "gaps", ()):
        start, end = _gap_bounds(g)
        segs.append(Segment(offset=start, length=end - start, kind="unknown", raw=data[start:end]))
    segs.sort(key=lambda s: s.offset)
    return _fill_holes(segs, data)


def _gap_bounds(g):
    for a, b in (("start", "end"), ("lo", "hi"), ("offset", "end")):
        if hasattr(g, a) and hasattr(g, b):
            return getattr(g, a), getattr(g, b)
    return g[0], g[1]


def _fill_holes(segs, data):
    """Any byte not covered by plan spans/gaps becomes an explicit 'unknown' segment."""
    out, pos = [], 0
    for s in segs:
        if s.offset > pos:
            out.append(Segment(offset=pos, length=s.offset - pos, kind="unknown", raw=data[pos:s.offset]))
        if s.offset >= pos:
            out.append(s)
            pos = s.offset + s.length
    if pos < len(data):
        out.append(Segment(offset=pos, length=len(data) - pos, kind="unknown", raw=data[pos:]))
    return out


def serialize(segments: list[Segment]) -> bytes:
    out = bytearray()
    for s in sorted(segments, key=lambda s: s.offset):
        out += encode_segment(s)
    return bytes(out)


def encode_segment(s: Segment) -> bytes:
    if s.kind.startswith("reser:"):
        return s.meta["payload"]
    if s.kind == "unknown" or s.kind.startswith("carried:"):
        return s.raw
    raise NotImplementedError(f"encoder for segment kind '{s.kind}' missing")


def coverage(segments: list[Segment]) -> float:
    total = sum(s.length for s in segments)
    known = sum(s.length for s in segments if s.kind != "unknown")
    return known / total if total else 0.0
