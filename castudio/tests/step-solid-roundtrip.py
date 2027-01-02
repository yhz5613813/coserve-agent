"""Compare an isolated CATIA round trip with its own source in world mm."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
from OCP.STEPControl import STEPControl_Reader
from OCP.IFSelect import IFSelect_RetDone

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from independent_brep import _body, _measure, verify_target


def read(file):
    reader = STEPControl_Reader()
    if reader.ReadFile(str(file)) != IFSelect_RetDone:
        raise ValueError('Cannot read STEP')
    reader.SetSystemLengthUnit(1.)
    if reader.NbRootsForTransfer() != 1 or reader.TransferRoots() != 1 or reader.NbShapes() != 1:
        raise ValueError('Expected exactly one transferred model')
    return _body(reader.OneShape())


def check(folder, name, mode):
    original, reopened = folder/(name+'.stp'), folder/(name+'_out.stp')
    files = [original, folder/(name+'_saved.CATPart'), reopened]
    if mode == 'write':
        files.append(folder/(name+'.CATPart'))
    row = dict(case=name, path='offline' if mode == 'write' else 'CATIA import control',
               sha256={p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in files})
    try:
        source = read(original)
        row['before'] = _measure(source)
        result = read(reopened)
        row['after'] = _measure(result)
        row['material'] = verify_target(original.read_bytes(), result, min(row['before'][0], 1000.))
    except ValueError as e:
        row['refused'] = str(e)
    return row


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('mode', choices=['control', 'write'])
    parser.add_argument('names', nargs='+')
    args = parser.parse_args()
    results = [check(args.directory, name, args.mode) for name in args.names]
    print(json.dumps(results, indent=2, allow_nan=False))
    sys.exit(int(any('refused' in r for r in results)))
