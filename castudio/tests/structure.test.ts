import assert from 'node:assert/strict';
import test from 'node:test';
import { checkReading, locate, nameSets, type Reading, type Solid, validReadings, validTarget } from '../server/structure.js';

const tube = (x: number, y: number, z: number, size: number[], dir: number[] | null = [0, 0, 1]): Solid =>
  ({ min: [x, y, z], max: [x + size[0], y + size[1], z + size[2]], dir });
// Near side (-y): three tall hangers, two short end posts and a rail. The far side repeats them.
const side = (y: number) => [
  ...[100, 500, 900].map(x => tube(x, y, 0, [60, 60, 700])),
  ...[0, 1000].map(x => tube(x, y, 0, [60, 60, 300])),
  tube(-200, y + 70, 420, [1460, 60, 280], [1, 0, 0]),
  tube(520, y, 690, [10, 10, 20]),
];
const frame = [...side(-400), ...side(400)];
const names = ['近', '远'].flatMap(s => [1, 2, 3].map(i => s + '侧长吊柱' + i).concat(s + '侧短角柱1', s + '侧短角柱2', s + '侧大梁', s + '侧长吊柱螺栓'));
const count = (reading: Partial<Reading>, labels?: string[]) => checkReading(frame, labels, { kind: 'count', part: '柱', count: 3, ...reading } as Reading);

test('a count compares named instances on the stated side', () => {
  // The bolt label only contains the name, so it is not one of the posts.
  assert.deepEqual(count({ part: '长吊柱', side: '-y' }, names), { status: 'match', by: 'name', actual: 3, ids: [1, 2, 3] });
  assert.equal(count({ part: '近侧长吊柱' }, names).status, 'match');
  assert.deepEqual(count({ part: '短角柱', side: '-y', count: 3 }, names), { status: 'differs', by: 'name', actual: 2, ids: [4, 5] });
  assert.equal(count({ part: '储气筒' }, names).status, 'unchecked');
  // Other members in that direction or of that size are not the named part, whatever their number.
  for (const n of [3, 4]) assert.equal(count({ part: '储气筒', along: 'z', side: '-y', size: [60, 60, 700], count: n }, names).status, 'unchecked');
  // A wrong direction in the record does not hide the named part.
  assert.deepEqual(count({ part: '长吊柱', along: 'x', side: '-y', count: 4 }, names), { status: 'differs', by: 'name', actual: 3, ids: [1, 2, 3] });
  // A photo of one side can show half of a symmetric set.
  assert.deepEqual(count({ part: '长吊柱' }, names), { status: 'unchecked', note: '6 in total, 3 on each side. Record side to compare' });
  assert.equal(count({ part: '长吊柱', count: 4 }, names).actual, 6);
});

test('a name with added words is compared with the closest set and says so', () => {
  const row = (labels: string[], part: string, n: number) =>
    checkReading(labels.map((_, i) => tube(i * 100, 0, 0, [10, 10, 10])), labels, { kind: 'count', part, count: n });
  const braces = [1, 2, 3, 4].map(i => '底部斜撑_0' + i).concat(['侧斜撑_左_01', '侧斜撑_右_01']);
  assert.deepEqual(row(braces, '底部对角斜撑', 3), { status: 'differs', by: 'name', actual: 4, ids: [1, 2, 3, 4], label: '底部斜撑' });
  assert.equal(row(braces, '侧面对角斜撑', 2).label, '侧斜撑');
  assert.equal(row(['左前侧支架', '左后侧支架', '右前侧支架', '右后侧支架'], '青色侧支架', 4).status, 'match');
  assert.equal(row(['底框左侧梁', '底框右侧梁'], '底框侧梁', 2).status, 'match');
  assert.equal(row(['bracket 1', 'bracket 2'], 'mounting bracket', 2).label, 'bracket');
  // Two equally close names, another last word, or an opposite position leave it open.
  for (const [labels, part] of [[['前立柱', '后立柱'], '长立柱'], [['滚轮轴@160', '滚轮轴@980'], '顶部滚轮支架'], [['上踏板'], '下踏板'], [['lamp'], 'M8 clamp bolt']] as const)
    assert.equal(row([...labels], part, labels.length).status, 'unchecked');
});

test('a photo position finds a mirrored model', () => {
  // Fans sit at +Y, so seen from them +X is on the left. Ears are three left, two right.
  const ear = (x: number, z: number) => tube(x, 0, z, [40, 20, 40]);
  const solids = [tube(-500, -50, 0, [1000, 100, 900]), tube(-300, 50, 300, [200, 60, 200]), tube(100, 50, 300, [200, 60, 200]),
    tube(400, 50, 700, [60, 90, 60]), tube(-460, 50, 100, [60, 90, 60]), ...[100, 400, 700].map(z => ear(500, z)), ...[200, 600].map(z => ear(-540, z))];
  const labels = ['芯体', '左风扇', '右风扇', '接管1', '接管2', ...[1, 2, 3, 4, 5].map(i => '安装耳' + i)];
  const check = (model: Solid[], part: string, n: number, at: string, facing = '风扇') => checkReading(model, labels, { kind: 'count', part, count: n, facing, at });
  const flipped = solids.map(b => ({ ...b, min: [-b.max[0], b.min[1], b.min[2]], max: [-b.min[0], b.max[1], b.max[2]] }));
  for (const [part, n, at] of [['接管', 1, 'top-left'], ['接管', 1, 'bottom-right'], ['安装耳', 3, 'left'], ['安装耳', 2, 'right']] as const) {
    assert.equal(check(solids, part, n, at).status, 'match');
    const wrong = check(flipped, part, n, at);
    assert.deepEqual([wrong.status, wrong.mirrored], ['differs', true]);
  }
  // A wrong number that is not on the other side either is no mirror.
  assert.deepEqual(check(solids, '安装耳', 4, 'left'), { status: 'differs', by: 'name', actual: 3, ids: [6, 7, 8] });
  // A pipe well behind the front ones can be hidden in the photo, so one or two are right.
  const rear = [...solids, tube(400, -240, 700, [60, 90, 60])], more = [...labels, '接管3'];
  for (const [n, status] of [[1, 'match'], [2, 'match'], [3, 'differs'], [0, 'differs']] as const)
    assert.equal(checkReading(rear, more, { kind: 'count', part: '接管', count: n, facing: '风扇', at: 'top-left' }).status, status);
  assert.match(check(solids, '接管', 1, 'top-left', '散热器').note!, /no component is named/);
  assert.match(check(solids, '接管', 1, 'top-left', '芯体').note!, /does not sit toward one side/);
  const above = [...solids, tube(-500, -50, 1100, [1000, 100, 40])];
  assert.match(checkReading(above, [...labels, '顶盖'], { kind: 'count', part: '接管', count: 1, facing: '顶盖', at: 'left' }).note!, /not fixed in a top view/);
  assert.equal(checkReading(solids, undefined, { kind: 'count', part: '接管', count: 1, facing: '风扇', at: 'top-left' }).note, 'components are unnamed');
});

test('real label styles keep separate components apart', () => {
  const row = (n: number) => Array.from({ length: n }, (_, i) => tube(i * 100, 0, 0, [10, 10, 10]));
  const check = (labels: string[], part: string, n: number) => checkReading(row(labels.length), labels, { kind: 'count', part, count: n });
  const plates = ['L', 'R'].flatMap(s => [1, 2].flatMap(i => [`端板_${s}_${i}`, `端板支脚_${s}_${i}`]));
  assert.deepEqual([check(plates, '端板', 4).status, check(plates, '端板', 8).actual], ['match', 4]);
  const bolts = [1, 2, 3, 4].map(i => '螺栓M8 ' + i).concat([5, 6].map(i => '螺栓M10 ' + i));
  assert.equal(check(bolts, '螺栓M8', 4).status, 'match');
  assert.equal(check(['motor', 'beam', 'frame'], 'M8', 1).status, 'unchecked');
  assert.equal(check(['近侧长立柱1', '近侧长立柱2', '近侧短立柱1', '立柱螺栓1'], '立柱', 3).status, 'match');
  // Two of three posts are not "the posts". The record has to say which kind.
  assert.deepEqual(check(['近侧长立柱1', '近侧长立柱2', '近侧短立柱1', '立柱螺栓1'], '立柱', 2), { status: 'unchecked', note: 'this name covers 近侧长立柱 ×2, 近侧短立柱' });
  assert.equal(check(['L支架_-1_+', 'L支架_-1_-', 'L支架_1_+', 'L支架_1_-'], 'L支架', 4).status, 'match');
  assert.deepEqual(check(['滑轨左', '滑轨右', '滑轨垫片左'], '滑轨', 4), { status: 'differs', by: 'name', actual: 2, ids: [1, 2] });
  assert.equal(check(['蒙皮螺栓(0, -370.0)', '蒙皮螺栓(0, 370.0)'], '蒙皮螺栓', 2).status, 'match');
  // A tube and its plug share one full name, so two posts are four solids.
  const pairs = [0, 0, 300, 300].map((x, i) => tube(x, 0, i % 2 * 100, [60, 60, 100]));
  for (const n of [2, 4]) assert.equal(checkReading(pairs, ['立柱 1', '立柱 1', '立柱 2', '立柱 2'], { kind: 'count', part: '立柱', count: n }).status, 'match');
  assert.equal(checkReading(pairs, ['立柱 1', '立柱 1', '立柱 2', '立柱 2'], { kind: 'count', part: '立柱', count: 3 }).actual, 2);
});

test('component names are listed once per set', () => {
  assert.deepEqual(nameSets(['side_post_left_0', 'side_post_left_1', 'bottom_skin', 'side_post_right_0', '螺栓M8 1', '螺栓M8 2', '大梁_左', '大梁_右', '滚轮@160', '滚轮@980']),
    ['side_post ×3', 'bottom_skin', '螺栓M8 ×2', '大梁 ×2', '滚轮 ×2']);
});

test('unnamed models are judged by size, and direction can only rule a count out', () => {
  assert.deepEqual(count({ size: [60, 700, 60], side: '-y' }), { status: 'match', by: 'size', actual: 3, ids: [1, 2, 3] });
  assert.equal(count({ size: [60, 300, 60], side: '-y' }).status, 'differs');
  for (const n of [3, 2, 5]) assert.deepEqual(count({ along: 'z', side: '-y', count: n }),
    { status: 'unchecked', note: 'components are unnamed, this direction has 3 of 60×60×700, 2 of 60×60×300' });
  assert.deepEqual(count({ along: 'z', side: '-y', count: 4 }).actual, [3, 2]);
  assert.equal(count({ along: 'xy' }).status, 'unchecked');
  assert.equal(count({}).status, 'unchecked');
  const slants = [tube(0, 0, 0, [500, 600, 40], [0.64, 0.768, 0]), tube(600, 0, 0, [500, 300, 40], [0.857, -0.514, 0])];
  assert.equal(checkReading(slants, undefined, { kind: 'count', part: '斜撑', count: 2, along: 'xy' }).status, 'unchecked');
  assert.equal(checkReading(slants, undefined, { kind: 'count', part: '斜撑', count: 3, along: 'xy' }).status, 'differs');
});

test('flush reports the worst member and beyond checks which side a part lies on', () => {
  const check = (reading: Omit<Reading, 'kind'> & { kind: 'flush' | 'beyond' }) => checkReading(frame, names, reading);
  assert.equal(check({ kind: 'flush', part: '近侧长吊柱', other: '近侧大梁', toward: '+z' }).status, 'match');
  assert.deepEqual(check({ kind: 'flush', part: '短角柱', other: '大梁', toward: '+z', side: '-y' }), { status: 'differs', deltaMm: -400, ids: [4, 5] });
  assert.equal(check({ kind: 'beyond', part: '长吊柱', other: '大梁', toward: '-y', side: '-y' }).status, 'match');
  assert.equal(check({ kind: 'beyond', part: '长吊柱', other: '大梁', toward: '+y', side: '-y' }).status, 'differs');
  // Both sides have their own outside, so a direction without a side means the side it points to.
  for (const toward of ['+y', '-y'] as const) assert.equal(check({ kind: 'beyond', part: '短角柱', other: '长吊柱螺栓', toward }).status, 'differs');
  assert.equal(check({ kind: 'beyond', part: '长吊柱', other: '大梁', toward: '-y' }).status, 'match');
  assert.deepEqual(check({ kind: 'flush', part: '侧面长吊柱顶面', other: '大梁顶部', toward: '+z' }), { status: 'match', label: '侧长吊柱' });
  assert.equal(check({ kind: 'flush', part: '长吊柱', other: '蒙皮', toward: '+z' }).status, 'unchecked');
  assert.equal(checkReading(frame, undefined, { kind: 'flush', part: '长吊柱', other: '大梁', toward: '+z' }).status, 'unchecked');
});

test('a named edit target resolves to one instance, or says why it cannot', () => {
  const pipe = (x: number, z: number) => tube(x, 0, z, [60, 180, 60], [0, 1, 0]);
  const solids = [pipe(-500, 600), pipe(-500, 600), pipe(500, 200), tube(-600, 0, 0, [1200, 20, 900], null)];
  const labels = ['接管1', '接管1管箍', '接管2', '面板'];
  // Seen from the back, screen left is +X. The mirrored model has no upper left pipe there.
  assert.deepEqual(locate(solids, labels, { part: '接管', view: 'front', at: 'top-left' }), { status: 'unique', ids: [1] });
  assert.equal(locate(solids, labels, { part: '接管', view: 'back', at: 'top-left' }).status, 'missing');
  assert.deepEqual(locate(solids, labels, { part: '接管1管箍', view: 'front', at: 'left' }), { status: 'unique', ids: [2] });
  // A single component is compared with the whole model. On the other side it is still the only candidate.
  assert.deepEqual(locate(solids, labels, { part: '接管1管箍', view: 'front', at: 'right' }),
    { status: 'unique', ids: [2], note: 'the only instance is not at that position' });
  const column = [tube(-600, 0, 0, [1200, 20, 900], null), pipe(-500, 100), pipe(-500, 600)];
  assert.deepEqual(locate(column, ['面板', '接管1', '接管2'], { part: '接管', view: 'front', at: 'top-left' }), { status: 'unique', ids: [3] });
  assert.equal(locate(column, ['面板', '接管1', '接管2'], { part: '接管', view: 'front', at: 'top-right' }).status, 'missing');
  assert.deepEqual(locate(solids, labels, { part: '接管', all: true }), { status: 'unique', ids: [1, 3] });
  assert.equal(locate(solids, labels, { part: '接管' }).status, 'ambiguous');
  assert.deepEqual(locate(solids, labels, { part: '接管2' }), { status: 'unique', ids: [3] });
  assert.equal(locate(solids, undefined, { part: '接管' }).status, 'unchecked');
  assert.equal(locate(solids, labels, { part: '气嘴' }).status, 'unchecked');

  // "Seen from the fan side" resolves from where the fan sits, not from a guessed front or back.
  const fans = [...solids, tube(-300, 30, 300, [200, 20, 200]), tube(100, 30, 300, [200, 20, 200])], faced = [...labels, '左风扇', '右风扇'];
  assert.deepEqual(locate(fans, faced, { part: '接管', facing: '风扇', at: 'top-right' }), { status: 'unique', ids: [1] });
  for (const view of [undefined, 'front'] as const)
    assert.deepEqual(locate(fans, faced, { part: '接管', facing: '风扇', at: 'top-left', ...(view && { view }) }),
      { status: 'missing', ids: [1, 3], note: 'nothing at that position, seen from the 风扇 side, which is the back view' });
  assert.equal(locate(fans, faced, { part: '接管', facing: '散热器', at: 'top-left' }).note, 'no component is named 散热器');
  assert.match(locate(fans, faced, { part: '接管', facing: '面板', at: 'top-left' }).note!, /does not sit toward one side/);

  const ends = [tube(-900, 0, 0, [10, 200, 200]), tube(890, 0, 0, [10, 200, 200]), tube(-950, 80, 80, [40, 40, 40]), tube(910, 80, 80, [40, 40, 40])];
  const both = ['护板1', '护板2', '气嘴1', '气嘴2'];
  const found = locate(ends, both, { part: '护板', near: '气嘴' });
  assert.equal(found.status, 'ambiguous');
  assert.match(found.note!, /both ends/);
  assert.deepEqual(locate(ends.slice(0, 3), both.slice(0, 3), { part: '护板', near: '气嘴' }), { status: 'unique', ids: [1] });
  assert.equal(locate(ends, both, { part: '护板', near: '阀' }).status, 'unchecked');
  // "Both plates at the nozzle end" is still unclear while nozzles sit at both ends.
  assert.equal(locate(ends, both, { part: '护板', near: '气嘴', all: true }).status, 'ambiguous');
  // The marked end can lie along a short side of the model.
  const wide = [tube(-500, -200, 0, [1000, 400, 20]), tube(-5, -195, 20, [10, 10, 60]), tube(-5, 185, 20, [10, 10, 60]), tube(-5, -200, 80, [10, 10, 10])];
  assert.deepEqual(locate(wide, ['底板', '护板1', '护板2', '气嘴'], { part: '护板', near: '气嘴' }), { status: 'unique', ids: [2] });
});

test('only bounded, known fields are accepted', () => {
  assert.ok(validReadings([{ kind: 'count', part: '柱', count: 3, side: '-y', along: 'xz', size: [1, 2, 3] }, { kind: 'flush', part: 'a', other: 'b', toward: '+z' },
    { kind: 'count', part: '接管', count: 1, facing: '风扇', at: 'top-left' }]));
  for (const extra of [{ at: 'left' }, { facing: '风扇' }, { facing: '风扇', at: 'middle' }]) assert.equal(validReadings([{ kind: 'count', part: 'a', count: 1, ...extra }]), false);
  assert.equal(validReadings([{ kind: 'flush', part: 'a', other: 'b', toward: '+z', facing: '风扇', at: 'left' }]), false);
  for (const bad of [null, [null], [{ kind: 'count', part: '柱' }], [{ kind: 'count', part: '', count: 1 }], [{ kind: 'count', part: 'a', count: 1.5 }],
    [{ kind: 'flush', part: 'a', other: 'b' }], [{ kind: 'beyond', part: 'a', toward: '+z' }], [{ kind: 'count', part: 'a', count: 1, side: 'left' }],
    [{ kind: 'count', part: 'a', count: 1, size: [1, 2] }], [{ kind: 'count', part: 'a', count: 1, path: '/x' }], [{ kind: 'near', part: 'a' }],
    Array(13).fill({ kind: 'count', part: 'a', count: 1 })]) assert.equal(validReadings(bad), false);
  assert.ok(validTarget({ part: '接管', view: 'back', at: 'top-left' }) && validTarget({ part: '接管', facing: '风扇', at: 'top-left' }) && validTarget({ part: '护板', near: '气嘴', all: true }));
  for (const bad of [null, [], {}, { part: 'a', at: 'left' }, { part: 'a', view: 'iso' }, { part: 'a', view: 'front', at: 'middle' }, { part: 'a', near: 3 }, { part: 'a', all: 'yes' }, { part: 'a', x: 1 }])
    assert.equal(validTarget(bad), false);
});
