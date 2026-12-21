import test from 'node:test';
import assert from 'node:assert/strict';
import { parameterRule, parameterEdits, sourceParameters, withSourceValues } from '../shared/source-parameters.js';

test('constraint comparisons need a unique parameter and matching units', () => {
  const p = [{ name: 'margin', label: '孔边距', value: 15, unit: 'mm' }, { name: 'd', label: '孔径', value: 10, unit: 'mm' }];
  assert.equal(parameterRule('孔边距不小于 1.5 倍孔径', p)?.satisfied, true);
  assert.equal(parameterRule('margin <= 14 mm', p)?.satisfied, false);
  assert.equal(parameterRule('margin <= 14 °', p)?.satisfied, undefined);
  assert.equal(parameterRule('孔边距 >= 14 mm', [...p, p[0]])?.satisfied, undefined);
});

const source = `import math
SCALE = 3
def _():
    # ---- params: 板件 ----
    thickness = 12
    length = 120.0  # 板长
    WIDTH = 60.0  # ui: slider(40, 90, step=5, unit="mm", label="宽度")
    radius = cad.var("radius", 25.0, comment="r", unit="mm")  # ui: slider(5, 60, step=1, label="Radius")
    area = length * 2
    name = "a"

def _(thickness):
    # ---- feature: 拉伸 ----
    depth = 4
    LOOSE = 7  # ui: number(1, 9)
`;
test('reads literals of params cells and ui lines only', () => {
  assert.deepEqual(sourceParameters(source).map(p => [p.name, p.label, p.value, p.min, p.max, p.step, p.unit]), [
    ['thickness', 'thickness', 12, undefined, undefined, undefined, undefined],
    ['length', '板长', 120, undefined, undefined, undefined, undefined],
    ['WIDTH', '宽度', 60, 40, 90, 5, 'mm'],
    ['radius', 'Radius', 25, 5, 60, 1, 'mm'],
    ['LOOSE', 'LOOSE', 7, 1, 9, undefined, undefined],
  ]);
});
test('a plain comment gives a short label and its leading unit', () => {
  const text = '# ---- params: 垫块 ----\nLENGTH_X = 40.0  # mm, X 向长度，未提供调整范围，使用数值输入\nHOLES = 4  # 孔数（均布）\n';
  assert.deepEqual(sourceParameters(text).map(p => [p.name, p.label, p.unit, p.integer]), [
    ['LENGTH_X', 'X 向长度', 'mm', false],
    ['HOLES', '孔数', undefined, true],
  ]);
});
test('writes values in place and reports the difference', () => {
  const next = withSourceValues(source.replaceAll('\n', '\r\n'), { thickness: 14, length: 130, radius: 26.5 });
  assert.equal(next, source.replaceAll('\n', '\r\n').replace('thickness = 12', 'thickness = 14').replace('length = 120.0', 'length = 130.0').replace('25.0, comment', '26.5, comment'));
  assert.deepEqual(parameterEdits(source, next), [
    { name: 'thickness', label: 'thickness', from: 12, to: 14 }, { name: 'length', label: '板长', from: 120, to: 130 },
    { name: 'radius', label: 'Radius', from: 25, to: 26.5, unit: 'mm', min: 5, max: 60, step: 1 },
  ]);
  assert.equal(withSourceValues(source, { thickness: 12 }), source);
  assert.throws(() => withSourceValues(source, { thickness: NaN }), /请输入数值/);
});

test('a written rule gives the limit for the current parameters and never a verdict', () => {
  const parameters = [{ name: 'hole_diameter', label: '孔径', value: 10, unit: 'mm' }];
  assert.deepEqual(parameterRule('孔边距不小于 1.5 倍孔径', parameters), { subject: '孔边距', limit: '≥ 15 mm（1.5 × 10）' });
  assert.deepEqual(parameterRule('edge_distance >= 1.5 * hole_diameter', parameters), { subject: 'edge_distance', limit: '≥ 15 mm（1.5 × 10）' });
  assert.deepEqual(parameterRule('壁厚不超过 4 mm', parameters), { subject: '壁厚', limit: '≤ 4 mm' });
  assert.equal(parameterRule('孔边距不小于 1.5 倍板厚', parameters), null);
  assert.equal(parameterRule('四孔关于中心对称', parameters), null);
});
