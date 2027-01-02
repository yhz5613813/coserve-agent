import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReviewAnchor } from '../shared/types';
import { StageScale } from '../src/components/Stage';
import { SelectionProperties } from '../src/components/SelectionProperties';
import { featureTree, localFeatures } from '../src/scene/feature-regions';
import { pickedFace, sameFace, sameTarget, surfaceExtrema } from '../src/components/face-feedback';
import { fieldColor } from '../src/scene/solid-field';
import { faceForTriangle } from '../src/scene/step';

test('mark address follows traversal order even when STEP mesh numbers differ', () => {
  const cadFace = faceForTriangle({ meshIndex: 9, sourceHash: 'a', importer: 'occt-import-js@0.0.23', units: 'mm', quality: 'fine', faces: [{ first: 0, last: 4 }] }, 3);
  const meshes = ['a', 'b'].map(id => ({ id, name: id, triangles: 5, visible: true }));
  const selection = { meshId: 'b', name: 'b', triangles: 5, bounds: [], cadFace };
  assert.ok(sameFace({ mesh: 1, face: 0 }, pickedFace(meshes, selection)));
  assert.equal(pickedFace([], selection), undefined);
  assert.equal(pickedFace(meshes, { ...selection, cadFace: undefined }), undefined);
});

test('a common surface type does not hide a multi-mesh selection or its recovery control', () => {
  const faces = [{ mesh: 0, face: 1 }, { mesh: 1, face: 1 }];
  const regionContext = localFeatures(featureTree([], new Map([['平面', faces]])), [], new Set(['0:1', '1:1']));
  const boundsMm = [0, 0, 0, 2, 3, 4];
  const scope = { mixed: true, faceCount: 2, meshCount: 2, boundsMm, truncated: false,
    meshes: faces.map(({ mesh }) => ({ mesh, name: 'copy', meshIndex: 0, faceCount: 1, boundsMm })) };
  const selection = { name: '2 个网格 · 2 面', meshId: 'a', bounds: [2, 3, 4], triangles: 4, scope, regionContext };
  const props = { selectFace: () => false, pinSlot() {}, reveal() {}, close() {}, refineMesh() {} };
  const html = renderToStaticMarkup(createElement(SelectionProperties, { ...props, selection }));
  assert.ok(html.includes(selection.name));
  assert.ok(html.includes('移除误选网格'));
  const boxed = renderToStaticMarkup(createElement(SelectionProperties, { ...props,
    selection: { ...selection, scope: { ...scope, boxDepth: 'visible' } } }));
  assert.ok(boxed.includes(selection.name));
  assert.ok(boxed.includes('<span>调整选区</span>'));
});

test('annotations follow a STEP face across triangles but never across revisions or profiles', () => {
  const a: ReviewAnchor = { file: 'a.step', meshKey: 'mesh/0', name: 'a', sourceHash: 'sha256:1', profile: 'standard', bounds: [], kind: 'step-face', faceIndex: 0, triangleIndex: 0 };
  assert.ok(sameTarget(a, { ...a, triangleIndex: 5 }));
  for (const delta of [{ sourceHash: 'sha256:2' }, { profile: 'draft' }, { meshKey: 'mesh/1' }, { faceIndex: 1 }, { file: 'b.step' }]) assert.equal(sameTarget(a, { ...a, ...delta }), false);
  assert.equal(sameTarget({ ...a, kind: 'triangle' }, { ...a, kind: 'triangle', triangleIndex: 1 }), false);
});

test('surface extrema exclude interior nodes and preserve negative temperatures', () => {
  assert.deepEqual(surfaceExtrema([3, 1, 2], new Float32Array([120, -5, 0, 12])), { low: 1, high: 3 });
  assert.deepEqual(surfaceExtrema([2, 1, 0], [1, 1, 1]), { low: 2, high: 2 });
});

test('legend matches the solver display palette in order', () => {
  const html = renderToStaticMarkup(createElement(StageScale, { low: '-5 °C', high: '12 °C' }));
  assert.deepEqual(html.match(/#[0-9a-f]{6}/g), Array.from({ length: 18 }, (_, i) => '#' + fieldColor((i + .5) / 18).getHexString()));
});
