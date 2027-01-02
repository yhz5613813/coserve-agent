import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { FaceRegion, selectionScope } from '../src/scene/region-pick.js';
import { CadRenderer, type Selection } from '../src/scene/renderer.js';

function occurrence(componentId?: string) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 4, 6));
  mesh.name = 'repeat';
  mesh.userData = { ownerComponentId: componentId, assembly_group: 'group',
    step: { meshIndex: 8, faces: Array.from({ length: 6 }, (_, i) => ({ first: 2 * i, last: 2 * i + 1 })) } };
  mesh.position.x = 500;
  mesh.updateMatrixWorld();
  return mesh;
}

test('visible box additions, overlap, individual toggles and mesh removal retain only surviving evidence', () => {
  const region = new FaceRegion();
  const a = { mesh: 0, face: 1 }, b = { mesh: 1, face: 1 }, c = { mesh: 1, face: 2 };
  region.add([a], 'click');
  region.add([a, b, c], 'box');
  assert.deepEqual(region.faces, [a, b, c]);
  region.add([b], 'click');
  assert.equal(region.boxed, true);
  region.refineMesh(1, 'remove');
  assert.deepEqual(region.faces, [a]);
  assert.equal(region.boxed, false);
  region.clear();
  assert.equal(region.size, 0);
});

test('refining a box rebuilds highlights and quote data from surviving faces across the full selection', () => {
  const meshes = Array.from({ length: 14 }, (_, i) => occurrence('part-' + i));
  const measurementFrames = new Map(meshes.map((m, i) => [m.uuid, new THREE.Matrix4().makeTranslation(i * 10, 0, 0)]));
  const region = new FaceRegion(), highlight = new THREE.Group(), picks: Selection[] = [];
  const renderer: CadRenderer = Object.assign(Object.create(CadRenderer.prototype), {
    meshes, measurementFrames, region, highlight, onPick: (s: Selection) => picks.push(s),
  });
  const target = [{ mesh: 2, face: 0 }, { mesh: 2, face: 1 }];
  region.add([...meshes.map((_, mesh) => ({ mesh, face: 0 })), target[1]], 'box');
  renderer.refineSelectedMesh(0, region.faces, 'remove');
  assert.equal(picks[0].meshId, meshes[1].uuid);
  assert.equal(picks[0].scope?.meshCount, 13);
  assert.equal(picks[0].scope?.meshes.length, 12);
  assert.equal(highlight.children.length, 14);

  renderer.refineSelectedMesh(2, picks[0].feature!.faces, 'keep-only');
  assert.deepEqual(picks[1].feature?.faces, target);
  assert.equal(picks[1].meshId, meshes[2].uuid);
  assert.deepEqual(picks[1].scope, selectionScope(meshes, measurementFrames, target, true));
  assert.equal(picks[1].triangles, 4);
  assert.equal(highlight.children.length, 2);

  region.add([target[0]], 'click');
  renderer['showRegion']();
  assert.equal(picks[2].feature, undefined);
  assert.equal(picks[2].cadFace?.index, 1);
  assert.deepEqual(picks[2].scope?.boundsMm, [19, -2, -3, 19, 2, 3]);
});

test('same source mesh in several placements uses selected surfaces, original frames and explicit owner IDs', () => {
  const meshes = [occurrence('a'), occurrence('a'), occurrence('b')];
  const frames = new Map(meshes.map((m, i) => [m.uuid, new THREE.Matrix4().makeTranslation(i * 10, 0, 0)]));
  const scope = selectionScope(meshes, frames, meshes.map((_, mesh) => ({ mesh, face: 0 })), true);
  assert.equal(scope.componentCount, 2);
  assert.equal(scope.meshCount, 3);
  assert.equal(scope.boxDepth, 'visible');
  assert.equal(scope.mixed, true);
  assert.deepEqual(scope.boundsMm, [1, -2, -3, 21, 2, 3]);
  assert.deepEqual(scope.meshes[1], { mesh: 1, meshIndex: 8, componentId: 'a', group: 'group',
    name: 'repeat', faceCount: 1, boundsMm: [11, -2, -3, 11, 2, 3] });
});

test('unidentified meshes never imply components, even outside the sample', () => {
  const meshes = Array.from({ length: 13 }, (_, i) => occurrence(i < 12 ? 'a' : undefined));
  const frames = new Map(meshes.map((m, i) => [m.uuid, new THREE.Matrix4().makeTranslation(i * 10, 0, 0)]));
  const scope = selectionScope(meshes, frames, meshes.map((_, mesh) => ({ mesh, face: 0 })));
  assert.equal(scope.meshes.length, 12);
  assert.equal(scope.componentCount, undefined);
  assert.equal(scope.truncated, true);
  assert.equal(scope.faceCount, 13);
  assert.equal(scope.boundsMm[3], 121);
  const single = selectionScope(meshes, frames, [{ mesh: 12, face: 1 }]);
  assert.equal(single.componentCount, undefined);
  assert.equal(single.mixed, false);
  assert.equal(single.truncated, false);
  assert.equal(single.boxDepth, undefined);
});
