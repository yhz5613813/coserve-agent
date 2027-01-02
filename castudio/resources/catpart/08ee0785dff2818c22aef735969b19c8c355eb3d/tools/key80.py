"""Read-only, bounded CATPrtCont dictionary checks for R21 parameter bindings."""
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import sys

from catre.check_document import read_regions
from catre.graph import word
from catre.lineage import records
from catre.scope import named_stream, need
from catre.sections import compact_at, direct, end_of
from catre.spec_stream import ref
from tools.roster48 import DEV

X = bytes.fromhex
MODE = 'display_parameter_mode'
# The first byte after 37 differs for active and inactive mode records.
DISPLAY = ((X('e9c008013781'),X('82e881')), (X('e9c0080537fe'),X('8181')))
TRAILER = X('888181818180feffffff37')


def bindings(spec, *, strict=True):
    """Report half-open operand spans relative to the logical CATPrtCont stream."""
    rows,words = records(spec)
    result = []
    for i,r in rows.items():
        if r.kind not in ('MFparameter','ConstraintDYS','RelationSymetric'):
            continue
        start = end_of(spec,r.offset+7,r.end,6)
        body = spec[start+6:end_of(spec,start,r.end,7)]

        def inner(pos,expected,tail,*,target=None):
            actual,end = word(body,pos,words)
            need(body.startswith(tail,end),'binding trailer')
            if strict:
                need(actual==expected,'misbound '+expected+' at EA '+str(i))
            item = dict(ea=i,kind=r.kind,expected=expected,actual=actual,
                        key=body[pos:end].hex(),span=[start+6+pos,start+6+end])
            if target is not None:
                item['target'] = target
            result.append(item)
            return end+len(tail)

        def field(label):
            # A compact value precedes the typed marker. Do not scan scalar data
            # or interpret a bare dictionary token as a binding.
            prefix = b'\xfe'+ref(words,label)
            need(body.count(prefix)==1,'ambiguous '+label)
            return compact_at(body,body.index(prefix)+len(prefix))[1]

        def display(pos,target=None):
            for marker,suffix in DISPLAY:
                if body.startswith(marker+TRAILER,pos):
                    return inner(pos+len(marker+TRAILER),MODE,suffix+b'\xfe',target=target)
            raise ValueError('unknown display binding')

        if r.kind=='MFparameter':
            links = direct(r.data,words)
            need(set(links)=={'MAvalue'} and links['MAvalue'] in rows,'parameter link')
            target = links['MAvalue']
            need(rows[target].kind in ('LENGTH','ANGLE'),'parameter target kind')
            pos = 0
            for key,tag in (('_FtrList','e8e01a37fefe'),('MAvalue','e8c01737fefe')):
                label,pos = word(body,pos,words)
                _,pos = compact_at(body,pos)
                need(label==key and body.startswith(X(tag),pos),'parameter field')
                pos += len(X(tag))
            label,pos = word(body,pos,words)
            need(label==MODE,'outer mode key')
            _,pos = compact_at(body,pos)
            stop = display(pos,target)
            need(body[stop:]==b'\xfe','unexpected parameter suffix')
        elif r.kind=='ConstraintDYS':
            has_display = b'\xfe'+ref(words,MODE) in body
            need(body.count(TRAILER)==2+int(has_display),'unexpected constraint binding count')
            if has_display:
                display(field(MODE))
            for key,marker,expected in (
                ('mode_integer',X('e9d41c01')+ref(words,'CstAttr_Mode'),'mode'),
                ('activity_boolean',X('e9d4080137'),'Activity')):
                pos = field(key)
                marker += b'\x82'+TRAILER
                need(body.startswith(marker,pos),'constraint binding')
                inner(pos+len(marker),expected,X('8181fe'))
        else:
            pos = field('comment')
            need(body.startswith(X('e8c01237'),pos),'relation comment')
            need(inner(pos+4,'comment',X('fefe'))==len(body),'unexpected relation suffix')
    need(any(r['kind']=='MFparameter' for r in result),'no parameter evidence')
    return result


def inspect(raw, *, strict=True):
    """Use on catre's generated file layout. Native streams can span multiple extents."""
    return bindings(read_regions(raw)[16].payload,strict=strict)


def summarize(rows):
    modes = [r for r in rows if r['kind']=='MFparameter']
    wrong = [r for r in rows if r['actual']!=r['expected']]
    return dict(measured=len(rows),matches=len(rows)-len(wrong),parameters=len(modes),
                parameter_keys=dict(Counter(r['key'] for r in modes)),
                other_keys=dict(Counter(r['expected'] for r in rows if r['kind']!='MFparameter')),
                mismatches=wrong,example=modes[0],last_parameter=modes[-1])


def development(folder):
    from catpart.containers import parse_container_table
    out = {}
    for digest,release,_ in DEV:
        raw = (folder/digest).read_bytes()
        need(sha256(raw).hexdigest()==digest,'wrong development input')
        entry, = [c for c in parse_container_table(raw) if c.name=='CATPrtCont']
        spec = named_stream(raw,bytes.fromhex(entry.guid))[0]
        try:
            rows = bindings(spec)
        except ValueError as exc:
            if str(exc)!='no bounded solid section':
                raise
            out[digest] = dict(release=release,abstain=str(exc))
        else:
            out[digest] = dict(release=release,**summarize(rows))
    return out


def audit(folder):
    from tools import k13,k14,k15,k16,k18,k19,k20
    families = {}
    for module in (k13,k14,k15,k16,k18,k19,k20):
        cases = {}
        for case in module.CASES:
            raw = module.build(case)
            rows = inspect(raw,strict=module is k20)
            report = summarize(rows)
            if case=='base':
                base = report
            cases[case] = [report[k] for k in ('parameters','matches','measured')]
        families[module.__name__.split('.')[-1]] = dict(base=base,cases=cases)
    raw = k20.build('base')
    base = read_regions(raw)[16].offset
    rejected = []
    for r in inspect(raw):
        lo,hi = r['span']
        need(hi-lo==1,'unsupported control width')
        offset = base+lo
        bad = raw[:offset]+b'\xe1'+raw[offset+1:]
        try:
            inspect(bad)
        except ValueError as exc:
            need(str(exc).startswith('misbound '),'unrelated control failure')
            rejected.append(lo)
        else:
            raise ValueError('accepted wrong dictionary key')
    return dict(offsets='logical CATPrtCont [start,end)',development=development(folder),
                columns=['MFparameters','all_matches','all_checked'],generated=families,
                rejected_k20_e1_offsets=rejected)


if __name__=='__main__':
    print(json.dumps(audit(Path(sys.argv[1])),indent=2,allow_nan=False))
