"""Small R21 storage and symbol records. Constants describe a single observed build."""
from .archive import LE, SHORT, PAD
from .construct import byte
from .spec_stream import FAMILIES, TYPES, parse
from .product import FAMILY

X = bytes.fromhex
FIN = b'\x9f6\x08FINJPL  '


def blob(data):
    return LE(len(data))+data


def short(data):
    return SHORT(len(data))+data


def string(data):
    return b'4'+byte(len(data))+data


# The registration signature is an observed on-disk compatibility field.
# These experiments are produced by catre and are not saved or certified by CATIA.
REGISTRATION = b'N'+blob(b'DASSAULT-SYSTEMES')+blob(b'CATIA')+blob(b'041803')+b'P'+bytes(84)


def storage(kind,name,ids):
    prefix = {'CATPart':2,'CATIA':1}.get(kind,3)
    text = lambda s: X('a00200000000')+string(s.encode())+b'\x9f'
    return (REGISTRATION+string(b'CATStorageProperty')+X('800100000000220c0000003401')+
            SHORT(prefix)+string(b'CATUnicodeString')+text(kind)+text(name)+
            b''.join(b';\x10'+uid for uid in ids)+FIN)


def flag_tokens():
    # Build-specific project options. Treat their payloads as opaque.
    start = X('af31130654631b0a63117712000e6b1507124c051f0413081a1c014e11081944010606080f1017')
    common = X('af31130654766367')
    values = [start]+[common+byte(i) for i in (96,97,102,103,100,101,106)]
    values.extend([X('a963676a670c0361'),X('a963676a670c0363'),common+b'k'])
    values.extend(common+b'c'+byte(i) for i in (1,0,3,2,5,4,9,8))
    return values+[common+X('6002')]


def project_options():
    flags = flag_tokens()
    leaders = X('af356263646566676e6763696061626364656869')
    values = [byte(b)+f[1:] for b,f in zip(leaders,flags,strict=True)]
    values.extend([X('732c021d1f1a1b0a222a0d062821'),X('3c676a1b2b0c2a2d3b192a0d0614')])
    return b''.join(values),b''.join(LE(len(s)) for s in values)


def flag_set(part):
    values = flag_tokens() if part else [X('af221d0b11161754631b0a66')]
    return (b'\x01\x01\x00'+LE(1)+short(b'CATProjectFlags')+LE(1)+short(b'ProjectFlags')+
            LE(12)+LE(len(values))+b''.join(LE(13)+blob(v) for v in values))


SYMBOLS = [
    ('Literals',3),('ProductModel',1),('MechMod',1),('MechMod',None),
    ('ProductModel',6),('Literals',None),('CATHybridShape',1),('CATHybridShape',None),
    ('ObjectSpecsModeler',1),('PartDesign',1),('WF2D',1),('PRTSKETCH',1),
    ('PRTSKETCH',None),('WF2D',None),('PartDesign',None)]
CATALOGS = {k:X(v) for k,v in FAMILIES.items()}
CATALOGS.update({5:FAMILY,9:X('ac9606a2000001f53769f5c900000001')})


def symbol(slot,kind,path):
    core = b'\x01\x04File'+byte(len(kind))+kind+short(path)
    docid = b'\x05DocId'+short(core)
    if slot in CATALOGS:
        ref = b'\x11\x03'+CATALOGS[slot]+PAD+b'\x05CATIA'
    else:
        ref = b'\x01o'+PAD+b'\rGenericLocate'
    return ref+blob(docid)


def reference_counts(stream):
    # H-018. Each instance contributes two references. ConstraintDYS has
    # an additional embedded corner descriptor in its relationship record.
    counts = {}
    for entry in parse(stream).rows[1:]:
        idx = TYPES[entry.kind][0]
        counts[idx] = counts.get(idx,0)+2+int(entry.kind=='ConstraintDYS')
    return counts


def doc_properties(filename,stream):
    counts = reference_counts(stream)
    refs = [(symbol(0,b'CATPart',filename.encode('ascii')),0)]
    refs.extend((symbol(i,b'feat',(name+'.feat').encode()),v if v is not None else counts[i])
                for i,(name,v) in enumerate(SYMBOLS,1))
    # Root document symbol is followed by the type and feature catalog locators.
    data = REGISTRATION+string(b'CATDocumentProperty')+X('800100000000220200000022')+LE(len(refs)-1)
    for i,(raw,v) in enumerate(refs):
        if i==0:
            data += b'\0'+string(b'CATSymbolProperty')
        data += X('e002000000002202000000')
        if i==0:
            data += b'\0'+string(b'CATOctetArray')
        data += X('e0030000000022')+LE(len(raw))
        data += b''.join(b';\x01'+byte(u) for u in raw)
        data += X('9f2200000000220000000023')+LE(v)+b'!'+SHORT(int(i==5))+b'!\0\0\x9f'
    return data+b''.join(b'$'+LE(i) for i in range(1,len(refs)))+FIN


def summary(epoch):
    version = (b'<Version>5/<Version><Release>21/<Release><ServicePack>0/<ServicePack>'
               b'<BuildDate>04-14-2011.20.00/<BuildDate><HotFix>0/<HotFix>')
    values = [(b'FirstStreamed',version),(b'LastSaveVersion',version),
              (b'MinimalVersionToRead',b'CATIAV5R21'),(b'CATBuildLevel',b'04-14-2011.20.00'),
              (b'CATPDMPersistence',b'File')]
    content = b''.join(short(k)+LE(14)+blob(v) for k,v in values)
    content += short(b'OMBDoc_0002')+LE(3)+LE(0)+short(b'OMBDocument_0001')+LE(3)+LE(epoch)
    return X('010100')+LE(1)+short(b'CATSummaryInformation')+LE(7)+content
