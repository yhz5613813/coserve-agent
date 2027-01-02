import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { connectedFaces } from '../src/scene/body-pick.js';
import { FaceRegion } from '../src/scene/region-pick.js';
import { CadRenderer, type Selection } from '../src/scene/renderer.js';

// Each cube repeats positions across STEP faces. The two cubes touch at one vertex.
function cubes() {
  const a = new THREE.BoxGeometry(2, 2, 2), b = a.clone().translate(2, 2, 2);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([...a.attributes.position.array, ...b.attributes.position.array], 3));
  geometry.setIndex([...a.index!.array, ...Array.from(b.index!.array, i => i + a.attributes.position.count)]);
  const faces = Array.from({ length: 12 }, (_, i) => ({ first: 2 * i, last: 2 * i + 1 }));
  faces.splice(2, 0, { first: 4, last: 3 });
  return { geometry, faces };
}

test('body pick preserves original face numbering and separates point-touching shells', () => {
  const { geometry, faces } = cubes();
  assert.deepEqual(connectedFaces(geometry, faces, 5), [0, 1, 3, 4, 5, 6]);
  assert.deepEqual(connectedFaces(geometry, faces, 7), [7, 8, 9, 10, 11, 12]);
});

test('a non-manifold contact does not join all incident faces', () => {
  const geometry = new THREE.BufferGeometry().setIndex([0, 1, 2, 1, 0, 3, 0, 1, 4]);
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0, 0,0,1, 0,-1,0], 3));
  const faces = [0, 1, 2].map(first => ({ first, last: first }));
  assert.deepEqual(connectedFaces(geometry, faces, 1), [1]);
});

test('the renderer quotes only the hit occurrence with local bounds, world hit and all shell faces', () => {
  const { geometry, faces } = cubes();
  const mesh = new THREE.Mesh(geometry);
  mesh.position.set(10, 20, 30);
  mesh.userData.step = { meshIndex: 8, faces, sourceHash: 'b'.repeat(64), units: 'mm' };
  mesh.userData.ownerComponentId = 'part-2';
  const picks: Selection[] = [];
  const highlight = new THREE.Group();
  const renderer: CadRenderer = Object.assign(Object.create(CadRenderer.prototype), {
    meshes: [mesh.clone(), mesh], highlight, region: new FaceRegion(), onPick: (s: Selection) => picks.push(s),
    measurementFrames: new Map([[mesh.uuid, new THREE.Matrix4().makeTranslation(10, 20, 30)]]),
  });
  renderer['selectBody']({ mesh: 1, face: 0 }, new THREE.Vector3(11, 20, 30));
  const picked = picks[0];
  assert.equal(picked.meshId, mesh.uuid);
  assert.equal(picked.cadFace, undefined);
  assert.deepEqual(picked.feature?.faces, [0, 1, 3, 4, 5, 6].map(face => ({ mesh: 1, face })));
  assert.deepEqual(picked.body, { method: 'edge-connected', mesh: 1, meshIndex: 8, componentId: 'part-2',
    sourceHash: 'b'.repeat(64), seedFace: 0, faceCount: 6, localPointMm: [1, 0, 0], localBoundsMm: [-1, -1, -1, 1, 1, 1] });
  assert.deepEqual(picked.point, [11, 20, 30]);
  assert.deepEqual(picked.scope?.boundsMm, [9, 19, 29, 11, 21, 31]);
  assert.equal(picked.scope?.componentCount, 1);
  assert.equal(picked.triangles, 12);
  assert.deepEqual(picked.bounds, [2, 2, 2]);
  assert.equal(highlight.children.length, 1);
  assert.deepEqual(new THREE.Box3().setFromObject(highlight).min.toArray(), [9, 19, 29]);
});
