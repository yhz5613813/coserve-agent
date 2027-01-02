import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { stepScene, type StepResult } from '../src/scene/step.js';

test('linear STEP face colors override the part and unstyled triangles keep studio metal', () => {
  const part = {
    name: 'panel',
    attributes: { position: { array: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0] } },
    index: { array: [0, 1, 2, 0, 2, 3] },
    brep_faces: [{ first: 0, last: 0, color: [0.5, 0.25, 0.125] }, { first: 1, last: 1, color: null }],
  };
  const result: StepResult = {
    success: true, root: { name: '', meshes: [0, 1], children: [] },
    meshes: [{ ...part, color: [0.125, 0.25, 0.5] }, { ...part, name: 'plain' }],
  };
  const scene = stepScene(result, 'a'.repeat(64));
  const colors = (name: string) => {
    const mesh = scene.getObjectByName(name);
    assert.ok(mesh instanceof THREE.Mesh);
    const geometry: THREE.BufferGeometry = mesh.geometry;
    return geometry.groups.map(({ materialIndex = 0 }) => mesh.material[materialIndex].color.getHexString());
  };
  assert.deepEqual(colors('panel'), ['bc8963', '6389bc']);
  assert.deepEqual(colors('plain'), ['bc8963', 'b4c8d4']);
});
