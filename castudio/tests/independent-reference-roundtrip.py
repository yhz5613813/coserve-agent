"""Check the isolated reference reader against known STEP sources, including CATIA imports."""

import hashlib
import json
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(root / 'scripts'), str(root / 'resources/catpart/08ee0785dff2818c22aef735969b19c8c355eb3d')]
from independent_brep import verify_target
from independent_face_solid import reference_step
from independent_step_solid import _transfer


def check(reference):
    stem = reference.stem.removesuffix('_saved')
    data = reference.read_bytes()
    # Neither the source nor an exported STEP is available to the decoder.
    recovered = reference_step(data)
    solid, _ = _transfer(recovered, investigate=True)
    original = reference.with_name(stem + '.stp').read_bytes()
    return dict(
        file=reference.name,
        sha256=hashlib.sha256(data).hexdigest(),
        source_sha256=hashlib.sha256(original).hexdigest(),
        **verify_target(original, solid, 1.0),
    )


if __name__ == '__main__':
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('parts', nargs='+', type=Path)
    parser.add_argument('--report', type=Path, required=True)
    args = parser.parse_args()
    rows = [check(part) for part in args.parts]
    args.report.write_text(json.dumps(rows, indent=2, allow_nan=False) + '\n', encoding='utf-8')
    print('Verified', len(rows), 'reference documents')
