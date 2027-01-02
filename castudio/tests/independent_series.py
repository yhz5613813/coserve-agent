"""Run under feature_preview.py to record a reproducible holdout series for CATIA V5.

B enters from below, U enters from above, and T crosses both faces.
Pass a seed and optionally "upper" or "world" for top entry or translated stock.
Change the seed to vary dimensions, centers and overruns without changing order.
Keep the .edit files alongside the STEP sources. Stage exported parts in a
child folder and run independent_v5.ps1 there for edit and reopen separately.
"""
import hashlib
import json
from pathlib import Path
import random
import sys

import cadflow as cad


rng = random.Random(int(sys.argv[1]))
orders = ('B', 'T', 'TB', 'BT', 'BBB', 'TBBT', 'BTBTB', 'BBBTBBB')
placed = sys.argv[2:] == ['world']
if placed:
    orders = ('', 'B', 'TB', 'UBT')
elif sys.argv[2:] == ['upper']:
    orders = ('U', 'UB', 'TU', 'UBTU')
for order in orders:
    name = ('series_world_' if placed else 'series_') + (order.lower() or 'pad')
    w, d, h = rng.randrange(125, 201), rng.randrange(90, 145), rng.randrange(15, 37)
    centers = [(x, y) for x in (-1, 0, 1) for y in (-1, 0, 1) if x or y]
    rng.shuffle(centers)
    centers.insert(len(order)//2, (0, 0))
    edit = len(order)
    ox = oy = oz = 0
    if placed:
        ox, oy = rng.randrange(100, 800)/4, -rng.randrange(60, 500)/4
        if len(order) % 2:
            ox, oy = -ox, -oy
        oz = (0, 12.25, -5.75, -42.5)[len(order)]
    with cad.Model() as model:
        body = model.translate(model.box(w, d, h), ox-w/2, oy-d/2, oz)
        for i, mode in enumerate(order, 1):
            a, b = centers[i-1]
            x = a * (w//3 + rng.randrange(-3, 4))
            y = b * (d//3 + rng.randrange(-3, 4))
            if order == 'T':
                x = -w/4
            radius = rng.randrange(5, 10 if len(order) >= 5 else 25)/4
            start = -rng.randrange(4)
            end = h + rng.randrange(4) if mode == 'T' else rng.randrange(8, 4*h-4)/4
            if mode == 'U':
                start, end = h-end, h-start
            tool = model.translate(model.cylinder(radius, end-start), ox+x, oy+y, oz+start)
            body = model.cut(body, tool)
            assert body.validate().ok and body.topology['solids'] == 1
        step = Path.cwd() / (name + '.step')
        body.export_step(str(step))
        digest = hashlib.sha256(step.read_bytes()).hexdigest()
        record = json.loads(Path('.cadflow-preview', digest + '.json').read_bytes())
        record['volume_mm3'] = body.volume
        step.with_suffix('.build.json').write_text(json.dumps(record), encoding='utf8')
        # Edit the last sketch, including a signed-axis placement when available.
        offset = abs(x) if not placed and x and abs(x) != abs(y) else 0
        plan = [len(order), edit, radius, radius + .5, offset, offset + 1.25] if order else [0, 0, h+oz, h+oz+3]
        if order.endswith('U'):
            plan.extend([start, start + .5])
        step.with_suffix('.edit').write_text(' '.join(map(str, plan)), encoding='ascii')
        print(name, w, d, h, body.volume, plan)
