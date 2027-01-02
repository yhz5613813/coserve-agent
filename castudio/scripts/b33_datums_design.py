"""Reference skeleton named after the operations of a compiled design. Internal experiment.

`skeleton(*compile_design(record))` gives every resolved feature its two axis points, its axis and
the plane through its upper end, in the form that `b33_datums.py` accepts. More sets can be added to
the result before `b33_datums_part.attach` writes it.

An item id is the path of record ids from the Boolean operation through the transforms to the
primitive, so a tool that is used twice gets two ids. Use the outermost labelled local transform,
then the primitive label, then the feature kind. Keep occurrence ids separate from names. Positions
start as plain numbers. The optional relation writer can drive point coordinates from proven
lengths. The references themselves do not drive the solid.
"""
import hashlib
from itertools import count
import unicodedata

from b33_datums import NAME_BYTES, plain

ENDINGS = ' low', ' high', ' axis', ' plane'


def visible(label, key, taken):
    """Name for CATIA that differs from all in `taken`, also without regard to case.

    Labels stay complete, and repeated ones are numbered in order. Only a label beyond the safety limit
    or with unsafe characters changes. It then ends with a digest of its id and full text, and keeps
    this name as long as both stay the same.
    """
    room = NAME_BYTES - max(map(len, ENDINGS))
    text = ' '.join(unicodedata.normalize('NFC', label).split())
    safe = ''.join(c if plain(c) else '_' for c in text)
    for n in count(1):
        name = safe if n == 1 else f'{safe} ({n})'
        if safe != text or len(name.encode('utf-8')) > room:
            mark = '#' + hashlib.sha256(f'{key}\n{label}\n{n}'.encode('utf-8')).hexdigest()[:6]
            start = safe.encode('utf-8')[:room - len(mark)].decode('utf-8', 'ignore')  # Drops a split character.
            name = start.rstrip() + mark
        if name.casefold() not in taken:
            taken.add(name.casefold())
            return name


def skeleton(features, metadata, title='Design references'):
    items, taken = [], set()
    for feature, edit in zip(features, metadata['features'], strict=True):
        source, operation = edit['source_id'], edit['operation_id']
        key = '/'.join([*([operation] if operation != source else []), *reversed(edit['transform_ids']), source])
        # A transform above a Boolean places the whole result. Keep it in
        # the occurrence key without renaming all constituent features alike.
        placed = source
        label = metadata['sources'].get(source, edit).get('label')
        for transform in edit['transform_ids']:
            if metadata['sources'][transform]['inputs'] != [placed]:
                break
            placed = transform
            label = metadata['sources'][placed].get('label', label)
        if metadata.get('legacy_skeleton'):
            label = metadata['sources'][placed].get('label', placed)
        elif not label:
            label = feature.kind
        name = visible(label, key, taken)
        low, high, axis = f'{key}.low', f'{key}.high', f'{key}.axis'
        rows = [dict(id=low, type='point', at=[feature.x, feature.y, feature.start]),
                dict(id=high, type='point', at=[feature.x, feature.y, feature.start + feature.height]),
                {'id': axis, 'type': 'line', 'from': low, 'to': high},
                dict(id=f'{key}.plane', type='plane', normal=axis, at=high)]
        items += [dict(row, name=name + ending, label=label) for row, ending in zip(rows, ENDINGS)]
    return dict(version=1, units='mm', sets=[dict(name=title, items=items)])
