import * as THREE from 'three';
import type { StepFace } from './step';

const shells = new WeakMap<THREE.BufferGeometry, Int32Array>();

/** STEP triangulation duplicates vertices across faces. Match exact boundary segments,
 * excluding point contacts and ambiguous edges incident to more than two faces.
 * @param geometry - Indexed preview geometry of one STEP mesh.
 * @param faces - Original face ranges, including empty ranges.
 * @param seed - Displayed face hit by the pointer.
 * @returns Mesh-local face numbers in the same edge-connected shell.
 */
export function connectedFaces(geometry: THREE.BufferGeometry, faces: StepFace[], seed: number) {
  let labels = shells.get(geometry);
  if (!labels) {
    labels = shellLabels(geometry, faces);
    shells.set(geometry, labels);
  }
  const selected: number[] = [];
  for (let i = 0; i < labels.length; i++) if (labels[i] === labels[seed]) selected.push(i);
  return selected;
}

function shellLabels(geometry: THREE.BufferGeometry, faces: StepFace[]) {
  const position = geometry.getAttribute('position'), index = geometry.index!.array;
  const point = (i: number) => [position.getX(i), position.getY(i), position.getZ(i)].join(',');
  const owners = new Map<string, number[]>();
  const parent = Int32Array.from(faces, (_, i) => i);
  function root(i: number) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  faces.forEach(({ first, last }, face) => {
    // Cancel internal diagonals by vertex index before comparing positions across faces.
    const rim = new Set<number>();
    for (let i = first * 3; i < (last + 1) * 3; i += 3) {
      for (let k = 0; k < 3; k++) {
        const a = index[i + k], b = index[i + (k + 1) % 3];
        const key = Math.min(a, b) * position.count + Math.max(a, b);
        if (!rim.delete(key)) rim.add(key);
      }
    }
    for (const key of rim) {
      const a = point(Math.floor(key / position.count)), b = point(key % position.count);
      if (a === b) continue;
      const edge = a < b ? a + '/' + b : b + '/' + a;
      const list = owners.get(edge);
      if (list) list.push(face);
      else owners.set(edge, [face]);
    }
  });
  for (const list of owners.values()) {
    if (list.length === 2) parent[root(list[1])] = root(list[0]);
  }
  return parent.map((_, i) => root(i));
}

/** Build one overlay for all selected faces in the imported mesh's coordinate frame.
 * @param geometry - Indexed STEP geometry.
 * @param faces - Selected triangle ranges.
 * @returns Independent geometry whose bounds exclude other shells.
 */
export function bodySurface(geometry: THREE.BufferGeometry, faces: StepFace[]) {
  const position = geometry.getAttribute('position'), index = geometry.index!.array;
  const triangles = faces.reduce((sum, f) => sum + f.last - f.first + 1, 0);
  const vertices = new THREE.BufferAttribute(new Float32Array(triangles * 9), 3);
  let corner = 0;
  for (const { first, last } of faces) {
    for (let i = first * 3; i < (last + 1) * 3; i++) {
      const v = index[i];
      vertices.setXYZ(corner++, position.getX(v), position.getY(v), position.getZ(v));
    }
  }
  const surface = new THREE.BufferGeometry().setAttribute('position', vertices);
  surface.computeBoundingBox();
  surface.computeVertexNormals();
  return surface;
}
