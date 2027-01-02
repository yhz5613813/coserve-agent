"""Run with python -B -m unittest discover -s tests -p test_manual_dimensions.py."""
import json
from pathlib import Path
import runpy
import subprocess
import sys
import unittest


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "server/manual_dimensions.py"
conflicts = runpy.run_path(str(SCRIPT))["conflicts"]
PART = "W = 80\nH = 5\nbody = model.box(W, 20, H)\n"
SIDE = """from pathlib import Path
import json
path = Path(__file__).with_suffix('.parameters.json')
data = json.loads(path.read_text())
values = {p['name']: p['value'] for p in data['parameters']}
w = values['width']
h = values['height']
body = model.box(w, 20, h)
"""


class ManualDimensions(unittest.TestCase):
    def test_unicode_binding_follows_the_annotated_line(self):
        code = "净宽 = 5\ndef f():\n    净宽 = 8\n    return box(净宽)\n"
        lines = [["净宽", 3, 3]]
        self.assertEqual(conflicts(code, code.replace("8", "9"), ["净宽"], [], lines), [])
        self.assertEqual(conflicts(code, code.replace("box(净宽)", "box(8)"), ["净宽"], [], lines), ["净宽"])
        self.assertEqual(conflicts(code, code, ["净宽"], [], [["净宽", 3, 1]]), ["净宽"])

    def test_pipe_without_execution(self):
        text = "raise SystemExit(7)\n" + PART
        payload = dict(saved=text, candidate=text.replace("box(W", "box(25"), names=["W"], sidecar=[])
        result = subprocess.run([sys.executable, "-I", "-S", "-B", str(SCRIPT)],
                                input=json.dumps(payload), capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(result.stdout), {"conflicts": ["W"]})

    def test_chamfer(self):
        for edited in (PART + "body = model.chamfer(body, 1)\n",
                       PART.replace("model.box(W, 20, H)", "chamfer(model.box(W, 30, H), 1)"),
                       PART.replace("box(W", "box( W  ").replace("\n", "\r\n")):
            self.assertEqual(conflicts(PART, edited, ["W", "H"], []), [])
        code = "W=32.5\nH=8\nbody=W*H\n"
        self.assertEqual(conflicts(code, code.replace("W*H", "W*H-1"), ["W", "H"], []), [])

        code += "export(body)\n"
        self.assertEqual(conflicts(code, code.replace("export", "body=chamfer(body,1)\nexport"), ["W"], []), [])

    def test_decoys(self):
        for extra in ("# W", "'W'", "print(W)", "log.info(W)", "other = W",
                      "def helper(W): return model.box(W,20,H)", "[W for W in range(4)]",
                      "if False: print(W)", "assert W > 0"):
            with self.subTest(extra=extra):
                edited = PART.replace("box(W", "box(25") + extra
                self.assertEqual(conflicts(PART, edited, ["W", "H"], []), ["W"])

    def test_slots_and_expressions(self):
        for expr in ("25", "W*0+25", "W-55", "25 if True else W"):
            self.assertEqual(conflicts(PART, PART.replace("box(W", "box(" + expr), ["W"], []), ["W"])
        fake = PART.replace("box(W", "box(25") + "debug.box(W,20,H)"
        self.assertEqual(conflicts(PART, fake, ["W"], []), ["W"])
        self.assertEqual(conflicts(PART, PART.replace("W, 20", "20, W"), ["W"], []), ["W"])
        code = PART + "second = model.box(W, 5, 4)"
        self.assertEqual(conflicts(code, PART, ["W"], []), ["W"])

    def test_rebindings(self):
        for stmt in ("W=25", "W -= 55", "W: float = 25", "W, x = (25, 1)", "del W",
                     "import math as W", "for W in [25]: pass", "def W(): pass", "if (W := 25): pass",
                     "def helper():\n    global W\n    W=25", "[(W:=x) for x in [25]]"):
            with self.subTest(stmt=stmt):
                edited = PART.replace("body =", stmt + "\nbody =")
                self.assertEqual(conflicts(PART, edited, ["W"], []), ["W"])

    def test_local_isolation(self):
        for extra in ("def helper():\n    W=1\n    return W", "class A:\n    W=4",
                      "def helper(W): return W", "(lambda W: W)(1)", "[W for W in range(3)]"):
            self.assertEqual(conflicts(PART, PART + extra, ["W"], []), [])
        code = "W=80\ndef main():\n    return box(W, 10, 10)\n"
        self.assertEqual(conflicts(code, code.replace("main()", "main(W=25)"), ["W"], []), ["W"])
        local = "def main():\n    W=80\n    return box(W, 10, 10)\n"
        self.assertEqual(conflicts(local, local + "def other(): W=1", ["W"], []), [])

    def test_alias(self):
        code = "W=80\nhalf=W/2\np=box(half,10,10)"
        self.assertEqual(conflicts(code, code.replace("box(half", "box(20"), ["W"], []), ["W"])
        self.assertEqual(conflicts(code, code.replace("p=", "half=20\np="), ["W"], []), ["W"])

        self.assertEqual(conflicts(code, code.replace("W/2", "W/4"), ["W"], []), ["W"])

    def test_dead_code(self):
        edited = PART.replace("box(W", "box(25") + "if False: model.box(W, 20, H)"
        self.assertEqual(conflicts(PART, edited, ["W"], []), ["W"])

    def test_sidecar(self):
        self.assertEqual(conflicts(SIDE, SIDE + "body=chamfer(body,1)", [], ["width"]), [])
        self.assertEqual(conflicts(SIDE, SIDE.replace("values['height']", "20"), [], ["width"]), [])
        for edited in ("# .parameters.json\nprint('width')", SIDE.replace("path.read_text()", "'{}'"),
                       SIDE.replace("values['width']", "25"), SIDE.replace("box(w", "box(25"),
                       SIDE.replace("w = values", "values['width'] = 25\nw = values"),
                       SIDE.replace("body =", "w = 25\nbody =")):
            with self.subTest(edited=edited):
                self.assertEqual(conflicts(SIDE, edited, [], ["width"]), ["width"])
        self.assertEqual(conflicts(SIDE, SIDE.replace("box(w", "box(25"), [], ["width", "height"]), ["width"])

    def test_with_file(self):
        code = "with open('part.parameters.json') as f:\n    p=json.load(f)\nbody=box(p['W'],2,3)"
        self.assertEqual(conflicts(code, code, [], ["W"]), [])
        self.assertEqual(conflicts(code, code.replace("p['W']", "25"), [], ["W"]), ["W"])

    def test_plate_fixture(self):
        code = (ROOT / "scripts/fixtures/thermal-loop/plate.py").read_text(encoding="utf8")
        self.assertEqual(conflicts(code, code.replace("part.validate()", "part.chamfer(1).validate()"), [], ["width"]), [])
        self.assertEqual(conflicts(code, code.replace("box(w,", "box(25,"), [], ["width"]), ["width"])

    def test_parse_failure(self):
        self.assertEqual(conflicts(PART, "(", ["W", "H"], ["width"]), ["W", "H", "width"])


if __name__ == "__main__":
    unittest.main()
