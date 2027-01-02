"""Exercise the offline CLI on a public, independently rebuilt pair in a fresh directory.

Run with an authorized checkout, matching OCCT runtime, and one public split case.
The two drivers are obtained from captured records, never from the case name.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from independent_relations import read

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('checkout', type=Path)
parser.add_argument('source', type=Path)
parser.add_argument('output', type=Path)
parser.add_argument('--pocket-origin', nargs=2)
args = parser.parse_args()
args.output.mkdir()
cli = Path(__file__).resolve().parents[1] / 'scripts' / 'experimental-catpart.py'
command = [sys.executable, '-B', str(cli), '--catre', str(args.checkout), '--link-parameters', '--reference-skeleton']
if args.pocket_origin:
    command += ['--pocket-origin', *args.pocket_origin]


def publication(name):
    step = args.source / (name+'.step')
    design = json.loads((args.source / (name+'.v2.json')).read_bytes())
    manifest = args.output / (name+'.json')
    digest = hashlib.sha256(step.read_bytes()).hexdigest()
    manifest.write_text(json.dumps(dict(source_sha256=digest, design_record=design)), encoding='utf-8')
    return step, manifest, {p['name']: p['value'] for p in design['parameters']}, digest


original, manifest, params, digest = publication('input')
for state in ['edit_a','edit_b']:
    step, target, updated, new_digest = publication(state)
    changes = {k:v for k,v in updated.items() if v != params[k]}
    assert len(changes) == 1
    edits = args.output / (state+'.changes.json')
    edits.write_text(json.dumps(changes), encoding='utf-8')
    cmd = [*command, '--changes', str(edits), '--target-step', str(step), '--target-manifest', str(target),
           str(original), str(manifest)]
    out = args.output / (state+'.CATPart')
    raw = subprocess.check_output([*cmd, str(out)])
    info = json.loads(raw)
    (args.output / (state+'.report.json')).write_bytes(raw)
    links = info['parameter_links']
    assert info['revision']['previous_sha256'] == digest and info['source_sha256'] == new_digest
    assert info['input_verification']['method'] == info['revision']['previous_verification']['method'] == 'occt'
    assert info['parameter_linkage'] == links['linkage'] == 'complete'
    graph = read(out.read_bytes())
    assert len(graph['formulas']) == links['formula_count'] > 0
    assert set(graph['parameters']) == set(updated)
    for key, value in links['parameters_mm'].items():
        assert graph['lengths'][graph['parameters'][key]]['value_mm'] == value
    print(state, changes, links['formula_count'], links['skeleton_linkage'])

bad = args.output / 'rejected.CATPart'
edits.write_text('{"x":1,"x":2}', encoding='utf-8')
failed = subprocess.run([*cmd, str(bad)], capture_output=True)
assert failed.returncode and b'Duplicate parameter' in failed.stderr and not bad.exists()

