"""K5.9 research case. Central circle with a native radius constraint. No fillet."""
from functools import partial
from pathlib import Path
import argparse,json,secrets,time
from catre.k1 import journal,graph,project,make_spec,read_plate,modes,pack_result,Plate
from catre.construct import Block
from catre.product import Identity
from catre.check_k1 import verify_k1
from catre.display import with_display
from catre.scope import need


def build(radius,depth,uid,*,mode_builder=modes,bag=(),visual=False):
    part=Plate(Block(140,80,16),radius,depth)
    entries=project(uid,'K2.CATPart' if not part.through else 'K1.CATPart',part,
        check=partial(read_plate,blind=not part.through),make=partial(make_spec,radial=True,bag=bag,visual=visual),
        product_id=uid.line_id+87)
    j=journal(part)
    raw=with_display(pack_result(uid,entries,j,graph_builder=lambda c,s,a:graph(c,s,a,j),
                                  mode_builder=mode_builder),variant='curved')
    checks=verify_k1(raw,blind=not part.through,mode_builder=mode_builder)
    need(checks['spec_objects']==79 and checks['dimensions_mm'][-1]==2*radius,'radial dimensions')
    return raw,{k:checks[k] for k in ('dimensions_mm','center_mm','depth_mm','sha256','catia_tested')}


def main():
    parser=argparse.ArgumentParser(description='Experimental R21 plate with a centered circular pocket')
    parser.add_argument('ziel',metavar='OUTPUT',type=Path)
    parser.add_argument('--circle','--kreis',dest='kreis',type=float,nargs=2,metavar=('RADIUS','DEPTH'))
    args=parser.parse_args()
    uid=Identity(1797670000,39700) if args.kreis is None else Identity(
        int(time.time()),0x1000+secrets.randbelow(0xf000))
    if args.ziel.suffix.lower()!='.catpart':parser.error('Output filename must end in .CATPart')
    try:
        raw,summary=build(*(args.kreis or (15,10)),uid)
        with args.ziel.open('xb') as f:f.write(raw)
    except (ValueError,OSError) as exc:parser.error(str(exc))
    print(json.dumps(summary,indent=2))


if __name__=='__main__':main()
