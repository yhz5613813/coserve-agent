"""Resolve a CAStudio native_tree v1 into the supported XY solid operations in mm."""
from dataclasses import dataclass
from fractions import Fraction
import hashlib
from itertools import combinations
import math


SNAP_MM = 1e-9
MIN_WEB_MM = 0.01


@dataclass(frozen=True)
class Feature:
    kind: str
    profile: str
    size: tuple
    height: float
    x: float = 0
    y: float = 0
    start: float = 0

    @property
    def area(self):
        return math.prod(self.size) if self.profile == 'box' else math.pi * self.size[0] ** 2

    def parameters(self):
        dims = dict(width=self.size[0], length=self.size[1]) if self.profile == 'box' else dict(radius=self.size[0])
        if self.start:
            dims['start'] = self.start
        return dict(kind=self.kind, profile=self.profile, x=self.x, y=self.y, height=self.height, **dims)


def _numbers(values, count):
    if (type(values) is not list or len(values) != count
            or any(type(v) not in (int, float) or not math.isfinite(v) for v in values)):
        raise ValueError('Expected finite numeric coordinates and dimensions in mm')
    return tuple(values)


def _operations(tree):
    if (type(tree) is not dict or type(tree.get('version')) is not int or tree['version'] != 1
            or type(tree.get('nodes')) is not list or not tree['nodes'] or 'surface' in tree):
        raise ValueError('Expected a solid native_tree v1')
    nodes = tree['nodes']
    seen = set()

    def take(index):
        if index in seen or type(nodes[index]) is not dict:
            raise ValueError('Expected a single-use feature chain')
        seen.add(index)
        return nodes[index]

    # The recorder can allocate a tool before the result it cuts. Follow references.
    cursor = len(nodes) - 1
    trailing = []
    while True:
        node = take(cursor)
        op = node.get('op')
        if op not in ('cut', 'union'):
            break
        inputs = node.get('inputs')
        if (type(inputs) is not list or len(inputs) < 2
                or any(type(i) is not int or not 0 <= i < cursor for i in inputs)):
            raise ValueError('Invalid boolean input references')
        pending = inputs[1:]
        while pending:
            i = pending.pop()
            tool = take(i)
            if op == 'cut' and tool.get('op') == 'union':
                # A union of tools and sequential differences remove the same material.
                group = tool.get('inputs')
                if (type(group) is not list or len(group) < 2
                        or any(type(j) is not int or not 0 <= j < i for j in group)):
                    raise ValueError('Invalid grouped tool references')
                pending.extend(group)
            else:
                trailing.append((op, tool))
        cursor = inputs[0]
    if len(seen) != len(nodes):
        raise ValueError('Unreferenced operations in the build')
    return [('stock', node), *reversed(trailing)]


def resolve(tree, *, snaps=None):
    """Resolve world-space intervals, optionally reporting geometric coincidences in mm."""
    features = []

    def snap(field, value, target):
        if value == target or abs(value-target) > SNAP_MM:
            return value
        if snaps is not None:
            snaps.append(dict(feature_index=len(features), field=field, source_mm=value,
                              resolved_mm=target, delta_mm=target-value))
        return target

    for action, node in _operations(tree):
        op = node.get('op')
        if op not in ('box', 'cylinder') or 'inputs' in node:
            raise ValueError('Only box and cylinder primitives in a single solid chain are supported')
        x, y, z = _numbers(node.get('base'), 3)
        axis = _numbers(node.get('axis'), 3)
        dims = _numbers(node.get('dims'), 3 if op == 'box' else 2)
        if min(dims) <= 0 or axis not in ((0, 0, 1), (0, 0, -1)):
            raise ValueError('Expected positive dimensions and a vertical unit axis')
        size, height = dims[:-1], dims[-1]
        if action == 'stock':
            x, y, z = snap('x', x, 0), snap('y', y, 0), snap('start', z, 0)
            if axis[2] != 1:
                raise ValueError('Expected +Z stock')
            stock = Feature('Pad', op, size, height, x, y, z)
            bottom, top = stock.start, stock.start + stock.height
            if not math.isfinite(top) or top <= bottom:
                raise ValueError('Indistinguishable stock faces')
            features.append(stock)
            continue
        if op == 'box':
            x, y = snap('x', x, 0), snap('y', y, 0)
        else:
            for other in features[1:]:
                if other.profile == 'cylinder' and math.hypot(x-other.x, y-other.y) <= SNAP_MM:
                    x, y = snap('x', x, other.x), snap('y', y, other.y)
                    break
        if stock.profile == 'cylinder':
            if action != 'cut' or op != 'cylinder':
                raise ValueError('Circular stock requires independent circular cuts')
            check_round_rim(stock, x, y, size[0])
        if op == 'box' and axis[2] != 1:
            raise ValueError('Expected +Z rectangular profiles')
        if stock.start and op == 'box':
            raise ValueError('Rectangular layouts require stock starting at Z=0')
        if action == 'union':
            if len(features) != 1 or op != 'box' or snap('start', z, top) != top:
                raise ValueError('Expected one rectangular boss on the stock top')
            features.append(Feature('Pad', op, size, height, x, y, top))
            continue
        lo, hi = sorted((z, z + axis[2] * height))
        lo = snap('tool_min_z', lo, bottom if abs(lo-bottom) <= abs(lo-top) else top)
        hi = snap('tool_max_z', hi, top if abs(hi-top) <= abs(hi-bottom) else bottom)
        if len(features) > 1 and features[-1].kind == 'Pad':
            raise ValueError('Unsupported cut following a boss')
        if bottom < lo < top <= hi and op == 'cylinder':
            if not _solid_web(bottom, lo):
                raise ValueError('Upper blind cut leaves less than 0.01 mm of stock')
            features.append(Feature('Pocket', op, size, top-lo, x, y, lo))
            continue
        if op == 'box' and bottom < lo < top <= hi:
            raise ValueError('Upper rectangular blind cut is unsupported')
        if lo > bottom or hi <= bottom:
            raise ValueError('A cut must enter the stock through an exterior face')
        if hi < top and not _solid_web(hi, top):
            raise ValueError('Lower blind cut leaves less than 0.01 mm of stock')
        # Retain the occupied interval, including cutters which overrun either face.
        features.append(Feature('Pocket', op, size, stock.height if hi >= top else hi-bottom, x, y, bottom))
    if stock.profile == 'cylinder':
        check_pocket_spacing(features[1:], circular_stock=True)
    elif placed_rectangle(features):
        rectangle_layout(features)
    return features


def placed_rectangle(features):
    return any(f.profile == 'box' and (f.x or f.y or features[0].x or features[0].y) for f in features[1:])


def rectangle_layout(features):
    """Validate the actual occupied intervals before lowering to local sketch coordinates."""
    stock, *tools = features
    indices = [i for i, f in enumerate(features) if i and f.profile == 'box']
    if len(indices) != 1:
        raise ValueError('Expected one rectangular tool')
    index, = indices
    rect = features[index]
    if stock.profile != 'box' or stock.start or any(f.start for f in tools if f.kind != 'Pad'):
        raise ValueError('Rectangular layouts require stock and cuts starting at Z=0')
    if rect.kind == 'Pad':
        if len(tools) != 1 or rect.start != stock.height:
            raise ValueError('Expected one rectangular boss on the stock top')
        backend = 'K7'
    elif any(f.kind != 'Pocket' or not 0 < f.height <= stock.height for f in tools):
        raise ValueError('Expected bottom-entry rectangular layout')
    elif len(tools) == 1:
        backend = 'K5'
    elif rect.height == stock.height:
        if len(tools) != 2 or any(f.height != stock.height for f in tools):
            raise ValueError('Mixed window requires one through circle')
        backend = 'K6A' if index == 1 else 'K6B'
    else:
        if index != 1 or len(tools) > 7:
            raise ValueError('Expected a recess followed by one to six circle pockets')
        backend = 'K12'

    # Nominal decimal clearances from catre.pocket.Window, Mixed and MountingPlate.
    def mm(v):
        return Fraction(str(v))

    web = Fraction(2, 1000)
    if any(not .01 <= value <= 100000 for f in features for value in (*f.size, f.height)):
        raise ValueError('Dimensions must be finite mm between 0.01 and 100000')
    for side, span, pos, origin in zip(rect.size, stock.size, (rect.x, rect.y), (stock.x, stock.y)):
        if mm(side) + 2*abs(mm(pos)-mm(origin)) + web >= mm(span):
            raise ValueError('Rectangle must fit strictly inside stock')
    circles = [f for f in tools if f is not rect]
    if backend == 'K12' and 11+sum(2 if c.height == stock.height else 3 for c in circles) > 26:
        raise ValueError('shell exceeds surveyed width')
    for f in circles:
        if f.profile != 'cylinder' or any(abs(mm(pos)-mm(origin))+mm(f.size[0])+web/2 >= mm(span)/2
                for pos, origin, span in zip((f.x, f.y), (stock.x, stock.y), stock.size)):
            raise ValueError('pocket breaks perimeter')
        dx = max(0, abs(mm(f.x)-mm(rect.x))-mm(rect.size[0])/2)
        dy = max(0, abs(mm(f.y)-mm(rect.y))-mm(rect.size[1])/2)
        if dx*dx + dy*dy <= (mm(f.size[0])+web)**2:
            raise ValueError('Intersecting rectangular and circular pockets')
        if backend == 'K12' and any(0 < abs(v) < .01 for v in (f.x-stock.x, f.y-stock.y)):
            raise ValueError('nonzero offsets use the 0.01 mm length floor')
    for a, b in combinations(circles, 2):
        if (mm(a.x)-mm(b.x))**2 + (mm(a.y)-mm(b.y))**2 <= (mm(a.size[0])+mm(b.size[0])+web)**2:
            raise ValueError('Overlapping or tangent circular cuts')
    return backend, index


def _solid_web(lower, upper, *operands):
    # A decimal 0.01 gap can round down after subtracting world coordinates.
    rounding = min(SNAP_MM, 2*max(math.ulp(v) for v in (lower, upper, *operands)))
    return upper-lower >= MIN_WEB_MM-rounding


def check_round_rim(stock, x, y, radius):
    reach = math.hypot(x-stock.x, y-stock.y) + radius
    if not _solid_web(reach, stock.size[0], stock.x, stock.y, x, y):
        raise ValueError('Circular cut must fit strictly inside circular stock with at least 0.01 mm of wall')


def separate_depths(start_a, depth_a, start_b, depth_b):
    """Opposing blind cuts can share XY space if a solid web remains between their floors."""
    if start_a > start_b:
        start_a, depth_a, start_b = start_b, depth_b, start_a
    return _solid_web(start_a + depth_a, start_b, start_a, depth_a)


def check_pocket_spacing(holes, *, circular_stock=False):
    """Reject touching walls, including numerical tangencies after placement."""
    for a, b in combinations(holes, 2):
        if separate_depths(a.start, a.height, b.start, b.height):
            continue
        spacing = math.hypot(a.x-b.x, a.y-b.y)
        radii = a.size[0] + b.size[0]
        if not circular_stock and spacing <= SNAP_MM and a.size != b.size:
            raise ValueError('Unsupported coaxial cut combination')
        if spacing - radii <= SNAP_MM:
            raise ValueError('Overlapping or tangent circular cuts')
        if circular_stock and not _solid_web(radii, spacing, a.x, a.y, b.x, b.y):
            raise ValueError('Circular cuts leave less than 0.01 mm of wall')


def counterbore(features):
    if len(features) != 3:
        return None
    stock, a, b = features
    if a.profile != b.profile or a.profile != 'cylinder' or (a.x, a.y) != (b.x, b.y):
        return None
    if separate_depths(a.start, a.height, b.start, b.height):
        return None
    if a.start or b.start:
        raise ValueError('Unsupported coaxial upper cut')
    pilot, head = sorted((a, b), key=lambda cut: cut.size)
    if pilot.size == head.size or not head.height < pilot.height < stock.height:
        raise ValueError('A stepped Hole requires distinct diameters and a deeper blind pilot')
    return pilot, head


def volume(features):
    result = sum((1 if f.kind == 'Pad' else -1) * f.area * f.height for f in features)
    pair = counterbore(features)
    if pair:
        pilot, head = pair
        result += pilot.area * head.height
    return result


def checked_build(record, step, *, brep):
    """Return the checked feature chain, provenance and input validation results."""
    data = step.read_bytes()
    if type(record) is not dict or record.get('source_sha256') != hashlib.sha256(data).hexdigest():
        raise ValueError('STEP does not match the recorded build')
    if record.get('geometry_kind', 'solid') != 'solid':
        raise ValueError('Expected a solid build')
    provenance = None
    snaps = []
    if 'design_status' in record and (record['design_status'] != 'captured' or 'design_record' not in record):
        raise ValueError('Missing or rejected design record')
    if 'design_record' in record:
        from independent_design import compile_design
        features, provenance = compile_design(record['design_record'])
    else:
        features = resolve(record.get('native_tree'), snaps=snaps)
    expected = volume(features)
    if 'volume_mm3' in record:
        actual = record['volume_mm3']
        if type(actual) not in (int, float) or not math.isclose(expected, actual, rel_tol=1e-7):
            raise ValueError('Recorded volume disagrees with the feature tree')
    if brep:
        from independent_brep import verify_material
        verification = dict(method='occt', **verify_material(data, features))
    else:
        from independent_step import check_step
        check_step(data, features)
        verification = dict(method='analytic-only')
    if snaps:
        verification.update(snaps=snaps, snap_tolerance_mm=SNAP_MM)
    return features, provenance, verification


def read_build(record, step):
    """Analytic preflight for the isolated writer's format experiments."""
    return checked_build(record, step, brep=False)[0]
