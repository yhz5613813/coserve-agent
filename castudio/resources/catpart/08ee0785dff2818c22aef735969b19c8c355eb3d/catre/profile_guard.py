"""Conservative incidence checks for catre's two single-profile R21 examples."""
from .assembly import indexed
from .graph import decode
from .lineage import serial_fields
from .scope import need
from .spec_stream import parse


def check_paths(body, profiles, sketches, paths):
    """Check observable references. A match does not establish CATIA ownership."""
    need(len(paths) == 2 and set(paths) == {'Pad', 'Pocket'}, 'feature set')
    need(len(sketches) == 2 and len(profiles) == 2, 'extra or missing profile/sketch')
    seen = set()
    for feature, profile, targets in paths.values():
        need(len(targets) == 1, 'profile selection is not a single sketch')
        target = targets[0]
        need(len({feature, profile, target}) == 3, 'overlapping node types')
        need(profile in profiles and target in sketches, 'reference outside profile set')
        need(not seen.intersection((feature, profile, target)), 'shared profile or sketch')
        seen.update((feature, profile, target))
    need(len(body) == 4 and set(body) == seen - profiles, 'body membership')


def sketch_paths(data):
    stream = parse(data)
    rows = {r.serial: r for r in stream.rows}
    need(len(rows) == len(stream.rows), 'duplicate serial')

    def group(kind):
        return {r.serial for r in rows.values() if r.kind == kind}

    def node(serial):
        row = rows[serial]
        return decode(data, row.offset, row.end, stream.words)

    def one(kind):
        ids = group(kind)
        need(len(ids) == 1, 'expected one ' + kind)
        return ids.pop()

    body, _ = indexed(rows[one('MechanicalTool')].data, stream.words, '_FtrList')
    profiles, sketches = group('Profile'), group('PRTSketch')
    paths = {}
    for kind in ('Pad', 'Pocket'):
        f = one(kind)
        fields = serial_fields(rows[f], stream.words)
        p = fields['Profile']
        need(p in profiles and fields['_FtrList'].count(p) == 1, 'indirect profile')
        links, rest = indexed(rows[p].data, stream.words, 'ProfileList')
        need(not rest and len(links) == 1, 'unsupported profile selector')
        sk, oid = links[0]
        need(sk in sketches and node(f).refs['Profile'] == node(p).ident and
             node(p).refs['ProfileList'] == oid == node(sk).ident, 'profile ID mismatch')
        paths[kind] = (f, p, [sk])
    check_paths([i for i, _ in body], profiles, sketches, paths)
    need(all(node(i).ident == oid for i, oid in body), 'body ID mismatch')
    need(len({node(i).ident for i in profiles | sketches | {i for i, _ in body}}) == 6,
         'ambiguous object IDs')
    return {k: (f, p, sk) for k, (f, p, [sk]) in paths.items()}
