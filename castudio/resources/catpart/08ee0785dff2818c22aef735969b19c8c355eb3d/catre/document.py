"""Generate an experimental, specification-only R21 CATPart without a template.

This is an interchange probe. It does not contain CGM, B-Rep, CGR or a preview.
"""
import argparse
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path
import secrets
import struct
import time

from .archive import Entry, LE, pack
from .construct import Block
from .product import Identity, product
from .properties import doc_properties, flag_set, project_options, storage, summary
from .spec_stream import generate, validate

X = bytes.fromhex


def padded(text):
    return text+bytes(-len(text)%8)


@dataclass(frozen=True)
class Container:
    name: str
    parent: str
    uid: bytes


def records(containers):
    """Build the Indexe directory and Data records together, in 8-byte units."""
    leaves = len(containers)-2
    if not 1<=leaves<=80:
        raise ValueError('unsupported project size')
    index, data = bytearray(),bytearray()
    for i,c in enumerate(containers):
        serial = 1+len(index)//8
        label = padded((c.name+'\0'+c.parent+'\0').encode('ascii'))
        if i==0:
            refs,slot,table = [7],1,0x40001
        elif i==1:
            first = serial+5+(leaves+1)//2
            refs,slot,table = [first+5*j for j in range(leaves)],1,0x30001
        else:
            refs,slot,table = [],i-1,0x30001
        children = padded(b''.join(LE(0x1a000000+sn) for sn in refs))
        index.extend(struct.pack('<10I',0xbf0000+5+len(children)//8,46,0,0xe7000200,
                                 0x1000001+i,1+len(data)//8,serial,serial,
                                 len(refs)+(0x10000 if i else 0),0)+children)
        extra = b''
        if not i:
            extra = (struct.pack('<4I',0x20c00004,10,1,0)+b'V5USERID'+
                     struct.pack('<10I',2,1,9,0,1,0,1,0,3,2)+padded(b'AppliCont\0'))
        weight = (40+len(label)+24+len(extra))//8
        data.extend(struct.pack('<10I',serial,weight,table,slot,0x006c0001,2,len(refs),
                                0,0x20810002,len(label)//8+1)+label+
                    X('0300f70003000000')+c.uid+extra)
    return bytes(index),bytes(data)


def tolerances(index,data):
    # Constants observed on the small R21 cohort. Other releases not supported.
    buf = bytearray(1540)
    buf[:4] = LE(1568)
    counts = struct.pack('<4I',len(data)//8+1,len(index)//8+1,1,1)
    buf[12:44] = counts*2
    for pos,value in ((48,191),(64,1),(496,21248),(852,1),(896,8193),
                      (912,3),(1260,5),(1264,5),(1268,9)):
        buf[pos:pos+4] = LE(value)
    for pos in (52,932,964):
        struct.pack_into('<d',buf,pos,1.0)
    struct.pack_into('<17d',buf,1076,.1,.001,100000.,1e-6,1e-6,.03,20.,.01,.1,.004,
                     .001,1e-12,1.,1.,1000.,1188.,840.)
    return bytes(buf)


def project(identity,filename,block,*,check=validate,make=generate,product_id=None):
    a = identity
    defs = [('AppliCont','CATContainer',0x3d),('CATCompoundCont','CATContainer',0x40),
            ('CATProdCont','CATFeatCont',0x42),('CATPrtCont','CATProdCont',0x51)]
    containers = [Container(name,parent,a.uid(slot)) for name,parent,slot in defs]
    index,data = records(containers)
    # Catalog root identity and synthetic time counters are local to the probe.
    root_name = '.'+''.join(LE(v).hex() for v in (0x56c00008,a.nonce,a.epoch,0x3b))
    proj,head = project_options()
    entries = [Entry(root_name,1), Entry('CATIA1',2),
               Entry('Format',3,struct.pack('<6I',0x01acf45e,1,240,2,2,22)),
               Entry('GesToler',3,tolerances(index,data)),Entry('Indexe',3,index),
               Entry('Data',3,data),Entry('Project',3,proj),Entry('ProjectHeader',3,head),
               Entry('TimeStamp',3,X('cd020204040301'))]
    stream = make(block,identity=a.sketch)
    check(stream)
    for i,content in enumerate((product(a,product_id=product_id),stream),2):
        name,_,slot = defs[i]
        seq = len(entries)+2
        label = a.label(slot)
        entries.extend([Entry(label,3),Entry('Cont_'+label,seq,content),
                        Entry('CATStorageProperty',seq,storage(name,name,[a.uid(slot)]),3),
                        Entry('CATPropertySets',seq,flag_set(i==3),3)])
    entries.extend([Entry('CATStorageProperty',3,storage('CATPart','CATPart',[bytes(16),a.uid(0x3d)]),3),
                    Entry('CATDocumentProperty',3,doc_properties(filename,stream),3),
                    Entry('CATPropertySets',3,summary(a.epoch+a.elapsed),3),
                    Entry('CATStorageProperty',2,storage('CATIA','',[bytes(16)]),3)])
    return entries


def create(block,filename,identity):
    if (not filename.isascii() or not filename.endswith('.CATPart') or len(filename)>120
        or not all(c.isalnum() or c in '._-' for c in filename)):
        raise ValueError('simple ASCII .CATPart filename required')
    entries = project(identity,filename,block)
    ticks = (identity.epoch+identity.elapsed+11644473600)*10_000_000
    return pack(entries,entries[0].name,ticks)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out',required=True,type=Path,help='new .CATPart probe path')
    for key in ('width','depth','height'):
        parser.add_argument('--'+key,type=float,required=True)
    args = parser.parse_args()
    ident = Identity(int(time.time())-1,0x1000+secrets.randbelow(0xf000))
    content = create(Block(args.width,args.depth,args.height),args.out.name,ident)
    with args.out.open('xb') as f:
        f.write(content)
    print(json.dumps(dict(bytes=len(content),sha256=sha256(content).hexdigest(),
                          catia_verified=False,geometry_cache=False)))


if __name__=='__main__':
    main()
