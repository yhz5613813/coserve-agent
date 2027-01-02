"""H-049. Single-profile incidence for simple, single-body R21 histories."""
from dataclasses import dataclass
from struct import error

from .assembly import indexed
from .graph import decode
from .lineage import confirmed, serial_fields
from .scope import need
from .spec_stream import parse


@dataclass(frozen=True)
class Path:
    operation: int
    profile: int
    targets: tuple
    scope_sketch: int
    selector: bytes = b''


def guard(body, operations, profiles, sketches, paths):
    """Check all uses together. Do not select one path from an ambiguous set."""
    need(bool(paths) and {p.operation for p in paths} == operations
         and len(paths)==len(operations),'incomplete operation set')
    need(len(operations | profiles | sketches)==len(operations)+len(profiles)+len(sketches),
         'overlapping node classes')
    seen = set()
    for path in paths:
        need(len(path.targets)==1 and not path.selector,'profile selector')
        sk, = path.targets
        need(sk in sketches and path.profile in profiles,'out-of-scope profile or sketch')
        need(sk not in seen and path.profile not in seen,'profile or sketch reused')
        need(sk==path.scope_sketch,'history disagrees with profile')
        seen.update((sk,path.profile))
    need(seen==profiles | sketches,'unreferenced sketch or profile')
    need(len(body)==len(set(body)) and set(body)==operations | sketches,'body membership')


def _join(spec, history):
    stream = parse(spec)
    rows = {r.serial:r for r in stream.rows}
    w = stream.words
    need(stream.start==0 and stream.end==len(spec) and len(rows)==len(stream.rows),
         'unsupported section or duplicate serial')
    def group(*kinds):
        return {r.serial for r in rows.values() if r.kind in kinds}
    bodies = group('MechanicalTool')
    need(len(bodies)==1,'multiple or missing bodies')
    body, = bodies
    ops,profiles,sketches = group('Pad','Pocket'),group('Profile'),group('PRTSketch')
    chain = confirmed(spec,history)
    need(all(s.kind in ('Pad','Pocket') for s in chain),'unsupported operation family')
    members,_ = indexed(rows[body].data,w,'_FtrList')
    ids = set()
    nodes = {}
    for i in sorted(ops | profiles | sketches | bodies):
        row = rows[i]
        n = decode(spec,row.offset,row.end,w)
        need(n is not None and n.kind==row.kind and n.ident not in ids,'ambiguous object')
        nodes[i] = n
        ids.add(n.ident)
    need(all(i in nodes and oid==nodes[i].ident for i,oid in members),'body ID disagreement')
    paths = []
    for step in chain:
        i = step.operation
        fields = serial_fields(rows[i],w)
        p = fields['Profile']
        need(p in profiles and fields['_FtrList'].count(p)==1 and
             nodes[i].refs['Profile']==nodes[p].ident,'feature profile disagreement')
        links,tail = indexed(rows[p].data,w,'ProfileList')
        need(len(links)==1 and not tail,'profile selector')
        sk,oid = links[0]
        need(sk in sketches and nodes[p].refs['ProfileList']==oid==nodes[sk].ident,
             'profile ID disagreement')
        paths.append(Path(i,p,(sk,),step.sketch,tail))
    guard([k for k,_ in members],ops,profiles,sketches,paths)
    def evidence(i):
        row = rows[i]
        return dict(serial=i,oid=nodes[i].ident,record=[row.offset,row.end],
                    link=[row.link,row.link_end])
    return [dict(kind=s.kind,feature=evidence(p.operation),profile=evidence(p.profile),
                 sketch=evidence(p.scope_sketch),solid=s.result)
            for s,p in zip(chain,paths,strict=True)]


def join(spec, history):
    """Return all confirmed paths or fail closed. Spans are relative to CATPrtCont."""
    try:
        return _join(spec,history)
    except (KeyError,IndexError,TypeError,AttributeError,OverflowError,error) as exc:
        raise ValueError('unsupported relationship encoding') from exc
