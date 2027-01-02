"""Experimental fixed-layout radius change for catre's own K5.9 blind plate only."""
from dataclasses import replace
from math import isfinite
from struct import pack, unpack

from .check_document import read_regions
from .check_k1 import verify_k1
from .display import uncached, with_display
from .k1 import journal
from .k59_measure import depth_slot, measure, radius_slots
from .pocket import read_plate
from .product import Identity
from .results import cgm_stream
from .scope import need


def _tool(plate, identity):
    current = replace(identity, epoch=identity.epoch+identity.elapsed)
    return cgm_stream(journal(plate), current.epoch, current.uid(0x100))


def edit_radius(raw, radius_mm):
    """Preserve identity, resolve the sketch, regenerate CGM and rebuild the cache.

    Returns bytes. No file IO, no native solver and no edits to user CAD models.
    """
    return edit_pocket(raw, radius_mm=radius_mm)


def edit_pocket(raw, *, radius_mm=None, depth_mm=None):
    """Change one or both blind pocket dimensions within the same fingerprint."""
    need(radius_mm is not None or depth_mm is not None, 'no dimension requested')
    need(radius_mm is None or (type(radius_mm) in (float, int) and 0 < radius_mm < 40 and
         isfinite(radius_mm)), 'radius outside plate')
    need(depth_mm is None or (type(depth_mm) in (float, int) and 0 < depth_mm < 16),
         'expected blind depth')
    regions = read_regions(raw)
    need(len(regions) == 40 and regions[2].name.startswith('.'), 'cached R21 layout')
    host, nonce, epoch, slot = unpack('<4I', bytes.fromhex(regions[2].name[1:]))
    need((host, slot) == (0x56c00008, 0x3b), 'unsupported document family')
    uid = Identity(epoch, nonce)
    spec = regions[16].payload
    slots = radius_slots(spec)
    old = read_plate(spec, blind=True)
    need((old.base.width, old.base.depth, old.base.height, old.x, old.y) ==
         (140, 80, 16, 0, 0), 'unexpected stock or center')
    observations = measure(raw)
    need(observations['consistent_radii'] and observations['consistent_depths'],
         'inconsistent source dimensions')
    verify_k1(raw, blind=True)
    need(regions[20].payload == _tool(old, uid), 'unexpected CGM input')
    plain = uncached(regions)
    need(with_display(plain, variant='curved') == raw, 'unrecognized input layout')

    updated = bytearray(spec)
    requested = old
    if radius_mm is not None:
        requested = replace(requested, radius=radius_mm)
        for start in slots.values():
            updated[start+1:start+9] = pack('<d', radius_mm)
    if depth_mm is not None:
        requested = replace(requested, depth=depth_mm)
        start = depth_slot(spec)
        updated[start:start+8] = pack('<d', depth_mm)
    new = read_plate(bytes(updated), blind=True)
    need(new == requested, 'unexpected edited sketch')
    # Rebuild from the edited sketch, without calling the full document generator.
    parts = read_regions(plain)
    buf = bytearray(plain)
    for index, value in ((16, updated), (20, _tool(new, uid))):
        item = parts[index]
        need(len(value) == len(item.payload), 'variable length model stream')
        buf[item.offset:item.offset+len(value)] = value
    out = with_display(bytes(buf), variant='curved')
    result = read_regions(out)
    need(len(out) == len(raw) and all(
        result[k].offset == r.offset and len(result[k].payload) == len(r.payload)
        for k, r in regions.items()), 'variable layout')
    allowed = bytearray(raw)
    for k in (16, 20, 36):
        r = result[k]
        allowed[r.offset:r.offset+len(r.payload)] = r.payload
    need(out == allowed, 'unexpected collateral change')
    check = verify_k1(out, blind=True)
    obs = measure(out)
    need(obs['consistent_radii'] and obs['consistent_depths'] and
         check['dimensions_mm'][-1] == 2*requested.radius and
         check['depth_mm'] == requested.depth, 'pocket rebuild failed')
    return out
