"""A CATPreview stream without a JPEG library. See formats/h099.md.

Native R21 parts carry a 130 x 110 baseline JPEG behind four zero bytes. The
picture here is a plain isometric block. Integer arithmetic keeps the bytes
equal on every platform. CATIA has not read this stream.
"""
from math import sqrt
from struct import pack as struct_pack, unpack

from .archive import Entry, pack
from .check_document import read_regions
from .scope import need

WIDTH, HEIGHT = 130, 110
BACKGROUND, OUTLINE = (52, 51, 102), (16, 16, 24)
TOP, RIGHT, LEFT = (190, 190, 228), (158, 158, 190), (105, 105, 126)
ZIGZAG = (0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
          13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59,
          52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63)
# ITU T.81 Annex K at quality 75, the tables that the native previews carry.
LUMA = (16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56,
        14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
        49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99)
CHROMA = (17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99,
          47, 66, 99, 99, 99, 99, 99, 99)+(99,)*32
DC_LUMA = ((0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0), bytes(range(12)))
DC_CHROMA = ((0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0), bytes(range(12)))
AC_LUMA = ((0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125), bytes.fromhex(
    '01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728'
    '292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a83848586878889'
    '8a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2'
    'e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9fa'))
AC_CHROMA = ((0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119), bytes.fromhex(
    '000102031104052131061241510761711322328108144291a1b1c109233352f0156272d10a162434e125f11718191a26'
    '2728292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a828384858687'
    '88898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9da'
    'e2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9fa'))
# cos(k pi / 16) times 4096 for k = 0..8. The first DCT row uses 2896, which is 8192 / (2 sqrt 2).
COS = (4096, 4017, 3784, 3406, 2896, 2276, 1567, 799, 0)


def cosine(k):
    k %= 32
    if k <= 8:
        return COS[k]
    if k <= 16:
        return -COS[16-k]
    if k <= 24:
        return -COS[k-16]
    return COS[32-k]


DCT = tuple(tuple(2896 if u == 0 else cosine((2*x+1)*u) for x in range(8)) for u in range(8))


def scaled(table):
    return tuple(max(1, min(255, (v*50+50)//100)) for v in table)


def codes(spec):
    """Canonical Huffman codes as symbol -> (code, length)."""
    counts, symbols = spec
    need(sum(counts) == len(symbols) == len(set(symbols)), 'huffman table')
    out, code, k = {}, 0, 0
    for length, count in enumerate(counts, 1):
        for _ in range(count):
            out[symbols[k]] = (code, length)
            code += 1
            k += 1
        code <<= 1
    return out


class Bits:
    def __init__(self):
        self.out, self.acc, self.count = bytearray(), 0, 0

    def put(self, value, length):
        self.acc = (self.acc << length) | value
        self.count += length
        while self.count >= 8:
            self.count -= 8
            byte = (self.acc >> self.count) & 255
            self.out.append(byte)
            if byte == 255:
                self.out.append(0)
        self.acc &= (1 << self.count)-1

    def finish(self):
        if self.count:
            self.put((1 << (8-self.count))-1, 8-self.count)
        return bytes(self.out)


def transform(block, table):
    """Forward DCT of 64 level-shifted samples, quantised and in zigzag order."""
    rows = [[sum(block[8*y+x]*DCT[u][x] for x in range(8)) for u in range(8)] for y in range(8)]
    out = []
    for v in range(8):
        for u in range(8):
            value = sum(rows[y][u]*DCT[v][y] for y in range(8))
            unit = table[8*v+u] << 26
            magnitude = (abs(value)+(unit >> 1))//unit
            out.append(-magnitude if value < 0 else magnitude)
    return [out[i] for i in ZIGZAG]


def write_block(bits, values, last, dc, ac):
    diff = values[0]-last
    size = abs(diff).bit_length()
    bits.put(*dc[size])
    if size:
        bits.put(diff if diff > 0 else diff+(1 << size)-1, size)
    run = 0
    for value in values[1:]:
        if value == 0:
            run += 1
            continue
        while run > 15:
            bits.put(*ac[0xf0])
            run -= 16
        size = abs(value).bit_length()
        bits.put(*ac[(run << 4) | size])
        bits.put(value if value > 0 else value+(1 << size)-1, size)
        run = 0
    if run:
        bits.put(*ac[0])
    return values[0]


def segment(marker, data):
    return bytes((255, marker))+struct_pack('>H', len(data)+2)+data


def jpeg(pixels, width, height):
    """Baseline JFIF with 4:2:0 chroma, in the segment order of the native previews."""
    need(len(pixels) == width*height and 0 < width < 65536 and 0 < height < 65536, 'picture size')
    across, down = (width+15)//16, (height+15)//16
    planes = [[0]*(256*across*down) for _ in range(3)]
    span = 16*across
    for y in range(16*down):
        for x in range(span):
            r, g, b = pixels[min(y, height-1)*width+min(x, width-1)]
            planes[0][y*span+x] = (19595*r+38470*g+7471*b+32768) >> 16
            planes[1][y*span+x] = (-11059*r-21709*g+32768*b+8421375) >> 16
            planes[2][y*span+x] = (32768*r-27439*g-5329*b+8421375) >> 16
    tables = scaled(LUMA), scaled(CHROMA)
    huffman = [(codes(DC_LUMA), codes(AC_LUMA)), (codes(DC_CHROMA), codes(AC_CHROMA))]
    bits, last = Bits(), [0, 0, 0]
    for my in range(down):
        for mx in range(across):
            for by, bx in ((0, 0), (0, 8), (8, 0), (8, 8)):
                block = [planes[0][(16*my+by+j)*span+16*mx+bx+i]-128 for j in range(8) for i in range(8)]
                last[0] = write_block(bits, transform(block, tables[0]), last[0], *huffman[0])
            for c in (1, 2):
                block = []
                for j in range(8):
                    for i in range(8):
                        at = (16*my+2*j)*span+16*mx+2*i
                        four = planes[c][at]+planes[c][at+1]+planes[c][at+span]+planes[c][at+span+1]
                        block.append(((four+2) >> 2)-128)
                last[c] = write_block(bits, transform(block, tables[1]), last[c], *huffman[1])
    out = b'\xff\xd8'+segment(0xe0, b'JFIF\0\x01\x00\x01'+struct_pack('>HH', 91, 91)+b'\0\0')
    out += segment(0xdb, b''.join(bytes((i,))+bytes(t[k] for k in ZIGZAG) for i, t in enumerate(tables)))
    out += segment(0xc0, struct_pack('>BHHB', 8, height, width, 3)+bytes((1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1)))
    for key, (counts, symbols) in ((0x00, DC_LUMA), (0x10, AC_LUMA), (0x01, DC_CHROMA), (0x11, AC_CHROMA)):
        out += segment(0xc4, bytes((key,))+bytes(counts)+symbols)
    out += segment(0xda, bytes((3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0)))
    return out+bits.finish()+b'\xff\xd9'


def inside(quad, x, y):
    sign = 0
    for i in range(4):
        (ax, ay), (bx, by) = quad[i], quad[(i+1) % 4]
        cross = (bx-ax)*(y-ay)-(by-ay)*(x-ax)
        if cross:
            if sign and (cross > 0) != (sign > 0):
                return False
            sign = cross
    return True


def near_edge(quad, x, y, reach):
    for i in range(4):
        (ax, ay), (bx, by) = quad[i], quad[(i+1) % 4]
        dx, dy = bx-ax, by-ay
        t = ((x-ax)*dx+(y-ay)*dy)/(dx*dx+dy*dy)
        t = 0 if t < 0 else 1 if t > 1 else t
        ex, ey = ax+t*dx-x, ay+t*dy-y
        if ex*ex+ey*ey < reach*reach:
            return True
    return False


def render(width, depth, height):
    """The block seen from the positive octant. A pocket on the underside is hidden from here."""
    need(min(width, depth, height) > 0, 'block size')
    x, y, z = width/2, depth/2, height

    def flat(px, py, pz):
        return py-px, (px+py-2*pz)/sqrt(3)
    faces = [(TOP, [(-x, -y, z), (x, -y, z), (x, y, z), (-x, y, z)]),
             (RIGHT, [(x, -y, 0), (x, y, 0), (x, y, z), (x, -y, z)]),
             (LEFT, [(-x, y, 0), (x, y, 0), (x, y, z), (-x, y, z)])]
    flat_faces = [(colour, [flat(*p) for p in corners]) for colour, corners in faces]
    us = [p[0] for _, quad in flat_faces for p in quad]
    vs = [p[1] for _, quad in flat_faces for p in quad]
    scale = min(.86*WIDTH/(max(us)-min(us)), .80*HEIGHT/(max(vs)-min(vs)))
    cu, cv = (max(us)+min(us))/2, (max(vs)+min(vs))/2
    quads = [(colour, [((WIDTH-1)/2+scale*(u-cu), (HEIGHT-1)/2+scale*(v-cv)) for u, v in quad])
             for colour, quad in flat_faces]
    pixels = []
    for row in range(HEIGHT):
        for column in range(WIDTH):
            total = [0, 0, 0]
            for j in range(4):
                for i in range(4):
                    sx, sy = column+(2*i-3)/8, row+(2*j-3)/8
                    colour = BACKGROUND
                    for shade, quad in quads:
                        if inside(quad, sx, sy):
                            colour = shade
                            break
                    if any(near_edge(quad, sx, sy, .6) for _, quad in quads):
                        colour = OUTLINE
                    for k in range(3):
                        total[k] += colour[k]
            pixels.append(tuple((v+8) >> 4 for v in total))
    return pixels


def stream(width, depth, height):
    """The payload of CATPreview: four zero bytes and the picture."""
    return bytes(4)+jpeg(render(width, depth, height), WIDTH, HEIGHT)


def attach(raw, payload):
    """Add CATPreview as the last child of CATIA1, where 168 of 197 public R21 parts keep it."""
    need(payload[:4] == bytes(4) and payload[4:6] == b'\xff\xd8' and payload[-2:] == b'\xff\xd9', 'preview payload')
    regions = read_regions(raw)
    need(regions[3].name == 'CATIA1' and all(r.name != 'CATPreview' for r in regions.values()), 'catalog')
    low, high = unpack('>II', regions[2].times[:8])
    ticks = low+(high << 32)
    entries = [Entry(v.name, v.parent, v.payload if v.kind == 2 else None, v.marker) for v in regions.values()]
    need(pack(entries, regions[2].name, ticks) == raw, 'unknown packing')
    need(entries[-1].name == 'CATStorageProperty' and entries[-1].parent == 2, 'last entry')
    entries[-1:-1] = [Entry('CATPreview', 3, payload, 5)]
    out = pack(entries, regions[2].name, ticks)
    after = read_regions(out)
    count = len(regions)+1
    need(len(after) == len(regions)+1 and after[count].name == 'CATPreview' and after[count].payload == payload,
         'preview')
    need(all(after[i].payload == regions[i].payload for i in regions if regions[i].kind == 2 and i < count)
         and after[count+1].payload == regions[count].payload, 'changed stream')
    return out
