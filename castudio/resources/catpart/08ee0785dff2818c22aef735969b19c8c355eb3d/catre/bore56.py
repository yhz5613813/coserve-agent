"""Experimental R21 blind bore scalar packets. No document, solid or ID generation."""
from dataclasses import dataclass
from math import isfinite
from struct import pack, unpack_from

from .scope import need

POINT = bytes.fromhex('e8e407378381')
LINE = bytes.fromhex('e8e407378881')
PLANE = bytes.fromhex('e8e007378a81')
SECTION = bytes.fromhex('e8f407378a81')
CONTROL = {0xe7: 1., 0xe8: 0., 0xe9: -1.}


def read_scalars(blob, count):
    """Stop after the fixed number of slots. FE bytes inside doubles are data."""
    pos, out = 0, []
    for _ in range(count):
        need(pos < len(blob), 'missing scalar')
        tag = blob[pos]
        pos += 1
        if tag == 0xe6:
            need(pos+8 <= len(blob), 'short double')
            v, = unpack_from('<d', blob, pos)
            need(isfinite(v), 'nonfinite double')
            pos += 8
        else:
            need(tag in CONTROL, 'unknown scalar')
            v = CONTROL[tag]
        out.append(v)
    return tuple(out), pos


def data_packet(blob, field, header, count):
    prefix = field + header
    need(blob.count(prefix) == 1, 'ambiguous DataBloc')
    i = blob.index(prefix)
    need(i == 0 or blob[i-1] == 254, 'packet boundary')
    j = i + len(prefix)
    values, n = read_scalars(blob[j:], count)
    need(blob[j+n:j+n+1] == b'\xfe', 'packet terminator')
    return values, i+len(field), j+n+1


def encoded(x):
    return b'\xe8' if x == 0 else b'\xe6' + pack('<d', x)


def normalize_center(bore):
    # The specification's zero token has no sign. Make CGM agree.
    for key in ('x','y'):
        value = getattr(bore,key)
        if type(value) is float and value==0:
            object.__setattr__(bore,key,0.0)


@dataclass(frozen=True)
class Blind:
    x: float
    y: float
    diameter: float
    depth: float

    def __post_init__(self):
        normalize_center(self)

    def packets(self):
        """Generate the two chart programs, four points and two lines from four mm inputs."""
        need(all(type(v) in (float, int) and abs(v) <= 1e5 and isfinite(v)
                 for v in (self.x, self.y, self.diameter, self.depth))
             and min(self.diameter, self.depth) >= .01, 'invalid bore dimensions')
        x, y, d, r = map(encoded, (self.x, self.y, self.depth, self.diameter/2))
        one, zero, neg = b'\xe7', b'\xe8', b'\xe9'
        return {k: v+b'\xfe' for k,v in {
            'xy_frame': PLANE + one + zero*3 + one + zero*4,
            'position': POINT+x+y,
            'section_frame': SECTION + zero*2 + one*2 + zero*2 + x + y + zero,
            'foot': POINT+d+zero, 'corner': POINT+d+r, 'entry': POINT+zero+r,
            'bottom': LINE+d+zero*2+one+zero+r+one,
            'wall': LINE+zero+r+neg+zero+encoded(-self.depth)+zero+one,
        }.items()}
