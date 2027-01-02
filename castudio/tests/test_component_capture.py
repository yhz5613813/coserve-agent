"""Check component labels against the STEP written by the real preview launcher."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

import cadflow as cad


LAUNCHER = Path(__file__).resolve().parents[1] / "resources/parametric/feature_preview.py"


class ComponentCapture(unittest.TestCase):
    def launch(self, source, *, declared=False):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        entry = root / "part.py"
        entry.write_text("import cadflow as cad\nH = 4\nm = cad.Model()\na = m.box(2, 3, H)\n" + source, encoding="utf8")
        folder = root / ".cadflow-preview"
        if declared:
            folder.mkdir()
            (folder / "inputs.json").write_text(json.dumps({"declared": [dict(name="H", line=2, value=4)]}))
        receipt = root / "receipt.json"
        result = subprocess.run([sys.executable, "-B", str(LAUNCHER), "--capture-receipt", str(receipt), str(entry)],
                                cwd=root, capture_output=True, text=True, check=True)
        self.path = root / "part.step"
        self.key = hashlib.sha256(self.path.read_bytes()).hexdigest()
        payload = (folder / f"{self.key}.json").read_bytes()
        self.assertEqual(json.loads(payload)["source_sha256"], self.key)
        expected = {"part.step": hashlib.sha256(payload).hexdigest()} if declared else {}
        self.assertEqual(json.loads(receipt.read_text()), expected, result.stderr)
        self.assertTrue((folder / "index.json").is_file(), result.stderr)
        return folder / f"{self.key}.components.json"

    def test_placed_multi_solid_group_with_and_without_color(self):
        for colors in ("None", "{'pair': (1, 0, 0), 'end': (0, 1, 0)}"):
            with self.subTest(colors=colors):
                sidecar = self.launch(f"""
from pathlib import Path
reads = []
import_step = cad.Model.import_step
def observe_read(model, path):
    reads.append(Path(path).resolve())
    return import_step(model, path)
cad.Model.import_step = observe_read
pair = m.compound([a, m.translate(a, 8, 0, 0)])
group = m.group({{'end': m.translate(a, 16, 0, 0), 'pair': pair}})
placed = m.translate(m.rotate(group, 90), 0, 10, 0)
placed.export_step('part.step', colors={colors})
assert reads[-1] == Path('part.step').resolve(), reads
""", declared=True)
                with cad.Model() as model:
                    solids = model.subshapes(model.import_step(str(self.path)), 2)
                    positions = [round(s.center_of_mass[1]) for s in solids]
                self.assertEqual(sorted(positions), [11, 19, 27])
                names = ["end" if y == 27 else "pair" for y in positions]
                self.assertEqual(json.loads(sidecar.read_text()),
                                 dict(source_sha256=self.key, stepPath="part.step", names=names))

    def test_coincident_solids_leave_export_and_receipt_intact(self):
        sidecar = self.launch("m.group({'one': a, 'two': m.box(2, 3, 4)}).export_step('part.step')")
        self.assertEqual(json.loads(sidecar.read_text()),
                         dict(source_sha256=self.key, stepPath="part.step", status="unresolved"))
        with cad.Model() as model:
            self.assertEqual(model.import_step(str(self.path)).topology["solids"], 2)

    def test_anonymous_compound_has_no_component_file(self):
        sidecar = self.launch("m.compound([a, m.translate(a, 8, 0, 0)]).export_step('part.step')")
        self.assertFalse(list(sidecar.parent.glob("*.components.json")))
