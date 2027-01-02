"""Data model. The agent may ADD fields, but must keep existing ones."""
from __future__ import annotations
from dataclasses import dataclass, field
from typing import Any


@dataclass
class Segment:
    """A byte range of the file. kind == 'unknown' means not understood (raw passthrough)."""
    offset: int
    length: int
    kind: str = "unknown"
    raw: bytes = b""
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass
class Parameter:
    name: str
    value: float | int | str | None
    unit: str | None = None
    # Where the value lives in the file (segment index, offset in decoded data, encoding)
    location: dict[str, Any] = field(default_factory=dict)


@dataclass
class Feature:
    name: str
    type: str | None = None
    parent: str | None = None
    params: list[str] = field(default_factory=list)


@dataclass
class BRep:
    points: list[tuple[float, float, float]] = field(default_factory=list)
    radii: list[float] = field(default_factory=list)


@dataclass
class Part:
    source: str
    segments: list[Segment] = field(default_factory=list)
    features: list[Feature] = field(default_factory=list)
    parameters: dict[str, Parameter] = field(default_factory=dict)
    brep: BRep = field(default_factory=BRep)
    meta: dict[str, Any] = field(default_factory=dict)
