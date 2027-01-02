"""Generate named R21 controls with the nested Hole mode keys rebound locally."""
import argparse
from hashlib import sha256
import json
from pathlib import Path

from catre.mounting_io import publish
from catre.scope import need
from catre.spec_stream import ref
from tools import k13,k14,k15,k16,k18,k19,key80
from tools.hole58 import closure
from tools.mixed55 import Experiment


# Keep the opt-in limited to the cases measured in H-080.
TRIALS = {
    'k13': (k13,('base','deeper','wider','shifted','moved')),
    'k14': (k14,('base','thicker','wider','shifted','thin')),
    'k15': (k15,('base','deeper_head','wider_head','deeper','wider','shifted')),
    'k16': (k16,('base','longer_thread','deeper','shifted','m8','m12')),
    'k18': (k18,('base','move_first','move_second','deeper','thicker','wider','wider_second')),
    'k19': (k19,('base','thicker','deeper','wider','move','larger_hole','same_diameter','short_stock')),
}


def _plan(e,rows):
    """Cross-check H-080 against the complete value program of a sibling Pad parameter."""
    pad, = e.group('Pad')
    sample = next(i for i in e.groups[pad] if e.rows[i].kind=='MFparameter')
    expected,_ = e.value(sample)
    key = ref(e.w,key80.MODE)
    need(len(key)==1 and expected.count(key)==2,'unexpected Pad mode binding')
    holes = {op:set(closure(e,op)) for op in e.group('Hole')}
    targets = {i for op in holes for i in e.groups[op] if e.rows[i].kind=='MFparameter'}
    spans = {}
    seen = set()
    for row in rows:
        if row['actual']==row['expected']:
            continue
        i = row['ea']
        need(row['kind']=='MFparameter' and row['expected']==key80.MODE and
             row['key']=='e1' and i in targets and i not in seen,'unexpected binding')
        target = row['target']
        need(target in holes[e.owners[i]] and e.rows[target].kind=='LENGTH' and
             e.fields(i)=={'MAvalue':target},'unexpected Hole target')
        value,start = e.value(i)
        lo,hi = row['span']
        pos = e.base+lo
        j = pos-start
        need(hi==lo+1 and 0<=j<len(value) and value[j]==0xe1 and
             value[:j]+key+value[j+1:]==expected,'inconsistent parameter program')
        spans[pos] = i
        seen.add(i)
    need(targets and seen==targets and len(spans)==len(targets),'incomplete Hole bindings')
    return key,spans


def build(family,case):
    """Take a family and case name only. No path or CAD bytes are accepted."""
    need(family in TRIALS,'unknown family')
    module,names = TRIALS[family]
    need(case in names,'unknown case')
    raw = module.build(case)
    module.check(raw)
    before = Experiment(raw)
    rows = key80.inspect(raw,strict=False)
    key,spans = _plan(before,rows)
    buf = bytearray(raw)
    for pos in spans:
        buf[pos] = key[0]
    result = bytes(buf)
    changed = [i for i,(a,b) in enumerate(zip(raw,result,strict=True)) if a!=b]
    need(changed==sorted(spans),'unexpected changed bytes')
    verified = key80.inspect(result)
    need(len(verified)==len(rows) and Experiment(result).run()==before.run(),'changed feature chain')
    try:
        module.check(result)
    except ValueError as exc:
        historical = str(exc)
    else:
        historical = None
    return result,dict(family=family,case=case,original_sha256=sha256(raw).hexdigest(),
                       sha256=sha256(result).hexdigest(),size=len(result),
                       old_key='e1',new_key=key.hex(),bindings_checked=len(verified),
                       changes=[dict(ea=spans[i],file_span=[i,i+1]) for i in changed],
                       legacy_reader_error=historical,native='untested')


def audit():
    return [build(family,name)[1] for family,(_,names) in TRIALS.items() for name in names]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='family',required=True)
    commands.add_parser('audit',help='check all cases in memory and print the measurements')
    for family,(_,names) in TRIALS.items():
        cmd = commands.add_parser(family)
        cmd.add_argument('case',choices=names)
        cmd.add_argument('output',type=Path)
    args = parser.parse_args()
    if args.family=='audit':
        report = audit()
    else:
        raw,report = build(args.family,args.case)
        publish(args.output,raw)
    print(json.dumps(report,indent=2,allow_nan=False))


if __name__=='__main__':
    main()
