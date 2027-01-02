"""K5.11 research case. The K5.9 shape without its two known deviations from native R21 files.

The mode vectors follow the stored body roster. The identifiers follow the
layout of a native first document. See formats/h084.md. CATIA has not opened it.
"""
import argparse
import json
from pathlib import Path
import secrets
import time

from catre.body_modes import modes
from catre.mounting_io import number, publish
from catre.product import Identity
from catre.scope import need
from tools import k59

# Puts the first plane at 26965, where native files keep DefaultValuesBag at 2416.
LINE_ID = 26982
IDENTITY = Identity(1797670000,39711,line_id=LINE_ID)


def build(radius=15,depth=10,uid=IDENTITY):
    need(uid.line_id==LINE_ID,'K5.11 requires the first-document identifier base')
    return k59.build(radius,depth,uid,mode_builder=modes)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('output',type=Path)
    cli.add_argument('--circle',type=number,nargs=2,metavar=('RADIUS','DEPTH'))
    args = cli.parse_args()
    if args.output.suffix.lower()!='.catpart':
        cli.error('Output filename must end in .CATPart')
    try:
        if args.circle is None:
            raw,summary = build()
        else:
            raw,summary = build(*args.circle,Identity(int(time.time()),0x1000+secrets.randbelow(0xf000),
                                                      line_id=LINE_ID))
        publish(args.output,raw)
    except (ValueError,OSError) as exc:
        cli.error(str(exc))
    print(json.dumps(summary,indent=2))


if __name__=='__main__':
    main()
