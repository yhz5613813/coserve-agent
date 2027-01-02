"""Run under resources/parametric/feature_preview.py in an empty test directory.

Generate STEP files with CadFlow, and keep the recorder's actual native_tree
and STEP digest for each one. No catre checkout or CATIA is used here.
"""
import hashlib
import json
from pathlib import Path

import cadflow as cad
from independent_model import read_build


def plate(width, length, height):
    return model.translate(model.box(width, length, height), -width/2, -length/2, 0)


def drill(part, x, y, radius, start, stop):
    tool = model.translate(model.cylinder(radius, stop-start), x, y, start)
    cut = model.cut(part, tool)
    assert cut.validate().ok and cut.volume < part.volume
    return cut


def publish(name, part):
    assert part.validate().ok and part.topology['solids'] == 1 and part.volume > 0 and part.area > 0
    assert all(upper > lower for lower, upper in zip(part.bbox[:3], part.bbox[3:]))
    step = Path.cwd() / (name + '.step')
    part.export_step(str(step))
    key = hashlib.sha256(step.read_bytes()).hexdigest()
    record = json.loads((Path('.cadflow-preview') / (key + '.json')).read_text(encoding='utf8'))
    record['volume_mm3'] = part.volume
    step.with_suffix('.build.json').write_text(json.dumps(record), encoding='utf8')
    read_build(record, step)
    print(name, part.volume, len(record['native_tree']['nodes']))


with cad.Model() as model:
    stock = plate(131.5, 76, 19)
    publish('block', stock)
    publish('cylinder', model.cylinder(17.75, 31))
    publish('blind', drill(stock, -17.5, 12.25, 7, -1, 8.75))
    publish('through', drill(stock, 42, 0, 4.5, -2, 22))
    publish('center', drill(stock, 0, 0, 9, 0, 12))
    publish('window', model.cut(stock, plate(44, 29, 24)))
    publish('recess', model.cut(stock, plate(41, 17, 5)))
    boss = model.translate(plate(37, 22, 14), 0, 0, 19)
    publish('boss', model.union(stock, boss))
    publish('mixed', drill(model.cut(stock, plate(45, 20, 19)), -50, 21, 4, 0, 19))
    publish('reverse', model.cut(drill(stock, 52, -14, 5, -2, 21), plate(38, 23, 19)))
    pilot = drill(stock, 22, -16, 4, 0, 14)
    publish('counterbore', drill(pilot, 22, -16, 8.25, 0, 4.5))
    base = plate(174, 123, 24.5)
    pilot = model.translate(model.cylinder(5.5, 18), -26.5, 24, -2)
    shoulder = model.translate(model.cylinder(9, 8), -26.5, 24, -2)
    tool = model.union(shoulder, pilot)
    assert tool.validate().ok
    publish('grouped', model.cut(base, tool))
    blind = drill(base, -38, 16, 5, 0, 9)
    publish('paired', drill(blind, 48, -26, 6.5, 0, 24.5))
    centered = drill(base, 0, 0, 12, 0, 12)
    publish('on_axis', drill(centered, 0, -35, 5, 0, 25))
    publish('positioned', drill(centered, -56.5, 26, 6, -1, 27))
    alternate = drill(plate(126, 108, 16), 0, 0, 7.5, -2, 5)
    publish('shifted', drill(alternate, 31, -31, 4, -3, 19))
    body = model.cut(base, plate(47, 35, 8))
    for x, y, r, depth in [(-46, 22, 4, 8), (46, 0, 5, 27), (0, -41, 4, 11)]:
        body = drill(body, x, y, r, -2, depth)
    publish('mounting', body)
    body = plate(166, 104, 13)
    for i, (x, y, r, depth) in enumerate([(-48, 27, 5, 13), (53, -24, 7, 13), (31, 29, 4, 7),
                                         (-37, -22, 4, 9), (2, 0, 3, 13), (1, -34, 2, 8)], 1):
        body = drill(body, x, y, r, -1, depth)
        if i in (2, 4, 6):
            publish(f'pattern{i}', body)
