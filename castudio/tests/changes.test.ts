import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { changedFaces, faceInBox, facesOfEdit, facesToEdit, modelTolerance, readFaces, type FaceMesh } from '../src/scene/changes';

/** A plate with a round hole: six planar sides and the hole wall, with exact vertices and normals as the STEP importer gives them. */
function plate(width: number, depth: number, height: number, hole: number): FaceMesh[] {
  const box = new THREE.BoxGeometry(width, depth, height).translate(0, 0, height / 2);
  const wall = new THREE.CylinderGeometry(hole / 2, hole / 2, height, 24, 1, true).rotateX(Math.PI / 2).translate(0, 0, height / 2);
  const positions: number[] = [], normals: number[] = [], index: number[] = [], faces: { first: number; last: number }[] = [];
  const add = (geometry: THREE.BufferGeometry, from: number, count: number) => {
    const first = index.length / 3, base = positions.length / 3;
    if (!from) { positions.push(...geometry.attributes.position.array); normals.push(...geometry.attributes.normal.array); }
    const start = from ? base - geometry.attributes.position.count : base;
    for (let i = 0; i < count; i++) index.push(start + geometry.index!.array[from + i]);
    faces.push({ first, last: index.length / 3 - 1 });
  };
  for (let side = 0; side < 6; side++) add(box, side * 6, 6);
  add(wall, 0, wall.index!.count);
  return [{ positions, normals, index, faces }];
}
const compare = (a: FaceMesh[], b: FaceMesh[]) => {
  const tolerance = Math.max(modelTolerance(a), modelTolerance(b)), before = readFaces(a, tolerance), after = readFaces(b, tolerance);
  return { tolerance, before, after, changed: changedFaces(after, before, tolerance) };
};

test('a wider plate lights only the two sides that moved, not the faces trimmed longer', () => {
  const { changed, before, after, tolerance } = compare(plate(80, 60, 8, 12), plate(95, 60, 8, 12));
  assert.deepEqual(changed.map(face => face.face), [0, 1]);
  const shown = facesOfEdit({ from: 80, to: 95 }, changed, after, before, tolerance);
  assert.deepEqual(shown.map(face => face.face), [0, 1]);
});

test('a resized hole is found by its diameter and by its radius', () => {
  const { changed, before, after, tolerance } = compare(plate(80, 60, 8, 12), plate(80, 60, 8, 15));
  assert.deepEqual(changed.map(face => [face.face, face.surface.kind]), [[6, 'cylinder']]);
  for (const [from, to] of [[12, 15], [6, 7.5]]) assert.equal(facesOfEdit({ from, to }, changed, after, before, tolerance)[0]?.face, 6);
});

test('a value the geometry does not show names no face, and equal models have no changes', () => {
  const { changed, before, after, tolerance } = compare(plate(80, 60, 8, 12), plate(80, 60, 10, 12));
  assert.deepEqual(changed.map(face => face.face), [4]);
  assert.deepEqual(facesOfEdit({ from: 3, to: 10 }, changed, after, before, tolerance), [], 'the old model had nothing measuring 3 mm');
  assert.deepEqual(facesOfEdit({ from: 8, to: 11 }, changed, after, before, tolerance), []);
  assert.deepEqual(compare(plate(80, 60, 8, 12), plate(80, 60, 8, 12)).changed, []);
});

test('before a rebuild the faces that measure the old value are found, unless several directions measure it', () => {
  const find = (mesh: FaceMesh[], label: string, from: number) => { const tolerance = modelTolerance(mesh); return facesToEdit({ name: 'p', label, from }, readFaces(mesh, tolerance), tolerance).map(face => face.face); };
  assert.deepEqual(find(plate(80, 60, 8, 12), '宽度', 80), [0, 1]);
  assert.deepEqual(find(plate(80, 60, 12, 24), '厚度', 12), [4, 5], 'a hole of 12 mm radius is no thickness');
  assert.deepEqual(find(plate(80, 60, 24, 24), '孔径', 24), [6], 'a 24 mm thickness is no bore');
  assert.deepEqual(find(plate(60, 60, 8, 12), '宽度', 60), [], 'width and depth both measure 60 mm');
});

test('a hole is a cylinder even when the importer averaged its normals', () => {
  const [mesh] = plate(80, 60, 8, 24), normals = [...mesh.normals as number[]], wall = mesh.faces.at(-1)!;
  for (const id of new Set((mesh.index as number[]).slice(wall.first * 3, wall.last * 3 + 3))) {
    const turn = (id % 2 ? 1 : -1) * 0.02, [x, y] = [normals[id * 3], normals[id * 3 + 1]];
    normals[id * 3] = x * Math.cos(turn) - y * Math.sin(turn); normals[id * 3 + 1] = x * Math.sin(turn) + y * Math.cos(turn);
  }
  const surface = readFaces([{ ...mesh, normals }]).at(-1)!.surface;
  assert.equal(surface.kind, 'cylinder');
  assert.ok(surface.kind === 'cylinder' && Math.abs(surface.radius - 12) < 1e-3);
});

test('a checked face is found by its bounding box only when one face has it', () => {
  const faces = readFaces(plate(80, 60, 8, 24)), box = { min: [-12, -12, 0], max: [12, 12, 8], size: [24, 24, 8] };
  assert.equal(faceInBox(faces, box)?.face, 6);
  assert.equal(faceInBox([...faces, faces[6]], box), undefined);
});
