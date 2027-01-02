"""Inspect or render source.step in a private request directory."""
import argparse
from collections import Counter
import json
import sys
from pathlib import Path

try:
    from reference_step import analyze_reference_step
except ImportError:
    sys.exit(3)


def display_colors(colors):
    """Summarize selected STEP faces before lighting, labels or fallback shading."""
    counts = Counter((colors or {}).values())
    palette = ["#%02X%02X%02X" % tuple(round(c * 255) for c in rgb[:3]) for rgb, _ in counts.most_common(8)]
    return {"basis": "STEP display", "colors": palette, "distinct": len(counts), "material": "unknown"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--candidate-views", choices=("primary", "opposite", "detail"))
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--include-bodies", nargs="+", type=int)
    selection.add_argument("--exclude-bodies", nargs="+", type=int)
    parser.add_argument("--label-bodies", nargs="+", type=int)
    args = parser.parse_args()
    indices = args.include_bodies
    excluded = args.exclude_bodies or []
    labels = args.label_bodies or []
    for ids, limit in ((indices or excluded, 64), (labels, 12)):
        if ids and (not args.candidate_views or len(ids) > limit or len(set(ids)) != len(ids)
                    or not all(1 <= i <= 2**53 - 1 for i in ids)):
            parser.error(f"Candidate views require 1 to {limit} unique positive safe integer body indices")
    if set(labels).intersection(excluded) or (indices and not set(labels).issubset(indices)):
        parser.error("Labels must be within the selected bodies")
    source = Path("source.step")
    if args.candidate_views:
        from reference_views import InvisibleLabel, load_candidate, candidate_colors, render_detail, render_reference_views

        model, styles = load_candidate(source)
        shape = model.root
        if max((indices or excluded) + labels, default=0) > len(model.bodies):
            parser.exit(4, "Selected body index outside this STEP\n")
        if excluded:
            indices = [i for i in range(1, len(model.bodies) + 1) if i not in excluded]
            if not indices:
                parser.exit(5, "No bodies left after exclusion\n")
        if indices is not None:
            from OCP.BRep import BRep_Builder
            from OCP.TopoDS import TopoDS_Compound

            # Keep each solid's original placement, including gaps between instances.
            shape = TopoDS_Compound()
            builder = BRep_Builder()
            builder.MakeCompound(shape)
            for i in indices:
                builder.Add(shape, model.bodies[i - 1])
        colors = candidate_colors(shape, styles)
        bodies = {i: model.bodies[i - 1] for i in labels}
        try:
            if args.candidate_views == "detail":
                camera = json.loads(Path("camera.json").read_text(encoding="utf-8"))
                render_detail(shape, Path("views.png"), camera, face_colors=colors, labels=bodies)
            else:
                render_reference_views(shape, Path("views.png"), view_set=args.candidate_views, face_colors=colors, labels=bodies)
        except InvisibleLabel as error:
            Path("views.png").unlink()
            parser.exit(5, f"{error}\n")
        Path("appearance.json").write_text(json.dumps(display_colors(colors)), encoding="utf-8")
        return

    geometry, shape = analyze_reference_step(source)
    Path("geometry.json").write_text(json.dumps(geometry, ensure_ascii=False, allow_nan=False), encoding="utf-8")

    # Keep measurements available even when the renderer cannot load or exits.
    from reference_views import render_reference_views

    render_reference_views(shape, Path("views.png"))


if __name__ == "__main__" and sys.argv[1:] != ["--check"]:
    main()
