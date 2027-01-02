"""Build adaptive curved displays and the R21 CATPreview thumbnail."""
from struct import unpack_from

import numpy as np

from catre import curved_display, display, display_mesh, preview
from catre.check_document import read_regions
from catre.scope import need
from b33_datums_part import rebuild


def refine_cylinder(raw, identity, half_steps):
    """Keep the writer's container directory and replace only its fixed-resolution CGR."""
    regions = read_regions(raw)
    need(len(regions) == 40 and regions[36].name == 'Cont_' + regions[35].name
         and regions[36].parent == 35, 'Unknown cylinder display container')
    mesh = display_mesh.shell(regions[20].payload, regions[23].payload, sag=display.SAG)
    # Test the actual float32 chords. Their closest point to the axis bounds
    # inward error, and their endpoints bound outward error.
    (x, y, radius), = set(mesh[6].values())
    rims = [line for line in mesh[2].values() if len(line) > 2]
    need(len(rims) == 4 and all(len(line) == half_steps+1 for line in rims), 'Wrong cylinder display resolution')
    for line in rims:
        points = np.asarray(line)[:, :2] - [x, y]
        start, delta = points[:-1], np.diff(points, axis=0)
        lengths = (delta*delta).sum(axis=1)
        need(np.all(lengths > 0), 'Collapsed cylinder display chord')
        t = np.clip(-(start*delta).sum(axis=1) / lengths, 0, 1)
        nearest = start + t[:, None]*delta
        need(np.linalg.norm(nearest, axis=1).min() >= radius-display.SAG
             and np.linalg.norm(points, axis=1).max() <= radius+display.SAG, 'Cylinder display chord-error limit')
    low, high = unpack_from('>II', regions[2].times)
    cache = display.pack_components(curved_display.components(mesh), identity, low + (high << 32))
    return rebuild(raw, {36: cache})


def wide_plate_components(mesh):
    """Encode a plate whose point numbers no longer fit in one byte.

    Adapted from MLYengineering/catre curved_display (08ee0785, Apache-2.0).
    Only the point indices widen. Face adjacency still uses single-byte
    positions in the face table and geometry references remain CGM tags.
    """
    from math import hypot
    from struct import pack
    from catre.archive import LE
    from catre.display import WRAP, X, box, count, floats

    solid, vertices, edges, uses, faces, normals, walls = mesh
    points = {p for line in edges.values() for p in line}
    ordered = sorted(normals) + sorted(points - normals.keys())
    need(256 < len(points) == len(ordered) < 65535 and len(faces) < 255, 'Invalid wide plate table')
    ranks = {p: i for i, p in enumerate(ordered)}
    face_index = {tag: i for i, tag in enumerate(faces)}

    def indices(path):
        return pack(f'>{len(path)}H', *(ranks[p] for p in path))

    geometry = bytearray(floats(display.SAG) + X('0004020a') + count(len(faces)))
    reps = bytearray(X('db0f493fa5d4685300'))
    for tag, strips in faces.items():
        groups = strips
        mode = 66 if tag in walls else 74
        if len(strips) > 1:
            need(tag not in walls and all(len(t) == 3 for t in strips), 'Unexpected plate triangles')
            # Keep distinct planar fans. 0xff introduces an extended count,
            # so a single compact group count can describe up to 254 fans.
            groups = display.as_fans(strips, limit=254)
            need(groups, 'Pocket cap exceeds the compact fan count')
            mode = 76
        path = [p for group in groups for p in group]
        _, _, center, half, extent = box(path)
        geometry.extend(bytes((1, mode, len(groups), 255)) + LE(len(path)))
        reps.extend(LE(tag))
        if tag in walls:
            x, y, radius = walls[tag]
            p = path[0]
            nx, ny = normals[p]
            direction = 1 if (p[0]-x)*nx + (p[1]-y)*ny > 0 else -1
            reps.extend(X('1a003333') + pack('>6f', x, y, center[2], 0, 0, direction*radius))
        else:
            normal = display_mesh.normal(*path[:3])
            direction = -1 if normal[2] == -1 else 1
            geometry.extend(floats(*normal))
            reps.extend(X('02003332'))
        reps.extend(floats(*center, *half, *center, extent) + pack('b', direction))
        geometry.extend(b''.join(count(len(g)) for g in groups) + indices(path))

    geometry.extend(X('300404ffffb2d6e6') * len(faces))
    # Cap rims and box edges are sharp. Two adjoining cylindrical faces
    # share a smooth seam, with both directions referencing the same ranks.
    sharp, smooth = [], []
    for tag in sorted(edges):
        (smooth if all(f in walls for f in uses[tag]) else sharp).append(tag)
    for group, tags in enumerate((sharp, smooth), 1):
        geometry.extend(bytes((1, group)) + count(len(tags)))
        for tag in tags:
            line = edges[tag]
            geometry.extend(b'\x02' + count(len(line)) + indices(line))
            reps.extend(b'\x60' + LE(tag))
            if len(line) == 2:
                reps.extend(X('02003336'))
            else:
                (x, y, radius), = (walls[f] for f in uses[tag] if f in walls)
                z = line[0][2]
                need(all(p[2] == z and abs(hypot(p[0]-x, p[1]-y)-radius) < 1e-4 for p in line),
                     'Invalid Pocket display rim')
                reps.extend(X('12003337') + pack('>4f', x, y, z, radius))
            reps.extend(sorted((face_index[f] for f in uses[tag]), reverse=True))
        geometry.extend(WRAP)
    geometry.extend(X('0106') + count(len(vertices)))
    for tag, point in sorted(vertices.items()):
        geometry.extend(X('050801') + floats(*point))
        reps.extend(b'\x54' + LE(tag) + bytes(2))
    geometry.extend(WRAP + b'\0')

    lo, hi, mid, _, radius = box(ordered)
    def node(tag, style=48):
        return bytes([style]) + X('0404fdff0000000100') + floats(radius, 0, *mid) + LE(tag)

    def frame(code, data):
        return bytes((code, 255)) + LE(len(data)+4) + data

    child = X('ff03010000ff') + LE(1)
    groups = node(2, 0) + child + X('006200') + node(3) + child + X('006200')
    body = node(solid.body) + curved_display.positions(ordered, normals) + geometry
    scene = frame(0xa3, b'\0' + groups + node(solid.feature) + child + b'\0' + frame(0x95, b'\0'+body) + floats(1.))
    return (lo, hi), scene, b'\xff' + LE(len(reps)+5) + reps


def _from_below(features):
    """Prefer the side with more blind openings. Through cuts show on either side."""
    if not features or features[-1].kind != 'Pocket':
        return False
    stock = features[0]
    blind = [f for f in features[1:] if f.kind == 'Pocket' and f.height < stock.height]
    return 2*sum(f.start == stock.start for f in blind) >= len(blind)


def attach(raw, features, *, mesh=None):
    if mesh is None:
        regions = read_regions(raw)
        sag = display.SAG
        if features[0].profile == 'cylinder' and len(features) > 1:
            from independent_round import chord_limit
            sag = chord_limit(features[0], features[1:])
        mesh = display_mesh.shell(regions[20].payload, regions[23].payload, sag=sag)
    faces = mesh[4]
    triangles = np.array([tri for strips in faces.values() for strip in strips
                          for tri in display_mesh.triangles(strip)])
    view = np.array([.46, -.72, -1.3 if _from_below(features) else 1.3])
    view /= np.linalg.norm(view)
    right = np.cross([0, 0, 1], view)
    right /= np.linalg.norm(right)
    projected = triangles @ np.column_stack((right, np.cross(right, view), view))
    scale = 3
    width, height = scale*preview.WIDTH, scale*preview.HEIGHT
    xy = projected[:, :, :2]
    lo, hi = xy.min(axis=(0, 1)), xy.max(axis=(0, 1))
    xy -= (lo+hi)/2
    xy *= .88 * min(np.array([width, height]) / (hi-lo))
    xy += [(width-1)/2, (height-1)/2]
    image = np.full((height, width, 3), preview.BACKGROUND, dtype=np.uint8)
    depth = np.full((height, width), -np.inf)
    for triangle, (a, b, c) in zip(triangles, projected):
        u, v = b-a, c-a
        det = u[0]*v[1] - u[1]*v[0]
        if abs(det) < 1e-10:
            continue
        x0, y0 = np.floor(np.minimum(np.minimum(a, b), c)[:2]).astype(int)
        x1, y1 = np.ceil(np.maximum(np.maximum(a, b), c)[:2]).astype(int)
        yy, xx = np.ogrid[y0:y1+1, x0:x1+1]
        s = ((xx-a[0])*v[1] - (yy-a[1])*v[0]) / det
        t = ((yy-a[1])*u[0] - (xx-a[0])*u[1]) / det
        z = a[2] + s*u[2] + t*v[2]
        region = np.s_[y0:y1+1, x0:x1+1]
        visible = (s >= -1e-9) & (t >= -1e-9) & (s+t <= 1+1e-9) & (z > depth[region])
        normal = np.cross(triangle[1]-triangle[0], triangle[2]-triangle[0])
        brightness = .37 + .54 * abs(normal @ [-.25, -.5, .82]) / np.linalg.norm(normal)
        image[region][visible] = np.array([211, 218, 249]) * brightness
        depth[region][visible] = z[visible]
    need(np.isfinite(depth).any(), 'Empty projected shell')
    pixels = image.reshape(preview.HEIGHT, scale, preview.WIDTH, scale, 3).mean(axis=(1, 3))
    jpeg = preview.jpeg(pixels.astype(int).reshape(-1, 3).tolist(), preview.WIDTH, preview.HEIGHT)
    return preview.attach(raw, bytes(4) + jpeg)
