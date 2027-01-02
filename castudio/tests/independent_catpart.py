"""Offline round trips from independent_sources.py outputs, plus rejection controls.

Run with --catre CHECKOUT --sources DIRECTORY --output NEW_DIRECTORY.
Use --design-only for portable v2 checks. Add --catre CHECKOUT --output NEW_DIRECTORY
to write and inspect a CATPart without the STEP fixtures.
Only locally generated files are read back. No CATIA session is used.
"""
import argparse
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
import json
import math
from pathlib import Path
import runpy
import subprocess
import sys

scripts = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(scripts))
cli = scripts / 'experimental-catpart.py'
writer = runpy.run_path(str(cli))
export = writer['export']
from independent_model import Feature, read_build, resolve


@contextmanager
def rejected(reason, output):
    try:
        yield
    except ValueError as exc:
        assert reason in str(exc), exc
    else:
        raise AssertionError(f'Expected rejection: {reason}')
    assert not output.exists()


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--design-only', action='store_true')
parser.add_argument('--catre', type=Path)
parser.add_argument('--sources', type=Path)
parser.add_argument('--output', type=Path)
args = parser.parse_args()
if args.design_only:
    from test_independent_design import shared
    design = shared(19, 7)
    compile_solid = writer['_design_features']
    base, _, revision = compile_solid(design, None)
    assert revision is None and [f.x for f in base[1:]] == [-19, 19]
    edits = ['Pitch=23', 'Diameter=10']
    features, provenance, revision = compile_solid(design, writer['_settings'](edits))
    assert features == [base[0], Feature('Pocket', 'cylinder', (5,), 9, -23, 5),
                        Feature('Pocket', 'cylinder', (5,), 9, 23, 5)]
    assert revision['affected_features'] == [1, 2] and features == resolve(provenance['native_tree'])
    assert design == shared(19, 7)
    for invalid, reason in [({'design_record': design}, 'design_record v2'), (design, 'unresolved expression')]:
        try:
            compile_solid(invalid, {'T': 8})
        except ValueError as exc:
            assert reason in str(exc), exc
        else:
            raise AssertionError(f'Expected rejection: {reason}')
    print('Passed standalone v2 compilation, shared placements, dimensions and rejection controls')
    if args.catre is None and args.output is None:
        sys.exit(0)
    if not args.catre or not args.output:
        parser.error('Supply both --catre and --output to exercise the isolated writer')
    args.output.mkdir()
    source = args.output / 'input.v2.json'
    source.write_text(json.dumps(design), encoding='utf-8')
    dest = args.output / 'result.CATPart'
    command = [sys.executable, '-B', str(cli), '--catre', str(args.catre), '--solid-design', '--link-parameters',
               '--set', edits[0], '--set', edits[1], str(source), str(dest)]
    report = json.loads(subprocess.check_output(command))
    assert report['input_verification']['method'] == 'design-record-only' and 'source_sha256' not in report
    assert not report['step_geometry_verified'] and not report['catia_verified']
    assert report['operations'] == ['Pad', 'Pocket', 'Pocket'] and report['revision'] == revision
    sys.path.insert(0, str(args.catre))
    from tools import bore56
    from independent_relations import read
    data = dest.read_bytes()
    assert sorted((w['xy'], w['radius'], w['trim_z']) for w in bore56.trims(data)) == [
        ([-23, 5], 5, [0, 9]), ([23, 5], 5, [0, 9])]
    graph = read(data)
    for name, value in [('Pitch', 23), ('Diameter', 10)]:
        assert graph['lengths'][graph['parameters'][name]]['value_mm'] == value
    print('Passed standalone CATPart trim and parameter readback', dest)
    sys.exit(0)

if not args.catre or not args.sources or not args.output:
    parser.error('STEP tests require --catre, --sources and --output')
args.output.mkdir()
legacy_output = args.output / 'legacy'
legacy_output.mkdir()
cases = dict(block='Q2', cylinder='Z1', center='K5.13', window='K5', recess='K5', mixed='K6A', reverse='K6B',
             boss='K7', mounting='K12', blind='K13', through='K14', counterbore='K15', paired='K18',
             on_axis='K19', positioned='K20', pattern2='CircularPockets', pattern4='CircularPockets',
             pattern6='CircularPockets', grouped='K15', shifted='K20')
reports = {}
for name, previous in cases.items():
    step, record = (args.sources / (name + suffix) for suffix in ('.step', '.build.json'))
    dest = args.output / (name + '.CATPart')
    report = json.loads(export(args.catre, step, record, dest))
    from tools import bore56, key80, solver77
    from tools.mixed55 import Experiment
    from independent_writer import generate

    backend = previous
    if previous in ('K5.13', 'K13', 'K14', 'K18', 'K19', 'K20'):
        # Retain the original layouts as explicit compatibility cases. Under
        # the default policy dimensions and placement must not select a Hole.
        features = read_build(json.loads(record.read_bytes()), step)
        content, legacy = generate(features, legacy_layout=True)
        assert legacy['backend'] == previous and key80.inspect(content)
        (legacy_output / dest.name).write_bytes(content)
        if previous == 'K20':
            solver77.trace(content)
            ordinals = [v for _, v, *_ in solver77.ordinals(Experiment(content))]
            assert ordinals == list(range(1, len(ordinals)+1))
        if previous != 'K5.13':
            kinds = ['Pocket', 'Hole'] if previous in ('K19', 'K20') else ['Hole'] * (len(features)-1)
            typed = [features[0], *[replace(f, kind=k) for f, k in zip(features[1:], kinds, strict=True)]]
            explicit = generate(typed)[1]
            assert explicit['backend'] == previous and explicit['operations'] == ['Pad', *kinds]
        backend = 'CircularPockets'
        assert report['operations'] == ['Pad'] + ['Pocket'] * (len(features)-1)
    data = dest.read_bytes()
    e = Experiment(data)
    assert report['backend'] == backend and not report['catia_verified'] and not report['reference_skeleton']
    assert math.isclose(report['volume_mm3'], json.loads(record.read_text())['volume_mm3'], rel_tol=1e-7)
    assert report['operations'] == [s.kind for s in e.chain] and all(report['expected_history'])
    assert key80.inspect(data)
    if backend in ('K6A', 'K6B', 'K7'):
        from catre.cgm_check import objects
        from catre.check_document import read_regions
        from catre.scope import read_graph
        from catre.sketch_plane import plane_links
        regions = read_regions(data)
        scopes = {s.feature: s for s in read_graph(regions[23].payload)[0].values()}
        rect = 76 if backend == 'K6B' else 53
        links = plane_links(objects(regions[20].payload), scopes[rect+2].body, scopes[rect].body)
        assert links['matched'] and len(links['links']) == 4
    if backend in ('CircularPockets', 'K12'):
        trace = solver77.trace(data)
        ordinals = [v for _, v, *_ in solver77.ordinals(e)]
        assert ordinals == list(range(1, len(ordinals)+1))
        circles = trace[2 if backend == 'K12' else 1:]
        assert len(circles) == len(bore56.trims(data))
        assert all(sk['types'][0] == 44 and len(sk['constraints']) == 3 for sk in circles)
    if backend == 'K15':
        assert report['operations'] == ['Pad', 'Hole']
        expected = [[0, 4.5], [4.5, 14]] if name == 'counterbore' else [[0, 6], [6, 16]]
        assert sorted(w['trim_z'] for w in bore56.trims(data)) == expected
    if name == 'positioned':
        from tools import k20
        # The pinned canonical editor accepts the pre-CATPreview container only.
        pos = k20.check(content)['position']
        moved = k20.drive(content, pos['constraints'][0], 51.25)
        assert k20.check(moved)['point']['xy'] == [-51.25, 26]
        assert bore56.trims(moved)[0]['xy'] == [0, 0]
    reports[name] = report
    print(name, backend, len(data))

source = args.sources / 'blind.step'
manifest = args.sources / 'blind.build.json'
original = json.loads(manifest.read_bytes())
output = args.output / 'driven.CATPart'
driven = json.loads(export(args.catre, source, manifest, output, positioned_pockets=True))
assert driven['operations'] == ['Pad', 'Pocket']
assert solver77.trace(output.read_bytes())[-1]['types'] == [44, 33, 33]
try:
    export(args.catre, source, manifest, output)
except FileExistsError:
    assert solver77.trace(output.read_bytes())[-1]['types'] == [44, 33, 33]
else:
    raise AssertionError('Replaced an existing CATPart')

# Reversing a cutter with the same occupied interval must keep both trims.
reverse = deepcopy(original)
node = reverse['native_tree']['nodes'][1]
node['base'][2] += node['dims'][1]
node['axis'][2] = -1
assert read_build(reverse, source) == read_build(original, source)
bad = args.output / 'rejected.CATPart'
with rejected('STEP does not match', bad):
    export(args.catre, args.sources / 'through.step', manifest, bad)
for index, field, value, reason in [
    (0, 'base', [1, 0, 0], 'planes'), (1, 'base', [17.5, 12.25, -1], 'cylindrical trims'),
    (1, 'base', [0, 0, 4], 'exterior face'), (1, 'axis', [1, 0, 0], 'vertical'), (1, 'dims', [True, 8], 'finite'),
    (2, 'inputs', [0, 2], 'references'), (2, 'op', 'intersect', 'Unreferenced'),
]:
    wrong = deepcopy(original)
    wrong['native_tree']['nodes'][index][field] = value
    path = args.output / 'changed.build.json'
    path.write_text(json.dumps(wrong))
    with rejected(reason, bad):
        export(args.catre, source, path, bad)
with rejected('volume', bad):
    read_build(dict(original, volume_mm3=1), source)
with rejected('solid native_tree', bad):
    read_build(dict(original, native_tree=dict(version=1, surface=dict(op='loft'))), source)
with rejected('intersecting', bad):
    tree = json.loads((args.sources / 'pattern2.build.json').read_bytes())['native_tree']
    tree['nodes'][3]['base'] = [-47, 27, -1]
    generate(resolve(tree))

stock = Feature('Pad', 'box', (193, 101), 21)
cuts = [Feature('Pocket', 'cylinder', (1.75,), 21 if i == 2 else 7+i, (i-3)*20, 2*i) for i in range(8)]
seven = generate([stock, *cuts[:7]])[1]
assert seven['operations'] == ['Pad'] + ['Pocket']*7 and seven['topology'][-1]['faces'] == 26
assert generate([stock, cuts[0]], native_holes=True)[1]['operations'] == ['Pad', 'Hole']
with rejected('native Hole sequence', bad):
    generate([stock, cuts[2], cuts[0]], native_holes=True)
with rejected('native Hole sequence', bad):
    generate([stock, replace(cuts[0], kind='Hole'), cuts[2]])
with rejected('conflicts', bad):
    generate([stock, replace(cuts[0], kind='Hole')], positioned_pockets=True)
blind_seven = [replace(c, height=6) for c in cuts[:7]]
assert generate([stock, *blind_seven])[1]['topology'][-1]['faces'] == 27
assert generate([stock, *[replace(c, height=stock.height) for c in cuts]])[1]['topology'][-1]['faces'] == 22
wide_eight = [replace(c, height=stock.height, size=(3,)) for c in cuts]
wide_eleven = [Feature('Pocket', 'cylinder', (1.75,), stock.height, (i-5)*16, 5) for i in range(11)]
for holes in (wide_eight, wide_eleven):
    raw, report = generate([stock, *holes])
    assert report['operations'] == ['Pad'] + ['Pocket']*len(holes)
    assert [s['faces'] for s in report['topology']] == [6+2*i for i in range(1, len(holes)+1)]
    assert report['topology'][-1]['euler'] == 2-2*len(holes)
    assert len(bore56.trims(raw)) == len(holes)
with rejected('Pocket feature dictionary exceeds short references', bad):
    generate([stock, *[Feature('Pocket', 'cylinder', (1.75,), stock.height, (i-9)*10, 5) for i in range(19)]])

# Include a non-binary floor so that the reconstructed half-depth does not
# round-trip exactly. The two limits and the top and bottom caps must agree.
raised = Feature('Pad', 'box', (151, 88), 18.6, -92.5, 26.25, 4)
top = raised.start + raised.height
upper = Feature('Pocket', 'cylinder', (3.5,), top-8.35, -94.5, 38.25, 8.35)
lower = Feature('Pocket', 'cylinder', (4,), 7, -110, 33, raised.start)
through = Feature('Pocket', 'cylinder', (2.25,), raised.height, -53, 0, raised.start)
assert generate([raised])[1]['operations'] == ['Pad']
for ordered in ((through, upper, lower), (upper, lower, through), (lower, through, upper)):
    raw, report = generate([raised, *ordered])
    assert report['operations'] == ['Pad', 'Pocket', 'Pocket', 'Pocket']
    for wall, feature in zip(bore56.trims(raw), ordered, strict=True):
        assert wall['xy'] == [feature.x, feature.y]
        assert math.isclose(wall['trim_z'][0], feature.start)
        assert math.isclose(wall['trim_z'][1], feature.start+feature.height)
with rejected('independent circular', bad):
    generate([raised, replace(upper, height=2)])
with rejected('independent circular', bad):
    generate([raised, upper], native_holes=True)

# Keep a non-binary floor on both sides of the shell orientation field boundary.
blind = [Feature('Pocket', 'cylinder', (1.75,), top-z if i%2 else z-raised.start,
                 raised.x+(i%5-2)*24, raised.y+(i//5*2-1)*17, z if i%2 else raised.start)
         for i, z in enumerate((9, 8.35, 10.5, 13, 11, 15.25, 12, 16, 14, 17.5))]
for count, through_count in ((28, 2), (29, 1), (36, 0)):
    ordered = blind[:10 if count == 36 else 8]
    for i in range(0, 2*through_count, 2):
        ordered[i] = replace(ordered[i], start=raised.start, height=raised.height)
    raw, report = generate([raised, *ordered])
    assert report['operations'] == ['Pad'] + ['Pocket']*len(ordered)
    assert report['topology'][-1]['faces'] == count
    through_so_far = 0
    removed = 0
    for i, (cut, stage, wall) in enumerate(zip(ordered, report['topology'], bore56.trims(raw), strict=True), 1):
        through_so_far += cut.height == raised.height
        assert stage == dict(vertices=8+4*i, edges=12+6*i, loops=6+4*i, faces=6+3*i-through_so_far,
                             euler=2-2*through_so_far)
        assert wall['xy'] == [cut.x, cut.y] and wall['radius'] == cut.size[0]
        lo, hi = wall['trim_z']
        assert math.isclose(lo, cut.start, rel_tol=0, abs_tol=1e-12)
        assert math.isclose(hi, cut.start+cut.height, rel_tol=0, abs_tol=1e-12)
        removed += math.pi*wall['radius']**2*(hi-lo)
    assert math.isclose(report['volume_mm3'], raised.area*raised.height-removed, rel_tol=1e-12)
(args.output / 'reports.json').write_text(json.dumps(reports, indent=2, allow_nan=False))
print('Passed STEP-bound round trips, positioned edits and rejection controls')
