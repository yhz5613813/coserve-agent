import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { Group } from 'three';
import { renderToStaticMarkup } from 'react-dom/server';
import { SelectionInspection } from '../src/components/SelectionInspection';
import { inspectionTarget, projectedGap } from '../src/scene/selection-inspection';
import { CadRenderer, type MeshInfo, type Selection } from '../src/scene/renderer';

const meshes: MeshInfo[] = ['a', 'a', 'b'].map((componentId, i) => ({
  id: String(i), name: 'repeat', group: 'same', componentId, visible: true, triangles: 12,
  boundsMm: [0, 0, i * 10, 5, 8, i * 10 + 2],
}));
const pick: Selection = { meshId: '0', name: 'repeat', bounds: [5, 8, 999], triangles: 12 };

test('mounted inspection retains A through hiding and isolating B, then resets on reload', async t => {
  const { window } = new JSDOM('<main></main>');
  const { document } = window;
  for (const [key, value] of Object.entries({ window, document, IS_REACT_ACT_ENVIRONMENT: true })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else Reflect.deleteProperty(globalThis, key); });
  }
  const { createRoot } = await import('react-dom/client');
  const host = document.querySelector('main')!, root = createRoot(host);
  let rows = meshes.map(m => ({ ...m, componentId: m.id }));
  let selected: Selection | null = pick;
  const clear = () => { selected = null; };
  const engine: CadRenderer = Object.assign(Object.create(CadRenderer.prototype), {
    meshes: rows.map(m => ({ uuid: m.id, visible: true })), region: new Map(), highlight: new Group(), onPick: clear,
  });
  const apply = (flags: Map<string, boolean>, keep?: boolean) => {
    if (engine.setVisibility(flags, keep)) rows = rows.map(m => ({ ...m, visible: flags.get(m.id) ?? m.visible }));
  };
  const render = () => act(async () => root.render(createElement(SelectionInspection, {
    key: rows[0].id, meshes: rows, pick: selected, apply, clear,
  })));
  const click = async (text: string) => {
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === text)!.click());
    await render();
  };
  try {
    await render();
    await click('设为 A');
    selected = { ...pick, meshId: '1' };
    await render();
    await click('隐藏');
    assert.equal(rows[1].visible, false);
    assert.match(host.textContent!, /A \[0, 2\] mm/);
    selected = { ...pick, meshId: '2' };
    await render();
    assert.match(host.textContent!, /投影间隔 ≈ 18 mm/);
    await click('仅显示');
    assert.deepEqual(rows.map(m => m.visible), [false, false, true]);
    assert.match(host.textContent!, /投影间隔 ≈ 18 mm/);
    assert.equal(inspectionTarget(rows, pick), undefined);
    await click('恢复显示');
    assert.ok(rows.every(m => m.visible));
    assert.match(host.textContent!, /A \[0, 2\] mm/);
    rows = rows.map(m => ({ ...m, id: 'new-' + m.id }));
    selected = { ...pick, meshId: rows[2].id };
    await render();
    assert.match(host.textContent!, /设为 A/);
    assert.doesNotMatch(host.textContent!, /清除 A|投影间隔/);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});

test('whole occurrence spans all of its meshes, excludes namesakes and ignores displayed bounds', () => {
  const target = inspectionTarget(meshes, pick)!;
  assert.deepEqual([...target.ids], ['0', '1']);
  assert.deepEqual(target.bounds, [0, 0, 0, 5, 8, 12]);
  assert.equal(inspectionTarget(meshes, { ...pick, meshId: 'obsolete' }), undefined);
  assert.equal(inspectionTarget(meshes, { ...pick, triangle: 0 })?.bounds, undefined);
  assert.equal(inspectionTarget(meshes.map((m, i) => ({ ...m, visible: i !== 1 })), pick)?.bounds, undefined);
  const html = renderToStaticMarkup(createElement(SelectionInspection, { meshes, pick, apply() {}, clear() {} }));
  for (const text of ['仅显示', '隐藏', '设为 A', '整体跨度 ≈ 12 mm [0, 12]']) assert.ok(html.includes(text));
});

test('a region uses all picked meshes for visibility and only picked surfaces for projection', () => {
  const rows = Array.from({ length: 15 }, (_, i) => ({ ...meshes[0], id: String(i), componentId: undefined }));
  const faces = rows.slice(0, 14).map((_, mesh) => ({ mesh, face: 1 }));
  const boundsMm = [0, 0, 4, 1, 1, 4];
  const region = { ...pick, feature: { name: 'faces', faces }, scope: { faceCount: 14, meshCount: 14, mixed: true, truncated: true, meshes: [], boundsMm } };
  const target = inspectionTarget(rows, region)!;
  assert.deepEqual([...target.ids], rows.slice(0, 14).map(m => m.id));
  assert.deepEqual(target.bounds, boundsMm);
  assert.equal(inspectionTarget(rows, { ...region, feature: undefined }), undefined);
  rows[13].visible = false;
  assert.equal(inspectionTarget(rows, region), undefined);
});

test('separation uses facing extrema on the chosen axis and withholds ambiguous clearance', () => {
  const a = [0, 1, -9, 10, 2, -5], b = [1, 2, 3, 3, 4, 8];
  assert.deepEqual(projectedGap(a, b, 2), { lower: 'A', upper: 'B', from: -5, to: 3 });
  assert.deepEqual(projectedGap(b, a, 2), { lower: 'B', upper: 'A', from: -5, to: 3 });
  assert.equal(projectedGap(a, b, 0), undefined);
  assert.equal(projectedGap(a, b, 1), undefined);
  assert.equal(projectedGap(a, a, 2), undefined);
});
