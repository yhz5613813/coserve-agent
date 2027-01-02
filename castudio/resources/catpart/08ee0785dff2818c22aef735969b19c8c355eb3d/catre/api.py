"""Public API. Signatures are fixed; the agent implements/extends the bodies.

Baseline (if catpart-parser is installed):
- parameters: catpart.patch.list_editable_slots (kind 'parameter_f64'), the documented
  'fe'-framed name + 'e6' float64-LE value site (catpart-parser docs/format/parametric-records.md)
- features: catpart.parametric.spec_tree.scan_spec_tree items of kind 'feature'
- set_param: catpart.patch.apply_patches (same-length in-place edit, re-verified)
Known gap upstream: R18+ files expose no material parameter slot (dyn-811) -> main target.
"""
from __future__ import annotations
from pathlib import Path
from . import container
from .model import Feature, Parameter, Part

try:
    from catpart.patch import PatchEdit, apply_patches, list_editable_slots  # type: ignore
    from catpart.parametric.spec_tree import scan_spec_tree  # type: ignore
    UPSTREAM = True
except Exception:  # noqa: BLE001
    UPSTREAM = False


def read(path: str | Path) -> Part:
    data = Path(path).read_bytes()
    part = Part(source=str(path), segments=container.parse(data))
    part.meta["raw"] = data
    if UPSTREAM:
        _read_upstream(part, data)
    return part


def _read_upstream(part: Part, data: bytes) -> None:
    try:
        for item in scan_spec_tree(data):
            if item.kind == "feature":
                part.features.append(Feature(name=item.name))
    except Exception:  # noqa: BLE001
        pass
    try:
        seen: dict[str, int] = {}
        for slot in list_editable_slots(data):
            if slot.kind != "parameter_f64":
                continue
            n = seen.get(slot.name, 0)
            seen[slot.name] = n + 1
            key = slot.name if n == 0 else f"{slot.name}#{n}"
            part.parameters[key] = Parameter(
                name=key, value=slot.current_value,
                location={"slot_id": slot.slot_id, "offset": slot.offset, "length": slot.length,
                          "source": "catpart.patch", "confidence": slot.confidence})
    except Exception:  # noqa: BLE001
        pass


def set_param(part: Part, name: str, value) -> None:
    if name not in part.parameters:
        raise KeyError(name)
    loc = part.parameters[name].location
    if loc.get("source") == "catpart.patch" and UPSTREAM:
        res = apply_patches(part.meta["raw"], [PatchEdit(slot_id=loc["slot_id"], value=float(value))])
        part.meta["raw"] = res.data
        part.segments = container.parse(res.data)
        part.parameters[name].value = float(value)
        return
    # TODO(agent): own parameter sites (e.g. R18+), incl. dependent fields
    raise NotImplementedError(f"no writable site for parameter {name}")


def write(part: Part, path: str | Path) -> None:
    Path(path).write_bytes(container.serialize(part.segments))
