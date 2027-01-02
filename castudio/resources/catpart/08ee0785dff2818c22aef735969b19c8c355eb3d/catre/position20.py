"""Experimental R21 Hole position. Apply K12's two nonzero offsets to a K19 point."""
from .construct import integer, offset_fields
from .foundation import compact
from .links import indexed, offset_links, vector

X = bytes.fromhex


def bind(word, oid, rows, fields, links):
    """Expand a fresh through program, still in local EA space (53 maps to 82)."""
    fields[53] = (word('_FtrList')+X('86e8e01a37fe'), fields[53][1],
                  word('bloc_children')+X('84e8e01737fe'), *fields[53][2:])
    links[53] = (word('_FtrList')+vector(54,55,59,89,91), links[53][1],
                 word('bloc_children')+vector(58,59,57), *links[53][2:])
    fields[54] = (fields[54][0], word('Constraints')+integer(oid(91))+X('e8f41737fe'),
                  *fields[54][2:])
    links[54] = (word('Constraints')+indexed([(k,oid(k)) for k in (89,91)]), *links[54])
    for j,key in enumerate((89,91)):
        rows[key-1] = ('LENGTH','Offset',0,None,key,None)
        rows[key] = ('ConstraintDYS','ConstraintDYS',8,10+j,53,2)
        uid = oid(key-1)
        fields[key] = tuple(word(k)+(X(v) if isinstance(v,str) else v)
                            for k,v in offset_fields(word,uid))
        links[key] = tuple(word(k)+(compact(v) if isinstance(v,int) else v)
                           for k,v in offset_links(53,58-j,59,key-1,uid))
