"""Generate the small R21 product model which names the part representation."""
from dataclasses import dataclass
from .archive import BE, LE
from .construct import Context, integer, frame
from .foundation import Root, stamp, compact
from .spec_stream import wrap

X = bytes.fromhex
FAMILY = X('09dc64110000011835dc4aa700000001')
WORDS = ('CATCatalogManager','catalogManager','catalogLinks','','ASMPRODUCT','Part1',
         '_ViewsList','_Connectors','_RepresentedBy','_Component','_PartNumber','_BagRepsList',
         '_PrdVersion','_PubConnectors','_AttrForLiterals','_RefProduct','_Disciplines',
         'PRDBAGREP','3DIC','_Version','_Reps','_DftRep','PRDREP','Shape 1','_Name',
         '_Shapes','IsRoot','FromCATPart')


@dataclass(frozen=True)
class Identity:
    epoch: int
    nonce: int
    # Synthetic local counters. Different spaces for timestamps and serial references.
    clock: int = 100000000
    line_id: int = 4096
    elapsed: int = 1
    end_clock: int = 101000400

    def uid(self,slot):
        return X('56c00008')+BE(self.nonce)+BE(self.epoch)+BE(slot)

    def label(self,slot):
        return f'56c00008_{self.nonce:x}_{self.epoch:x}_{slot:x}'

    def sketch(self,words):
        origin = self.epoch
        current = origin+self.elapsed
        ctx = Context(21,self.end_clock-80,self.line_id,current,words)
        root = Root(origin,self.nonce,current,self.clock+116,self.clock+137,
                    self.end_clock-1,origin+1,origin,self.line_id-16,self.clock+172,
                    self.clock+184,self.line_id+49,1)
        return ctx,root


def representation(uid,serial,epoch):
    reference = (X('1103')+uid+LE(7)+X('050009')+LE(serial)+b'\x05CATIA'+
                 LE(12)+bytes(7)+b'\x04'+LE(epoch))
    return b'\xe5'+LE(len(reference))+reference


def product(identity, *, product_id=None):
    ident = identity
    origin = ident.epoch
    current = origin+ident.elapsed
    group = integer(origin)
    base = ident.clock
    slot = ident.line_id+53 if product_id is None else product_id
    codes = [(2,'34df2345'),(22,'78137237'),(23,'8ead9943')]
    descriptors = []
    for code,tail in codes:
        descriptors.append(X('86e52e0000001103')+FAMILY+LE(7)+X('050009')+LE(code)+
                           X('000c0000000000000000000004'+tail+'e681'))
    types = frame(12,compact(len(codes))+b''.join(descriptors))+compact(4)
    objects, links = [], []
    def add(header,values,end,parents,refs):
        objects.append(frame(5,b'\0'+frame(6,header)+frame(7,values)+stamp(end)))
        links.append(frame(9,X(parents)+frame(10,X(refs))))
    def head(kind,serial,t,ids,tag):
        return X(kind+'ea')+LE(serial)+stamp(base+t)+ids+group+bytes((3,tag))
    h = X('01043435ea')+LE(1)+X('fef6')+ident.uid(0x45)+b'\x81'+group*2+X('0380ffffffff')
    add(h,X('3681e8e01837838182e8016f8183e8016f81fe'),base+68,'0134','fe')
    h = head('00003839',2,121,integer(slot)+integer(current),0x82)
    fields = ['3a81e8e01a37fe','3b81e8f41a37fe','3c81e8f41a37fe','3d81e8f41a37fe',
              '3ee2cae8c1123739','3f82e8e01a37fe','4082e8c01c3784','4181e8e01a37fe',
              '4281e8e01a37fe','43d48ae8c11737fe','4481e8e01a37fe']
    add(h,X('fe'.join(fields)+'fefe'),ident.end_clock+2,'040182','3f828184814383fe')
    h = head('00044546',3,123,X('da6e')+group,0x83)
    values = X('47d3b3e8c01c3784fe4882e8e01a37fefe49d3bde9c018403781')
    add(h,values+representation(ident.uid(0x42),4,origin)+X('fefe'),base+122,
        '14018383','4882818581fe')
    h = head('00044a4b',4,125,X('da6f')+group,0x84)
    values = X('47d3bfe8c01c3784fe4cd3c2e8c012374bfe4dd3c5e9e0184037828181')
    add(h,values+representation(ident.uid(0x51),2,origin)+X('81fefe'),base+124,'14018484','fe')
    sections = frame(4,b''.join(objects)+b'\xde')+frame(8,b''.join(links))
    views = frame(11,X('81834e83824f83828181'))+b'\xfe'
    return wrap(types,sections,views,list(WORDS))
