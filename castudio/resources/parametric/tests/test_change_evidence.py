"""Small real STEP round trips for optional change and selected-pair evidence."""
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from test_cad_inspect import box, compound, write_step
import change_evidence as ce
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt


def drilled(offset, radius=1):
    plate = box(20, 10, 4)
    for x in (10 - offset, 10 + offset):
        axis = gp_Ax2(gp_Pnt(x, 5, -1), gp_Dir(0, 0, 1))
        plate = BRepAlgoAPI_Cut(plate, BRepPrimAPI_MakeCylinder(axis, radius, 6).Shape()).Shape()
    return plate


def horizontal_pin(start, length, radius=1, y=4):
    frame = gp_Ax2(gp_Pnt(start, y, 4), gp_Dir(1, 0, 0))
    return BRepPrimAPI_MakeCylinder(frame, radius, length).Shape()


def layer(start, depth=4, y=4):
    return BRepAlgoAPI_Cut(box(3, 8, 8, shift=start), horizontal_pin(start-1, depth, y=y)).Shape()


class ChangeEvidenceTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def test_stdin_initial_summary_and_only_requested_contacts(self):
        path = write_step(compound(box(), box(shift=3), box(shift=1), box(shift=2)), self.root / "总成.step")
        request = dict(after=str(path), pairs=[[1, 2], [1, 3], [1, 4], [1, 5]])
        output = subprocess.check_output([sys.executable, "-B", ce.__file__], input=json.dumps(request, ensure_ascii=False).encode())
        result = json.loads(output)
        self.assertIsNone(result["changes"])
        self.assertNotIn("coverage", result)
        self.assertEqual(result["body_count"], 4)
        self.assertEqual(result["bbox_mm"]["size"], [5, 3, 4])
        self.assertEqual(result["bodies"][0], dict(index=1, center=[1, 1.5, 2], size=[2, 3, 4]))
        self.assertEqual([c["status"] for c in result["contacts"]], ["separated", "overlap", "touching", "unknown"])
        self.assertAlmostEqual(result["contacts"][0]["distance_mm"], 1)
        self.assertAlmostEqual(result["contacts"][1]["intersection_mm3"], 12)
        self.assertEqual(result["contacts"][2]["intersection_mm3"], 0)
        self.assertEqual([i for i, c in enumerate(result["contacts"]) if "contactPatch" in c], [2])
        self.assertEqual(result["contacts"][2]["contactPatch"]["kind"], "face")
        self.assertIsNone(result["contacts"][3]["intersection_mm3"])

    def test_separating_planes_use_even_unsampled_bodies(self):
        separated = write_step(compound(box(), box(shift=4)), self.root / "gap.step")
        bridged = write_step(compound(box(), box(shift=4), box(shift=2)), self.root / "joined.step")
        with patch.object(ce, "SAMPLE_LIMIT", 1):
            result = ce.evidence(separated)
            self.assertEqual(len(result["bodies"]), 1)
            self.assertEqual(result["separatingGaps"], [{"axis": "X", "from": 2, "to": 4, "gapMm": 2}])
            self.assertEqual(ce.evidence(bridged)["separatingGaps"], [])

    def test_selected_passage_distinguishes_absence_outside_insertion_and_obstruction(self):
        for extra, status, outside in [
            ([], "empty", 0),
            ([horizontal_pin(-3, 3)], "empty", 1),
            ([horizontal_pin(-1, 5, 0.8)], "coaxialOccupant", 0),
            ([horizontal_pin(0, 6, 1.1)], "coaxialOccupant", 0),
            ([BRepPrimAPI_MakeBox(gp_Pnt(1, 3.5, 3.5), 2, 1, 1).Shape()], "blocked", 0),
            # This corner enters the probe box but misses the circular passage.
            ([BRepPrimAPI_MakeBox(gp_Pnt(1, 4.8, 4.8), 2, 1, 1).Shape()], "empty", 0),
        ]:
            with self.subTest(status=status, extra=extra):
                path = write_step(compound(layer(0), layer(3), *extra), self.root / "joint.step")
                check, = ce.evidence(path, pairs=[[2, 1]])["contacts"]
                report = check["passages"]
                self.assertEqual(report["counts"], {status: 1})
                self.assertEqual(report["measuredCount"], 1)
                sample, = report["samples"]
                self.assertEqual(sample["axis"], (-1, 0, 0))
                self.assertEqual(sample["outsideCount"], outside)
                if status == "blocked":
                    self.assertEqual(sample["occupants"][0]["volumeMm3"], 2)
                elif status == "coaxialOccupant":
                    pin, = sample["occupants"][0]["coaxial"]
                    self.assertEqual(pin["overlapMm"], 4 if pin["radiusMm"] == 0.8 else 6)
                elif outside:
                    self.assertEqual(sample["outsideCylinders"][0]["rangeMm"], (6, 9))
                else:
                    self.assertFalse(sample["outsideCylinders"])

    def test_coaxial_overlap_uses_checked_volume_and_leaves_fit_intent_unknown(self):
        outer = horizontal_pin(0, 6, 3)
        rod = horizontal_pin(2, 7)
        path = write_step(compound(outer, rod), self.root / "nested.step")
        with patch.object(ce, "_common_volume", wraps=ce._common_volume) as common:
            sample, = ce.evidence(path)["interfaceSamples"]
            self.assertEqual(common.call_count, 1)
        detail = sample["coaxialOverlap"]
        self.assertEqual(detail["radiiMm"], (3, 1))
        self.assertEqual(detail["axialOverlapMm"], 4)
        self.assertIn("fit intent unknown", detail["note"])
        for bore, status in [(1.2, "separated"), (0.95, "overlap")]:
            sleeve = BRepAlgoAPI_Cut(outer, horizontal_pin(-1, 8, bore)).Shape()
            path = write_step(compound(sleeve, rod), self.root / "bored.step")
            sample, = ce.evidence(path)["interfaceSamples"]
            self.assertEqual(sample["status"], status)
            self.assertNotIn("coaxialOverlap", sample)
        path = write_step(compound(outer, horizontal_pin(2, 7, y=4.5)), self.root / "offset.step")
        sample, = ce.evidence(path, pairs=[[1, 2]])["contacts"]
        self.assertNotIn("coaxialOverlap", sample)

    def test_blind_end_offset_slot_gap_and_limits_do_not_establish_passage(self):
        for a, b, candidates in [(layer(0), layer(3, 3), 1), (layer(0), layer(3, y=5), 0),
                                 (layer(0), layer(4), 0), (layer(0, y=0), layer(3, y=0), 0)]:
            path = write_step(compound(a, b), self.root / "layers.step")
            check, = ce.evidence(path, pairs=[[1, 2]])["contacts"]
            report = check.get("passages", {})
            self.assertEqual(report.get("candidateCount", 0), candidates)
            self.assertEqual(report.get("measuredCount", 0), 0)
            if candidates:
                self.assertEqual(report["counts"], {"unknown": 1})
                self.assertIn("blind", report["samples"][0]["reason"])
        path = write_step(compound(layer(0), layer(3)), self.root / "limit.step")
        with patch.object(ce, "SAMPLE_LIMIT", 0):
            check, = ce.evidence(path, pairs=[[1, 2]])["contacts"]
            self.assertEqual(check["passages"]["uncheckedCount"], 1)
        with patch.object(ce, "AUTO_SECONDS", 0):
            check, = ce.evidence(path, pairs=[[1, 2]])["contacts"]
            self.assertEqual(check["status"], "touching")
            self.assertNotIn("contactPatch", check)
            self.assertIn("detailWarning", check)

    def test_touching_only_on_part_of_the_common_length(self):
        top = BRepPrimAPI_MakeBox(gp_Pnt(0, 0, 2), 20, 8, 3).Shape()
        top = BRepAlgoAPI_Cut(top, box(13, 8, 3, shift=7)).Shape()
        path = write_step(compound(box(20, 8, 2), top), self.root / "seat.step")
        check, = ce.evidence(path, pairs=[[1, 2]])["contacts"]
        self.assertEqual(check["status"], "touching")
        sections = check["localSections"]
        self.assertEqual(sections["axis"], "Z")
        self.assertEqual([s["signedGapMm"] for s in sections["samples"]], [0, 0, 1, 1, 1])

    def test_reorder_and_single_resize(self):
        before = write_step(compound(box(), box(shift=5)), self.root / "a.step")
        after = write_step(compound(box(shift=5), box(3)), self.root / "b.step")
        result = ce.evidence(after, before)
        self.assertEqual(result["contacts"], [])
        changes = result["changes"]
        self.assertEqual(changes["matched_count"], 1)
        self.assertEqual(changes["before_only"]["samples"][0]["index"], 1)
        self.assertEqual(changes["after_only"]["samples"][0], dict(index=2, center=(1.5, 1.5, 2), size=(3, 3, 4)))

    def test_moved_body_against_unchanged_neighbor_is_measured(self):
        a = write_step(compound(box(), box(shift=2)), self.root / "a.step")
        b = write_step(compound(box(), box(shift=1)), self.root / "b.step")
        initial, = ce.evidence(b)["interfaceSamples"]
        self.assertEqual(initial["status"], "overlap")
        self.assertAlmostEqual(initial["intersection_mm3"], 12)
        self.assertNotIn("interfaceSamples", ce.evidence(b, pairs=[[1, 2]]))
        sample, = ce.evidence(b, a)["interfaceSamples"]
        self.assertEqual(sample["status"], "overlap")
        self.assertAlmostEqual(sample["intersection_mm3"], 12)
        self.assertEqual(ce.evidence(a, b)["interfaceSamples"], [])
        self.assertNotIn("interfaceSamples", ce.evidence(b, a, [[1, 2]]))

    def test_major_volume_loss_with_unchanged_envelope_and_reverse(self):
        stock = box(20, 10, 3)
        opening = BRepPrimAPI_MakeBox(gp_Pnt(1, 1, -1), 18, 8, 5).Shape()
        frame = BRepAlgoAPI_Cut(stock, opening).Shape()
        a = write_step(stock, self.root / "panel.step")
        b = write_step(frame, self.root / "frame.step")
        loss = ce.evidence(b, a)["changes"]["majorReductions"]
        self.assertEqual(loss, dict(count=1, example=dict(before=1, after=1, beforeMm3=600, afterMm3=168)))
        self.assertNotIn("majorReductions", ce.evidence(a, b)["changes"])

    def test_split_rechecks_fixed_neighbors_without_asserting_old_contact(self):
        pin = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(10, 5, -3), gp_Dir(0, 0, 1)), 1, 3).Shape()
        before = write_step(compound(box(20, 10, 2), pin), self.root / "base.step")
        for length in (7, 10):
            after = write_step(compound(pin, box(length, 10, 2), box(length, 10, 2, shift=20-length)),
                               self.root / f"split{length}.step")
            changes = ce.evidence(after, before)["changes"]
            if length == 7:
                self.assertEqual(changes["splitClearance"], dict(before=1, pieces=[2, 3], axis="X",
                                                                count=1, example=1, boxGapMm=2))
            else:
                self.assertNotIn("splitClearance", changes)

    def test_support_loss_and_reverse_across_reordered_solids(self):
        before = write_step(compound(box(), box(shift=2)), self.root / "face.step")
        for z, kind in ((1, "edge"), (4, "point")):
            moved = BRepPrimAPI_MakeBox(gp_Pnt(2, 3, z), 2, 3, 4).Shape()
            after = write_step(compound(moved, box()), self.root / (kind + ".step"))
            report = ce.evidence(after, before)
            self.assertEqual(report["coverage"]["candidatePairs"], 0)
            automatic, = report["connections"]["samples"]
            selected, = ce.evidence(after, before, [[2, 1]])["contacts"]
            for sample in (automatic, selected):
                self.assertEqual(sample["beforePair"], sample["pair"][::-1])
                self.assertEqual(sample["beforeStatus"], "touching")
                self.assertEqual(sample["status"], "touching")
                self.assertEqual(sample["kind"], "weakenedContact")
                self.assertAlmostEqual(sample["beforeContactPatch"]["areaMm2"], 12)
                self.assertEqual(sample["contactPatch"], dict(kind=kind, areaMm2=0.0))
            reverse, = ce.evidence(before, after)["connections"]["samples"]
            self.assertNotIn("kind", reverse)
            self.assertEqual(reverse["beforeContactPatch"]["kind"], kind)
            self.assertEqual(reverse["contactPatch"]["kind"], "face")

    def test_selected_fit_clearance_and_unmapped_pair(self):
        before = write_step(compound(box(), box(shift=2)), self.root / "face.step")
        fit = write_step(compound(box(), box(shift=1)), self.root / "fit.step")
        sample, = ce.evidence(fit, before)["connections"]["samples"]
        self.assertEqual(sample["kind"], "newOverlap")
        self.assertEqual(sample["beforeContactPatch"]["kind"], "face")
        self.assertAlmostEqual(sample["intersection_mm3"], 12)
        same, = ce.evidence(fit, fit, [[1, 2]])["contacts"]
        self.assertNotIn("kind", same)
        self.assertAlmostEqual(same["beforeIntersectionMm3"], 12)
        gap = write_step(compound(box(), box(shift=3)), self.root / "gap.step")
        added = write_step(compound(box(), box(shift=3), box(shift=6)), self.root / "added.step")
        fixed, new = ce.evidence(added, gap, [[1, 2], [2, 3]])["contacts"]
        self.assertEqual(fixed["kind"], "remainingGap")
        self.assertEqual(fixed["beforeDistanceMm"], fixed["distance_mm"])
        self.assertEqual(new["kind"], "unknown")
        self.assertNotIn("beforePair", new)

    def test_preserved_face_precedes_distant_gaps_and_unrelated_edits(self):
        fixed = [box(shift=20 + 5*i) for i in range(10)]
        before = write_step(compound(*fixed, box(), box(shift=2)), self.root / "base.step")
        after = write_step(compound(*fixed, box(), box(3, shift=2)), self.root / "resize.step")
        with patch.object(ce, "MAX_PAIRS", 1):
            sample, = ce.evidence(after, before)["connections"]["samples"]
        self.assertEqual(sample["pair"], [11, 12])
        self.assertNotIn("kind", sample)
        self.assertEqual(sample["beforeContactPatch"], sample["contactPatch"])
        self.assertEqual(len(sample["contactPatch"]["facePair"]), 2)
        unrelated = write_step(compound(*fixed[1:], box(shift=21), box(), box(shift=2)), self.root / "other.step")
        with patch.object(ce, "contact_patch") as detail:
            samples = ce.evidence(unrelated, before)["connections"]["samples"]
            detail.assert_not_called()
        self.assertTrue(all(s["kind"] == "remainingGap" for s in samples))
        with patch.object(ce, "MAX_PAIRS", 1):
            focused = ce.evidence(unrelated, before, focusBounds=[1, 1, 1, 1.5, 2, 2])
        retained, = focused["connections"]["samples"]
        self.assertEqual(retained["pair"], [11, 12])
        self.assertEqual(retained["beforeContactPatch"]["kind"], "face")
        self.assertEqual(retained["contactPatch"]["kind"], "face")

    def test_prior_seat_precedes_larger_existing_overlap(self):
        before = write_step(compound(box(shift=1), box(), box(shift=2)), self.root / "base.step")
        after = write_step(compound(box(shift=1), box(), box(shift=1.9)), self.root / "edit.step")
        with patch.object(ce, "MAX_AUTO_PAIRS", 1), patch.object(ce, "MAX_PAIRS", 1):
            report = ce.evidence(after, before)
        self.assertEqual(report["coverage"]["checkedPairs"], 1)
        self.assertFalse(report["coverage"]["complete"])
        sample, = report["connections"]["samples"]
        self.assertEqual(sample["pair"], [2, 3])
        self.assertEqual(sample["kind"], "newOverlap")
        self.assertAlmostEqual(sample["beforeContactPatch"]["areaMm2"], 12)
        self.assertAlmostEqual(sample["intersection_mm3"], 1.2)

    def test_bulk_edit_beyond_summary_uses_footprints_after_reorder(self):
        fixed = box()
        row = [box(1, 2, 3, shift=10 + 5*i) for i in range(ce.SAMPLE_LIMIT)]
        changed = [box(1, 2, 4, shift=10 + 5*i) for i in range(ce.SAMPLE_LIMIT)]
        before = write_step(compound(box(shift=2), fixed, *row), self.root / "before.step")
        edge = BRepPrimAPI_MakeBox(gp_Pnt(2, 3, 0), 2, 3, 4).Shape()
        after = write_step(compound(*reversed(changed), fixed, edge), self.root / "after.step")
        pair = [len(row)+1, len(row)+2]
        report = ce.evidence(after, before, [pair])
        self.assertEqual(report["changes"]["after_only"]["count"], ce.SAMPLE_LIMIT + 1)
        self.assertEqual(len(report["changes"]["after_only"]["samples"]), ce.SAMPLE_LIMIT)
        sample, = report["contacts"]
        self.assertEqual(sample["beforePair"], [2, 1])
        self.assertEqual(sample["kind"], "weakenedContact")
        self.assertAlmostEqual(sample["beforeContactPatch"]["areaMm2"], 12)
        first = ce.evidence(after, before)["connections"]["samples"][0]
        self.assertEqual(first["pair"], pair)
        self.assertEqual(first["kind"], "weakenedContact")
        extra = write_step(compound(*reversed(changed), fixed, edge, box(7, 9, 11, shift=500)), self.root / "extra.step")
        partial = ce.evidence(extra, before)["connections"]
        self.assertEqual(partial["mapping"], "partial")
        self.assertEqual(partial["samples"][0]["beforePair"], [2, 1])

    def test_unequal_counts_allow_local_resize_and_translation_but_reject_ties(self):
        before = write_step(compound(box(), box(shift=4), box(1, shift=10), box(1, shift=14)), self.root / "a.step")
        after = write_step(compound(box(shift=2.5), box(3), box(1, shift=12), box(1, shift=18),
                                    box(6, 7, 8, shift=30)), self.root / "b.step")
        measured, ambiguous = ce.evidence(after, before, [[1, 2], [2, 3]])["contacts"]
        self.assertEqual(measured["beforePair"], [2, 1])
        self.assertEqual(measured["kind"], "newOverlap")
        self.assertAlmostEqual(measured["beforeDistanceMm"], 2)
        self.assertEqual(ambiguous["kind"], "unknown")
        self.assertNotIn("beforePair", ambiguous)

    def test_repeated_overlaps_beyond_summary_and_separated_pin(self):
        axis = gp_Ax2(gp_Pnt(7, 5, 0), gp_Dir(0, 0, 1))
        pin = BRepPrimAPI_MakeCylinder(axis, 0.5, 4).Shape()
        parts = [drilled(3), pin, *(box(shift=30 + 3*i) for i in range(22))]
        parts.extend(box(shift=110 + 5*i + dx) for i in range(6) for dx in (0, 1))
        path = write_step(compound(*parts), self.root / "repeated.step")
        for before in (None, path):
            report = ce.evidence(path, before)
            self.assertEqual(report["coverage"], dict(totalPairs=630, candidatePairs=7, checkedPairs=7,
                                                      overlaps=6, unknown=0, complete=True))
            self.assertEqual([p["status"] for p in report["interfaceSamples"]], ["overlap"] * 4)
            ids = {body["index"] for body in report["bodies"]}
            self.assertLessEqual(len(report["bodies"]), ce.SAMPLE_LIMIT)
            for sample in report["interfaceSamples"]:
                self.assertTrue(set(sample["pair"]) <= ids)

    def test_local_nested_changes_survive_unrelated_invalid_solid_and_reorder(self):
        def scene(start):
            return [horizontal_pin(x, length, radius, y) for y in (20, 40)
                    for x, length, radius in [(0, 6, 3), (start, 8, 1)]]

        fixed = [box(shift=50), horizontal_pin(0, 12, 3), horizontal_pin(1, 10)]
        before = write_step(compound(*fixed, *reversed(scene(1))), self.root / "old.step")
        after = write_step(compound(*fixed, *scene(4)), self.root / "new.step")
        record = ce.cad._body_record

        def invalid_first(model, index, body):
            if index == 0:
                return dict(volume_mm3=None)
            return record(model, index, body)

        with patch.object(ce, "MAX_AUTO_PAIRS", 2), patch.object(ce.cad, "_body_record", invalid_first):
            result = ce.evidence(after, before)
        self.assertEqual(result["changes"]["status"], "unknown")
        self.assertEqual(result["connections"]["mapping"], "unknown")
        self.assertFalse(result["coverage"]["complete"])
        self.assertEqual(result["coverage"]["checkedPairs"], 2)
        self.assertEqual([c["pair"] for c in result["interfaceSamples"]], [[4, 5], [6, 7]])
        for check in result["interfaceSamples"]:
            self.assertEqual(check["coaxialOverlap"]["axialOverlapMm"], 2)
            self.assertAlmostEqual(check["intersection_mm3"], 2 * math.pi)

    def test_repeated_interfaces_precede_singletons_within_measurement_limit(self):
        parts = [box(3), box(shift=1), box(shift=10), box(shift=11), box(shift=20), box(shift=21)]
        path = write_step(compound(*parts), self.root / "similar.step")
        with patch.object(ce, "MAX_AUTO_PAIRS", 2), patch.object(ce, "contact_patch") as detail:
            result = ce.evidence(path)
            detail.assert_not_called()
        self.assertEqual([c["pair"] for c in result["interfaceSamples"]], [[3, 4], [5, 6]])
        self.assertFalse(result["coverage"]["complete"])

    def test_focus_orders_measurements_and_catalog_without_replacing_explicit_pairs(self):
        parts = [horizontal_pin(0, 10, 3), horizontal_pin(1, 8), box(shift=30), box(shift=31)]
        path = write_step(compound(*parts), self.root / "focused.step")
        region = [31, 1, 1, 32, 2, 3]
        with patch.object(ce, "MAX_AUTO_PAIRS", 1), patch.object(ce, "SAMPLE_LIMIT", 2):
            result = ce.evidence(path, focusBounds=region)
        self.assertEqual([b["index"] for b in result["bodies"]], [3, 4])
        self.assertEqual(result["interfaceSamples"][0]["pair"], [3, 4])
        self.assertEqual(result["coverage"]["candidatePairs"], 2)
        self.assertFalse(result["coverage"]["complete"])
        explicit = ce.evidence(path, pairs=[[2, 1]], focusBounds=region)
        self.assertNotIn("interfaceSamples", explicit)
        self.assertEqual(explicit["contacts"][0]["pair"], [2, 1])

    def test_large_catalog_suggests_equal_pitch_boxes_with_original_ids(self):
        path = write_step(compound(box(shift=12), box(shift=0), box(shift=6),
                                   box(5, 3, 4, shift=30)), self.root / "row.step")
        with patch.object(ce, "SAMPLE_LIMIT", 2):
            report = ce.evidence(path)
        self.assertEqual(report["alignedBoxes"], [dict(axis="X", pitchMm=6, size=(2, 3, 4),
                                                       count=3, ids=[2, 3, 1])])
        corners = [dict(size=[2, 3, 4], min=[x, 0, 0]) for x in (0, 3, 7)]
        self.assertEqual(ce._aligned_boxes(corners, set()), [])
        # A large, overlapping row cannot hide distinct instances on the other side.
        boxes = [dict(size=[9, 10, 1], min=[x, 0, 0]) for x in (0, 8, 16)]
        boxes.extend(dict(size=[1, 1, 5], min=[x, 12, 0]) for x in (0, 4, 8))
        self.assertEqual(ce._aligned_boxes(boxes, set())[0]["ids"], [4, 5, 6])
        self.assertEqual(ce._aligned_boxes(boxes, {2})[0]["ids"], [1, 2, 3])

    def test_dense_assembly_reports_unchecked_pairs_and_prioritizes_change(self):
        parts = [box(shift=i / 10) for i in range(15)]
        before = write_step(compound(*parts, box(shift=6)), self.root / "before.step")
        after = write_step(compound(*parts, box(shift=1.5)), self.root / "after.step")
        report = ce.evidence(after, before)
        self.assertEqual(report["coverage"], dict(totalPairs=120, candidatePairs=120, checkedPairs=96,
                                                  overlaps=96, unknown=0, complete=False))
        self.assertTrue(any(16 in p["pair"] for p in report["interfaceSamples"]))

    def test_equal_envelope_volume_and_centroid_with_moved_holes(self):
        before = write_step(drilled(3), self.root / "a.step")
        after = write_step(drilled(4), self.root / "b.step")
        changes = ce.evidence(after, before)["changes"]
        self.assertEqual(changes["matched_count"], 0)
        self.assertEqual(changes["cylinders_removed"]["count"], 2)
        self.assertEqual([f["center"] for f in changes["cylinders_added"]["samples"]], [(6, 5, 2), (14, 5, 2)])
        resized = write_step(drilled(4, 2), self.root / "c.step")
        with patch.object(ce, "SAMPLE_LIMIT", 1):
            delta = ce.evidence(resized, after)["changes"]["cylinders_added"]
        self.assertEqual(len(delta["samples"]), 1)
        self.assertEqual(delta["by_radius"], [dict(radius_mm=2, inward=True, count=2)])

    def test_budget_and_invalid_pairs(self):
        for pairs in ([[1, 2]] * 9, [[1, 1]], [[0, 2]], [[True, 2]], [["1", 2]]):
            with self.assertRaises(ValueError):
                ce.evidence("unused.step", pairs=pairs)
        source = write_step(compound(box(), box(shift=3)), self.root / "pair.step")
        with patch.object(ce, "MAX_BODIES", 1), patch.object(ce, "SAMPLE_LIMIT", 1):
            report = ce.evidence(source, source, [[1, 2]])
        self.assertEqual(len(report["bodies"]), 1)
        self.assertEqual(report["changes"]["status"], "unknown")
        self.assertEqual(report["contacts"][0]["status"], "unknown")


if __name__ == "__main__":
    unittest.main()
