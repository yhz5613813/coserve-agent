"""Reproduce the H-048 development-only observation from five local SHA-named files."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import struct

from catre.cgm_check import counted, objects
from catre.scope import allocations, named_stream, need

# catpart-parser 231d15444908726dcb8db1e288e9b5adbe409f4b / manifests/corpus-manifest.csv
DEV = [
    [
        "01bd888df54c2790ae436816a0e96b9982945d9df6da7742e3a9b109b1940859",
        "V5R21SP2HF0",
        "https://raw.githubusercontent.com/SSadayuki/B31CAADoc/main/online/CAAScdSddUseCases/samples/CAASddCreatePlate.CATPart"
    ],
    [
        "1387579006fafcea43c47df01c3a6e8fe1300e89ed1ecddde4cdeda4e8ef4391",
        "V5R21SP0HF0",
        "https://raw.githubusercontent.com/SSadayuki/B31CAADoc/main/sample/CAACommonLayoutItf.edu/CNext/resources/graphic/CAACloPspEduIn/FLANGE-WN-RFBW-150-4in.CATPart"
    ],
    [
        "1ffad5964894f1ff041f5862903798feaf04519a05ad25d4228cb0787e5e02fc",
        "V5R21SP0HF0",
        "https://raw.githubusercontent.com/huanhuan233/CAAclean/main/3DjiexiCAA/tests/caa_completion/fixtures_manual/pd_pad_primitives.CATPart"
    ],
    [
        "512987185a249a6ec74bbfe18378b56f495bc6e89387af8e4c0670b1aac41bb7",
        "V5R21SP0HF0",
        "https://raw.githubusercontent.com/huanhuan233/CAAclean/main/3DjiexiCAA/tests/fixtures/catia_r21/partdesign_holes_stale.CATPart"
    ],
    [
        "99d71f79e7c1cd11f8f44e5be468812c2ea93292a4347bf28a1628c26acc0152",
        "V5R21SP0HF0",
        "https://raw.githubusercontent.com/huanhuan233/CAAclean/main/3DjiexiCAA/tests/fixtures/catia_r21/partdesign_holes_updated.CATPart"
    ]
]


def survey(data):
    tail = data[int.from_bytes(data[8:12], 'big'):]
    labels = re.findall(rb'C\0o\0n\0t\0_\0((?:(?:[a-f0-9]\x00){1,8}_\x00){3}(?:[a-f0-9]\x00){1,8})\0\0',tail)
    streams = []
    for label in labels:
        name = label.decode('utf-16le')
        uid = struct.pack('>4I',*(int(x,16) for x in name.split('_')))
        try:
            blob,_ = named_stream(data,uid)
            if not blob or blob[0]!=1:
                continue
            book = objects(blob)
        except (ValueError, IndexError, struct.error):
            continue  # Other container families do not follow the CGM allocation grammar.
        records = []
        unresolved = 0
        for f in allocations(blob):
            if f.kind!=97:
                continue
            try:
                ids,ctrl = counted(f.tag,book[f.tag][1])
            except (ValueError, IndexError, struct.error):
                unresolved += 1
                continue
            n = len(ids)
            if n>12:
                mask = int.from_bytes(ctrl[:-2],'little')
                match = (len(ctrl)==(n+11)//8+2 and ctrl.endswith(b'\xff\xff')
                         and mask&15==1 and mask>>(n+4)==0)
                records.append(dict(span=[f.start,f.end],count=n,control=ctrl.hex(),matches=match))
        streams.append(dict(name='Cont_'+name,bytes=len(blob),sha256=sha256(blob).hexdigest(),
                            unresolved_counts=unresolved,records=records))
    need(len(streams)==1,'expected a single CGM candidate')
    return streams[0]


def run(directory):
    rows = []
    for digest,release,url in DEV:
        data = (directory/digest).read_bytes()
        need(sha256(data).hexdigest()==digest,'fixture hash mismatch')
        rows.append(dict(sha256=digest,release=release,url=url,stream=survey(data)))
    return rows


if __name__=='__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('directory',type=Path)
    print(json.dumps(run(cli.parse_args().directory),indent=2))
