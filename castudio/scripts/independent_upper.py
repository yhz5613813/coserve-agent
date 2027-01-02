"""Top-entry blind circular Pockets on the same XY sketch plane as lower cuts."""
from dataclasses import replace
from struct import pack, pack_into

from catre import construct, k1, spec_stream
from catre.scope import need, read_graph
from catre.sections import end_of


def set_limits(profile, ctx, start):
    """Promote the implicit zero SecondLimit to a named, negative Length."""
    frame, integer = construct.frame, construct.integer
    uid = integer(ctx.ident + 22)  # before the circle and its constraint parameters
    second = profile['SecondLimit']
    attrs = end_of(second, 7, len(second), 6)
    end = end_of(second, attrs, len(second), 7)
    field = ctx.ref('Length')
    default = field + bytes.fromhex('82e8d41737fe')
    values = second[attrs+6:end]
    need(values.count(default) == 1, 'Unexpected SecondLimit.Length reference')
    values = values.replace(default, field + uid + default[len(field)+1:])
    profile['SecondLimit'] = frame(5, second[6:attrs] + frame(7, values) + second[end:])

    zero = profile['zero']
    end = end_of(zero, 7, len(zero), 6)
    header = zero[13:end]
    need(header.endswith(bytes.fromhex('8181810396')), 'Unexpected implicit Length header')
    header = header[:-5] + uid + integer(ctx.group) + header[-3:]
    # Reuse the local first-limit scalar descriptor, keeping the second serial and stamp.
    first = profile['length']
    tail = end_of(first, end_of(first, 7, len(first), 6), len(first), 7)
    need(first[-11] == 0xe6, 'Expected a dimensional FirstLimit')
    value = first[tail:-11] + construct.scalar(-start) + first[-2:]
    profile['zero'] = frame(5, zero[6:7] + frame(6, header) + frame(7, b'\xfe') + value)


def append(journal, cut, prefix, loops, caps, inherited, last):
    """Map the cut's opening to the top cap and retain the tool's lower face."""
    mark = '' if prefix == 'cut_' else prefix
    offset = len(journal.items)
    # append_cut consumes the 'b' list for a blind opening. Give it the existing
    # upper loops and leave the lower cap and lower loops untouched.
    local_caps = caps.copy()
    k1.append_cut(journal, cut, prefix, dict(b=loops['t']), local_caps, inherited, last)
    caps['t'] = local_caps['b']
    inherited[-1] = prefix + 'bface'
    for i in range(offset, len(journal.items)):
        row = journal.items[i]
        refs, data = row.refs, row.data
        if row.name == prefix + 'mantle':
            data = data[:16] + pack('<d', cut.start + cut.depth/2) + data[24:]
        elif row.name == prefix + 'top':
            # The private plane is now the floor. The upper rim shares the Pad top.
            data = data[:16] + pack('<d', cut.start) + data[24:]
        elif row.name in (prefix+'bcap', prefix+'bface', prefix+'bloop'):
            refs = tuple(prefix+'top' if r == 'supportplane' else r for r in refs)
        elif row.name in (prefix+'tcap', prefix+'tface', prefix+'tloop'):
            refs = tuple('top' if r == prefix+'top' else r for r in refs)
        elif row.name == mark + 'binner':
            refs = (prefix+'tcap', prefix+'te0', prefix+'tcap', prefix+'te1', 'top')
        elif row.name == caps['t']:
            refs = ('top', 'loop5', *loops['t'])
        elif row.name == mark + 'result_shell':
            refs = (refs[0], caps['t'], *refs[2:7], caps['b'], prefix+'bface', *refs[9:])
        journal.items[i] = replace(row, refs=refs, data=data)


def complete_shell(journal, bottom, previous):
    """Complete the local stock-and-cutter shell in Pocket creation order."""
    i = len(journal.items)-4
    shell = journal.items[i]
    local = shell.refs
    need(shell.name.endswith('result_shell') and len(local) in (8, 9) and local[7] == bottom,
         'Unexpected local Pocket shell')
    prior = next((journal.items[k].refs for k in range(i-1, -1, -1)
                  if journal.items[k].name.endswith('result_shell')), ())
    # The preceding shell lists its newest walls and optional floor first.
    if prior:
        start = 9 if len(prior) > 8 and prior[8].endswith(('bface', 'tface')) else 8
        expected = (*prior[start:], prior[0], prior[2], *prior[8:start])
    else:
        expected = ()
    need(tuple(previous) == expected, 'Unexpected inherited Pocket faces')
    faces = (*local, *previous)
    need(len(set(faces)) == len(faces) < 128, 'Duplicate or oversized Pocket shell')
    # An upper floor (bface) keeps its +Z normal, even in later results.
    reverse = {bottom, *[r for r in faces if r.startswith('cut') and r.endswith(('face0','face1','tface'))]}
    mask = 1 | sum(1 << (n+4) for n, r in enumerate(faces) if r in reverse)
    data = mask.to_bytes((len(faces)+11)//8, 'little') + b'\xff\xff'
    journal.items[i] = replace(shell, refs=faces, data=data)


def graph(cgm, spec, identity, *, j, cuts):
    """Retarget the changed cap, floor membership and ancestry in each result."""
    data = bytearray(k1.graph(cgm, spec, identity, j))
    scopes, cells, _ = read_graph(data)
    by_feature = {s.feature: s for s in scopes.values()}
    operations = [row.serial for row in spec_stream.parse(spec).rows if row.kind == 'Pocket']
    before = by_feature[26].nodes
    top, bottom = before[:2]
    for op, cut in zip(operations, cuts, strict=True):
        tool, result = by_feature[op], by_feature[op+1]
        changed = [bottom, top] if cut.through else [top if cut.start else bottom]
        new = result.nodes[:len(changed)]
        for node, old in zip(new, changed):
            cell = cells[node]
            need(len(cell.parents) == 1, 'Expected a single cap ancestor')
            pack_into('<I', data, cell.offset + 16, old)
        if cut.through:
            bottom, top = new
        elif cut.start:
            top = new[0]
            for node, used in ((tool.nodes[0], 1), (tool.nodes[-1], 0)):
                cell = cells[node]
                need(not cell.parents and cell.details[-12] == 1-used, 'Unexpected cap usage')
                data[cell.offset+16+len(cell.details)-12] = used
        else:
            bottom = new[0]
        faces = [*new, *tool.nodes[1:-1]]
        if not cut.through:
            faces.append(tool.nodes[0] if cut.start else tool.nodes[-1])
        faces.extend(n for n in before if n not in changed)
        need(len(faces) == len(result.nodes), 'Unexpected Pocket face count')
        pack_into(f'<{len(faces)}I', data, result.offset + 30, *faces)
        before = faces
    return bytes(data)
