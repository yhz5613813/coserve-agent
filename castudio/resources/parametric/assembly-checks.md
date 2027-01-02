# Assembly checks

Use the checks that resolve the current uncertainty. Keep occurrences distinct, even for identical parts. Distinguish an offset that moves a component from a dimension that resizes it.

Prefer a named group for separate solids. Check grouping and directional measurement independently on the installed Model. Derive mating positions from their supports.

```python
spacer = model.translate(model.cylinder(9, thickness), 0, 0, seat)
cap = model.translate(model.cylinder(13, 3), 0, 0, seat + thickness + gap)
if hasattr(model, "group"):
    pair = model.group({"spacer": spacer, "cap": cap})
else:
    pair = model.compound([spacer, cap])
if hasattr(model, "measure_along"):
    m = model.measure_along(spacer, cap, (0, 0, 1))
    assert abs(m["signed_gap"] - gap) < 1e-5
pair.export_step("assembly.step")
```

Use project dimensions. Give each placed instance a distinct name. A group preserves separate solids. For named color export, supply sRGB values for every direct component when supported. Otherwise use one color per solid in verified traversal order. A component can span multiple solids. Names alone do not identify STEP solids. Leave ambiguous matches unresolved.

On supported runtimes declare materials and finishes on the named group and keep them when regrouping. Candidate `appearance.colors` lists up to eight common STEP display colors in the selected solids, excluding lighting and labels. An empty list means no explicit colors found. Isolate a part to verify its finish. Material grades need independent evidence.

For a new perpendicular bore prefer `cad.fastener.through_bolt` when installed. Supply the actual target solids. For an existing hole, `cad.fastener.bolt(model, diameter, length, head_style="hex")` builds an unthreaded bolt with the shank along +Z from the bearing plane. Check head seating and reach through every target. For reserved space test a temporary gauge against the assembly and exclude the gauge from export.

For the current candidate, take one-based solid numbers from its measured evidence. For a directional check send change_evidence with run, stepPath and projection as a JSON string containing the candidate sha256, first and second arrays of disjoint solid numbers, and direction [x,y,z]. Read the two spans and second.min minus first.max in mm. Negative means reversed or overlapping projections, not necessarily interference. Do not transfer indices to a changed STEP.

Without directional measurement use the candidate projection above when available. Check the intended joint and protected neighbors before publication. Zero distance can mean edge contact. Face seating needs contact area evidence. For sliding, check the bore, insertion depth and clearance. Preserve deliberate fits. Stop that correction if the match expires, evidence is insufficient, protected parts move or the result fails to improve.

Use an explicit user specification ahead of catalog defaults. Only use an applicable, identified project source or a documented factory default when estimates are allowed. Keep its source with the value. If the source is absent or conflicts with a required interface, leave the property unknown or ask one focused question.
