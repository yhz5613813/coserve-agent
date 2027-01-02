"""Research only. Revise the height of the single B33-lab bore document offline.

This is a revision of the same document (including its internal identifiers).
Never load both versions together or substitute one into a live assembly.
The fixed offsets below belong only to the archived CoServe test specimen.
"""
import argparse
import hashlib
import math
from pathlib import Path
import struct
import sys


SPECIMEN = "6b5b6b5e8397484bc1994cbeba885c029b068a19b756f8aa4b28130f3cb57156"


def repack(regions, changes, nested=False):
    from catre.archive import Entry, pack
    entries = [Entry(r.name, r.parent, changes.get(i, r.payload) if r.kind == 2 else None, r.marker)
               for i, r in regions.items()]
    return pack(entries, regions[2].name, 0, nested=nested, region_stamps={i: r.times for i, r in regions.items()})


def scene_cache(raw, height):
    from catre.check_document import read_regions
    cache = read_regions(raw)
    header, scene, faces = (bytearray(cache[i].payload) for i in (9, 12, 13))
    half = height / 2
    struct.pack_into("<f", header, 47, height)
    for offset in (17, 514, 561, 613):
        struct.pack_into("<f", scene, offset, math.hypot(56.1, 34.1, half + .1))
    # Only these midpoints belong to the plate. Other Z=7 entries are the blind pocket floor.
    for offset in (33, 530, 577, 629, 2232, 2248, 2284, 2300):
        struct.pack_into("<f", scene, offset, half)
    for offset in (928, 940, 956, 968, 1640, 1670, 1700, 1730, 2002, 2054, 2084, 2355, 2388, 2800, 2852, 2880):
        struct.pack_into("<f", scene, offset, height)
    # Conservative bounding sphere of the seven reference objects, including the rim at X=11.
    struct.pack_into("<5f", scene, 1816, math.hypot(11, half) + .1, 11, 0, 0, half)
    for start, side in ((30, 56), (79, 34), (128, 56), (177, 34)):
        for offset in (start, start + 12, start + 24):
            struct.pack_into("<f", faces, offset, half)
        struct.pack_into("<f", faces, start + 28, math.hypot(side, half))
    for offset in (226, 250):
        struct.pack_into("<f", faces, offset, height)
    return repack(cache, {9: bytes(header), 12: bytes(scene), 13: bytes(faces)}, nested=True)


def revise(raw, height):
    if hashlib.sha256(raw).hexdigest() != SPECIMEN:
        raise ValueError("Only B33-lab/assembly/bore.CATPart has this record layout")
    if not 14 < height <= 23:
        raise ValueError("Expected an increased stock height in (14, 23] mm")
    from catre import graph, preview
    from catre.check_document import read_regions
    from catre.scope import allocations

    regions = read_regions(raw)
    spec = bytearray(regions[16].payload)
    lengths = {n.role: n for _, nodes in graph.groups(raw) for n in nodes if n.kind == "LENGTH" and n.value == 14}
    for role in ("Length", "Z"):
        struct.pack_into("<d", spec, lengths[role].payload - regions[16].offset, height)

    # Preserve the original construction curves. Only their active limits move.
    geometry = bytearray(regions[20].payload)
    frames = {f.tag: f for f in allocations(geometry)}
    for tag, offset in ((285, 47), (286, 47), (287, 55), (288, 55), (289, 8),
                        (306, 7), (307, 7), (308, 7), (309, 7), (553, 21), (568, 9), (618, 8)):
        struct.pack_into("<d", geometry, frames[tag].start + offset, height)
    for tag in (354, 537):
        struct.pack_into("<f", geometry, frames[tag].end - 6, height + .1)
    struct.pack_into("<ff", geometry, frames[554].start + 25, height, height)
    struct.pack_into("<ff", geometry, frames[564].start + 25, -(height + 1) * 1e-11, height)
    return repack(regions, {16: bytes(spec), 20: bytes(geometry), 36: scene_cache(regions[36].payload, height),
                            45: preview.stream(112, 68, height)})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catre", type=Path, required=True, help="Trusted checkout as in experimental-catpart.py")
    parser.add_argument("specimen", type=Path)
    parser.add_argument("height", type=float)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    sys.path.insert(0, str(args.catre.resolve(strict=True)))
    from catre.mounting_io import publish
    publish(args.output, revise(args.specimen.read_bytes(), args.height))
