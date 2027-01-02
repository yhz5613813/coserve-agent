"""A quoted dimension must identify the measured geometry independently of its value."""
import math
import unittest

from test_feature_recheck import diameter, inspect, plate
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.TopAbs import TopAbs_FACE
from OCP.TopExp import TopExp
from OCP.TopTools import TopTools_IndexedMapOfShape
from OCP.gp import gp_Ax1, gp_Dir, gp_Pnt, gp_Trsf


def judged(kind, row, target, **selection):
    return dict(kind=kind, confirmed=True, target=target, tolerance=0.0001, evidence=row, toleranceSource=row, **selection)


class ConfirmedGeometryTests(unittest.TestCase):
    def test_clearance_uses_trimmed_walls_and_never_the_axis_pitch(self):
        model = plate((15, 6), (60, 10))
        a, b = [r["face"] for r in inspect(model)["faces"] if r.get("bore_candidate")]
        row = "两孔壁 · 最小净距 37 mm"
        gap = judged("gap", row, 37, a=a, b=b)
        readings = inspect(model, gap, judged("gap", "两孔壁 · 最小净距 38 mm", 38, a=a, b=b),
                           judged("axis_distance", "两孔壁 · 最小净距 45 mm", 45, a=a, b=b),
                           dict(gap, confirmed=False, a=b, target=0))["checks"]
        self.assertEqual([r["status"] for r in readings], ["pass", "fail", "unknown", "unknown"], readings)
        self.assertAlmostEqual(readings[0]["actual"], 37)
        self.assertEqual(readings[0]["binding"], "unique")
        model = plate((15, 6), (60, 10), (30, 6))
        faces = inspect(model)["faces"]
        a, _, b = sorted((r["face"] for r in faces if r.get("bore_candidate")), key=lambda i: faces[i]["origin_mm"][0])
        located = row + "【轴过点 15,20,0】【轴过点 60,20,0】"
        unknown, resolved, reversed_pair = inspect(model, dict(gap, a=a, b=b),
            judged("gap", located, 37, a=a, b=b), judged("gap", located, 37, a=b, b=a))["checks"]
        self.assertEqual((unknown["status"], resolved["status"], reversed_pair["status"]), ("unknown", "pass", "unknown"))
        self.assertEqual(resolved["binding"], "located")

    def test_uniform_size_is_independent_of_group_wording_but_not_an_instance_locator(self):
        model = plate((15, 6), (60, 6))
        for row in ["两个安装孔 · 直径 6 mm", "底板 · 安装孔直径 6 mm", "安装孔组 · 直径 6 mm",
                    "2 mounting holes · diameter 6 mm", "底板安装孔 · 直径 6 mm", "Clearance hole diameter 6 mm",
                    "间隙孔直径 6 mm", "安装孔 · 间隙孔直径 6 mm", "M5 clearance holes · diameter 6 mm"]:
            item = inspect(model, diameter(model, row))["checks"][0]
            self.assertEqual((item["status"], item.get("binding")), ("pass", "uniform"), row)
        four = plate((15, 6), (30, 6), (45, 6), (60, 6))
        row = "4 个安装孔 · 直径 6 mm"
        self.assertEqual(inspect(four, diameter(four, row))["checks"][0]["binding"], "uniform")
        for claim in ["四个安装孔 · 直径 6 mm", row, "4 mounting holes · diameter 6 mm", "Four mounting holes · diameter 6 mm"]:
            self.assertEqual(inspect(model, diameter(model, claim))["checks"][0]["status"], "unknown", claim)
        self.assertEqual(inspect(model, diameter(model, "Two mounting holes · diameter 6 mm"))["checks"][0]["binding"], "uniform")
        self.assertEqual(inspect(model, diameter(model, "2×安装孔 · 直径 6 mm"))["checks"][0]["binding"], "uniform")
        for row in ["定位孔 A1 · 直径 6 mm", "第 2 个安装孔 · 直径 6 mm", "左侧孔 · 直径 6 mm",
                    "Hole B · diameter 6 mm", "底板 · 右端孔直径 6 mm", "Hole #2 · diameter 6 mm"]:
            item = inspect(model, diameter(model, row))["checks"][0]
            self.assertEqual(item["status"], "unknown", row)
            self.assertNotIn("binding", item)
        single = plate((15, 6))
        for row in ["Clearance hole diameter 6 mm", "间隙孔直径 6 mm"]:
            self.assertEqual(inspect(single, diameter(single, row))["checks"][0]["status"], "pass")

    def test_gap_direction_belongs_to_the_measurement_and_must_match_both_planes(self):
        model = plate((15, 6), (60, 6))
        faces = inspect(model)["faces"]
        a, b = sorted((f["face"] for f in faces if f["bbox_mm"]["max"][0] - f["bbox_mm"]["min"][0] < 1e-6),
                      key=lambda i: faces[i]["bbox_mm"]["min"][0])
        points = "【面内点 0,20,4】【面内点 80,20,4】"
        for label in ["左右支架 · 最小净距", "上下板 · 间隙", "X 向支架 · 最小净距", "Left-to-right brackets · minimum clearance"]:
            check = judged("gap", label + " 80 mm" + points, 80, a=a, b=b)
            self.assertEqual(inspect(model, check)["checks"][0]["status"], "pass", label)
        for kind in ["plane_distance", "gap", "alignment"]:
            for axis, expected in [("X", "pass"), ("Y", "unknown")]:
                row = "两侧壁 · 沿 " + axis + " 轴净距 80 mm" + points
                check = judged(kind, row, 80, a=a, b=b, axis=axis.lower())
                self.assertEqual(inspect(model, check)["checks"][0]["status"], expected, (kind, row))
        reverse = "沿 X 轴净间距 -80 mm【面内点 80,20,4】【面内点 0,20,4】"
        signed = judged("alignment", reverse, -80, a=b, b=a, axis="x")
        self.assertEqual(inspect(model, signed)["checks"][0]["status"], "pass")
        wrong = judged("alignment", reverse.replace("-80", "80"), 80, a=b, b=a, axis="x")
        self.assertEqual(inspect(model, wrong)["checks"][0]["status"], "fail")
        y_end = next(f["face"] for f in faces if f["bbox_mm"]["max"][1] < 1e-6)
        mixed = "沿 X 轴净距 40 mm【面内点 0,20,4】【面内点 40,0,4】"
        check = judged("alignment", mixed, 40, a=a, b=y_end, axis="x")
        self.assertEqual(inspect(model, check)["checks"][0]["status"], "unknown")
        for label in ["水平净距", "上下间隙"]:
            check = judged("gap", label + " 80 mm" + points, 80, a=a, b=b)
            self.assertEqual(inspect(model, check)["checks"][0]["status"], "unknown")

    def test_projected_centres_need_independent_datums(self):
        model = plate((15, 6), (60, 6))
        faces = inspect(model)["faces"]
        a, b = [r["face"] for r in faces if r.get("bore_candidate")]
        ends = [r["face"] for r in faces if r["bbox_mm"]["max"][2] - r["bbox_mm"]["min"][2] < 1e-6]
        row = "两构件中心距（Z 轴） · 以中心线为基准 8 mm"
        check = judged("alignment", row, 8, a=ends[0], b=ends[1], axis="z")
        plane = judged("plane_distance", "X 轴底板 · Z 轴两平面间距 8 mm", 8, a=ends[0], b=ends[1])
        unrelated = judged("alignment", "构件中心距（X 轴） · 45 mm", 45, a=a, b=b, axis="x")
        reading, result, cylinders = inspect(model, check, plane, unrelated)["checks"]
        self.assertEqual(result["status"], "pass")
        for item in (reading, cylinders):
            self.assertEqual(item["status"], "unknown")
            self.assertIn("centreline datums", item["reason"])
            self.assertNotIn("reviewOnly", item)
            self.assertNotIn("binding", item)
        located = "构件中心距（X 轴） · 45 mm【轴过点 15,20,0】【轴过点 60,20,0】"
        a, b = sorted((a, b), key=lambda i: faces[i]["origin_mm"][0])
        result = inspect(model, judged("alignment", located, 45, a=a, b=b, axis="x"))["checks"][0]
        self.assertEqual((result["status"], result["binding"]), ("pass", "located"))

    def test_same_annotation_in_ordinary_mode_keeps_an_actual_failure(self):
        model = plate((15, 9), (60, 6))
        row = "安装孔 · 直径 6 mm"
        check = dict(diameter(model, row), confirmed=False)
        self.assertEqual(inspect(model, check)["checks"][0]["status"], "fail")

    def test_two_subjects_cannot_reuse_one_face(self):
        model = plate((15, 6))
        a = diameter(model, "安装孔 · 直径 6 mm")
        b = diameter(model, "定位孔 · 直径 6 mm")
        self.assertEqual([r["status"] for r in inspect(model, a, b)["checks"]], ["unknown", "unknown"])

    def test_uniform_dimensions_and_undirected_pitch(self):
        model = plate((15, 6), (60, 6))
        a, b = [r["face"] for r in inspect(model)["faces"] if r.get("bore_candidate")]
        checks = [diameter(model, "安装孔 · 直径 6 mm"),
                  judged("alignment", "沿X孔距 45 mm", 45, a=b, b=a, axis="x")]
        self.assertEqual([r["status"] for r in inspect(model, *checks)["checks"]], ["pass", "pass"])
        for label in ["水平间距", "左右孔距", "水平孔距", "horizontal hole spacing"]:
            check = judged("alignment", label + " 45 mm", 45, a=b, b=a, axis="x")
            result = inspect(model, check)["checks"][0]
            self.assertEqual(result["status"], "unknown")
            self.assertTrue(result["reviewOnly"])
            self.assertNotIn("reviewOnly", inspect(model, dict(check, axis="y"))["checks"][0])
        for label in ["沿X孔距", "水平孔距", "X向孔距", "横向孔距", "轴向X 孔距", "X向间距", "左右孔距",
                      "X向孔间距", "水平间距", "hole spacing in X direction"]:
            check = judged("axis_distance", label + " 45 mm", 45, a=a, b=b)
            self.assertEqual(inspect(model, check)["checks"][0]["status"], "unknown")
        planes = [r for r in inspect(model)["faces"] if r["surface"] == "GeomAbs_Plane"]
        ends = [r["face"] for r in planes if r["bbox_mm"]["max"][2] - r["bbox_mm"]["min"][2] < 1e-6]
        thickness = judged("plane_distance", "底板 · 厚度 8 mm", 8, a=ends[0], b=ends[1])
        self.assertEqual(inspect(model, thickness)["checks"][0]["status"], "pass")
        pending = judged("plane_distance", "凸台 · 沿Z轴高度 8 mm", 8, a=ends[0], b=ends[1])
        conflict = dict(pending, evidence="凸台 · 沿Z轴高度 9 mm", target=9)
        unresolved, mismatch = inspect(model, pending, conflict)["checks"]
        self.assertEqual((unresolved["status"], unresolved["reviewOnly"]), ("unknown", True))
        self.assertNotIn("reviewOnly", mismatch)

    def test_other_bore_cannot_satisfy_or_disprove_registration(self):
        model = plate((15, 9), (60, 6))
        first, other = sorted((r for r in inspect(model)["faces"] if r.get("bore_candidate")), key=lambda r: r["origin_mm"][0])
        row = "安装孔 · 直径 6 mm"
        located = row + "【轴过点 15,20,0】"
        result = inspect(model, judged("diameter", row, 6, a=other["face"], binding="unique"),
                         judged("diameter", located, 6, a=other["face"]),
                         judged("diameter", located, 6, a=first["face"]))
        self.assertEqual([item["status"] for item in result["checks"]], ["unknown", "unknown", "fail"])
        single = plate((15, 6))
        self.assertEqual(inspect(single, diameter(single, row))["checks"][0]["binding"], "unique")

    def test_free_origin_is_not_a_datum(self):
        model = plate((15, 6), (60, 6))
        top = next(f["face"] for f in inspect(model)["faces"] if abs(f["bbox_mm"]["min"][2] - 8) < 1e-6)
        ray = dict(a=top, origin=[30, 5, 53], direction=[0, 0, -1])
        items = inspect(model, judged("profile", "孔距 · 45 mm", 45, **ray),
                        judged("normal_angle", "夹角 0°", 0, normal=[0, 0, 1], **ray))["checks"]
        self.assertEqual([r["actual"] for r in items], [45, 0])
        self.assertEqual([r["status"] for r in items], ["unknown", "unknown"])

    def test_pitch_and_projection_are_distinct_on_a_rotated_plate(self):
        root, _ = plate((15, 6), (60, 6))
        rotation = gp_Trsf()
        rotation.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(0, 0, 1)), .6)
        transform = BRepBuilderAPI_Transform(root, rotation, True)
        indexed = TopTools_IndexedMapOfShape()
        TopExp.MapShapes_s(transform.Shape(), TopAbs_FACE, indexed)
        model = transform.Shape(), [indexed.FindKey(i + 1) for i in range(indexed.Extent())]
        a, b = [r["face"] for r in sorted((r for r in inspect(model)["faces"] if r.get("bore_candidate")),
                                         key=lambda r: r["origin_mm"][0])]
        row = "孔距 · 45 mm"
        items = inspect(model, judged("axis_distance", row, 45, a=a, b=b),
                        judged("alignment", row, 45, a=a, b=b, axis="x"),
                        judged("alignment", "沿 X 轴孔距 · 37.1401 mm", 37.1401, a=a, b=b, axis="x"))["checks"]
        self.assertAlmostEqual(items[1]["actual"], 45 * math.cos(.6))
        self.assertEqual([r["status"] for r in items], ["pass", "unknown", "pass"], items)
        for label in ["孔距（Y 轴）", "孔距（Y轴）", "X 轴支座 · Y 方向孔距", "X-axis mount · hole spacing along Y"]:
            row = label + " 25.4089 mm"
            projected = judged("alignment", row, 25.4089, a=b, b=a, axis="y")
            shortest = judged("axis_distance", row, 25.4089, a=a, b=b)
            result, wrong, distance = inspect(model, projected, dict(projected, axis="x"), shortest)["checks"]
            self.assertAlmostEqual(result["actual"], 45 * math.sin(.6))
            self.assertEqual([result["status"], wrong["status"], distance["status"]], ["pass", "unknown", "unknown"])


if __name__ == "__main__":
    unittest.main()
