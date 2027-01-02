"""Compare V5 exports to the source STEP and a separately replayed, edited CadFlow solid."""
import argparse
import hashlib
import json
from pathlib import Path
import runpy

import cadflow as cad

geometry = runpy.run_path(str(Path(__file__).with_name('catia-k513-geometry.py')))
cut, read_solid, volume = (geometry[name] for name in ('cut', 'read_solid', 'volume'))


def edited_reference(name, nodes, destination):
    if name.startswith('series_'):
        plan = (destination.parent.parent / (name + '.edit')).read_text().split()
        circles = [n for n in nodes if n['op'] == 'cylinder']
        assert len(circles) == int(plan[0])
        if not circles:
            assert nodes[0]['base'][2]+nodes[0]['dims'][2] == float(plan[2])
            nodes[0]['dims'][2] = float(plan[3])-nodes[0]['base'][2]
        else:
            target = circles[int(plan[1])-1]
            assert target['dims'][0] == float(plan[2])
            target['dims'][0] = float(plan[3])
        if circles and float(plan[4]):
            x = target['base'][0]
            assert abs(x) == float(plan[4])
            target['base'][0] = float(plan[5]) if x > 0 else -float(plan[5])
        if len(plan) == 8:
            assert target['base'][2] == float(plan[6])
            target['base'][2] = float(plan[7])
            target['dims'][1] -= float(plan[7]) - float(plan[6])
    elif name == 'pattern4':
        nodes[1]['dims'][0] = 6.25
        nodes[1]['base'][0] = -44
    elif name == 'mounting':
        nodes[5]['dims'][0] = 6
    elif name == 'boss':
        nodes[1]['dims'][2] = 21
    elif name == 'counterbore':
        nodes[3]['dims'][1] = 6
    elif name in ('blind', 'through', 'paired'):
        nodes[1]['dims'][0] = {'blind': 8, 'through': 6, 'paired': 6.5}[name]
    elif name == 'positioned':
        nodes[3]['dims'][0] = 7.5
    elif name == 'recess':
        nodes[1]['dims'][2] = 9
    elif name in ('mixed', 'reverse'):
        nodes[1 if name == 'mixed' else 3]['dims'][2] = 11
    else:
        raise ValueError(f'No edited reference for {name}')
    with cad.Model() as model:
        bodies = []
        for node in nodes:
            op = node['op']
            if op in ('box', 'cylinder'):
                assert node['axis'] == [0, 0, 1]
                x, y, z = node['base']
                if op == 'box':
                    w, d, h = node['dims']
                    body = model.translate(model.box(w, d, h), x-w/2, y-d/2, z)
                else:
                    body = model.translate(model.cylinder(*node['dims']), x, y, z)
            else:
                a, b = node['inputs']
                body = {'cut': model.cut, 'union': model.union}[op](bodies[a], bodies[b])
            assert body.validate().ok
            bodies.append(body)
        assert body.topology['solids'] == 1 and body.volume > 0
        body.export_step(str(destination))


def compare(actual_path, target_path):
    actual = read_solid(str(actual_path))
    expected = read_solid(str(target_path))
    measured, target = volume(actual), volume(expected)
    extra, missing = abs(volume(cut(actual, expected))), abs(volume(cut(expected, actual)))
    limit = target * 1e-7
    return dict(file=actual_path.name, measured=measured, target=target, extra=extra, missing=missing,
                limit=limit, ok=target > 0 and max(abs(measured-target), extra, missing) <= limit)


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('folder', type=Path)
parser.add_argument('names', nargs='+')
args = parser.parse_args()
folder = args.folder.resolve(strict=True)
for name in args.names:
    source = folder.parent / (name + '.step')
    record = json.loads(source.with_suffix('.build.json').read_bytes())
    assert hashlib.sha256(source.read_bytes()).hexdigest() == record['source_sha256']
    before = compare(folder / (name + '_before.stp'), source)
    reference = folder / (name + '_expected.step')
    edited_reference(name, record['native_tree']['nodes'], reference)
    after = compare(folder / (name + '_after.stp'), reference)
    report = dict(before=before, after=after)
    print(json.dumps(report), flush=True)
    (folder / (name + '_geometry.json')).write_text(json.dumps(report, indent=2))
    if not before['ok'] or not after['ok']:
        raise ValueError(f'V5 geometry mismatch for {name}')
