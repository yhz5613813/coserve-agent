import * as THREE from 'three';
import type { StepEvidence } from './step';
import type { SelectionScope } from '../../shared/viewport';

export type FaceRef = { mesh: number; face: number };

/** Keep provenance on the picked face, never on a mesh or on the current tool mode. */
export class FaceRegion {
  private entries = new Map<string, { ref: FaceRef; boxed: boolean }>();
  get size() { return this.entries.size; }
  get faces() { return Array.from(this.entries.values(), entry => entry.ref); }
  get boxed() {
    for (const entry of this.entries.values()) if (entry.boxed) return true;
    return false;
  }
  clear() { this.entries.clear(); }
  add(faces: FaceRef[], origin: 'click' | 'box' | 'body' | 'feature') {
    for (const ref of faces) {
      const key = ref.mesh + ':' + ref.face;
      if (!this.entries.has(key)) this.entries.set(key, { ref, boxed: origin === 'box' });
      else if (origin === 'click') this.entries.delete(key);
    }
  }
  /** Filter all selected faces, including meshes beyond the displayed summary. */
  refineMesh(mesh: number, action: 'remove' | 'keep-only') {
    for (const [key, entry] of this.entries) {
      const matches = entry.ref.mesh === mesh;
      if (action === 'remove' ? matches : !matches) this.entries.delete(key);
    }
  }
}

/** Selected STEP triangles in the original model frame, including assembly placement but excluding explode. */
export function selectionScope(meshes: THREE.Mesh[], frames: Map<string, THREE.Matrix4>, faces: FaceRef[], boxed = false): SelectionScope {
  const rows = new Map<number, { box: THREE.Box3; faceCount: number }>();
  const point = new THREE.Vector3(), total = new THREE.Box3();
  for (const { mesh, face } of faces) {
    const target = meshes[mesh], geometry = target.geometry;
    const { first, last } = (target.userData.step as StepEvidence).faces[face];
    const frame = frames.get(target.uuid)!, position = geometry.getAttribute('position');
    let row = rows.get(mesh);
    if (!row) rows.set(mesh, row = { box: new THREE.Box3(), faceCount: 0 });
    row.faceCount++;
    for (let i = first * 3; i < (last + 1) * 3; i++)
      row.box.expandByPoint(point.fromBufferAttribute(position, geometry.index!.getX(i)).applyMatrix4(frame));
  }
  const bounds = (box: THREE.Box3) => [...box.min.toArray(), ...box.max.toArray()].map(n => Number(n.toFixed(4)));
  const components = new Set<string>();
  let identified = true;
  const summary: SelectionScope['meshes'] = [];
  for (const [mesh, { box, faceCount }] of rows) {
    const { name, userData } = meshes[mesh];
    const componentId: string | undefined = userData.ownerComponentId;
    if (componentId) components.add(componentId);
    else identified = false;
    total.union(box);
    if (summary.length < 12) summary.push({ mesh, meshIndex: (userData.step as StepEvidence).meshIndex, name,
      group: (userData.componentName ?? userData.assembly_group) as string | undefined, componentId, faceCount, boundsMm: bounds(box) });
  }
  return { faceCount: faces.length, meshCount: rows.size, ...(identified && { componentCount: components.size }),
    boundsMm: bounds(total), mixed: rows.size > 1, truncated: rows.size > summary.length || faces.length > 96,
    ...(boxed && { boxDepth: 'visible' as const }), meshes: summary };
}

/** Draw a depth-tested face ID pass. Black geometry still occludes selectable faces. */
export function visibleRegion(renderer: THREE.WebGLRenderer, camera: THREE.Camera, meshes: THREE.Mesh[], box: THREE.Box2) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0);
  const ids: FaceRef[] = [];
  const material = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, toneMapped: false });
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const rect = renderer.domElement.getBoundingClientRect();
  const x = Math.max(0, Math.floor((box.min.x - rect.left) * size.x / rect.width));
  const y = Math.max(0, Math.floor((rect.bottom - box.max.y) * size.y / rect.height));
  const w = Math.min(size.x, Math.ceil((box.max.x - rect.left) * size.x / rect.width)) - x;
  const h = Math.min(size.y, Math.ceil((rect.bottom - box.min.y) * size.y / rect.height)) - y;
  if (w <= 0 || h <= 0) return [];
  const target = new THREE.WebGLRenderTarget(size.x, size.y);
  target.scissor.set(x, y, w, h);
  target.scissorTest = true;
  const previous = renderer.getRenderTarget();
  const geometries: THREE.BufferGeometry[] = [];
  try {
    meshes.forEach((m, mesh) => {
      if (!m.visible) return;
      const source = new THREE.BufferGeometry().setAttribute('position', m.geometry.getAttribute('position'));
      source.setIndex(m.geometry.index);
      const geometry = source.index ? source.toNonIndexed() : source;
      geometries.push(geometry);
      const colors = new Uint8Array(geometry.getAttribute('position').count * 3);
      const step = m.userData.step as StepEvidence | undefined;
      if (m.userData.packageMesh?.selectable !== false) step?.faces.forEach(({ first, last }, face) => {
        const id = ids.push({ mesh, face });
        for (let i = first * 9; i < (last + 1) * 9; i += 3) {
          colors[i] = id; colors[i + 1] = id >> 8; colors[i + 2] = id >> 16;
        }
      });
      geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3, true));
      const copy = new THREE.Mesh(geometry, material);
      copy.matrixAutoUpdate = false;
      copy.matrix.copy(m.matrixWorld);
      scene.add(copy);
    });
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    const pixels = new Uint8Array(w * h * 4);
    renderer.readRenderTargetPixels(target, x, y, w, h, pixels);
    const found = new Set<FaceRef>();
    for (let i = 0; i < pixels.length; i += 4) {
      const id = pixels[i] | pixels[i + 1] << 8 | pixels[i + 2] << 16;
      if (id) found.add(ids[id - 1]);
    }
    return [...found];
  } finally {
    renderer.setRenderTarget(previous);
    geometries.forEach(g => g.dispose());
    material.dispose();
    target.dispose();
  }
}
