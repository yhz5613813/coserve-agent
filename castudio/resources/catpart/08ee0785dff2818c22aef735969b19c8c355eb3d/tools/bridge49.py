"""Cross-reader R21 observations. No CATIA or automatic network access."""
import argparse
from hashlib import sha256
import json
from math import pi
from pathlib import Path
from struct import error, pack

from catre.check_document import read_regions
from catre.incidence import join
from catre.k59_edit import edit_radius
from catre.k59_measure import measure, radius_slots
from catre.scope import need
from tools.roster48 import DEV

ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT/'examples/native'


def paths(raw):
    r = read_regions(raw)
    spec = r[16]
    return dict(sha256=sha256(raw).hexdigest(), bytes=len(raw),
                spec_file_span=[spec.offset,spec.offset+len(spec.payload)],
                paths=join(spec.payload,r[23].payload))


def radial(raw):
    spec = read_regions(raw)[16]
    m = measure(raw)
    need(m['consistent_radii'] and m['consistent_depths'],'stale generated target')
    r = m['radius_mm']['length']
    cut = pi*r*r*m['depth_mm']['limit']
    volume = 179200-cut
    expected = dict(bbox_mm=[[-70,-40,0],[70,40,16]],volume_mm3=round(volume,6),
                    centroid_mm=[0,0,round((179200*8-cut*5)/volume,8)])
    slots = {}
    for key,tag in radius_slots(spec.payload).items():
        start = spec.offset+tag+1
        need(raw[start-1:start+8]==b'\xe6'+pack('<d',r),'unexpected radial encoding')
        slots[key] = [start,start+8]
    return dict(**paths(raw),radius_file_spans=slots,observed=m,analytic_prediction=expected)


def controls():
    a = (NATIVE/'K5_9.CATPart').read_bytes()
    b = edit_radius(a,18)
    original,target = radial(a),radial(b)
    need(original['paths']==target['paths'] and len(a)==len(b),'incidence drift')
    # Deliberately stale scalar-only state. It never leaves memory.
    stale = bytearray(a)
    start,end = original['radius_file_spans']['length']
    stale[start:end] = b[start:end]
    mixed = measure(bytes(stale))
    need(not mixed['consistent_radii'] and mixed['radius_mm']['length']==18
         and mixed['radius_mm']['cgm']==15,'undetected stale radius')
    return dict(schema='catre-reader-controls-v1',catia_observations=[],
                spans='zero-based half-open. record and link relative to spec. Other spans file-relative.',
                K57=paths((NATIVE/'K5_7.CATPart').read_bytes()), K59=original,
                generated_R18mm=target, changed_bytes=sum(x!=y for x,y in zip(a,b,strict=True)),
                in_memory_length_only=mixed)


def survey(directory):
    report = []
    for digest,release,_ in DEV:
        raw = (directory/digest).read_bytes()
        need(sha256(raw).hexdigest()==digest,'unexpected dev input')
        try:
            row = paths(raw)
        except (ValueError,KeyError,IndexError,error) as exc:
            row = dict(sha256=digest,abstained=str(exc))
        report.append(dict(release=release,**row))
    return report


if __name__=='__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--dev',type=Path,help='only the five SHA-named H-048 inputs')
    args = cli.parse_args()
    print(json.dumps(survey(args.dev) if args.dev else controls(),indent=2,allow_nan=False))
