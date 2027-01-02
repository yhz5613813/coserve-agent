"""Experimental R21 metric blind Hole. Thread data lives in the specification."""
from dataclasses import dataclass

from .bore56 import Blind
from .construct import Block, integer as I, frame, scalar
from .foundation import compact as C, obj
from .hole_fields import ROWS, programs
from .links import vector
from .scope import need

X = bytes.fromhex
# Nominal, pitch and pilot in mm. Only the three measured coarse rows.
METRIC = {'M8': (8, 1.25, 6.647), 'M10': (10, 1.5, 8.376), 'M12': (12, 1.75, 10.106)}
HEADER = ('ThreadDiam.', 'Pitch', 'HoleDiam.', 'M', 'NO_DESC_IN_DRAFTING')
CELLS = HEADER + tuple(cell for name, dims in METRIC.items()
                       for cell in (*(f'{n}mm' for n in dims), name, ''))
TABLE_WORDS = tuple("""Hole_ListDTable ListStdTar DesignTable Metric_Thick_Pitch
Integer Configuration Range DTTextSheet filedate New0 filepath verticalColumns sheetCopy
columnsNb copymode rowsNb SourceFileOut excelSheet paramin sheet Rrights active Components
synchrone comment configrow ListOfValues""".split()) + CELLS


@dataclass(frozen=True)
class Tapped(Blind):
    thread_depth: float

    @property
    def designation(self):
        return next((name for name, (_, _, pilot) in METRIC.items()
                     if self.diameter == pilot), None)

    def packets(self):
        data = super().packets()
        need(type(self.thread_depth) in (float, int) and 0 < self.thread_depth < self.depth,
             'thread must end inside blind bore')
        need(self.designation is not None, 'unsupported pilot diameter')
        return data


def defaults(base, root, W):
    ps = root.property_stamp
    bag = obj(base,'DefaultValuesBag','DefaultValuesBag',4,ps,
              X('80ffffffffda70')+I(root.namespace)*2,0x84,12,
              [('CreationRelease','81e8c01c37fe'),('Hole_ListDTable','82e8e01737fe'),
               ('ListStdTar','82e8e01a37fe')],ps-1)
    refs = b''.join(W(k)+vector(92) for k in ('Hole_ListDTable','ListStdTar'))
    return bag, frame(9,X('040184')+frame(10,refs+b'\xfe'))


def thread_programs(W, oid, packets):
    rows = dict(ROWS)
    fields, edges = programs(W,oid,packets)
    for i in (90,91):
        rows[i] = ('MFparameter','MFparameter',12,i-85,64,2)
        fields[i] = fields[88]
        edges[i] = (W('MAvalue')+C(i-17),)
    rows.update({
        92: ('DesignTable','Metric_Thick_Pitch',4,None,4,None),
        93: ('Integer','Configuration',0,None,92,None),
        94: ('Boolean','Activity',0,None,92,None),
        95: ('DTTextSheet','DTTextSheet',12,1,92,None),
    })
    changes = {'_FtrList':'90e8e01a37fe','SensThread':'83e8c01c3781',
               'StandardTable':'82e8c01737fe','ThreadType':'83e8d41c3782',
               'Type':'83e8d41c3781','TypeObject':'83e8d41737fe'}
    replacements = {W(k):W(k)+X(v) for k,v in changes.items()}
    fields[64] = tuple(replacements.get(item[:1],item) for item in fields[64])
    links = list(edges[64])
    links[0] = W('_FtrList')+vector(65,66,70,53,72,73,74,75,76,77,88,89,90,91)
    links.insert(links.index(W('StartLimit')+C(66)),W('StandardTable')+C(92))
    edges[64] = tuple(links)

    def strings(key, header, values):
        return W(key)+X(header)+C(len(values))+C(0)+b''.join(map(W,values))

    fields[76] = (strings('ListOfValues','82e8e01237',METRIC),)
    fields[92] = (
        W('paramin')+X('c4e8e40b37fe'), W('sheet')+X('82e8c01a37fe'),
        W('Rrights')+X('82e8c01c3783'), W('active')+X('bce8c01737fe'),
        W('Components')+X('83e8e01a37fe'), W('synchrone')+X('d1eee8c01c3782'),
        W('comment')+X('d1ece8c01237')+W('Metric_Thick_Pitch'),
        W('configrow')+X('d1a7e8c01c3782'))
    edges[92] = (W('paramin')+X('828105')+C(93)+C(0), W('sheet')+C(95),
                 W('active')+C(94), W('Components')+vector(94,93))
    fields[93] = (W('Range')+X('82e8e007378581e8e7')+scalar(len(METRIC))+X('e7'),)
    fields[95] = (
        W('filedate')+X('d1d8e8c01237')+W('New0'), W('filepath')+X('d1dce9c0184037fe'),
        W('verticalColumns')+X('d1fbe8c01c3782'), strings('sheetCopy','84e8e01237',CELLS),
        W('columnsNb')+X('d1cbe8c01c3786'), W('copymode')+X('d1cfe8c01c3782'),
        W('rowsNb')+X('d1e3e8c01c37')+C(1+len(METRIC)),
        W('SourceFileOut')+X('d1c6e9c8184437fe'), W('excelSheet')+X('81e8c01a37fe'))
    return rows,fields,edges


def thread_literal(i,oid,group,W,bore):
    nominal,pitch,_ = METRIC[bore.designation]
    if i in (73,74,75):
        value = {73:bore.thread_depth,74:nominal,75:pitch}[i]
        tail = X('849682')+W('LENGTH')+scalar(value)
    elif i==76:
        tail = X('849382')+W('String')+W(bore.designation)
    elif i==93:
        tail = X('849d82')+W('Integer')+C(1)
    else:
        need(i==94,'thread literal')
        tail = X('849282')+W('Boolean')+C(2)
    return I(oid(i))+I(group)+C(0), tail+X('8149')


def create(block,bore,identity):
    from .k13 import journal, history
    from .hole_spec import make_spec, modes
    from .display import with_display
    from .document import project
    from .q2 import pack_result
    from .spec_stream import parse
    need(type(block) is Block and type(bore) is Tapped,'expected Block and Tapped')
    bore.packets()
    j = journal(block,bore)
    entries = project(identity,'K16.CATPart',(block,bore),check=parse,make=make_spec,
                      product_id=identity.line_id+106)
    raw = pack_result(identity,entries,j,graph_builder=lambda c,s,a:history(c,s,a,j),
                      mode_builder=modes)
    return with_display(raw,variant='curved')
