import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { StudioGrid, studioEnvironment } from './studio-look';
import { faceForTriangle, type CadFaceSelection, type StepEvidence } from './step';
import { explodeMeshes } from './explode';
import { coveredArea } from './free-area';
import { morphStarts, reportMorph, type MorphShape } from './morph';
import type { FaceMesh } from './changes';
import type { PackageMesh } from './package';
import type { ReviewAnchor } from '../../shared/types';
import { resolveReview, type PreviewIdentity } from './review-selection';
import { metricInput } from './metric-input';
import { measureInWorker } from './measure';
import type { ViewportState } from '../../shared/viewport';

/** View direction, distance relative to a fitted view and target relative to the model centre in model radii. */
export type Stance = { direction: [number, number, number]; zoom: number; pan: [number, number, number] };
/** Camera distance per model radius that fits the model into the 34° view. */
const fitDistance = 1.04 / Math.sin(THREE.MathUtils.degToRad(17));

export type MeshInfo = { id: string; name: string; triangles: number; visible: boolean; group?: string; faceCount?: number; units?: 'mm' };
export type Selection = { meshId: string; name: string; triangle?: number; point?: number[]; bounds: number[]; triangles: number; cadFace?: CadFaceSelection; faceCount?: number; units?: 'mm'; sourceHash?: string; packageMesh?: PackageMesh; review?: Omit<ReviewAnchor, 'file'> };
export type ViewOptions = { edges: boolean; grid: boolean; ortho: boolean; section: number; explode: number; mode: 'component' | 'face' };
/** A CAD face marked on the model: `swept` also shows the volume it passed through since the previous version. */
export type Mark = { mesh: number; face: number; color: string; opacity?: number; swept?: boolean };
export class CadRenderer {
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  controls: OrbitControls;
  model = new THREE.Group();
  private grid = new StudioGrid();
  /** An analysis field shown in place of the model; the model stays loaded underneath. */
  private field = new THREE.Group();
  private fieldPick?: (triangle: number) => void;
  private meshes: THREE.Mesh[] = [];
  private edges: THREE.LineSegments[] = [];
  private originals = new Map<string, THREE.Vector3>();
  private measurementFrames = new Map<string, THREE.Matrix4>();
  private bounds = new THREE.Box3();
  private highlight = new THREE.Group();
  private observer: ResizeObserver;
  private frameId = 0;
  private down = new THREE.Vector2();
  private disposed = false;
  private identity?: PreviewIdentity;
  private needsRender = true;
  /** Called when the user or a fit moves the camera, so a compared model can show the same view. */
  onMove?: () => void;
  /** Running shape change from the previous version; `rows` hold each position array with its start and end. */
  private morph?: { began: number; zoom: number; time: number; rows: { attribute: THREE.BufferAttribute; from: Float32Array; to: Float32Array }[] };
  private following = false;
  private scale = 0;
  private offset = { x: 0, y: 0 };
  /** Running move to the area the cards leave free. */
  private glide?: { began: number; done: number; zoom: number; from: { x: number; y: number }; to: { x: number; y: number } };
  private edgeColor = '#24313b';
  private outline?: THREE.LineBasicMaterial;
  /** Marked regions: their overlays, how far they are shown (0 to 1) and the running change of that. */
  private marks: { object: THREE.Mesh; opacity: number }[] = [];
  private shown = 0;
  private showing?: { began: number; from: number; to: number };
  /** Blends every model material towards the background while regions are marked. */
  private fade = { uFade: { value: 0 }, uPaper: { value: new THREE.Vector3(1, 1, 1) } };
  /** Start position of every vertex by mesh, where the faces of both versions correspond. */
  private starts = new Map<number, Float32Array>();
  /** CAD faces of the version on screen and of the one it replaced in place; undefined for a newly opened model or a very large one. */
  replaced?: { before: FaceMesh[]; after: FaceMesh[] };
  private options: ViewOptions = { edges: true, grid: true, ortho: false, section: 100, explode: 0, mode: 'component' };
  /** Apply host presentation without reloading geometry or changing the camera. */
  setAppearance(background: string, dark: boolean) {
    this.renderer.setClearColor(background);
    const paper = new THREE.Color(background).getRGB({ r: 0, g: 0, b: 0 }, THREE.SRGBColorSpace); this.fade.uPaper.value.set(paper.r, paper.g, paper.b);
    this.grid.setInk(dark);
    this.edgeColor = dark ? '#0d1216' : '#24313b';
    for (const line of this.edges) (line.material as THREE.LineBasicMaterial).color.set(this.edgeColor);
    this.needsRender = true;
  }
  constructor(private host: HTMLElement, private onPick: (s: Selection | null) => void) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping; this.renderer.toneMappingExposure = 1.12;
    this.renderer.localClippingEnabled = true; this.renderer.shadowMap.enabled = true;
    this.renderer.domElement.setAttribute('aria-label', '三维模型视口'); host.append(this.renderer.domElement);
    this.camera = new THREE.PerspectiveCamera(34, 1, 0.01, 100000); this.camera.up.set(0, 0, 1);
    this.camera.position.set(140, -180, 140);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement); this.controls.enableDamping = true;
    this.controls.addEventListener('change', () => { this.needsRender = true; if (!this.following) this.onMove?.(); });
    this.scene.environment = studioEnvironment(this.renderer);
    const key = new THREE.DirectionalLight(0xfff6e8, 1.1); key.position.set(70, -100, 180); this.scene.add(key);
    this.setAppearance('#f1f2ef', false);
    this.scene.add(this.grid, this.model, this.field, this.highlight);
    this.observer = new ResizeObserver(() => this.resize()); this.observer.observe(host); this.resize();
    this.renderer.domElement.addEventListener('pointerdown', this.pointerDown);
    this.renderer.domElement.addEventListener('pointerup', this.pointerUp);
    const loop = () => {
      if (this.disposed) return;
      this.controls.update();
      if (this.morph) this.stepMorph((performance.now() - this.morph.began) / 1500);
      if (this.glide) this.stepGlide((performance.now() - this.glide.began) / 220);
      if (this.showing) this.stepMarks((performance.now() - this.showing.began) / 280);
      if (this.needsRender) {
        this.renderer.render(this.scene, this.camera); this.needsRender = false;
      }
      this.frameId = requestAnimationFrame(loop);
    }; loop();
  }
  private stepMorph(time: number) {
    const done = time >= 1, t = done ? 1 : time * time * (3 - 2 * time);
    for (const { attribute, from, to } of this.morph!.rows) {
      const array = attribute.array as Float32Array;
      for (let i = 0; i < array.length; i++) array[i] = from[i] + (to[i] - from[i]) * t;
      attribute.needsUpdate = true;
    }
    // A part that grew moves away by the same proportion, so it keeps clear of the cards.
    const pull = this.morph!.zoom ** (t - this.morph!.time); this.morph!.time = t;
    if (pull !== 1) this.camera.position.sub(this.controls.target).multiplyScalar(pull).add(this.controls.target);
    if (done) this.morph = undefined;
    reportMorph(done ? null : t); this.needsRender = true;
  }
  /** Shows the final shape at once; picking, measuring and exporting work on it only. */
  private settle() { if (this.morph) this.stepMorph(1); }
  private shapes() {
    return this.meshes.map(mesh => ({ matrix: mesh.matrixWorld.clone(), positions: mesh.geometry.getAttribute('position').array, index: mesh.geometry.index?.array ?? null, faces: (mesh.userData.step as StepEvidence | undefined)?.faces }));
  }
  /** Lets the new version grow out of the previous one when both have the same parts. */
  private startMorph(before: ReturnType<CadRenderer['shapes']>, growth: number) {
    // Interpolating more vertices than this every frame stutters; large models switch at once.
    if (before.reduce((sum, shape) => sum + shape.positions.length / 3, 0) > 400_000) return;
    if (before.length !== this.meshes.length || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const rows: NonNullable<CadRenderer['morph']>['rows'] = [], seen = new Set<THREE.BufferGeometry>();
    let moved = false;
    this.meshes.forEach((mesh, i) => {
      const attribute = mesh.geometry.getAttribute('position');
      if (seen.has(mesh.geometry) || !(attribute instanceof THREE.BufferAttribute) || !(attribute.array instanceof Float32Array) || !before[i].matrix.equals(mesh.matrixWorld)) return;
      seen.add(mesh.geometry);
      const shape: MorphShape = { positions: attribute.array, index: mesh.geometry.index?.array ?? null, faces: (mesh.userData.step as StepEvidence | undefined)?.faces };
      const to = attribute.array.slice(), from = morphStarts(before[i], shape), start = new Map<string, number>();
      for (let v = 0; v < to.length; v += 3) { start.set(`${to[v]},${to[v + 1]},${to[v + 2]}`, v); moved ||= Math.hypot(from[v] - to[v], from[v + 1] - to[v + 1], from[v + 2] - to[v + 2]) > 1e-4; }
      rows.push({ attribute, from, to });
      if (shape.faces?.length === before[i].faces?.length) this.starts.set(i, from);
      const line = this.edges[i].geometry.getAttribute('position') as THREE.BufferAttribute, ends = (line.array as Float32Array).slice(), begins = ends.slice();
      for (let v = 0; v < ends.length; v += 3) { const at = start.get(`${ends[v]},${ends[v + 1]},${ends[v + 2]}`); if (at !== undefined) begins.set(from.subarray(at, at + 3), v); }
      rows.push({ attribute: line, from: begins, to: ends });
    });
    if (!moved) return;
    this.morph = { began: performance.now(), zoom: Math.max(1, growth), time: 0, rows }; this.stepMorph(0);
  }
  private pointerDown = (e: PointerEvent) => { this.down.set(e.clientX, e.clientY); };
  private pointerUp = (e: PointerEvent) => {
    this.settle();
    if (e.button !== 0 || this.down.distanceTo(new THREE.Vector2(e.clientX, e.clientY)) > 5) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ray = new THREE.Raycaster(); ray.setFromCamera(new THREE.Vector2((e.clientX - rect.left) / rect.width * 2 - 1, -(e.clientY - rect.top) / rect.height * 2 + 1), this.camera);
    if (this.field.children.length) {
      const face = ray.intersectObject(this.field, true).find(h => h.object instanceof THREE.Mesh)?.faceIndex;
      if (face != null) this.fieldPick?.(face);
      return;
    }
    const hit = ray.intersectObjects(this.meshes.filter(m => m.visible && m.userData.packageMesh?.selectable !== false), false).find(h => !this.renderer.clippingPlanes.some(p => p.distanceToPoint(h.point) < 0));
    if (!hit) { this.select(null); return; }
    this.select(hit.object.uuid, this.options.mode === 'face' ? hit.faceIndex ?? undefined : undefined, hit.point);
  };
  private clearHighlight() { this.highlight.traverse(o => { if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) { o.geometry.dispose(); const mats = Array.isArray(o.material) ? o.material : [o.material]; mats.forEach(m => m.dispose()); } }); this.highlight.clear(); }
  select(id: string | null, triangle?: number, point?: THREE.Vector3) {
    this.needsRender = true;
    this.clearHighlight(); const mesh = this.meshes.find(m => m.uuid === id);
    if (!mesh || !mesh.visible || mesh.userData.packageMesh?.selectable === false) { this.onPick(null); return; }
    mesh.updateWorldMatrix(true, false);
    const evidence = mesh.userData.step as StepEvidence | undefined;
    const cadFace = faceForTriangle(evidence, triangle);
    if (triangle !== undefined) {
      const geo = mesh.geometry, pos = geo.getAttribute('position'), idx = geo.index;
      const first = cadFace?.firstTriangle ?? triangle, last = cadFace?.lastTriangle ?? triangle;
      const vertices = new Float32Array((last - first + 1) * 9), vertex = new THREE.Vector3();
      for (let i = first * 3; i < (last + 1) * 3; i++) vertex.fromBufferAttribute(pos, idx ? idx.getX(i) : i).applyMatrix4(mesh.matrixWorld).toArray(vertices, (i - first * 3) * 3);
      const selected = new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3)), new THREE.MeshBasicMaterial({ color: '#007acc', transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthTest: false }));
      this.highlight.add(selected);
    } else {
      const box = new THREE.Box3().setFromObject(mesh);
      const helper = new THREE.Box3Helper(box, new THREE.Color('#719b97')); this.highlight.add(helper);
    }
    const box = new THREE.Box3().setFromObject(mesh), size = box.getSize(new THREE.Vector3());
    const units = evidence?.units || (mesh.userData.packageMesh ? 'mm' : undefined);
    const review: Omit<ReviewAnchor, 'file'> | undefined = this.identity ? { ...this.identity, meshKey: mesh.userData.reviewKey, name: mesh.name, kind: cadFace ? 'step-face' : triangle !== undefined ? 'triangle' : 'component', faceIndex: cadFace?.index, triangleIndex: triangle, nodeId: mesh.userData.packageMesh?.nodeId, definitionId: mesh.userData.packageMesh?.definitionId, bounds: size.toArray(), units } : undefined;
    this.onPick({ meshId: mesh.uuid, name: mesh.name, triangle, point: point?.toArray(), bounds: size.toArray(), triangles: (mesh.geometry.index?.count ?? mesh.geometry.attributes.position?.count ?? 0) / 3, cadFace, faceCount: evidence?.faces.length, units, sourceHash: evidence?.sourceHash, packageMesh: mesh.userData.packageMesh, review });
  }
  /** The CAD faces of every mesh for comparing two versions, or null for a model without CAD faces. */
  faceMeshes(): FaceMesh[] | null {
    const rows = this.meshes.map(mesh => ({ positions: mesh.geometry.getAttribute('position')?.array, normals: mesh.geometry.getAttribute('normal')?.array, index: mesh.geometry.index?.array, faces: (mesh.userData.step as StepEvidence | undefined)?.faces }));
    return rows.length && rows.every(row => row.positions && row.normals && row.index && row.faces) ? rows as FaceMesh[] : null;
  }
  private faceTriangles(mesh: THREE.Mesh, face: number) {
    const { first, last } = (mesh.userData.step as StepEvidence).faces[face], position = mesh.geometry.getAttribute('position'), index = mesh.geometry.index!;
    return Array.from({ length: (last - first + 1) * 3 }, (_, i) => new THREE.Vector3().fromBufferAttribute(position, index.getX(first * 3 + i)).applyMatrix4(mesh.matrixWorld));
  }
  /** Covers faces with a lit colour until the next selection or display change. */
  light(faces: { mesh: number; face: number; color: string }[]) {
    for (const { mesh, face, color } of faces) {
      const geometry = new THREE.BufferGeometry().setFromPoints(this.faceTriangles(this.meshes[mesh], face)); geometry.computeVertexNormals();
      this.highlight.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, metalness: 0.25, roughness: 0.45, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 0, polygonOffsetUnits: -1 })));
    }
    this.needsRender = true;
  }
  /** Marks faces on the live model and fades the rest of it; an empty list returns the model to normal. Marks follow a running shape change. */
  mark(marks: Mark[]) {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (marks.length) {
      this.clearMarks();
      for (const { mesh: index, face, color, opacity = 1, swept } of marks) {
        const mesh = this.meshes[index], range = (mesh?.userData.step as StepEvidence | undefined)?.faces[face]; if (!range) continue;
        const corners = Array.from(mesh.geometry.index!.array.slice(range.first * 3, (range.last + 1) * 3));
        const surface = new THREE.BufferGeometry().setIndex(corners);
        for (const name of ['position', 'normal']) surface.setAttribute(name, mesh.geometry.getAttribute(name));
        this.addMark(mesh, new THREE.Mesh(surface, new THREE.MeshStandardMaterial({ color, metalness: 0.2, roughness: 0.5, side: THREE.DoubleSide, transparent: true, polygonOffset: true, polygonOffsetFactor: 0, polygonOffsetUnits: -1 })), opacity);
        const from = swept && this.starts.get(index), to = this.replaced?.after[index]?.positions;
        if (from && to) this.addSweep(mesh, corners, from, to, color);
      }
    }
    this.showing = { began: performance.now(), from: this.shown, to: this.marks.length && marks.length ? 1 : 0 };
    this.stepMarks(reduced ? 1 : 0);
  }
  private addMark(mesh: THREE.Mesh, object: THREE.Mesh, opacity: number) {
    object.raycast = () => {}; object.frustumCulled = false; object.renderOrder = 2; mesh.add(object); this.marks.push({ object, opacity });
  }
  /** The volume between the old and the new place of a face. */
  private addSweep(mesh: THREE.Mesh, corners: number[], from: ArrayLike<number>, to: ArrayLike<number>, color: string) {
    const at = (array: ArrayLike<number>, id: number) => [array[id * 3], array[id * 3 + 1], array[id * 3 + 2]];
    if (!corners.some(id => Math.hypot(...at(from, id).map((v, k) => v - to[id * 3 + k])) > 1e-3)) return;
    const rim = new Map<string, [number, number] | null>();
    for (let i = 0; i < corners.length; i += 3) for (let k = 0; k < 3; k++) {
      const a = corners[i + k], b = corners[i + (k + 1) % 3], key = a < b ? `${a},${b}` : `${b},${a}`;
      rim.set(key, rim.has(key) ? null : [a, b]);
    }
    const edges = [...rim.values()].filter(edge => edge !== null);
    const body = corners.flatMap(id => at(from, id)).concat(corners.flatMap(id => at(to, id)),
      edges.flatMap(([a, b]) => [...at(from, a), ...at(from, b), ...at(to, b), ...at(from, a), ...at(to, b), ...at(to, a)]));
    this.addMark(mesh, new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(body, 3)), new THREE.MeshBasicMaterial({ color, transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 })), 0.16);
  }
  private stepMarks(time: number) {
    const { from, to } = this.showing!, t = time >= 1 ? 1 : 1 - (1 - time) ** 3;
    this.shown = from + (to - from) * t;
    this.fade.uFade.value = 0.55 * this.shown;
    if (this.outline) this.outline.opacity = 0.5 - 0.3 * this.shown;
    for (const { object, opacity } of this.marks) (object.material as THREE.Material).opacity = opacity * this.shown;
    if (t === 1) { this.showing = undefined; if (!to) this.clearMarks(); }
    this.needsRender = true;
  }
  private clearMarks() {
    for (const { object } of this.marks) {
      object.removeFromParent();
      // Shared with the model, whose buffers stay in use.
      for (const name of ['position', 'normal']) object.geometry.deleteAttribute(name);
      object.geometry.dispose(); (object.material as THREE.Material).dispose();
    }
    this.marks = [];
  }
  /** The visible triangle of a face closest to its middle, or null when the face is hidden. */
  visibleTriangle(meshIndex: number, face: number): number | null {
    const mesh = this.meshes[meshIndex], corners = this.faceTriangles(mesh, face), ray = new THREE.Raycaster(), first = (mesh.userData.step as StepEvidence).faces[face].first;
    const centers = Array.from({ length: corners.length / 3 }, (_, i) => ({ i, at: corners[i * 3].clone().add(corners[i * 3 + 1]).add(corners[i * 3 + 2]).divideScalar(3) }));
    const middle = new THREE.Box3().setFromPoints(corners).getCenter(new THREE.Vector3()), slack = this.bounds.getSize(new THREE.Vector3()).length() * 1e-4;
    this.camera.updateMatrixWorld();
    for (const { i, at } of centers.sort((a, b) => a.at.distanceTo(middle) - b.at.distanceTo(middle)).slice(0, 200)) {
      const seen = at.clone().project(this.camera);
      if (Math.abs(seen.x) > 0.98 || Math.abs(seen.y) > 0.98) continue;
      ray.setFromCamera(new THREE.Vector2(seen.x, seen.y), this.camera);
      const hit = ray.intersectObjects(this.meshes.filter(m => m.visible), false)[0];
      if (hit && hit.distance >= ray.ray.origin.distanceTo(at) - slack) return first + i;
    }
    return null;
  }
  /** Middle of a triangle as canvas fractions from the top left, as the model stands now. */
  project(meshIndex: number, triangle: number): { x: number; y: number } {
    const mesh = this.meshes[meshIndex], position = mesh.geometry.getAttribute('position'), index = mesh.geometry.index!, middle = new THREE.Vector3(), corner = new THREE.Vector3();
    for (let k = 0; k < 3; k++) middle.add(corner.fromBufferAttribute(position, index.getX(triangle * 3 + k)));
    middle.divideScalar(3).applyMatrix4(mesh.matrixWorld).project(this.camera);
    return { x: (middle.x + 1) / 2, y: (1 - middle.y) / 2 };
  }
  /** The model's extent on the canvas as fractions from the top left. */
  extent() {
    const { min, max } = this.bounds, at = new THREE.Vector3(), box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    for (let i = 0; i < 8; i++) {
      at.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z).project(this.camera);
      const x = (at.x + 1) / 2, y = (1 - at.y) / 2;
      box.left = Math.min(box.left, x); box.right = Math.max(box.right, x); box.top = Math.min(box.top, y); box.bottom = Math.max(box.bottom, y);
    }
    return box;
  }
  /** Where a face shows on the canvas, as fractions from the top left: the visible triangle closest to the face centre, or null when it is hidden. */
  spot(meshIndex: number, face: number): { x: number; y: number } | null {
    const triangle = this.visibleTriangle(meshIndex, face);
    return triangle === null ? null : this.project(meshIndex, triangle);
  }
  /** A point of the shown field in mm as fractions from the top left, or null outside the canvas or behind the surface. */
  spotOfPoint(point: number[]): { x: number; y: number } | null {
    const at = new THREE.Vector3().fromArray(point), seen = at.clone().project(this.camera), ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(seen.x, seen.y), this.camera);
    const size = new THREE.Box3().setFromObject(this.field).getSize(new THREE.Vector3()).length(), hit = ray.intersectObject(this.field, true).find(h => h.object instanceof THREE.Mesh);
    return Math.abs(seen.x) > 0.98 || Math.abs(seen.y) > 0.98 || (hit && hit.distance < ray.ray.origin.distanceTo(at) - size * 5e-3) ? null : { x: (seen.x + 1) / 2, y: (1 - seen.y) / 2 };
  }
  locateReview(anchor: ReviewAnchor) {
    try { const { mesh, triangle } = resolveReview(this.meshes, this.identity, anchor); mesh.visible = true; this.select(mesh.uuid, triangle); return { meshId: mesh.uuid }; }
    catch (e) { return { error: (e as Error).message }; }
  }
  measure(anchor: ReviewAnchor, signal: AbortSignal) {
    this.settle();
    const { mesh, triangle } = resolveReview(this.meshes, this.identity, anchor);
    const frame = this.measurementFrames.get(mesh.uuid); if (!frame) throw new Error('测量坐标系已失效，请重新载入模型');
    const face = faceForTriangle(mesh.userData.step as StepEvidence | undefined, triangle);
    return measureInWorker(metricInput(mesh, frame, face?.firstTriangle ?? triangle ?? 0, face?.lastTriangle ?? triangle), signal);
  }
  selectFace(id: string, index: number) {
    const mesh = this.meshes.find(m => m.uuid === id), evidence = mesh?.userData.step as StepEvidence | undefined;
    if (!Number.isSafeInteger(index) || !evidence?.faces[index] || evidence.faces[index].last < evidence.faces[index].first) return false;
    this.select(id, evidence.faces[index].first); return true;
  }
  /** Shows `group` (metres) instead of the model until called with null; `pick` receives the clicked triangle. The camera moves only when the field lies elsewhere than the model. */
  setField(group: THREE.Group | null, pick?: (triangle: number) => void) {
    this.clearHighlight(); this.onPick(null); this.disposeGroup(this.field); this.field.clear();
    this.fieldPick = pick; this.model.visible = !group; this.needsRender = true;
    this.renderer.domElement.style.cursor = group && pick ? 'crosshair' : '';
    if (!group) return;
    group.scale.setScalar(1000); this.field.add(group); group.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.field), tolerance = box.getSize(new THREE.Vector3()).length() * 0.1;
    if (this.bounds.isEmpty() || box.min.distanceTo(this.bounds.min) > tolerance || box.max.distanceTo(this.bounds.max) > tolerance) { this.grid.frame(box); this.fit(); }
  }
  /** Moves the model to the middle of the area the cards leave free, as large relative to that area as before. */
  refresh() {
    if (this.glide) this.stepGlide(1);
    const { left, right, bottom, scale } = coveredArea(this.host), to = { x: (right - left) / 2, y: bottom / 2 }, zoom = this.scale ? scale / this.scale : 1;
    this.scale = scale;
    if (Math.abs(zoom - 1) < 0.01 && Math.abs(to.x - this.offset.x) + Math.abs(to.y - this.offset.y) < 1) return;
    this.glide = { began: performance.now(), done: 0, zoom, from: this.offset, to };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) this.stepGlide(1);
  }
  private stepGlide(time: number) {
    const { done, zoom, from, to } = this.glide!, t = time >= 1 ? 1 : 1 - (1 - time) ** 3, step = zoom ** (t - done), target = this.controls.target;
    this.glide!.done = t;
    this.camera.position.sub(target).multiplyScalar(step).add(target);
    if (this.camera instanceof THREE.OrthographicCamera) this.camera.zoom /= step;
    this.offset = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
    if (t === 1) this.glide = undefined;
    this.applyOffset(); this.controls.update();
  }
  private applyOffset() {
    const width = Math.max(this.host.clientWidth, 1), height = Math.max(this.host.clientHeight, 1);
    this.camera.setViewOffset(width, height, this.offset.x, this.offset.y, width, height);
    this.camera.updateProjectionMatrix(); this.needsRender = true;
  }
  /** Overall size of the model in mm, or null without one. */
  size(): [number, number, number] | null { return this.bounds.isEmpty() ? null : this.bounds.getSize(new THREE.Vector3()).toArray(); }
  /** The view relative to the model, so it can be applied to a model of another size. */
  stance(): Stance | null {
    if (this.bounds.isEmpty() || !this.scale) return null;
    if (this.glide) this.stepGlide(1);
    const away = this.camera.position.clone().sub(this.controls.target), radius = this.bounds.getSize(new THREE.Vector3()).length() / 2;
    const zoom = this.camera instanceof THREE.OrthographicCamera ? 1 / this.camera.zoom : away.length() / (radius * this.scale * fitDistance);
    return { direction: away.normalize().toArray(), zoom, pan: this.controls.target.clone().sub(this.bounds.getCenter(new THREE.Vector3())).divideScalar(radius).toArray() };
  }
  /** Takes over the view direction, distance and centre of another renderer. */
  look(other: CadRenderer) {
    this.following = true; if (this.glide) this.glide.zoom = 1;
    this.camera.position.copy(other.camera.position); this.controls.target.copy(other.controls.target); this.camera.zoom = other.camera.zoom; this.scale = other.scale;
    this.camera.near = other.camera.near; this.camera.far = other.camera.far;
    this.camera.updateProjectionMatrix(); this.controls.update(); this.needsRender = true; this.following = false;
  }
  /** `keepView` leaves the camera where the user put it, for a rebuild of the model already shown. */
  setModel(group: THREE.Group, keepView = false): MeshInfo[] {
    const old = keepView ? this.faceMeshes() : null;
    const previous = keepView && !this.bounds.isEmpty() ? this.bounds.getSize(new THREE.Vector3()).length() : 0;
    this.settle(); const before = previous ? this.shapes() : [];
    this.disposeModel(); this.identity = group.userData.previewIdentity; this.model.add(group); group.updateMatrixWorld(true);
    const outlines = new Map<THREE.BufferGeometry, THREE.EdgesGeometry>();
    const outlineMaterial = this.outline = new THREE.LineBasicMaterial({ color: this.edgeColor, transparent: true, opacity: 0.5 });
    group.traverse(object => {
      if (!(object instanceof THREE.Mesh)) return;
      this.measurementFrames.set(object.uuid, object.matrixWorld.clone());
      object.userData.reviewKey = `mesh/${this.meshes.length}`;
      if (!object.name) object.name = `部件 ${this.meshes.length + 1}`;
      let outline = outlines.get(object.geometry);
      if (!outline) { outline = new THREE.EdgesGeometry(object.geometry, 26); outlines.set(object.geometry, outline); }
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) material.onBeforeCompile = this.blend;
      const line = new THREE.LineSegments(outline, outlineMaterial);
      line.raycast = () => {}; object.add(line); this.edges.push(line); this.meshes.push(object); this.originals.set(object.uuid, object.position.clone());
    });
    this.bounds.setFromObject(group); const size = this.bounds.getSize(new THREE.Vector3());
    if (!Number.isFinite(size.length()) || size.length() === 0) throw new Error('模型没有可显示的有效几何');
    this.grid.frame(this.bounds);
    this.setOptions(this.options);
    if (!previous || size.length() > previous * 2 || size.length() < previous / 2) this.fit();
    const next = old && this.faceMeshes(), small = (rows: FaceMesh[]) => rows.reduce((sum, row) => sum + row.positions.length / 3, 0) < 150_000 && rows.reduce((sum, row) => sum + row.faces.length, 0) < 2000;
    // The shape change writes into the live positions, so the comparison keeps its own.
    if (old && next && small(old) && small(next)) this.replaced = { before: old, after: next.map(row => ({ ...row, positions: Float32Array.from(row.positions) })) };
    if (before.length) this.startMorph(before, size.length() / previous);
    this.needsRender = true;
    return this.meshes.map(mesh => {
      let parent: THREE.Object3D | null = mesh; let group: string | undefined;
      while (parent && !group) { group = parent.userData.assembly_group; parent = parent.parent; }
      const evidence = mesh.userData.step as StepEvidence | undefined;
      return { id: mesh.uuid, name: mesh.name, triangles: (mesh.geometry.index?.count ?? mesh.geometry.attributes.position?.count ?? 0) / 3, visible: mesh.visible, group, faceCount: evidence?.faces.length, units: evidence?.units };
    });
  }
  setOptions(options: ViewOptions) {
    const wasOrtho = this.options.ortho; this.options = options;
    this.grid.visible = options.grid && !this.bounds.isEmpty(); this.edges.forEach(e => e.visible = options.edges);
    if (wasOrtho !== options.ortho) {
      const old = this.camera, distance = old.position.distanceTo(this.controls.target), half = distance * Math.tan(THREE.MathUtils.degToRad(17)), aspect = Math.max(this.host.clientWidth, 1) / Math.max(this.host.clientHeight, 1);
      const camera = options.ortho ? new THREE.OrthographicCamera(-half * aspect, half * aspect, half, -half, 0.01, 1000000) : new THREE.PerspectiveCamera(34, aspect, 0.01, 1000000);
      camera.position.copy(old.position); camera.up.set(0, 0, 1); camera.lookAt(this.controls.target);
      this.camera = camera; this.controls.object = camera; this.controls.update();
    }
    if (!this.bounds.isEmpty()) {
      const center = this.bounds.getCenter(new THREE.Vector3()), size = this.bounds.getSize(new THREE.Vector3());
      this.renderer.clippingPlanes = options.section < 100 ? [new THREE.Plane(new THREE.Vector3(0, 0, -1), this.bounds.min.z + size.z * options.section / 100)] : [];
      explodeMeshes(this.meshes, this.originals, center, size.length() * options.explode / 180);
    }
    this.clearHighlight(); this.onPick(null); this.resize();
  }
  setVisible(id: string, visible: boolean) { const m = this.meshes.find(m => m.uuid === id); if (m) m.visible = visible; this.needsRender = true; this.select(null); }
  fit(view: 'iso' | 'top' | 'front' | 'right' | Stance = 'iso') {
    this.glide = undefined;
    const box = new THREE.Box3().setFromObject(this.field.children.length ? this.field : this.model); if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
    const { width, height, left, right, bottom, scale } = coveredArea(this.host), aspect = width / height; this.scale = scale;
    const radius = size.length() * 0.5, stance = typeof view === 'object' ? view : undefined, zoom = stance?.zoom ?? 1, distance = radius * scale * fitDistance * zoom;
    if (stance) center.addScaledVector(new THREE.Vector3(...stance.pan), radius);
    const direction = stance ? new THREE.Vector3(...stance.direction) : view === 'top' ? new THREE.Vector3(0, -0.001, 1) : view === 'front' ? new THREE.Vector3(0, -1, 0.001) : view === 'right' ? new THREE.Vector3(1, 0, 0.001) : new THREE.Vector3(0.8, -1.25, 0.95);
    this.camera.position.copy(center).addScaledVector(direction.normalize(), distance); this.camera.near = Math.max(0.001, distance / 10000); this.camera.far = distance * 100;
    if (this.camera instanceof THREE.OrthographicCamera) { const half = radius * scale * 1.3; this.camera.left = -half * aspect; this.camera.right = half * aspect; this.camera.top = half; this.camera.bottom = -half; this.camera.zoom = 1 / zoom; }
    this.offset = { x: (right - left) / 2, y: bottom / 2 }; this.applyOffset(); this.controls.target.copy(center); this.controls.update();
  }
  snapshot() { this.settle(); this.renderer.render(this.scene, this.camera); return this.renderer.domElement.toDataURL('image/png'); }
  /** Mesh export of the visible parts in studio coordinates (Z-up, mm) at their unexploded placement; GLB is rotated back to glTF Y-up. Edges, section and highlights are not exported. */
  async exportModel(format: 'glb' | 'stl' | 'obj'): Promise<Blob> {
    this.settle();
    const root = new THREE.Group(), placement = new THREE.Matrix4();
    for (const mesh of this.meshes) {
      let shown = true; for (let o: THREE.Object3D | null = mesh; o; o = o.parent) shown = shown && o.visible;
      if (!shown) continue;
      mesh.parent?.updateWorldMatrix(true, false);
      placement.compose(this.originals.get(mesh.uuid) ?? mesh.position, mesh.quaternion, mesh.scale).premultiply(mesh.parent?.matrixWorld ?? new THREE.Matrix4());
      const part = new THREE.Mesh(mesh.geometry, mesh.material); part.name = mesh.name; placement.decompose(part.position, part.quaternion, part.scale); root.add(part);
    }
    if (!root.children.length) throw new Error('没有可见的网格可导出');
    if (format === 'glb') {
      const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js'); root.rotation.x = -Math.PI / 2; root.updateMatrixWorld(true);
      return new Blob([await new GLTFExporter().parseAsync(root, { binary: true }) as ArrayBuffer], { type: 'model/gltf-binary' });
    }
    root.updateMatrixWorld(true);
    if (format === 'stl') {
      const { STLExporter } = await import('three/addons/exporters/STLExporter.js'), view = new STLExporter().parse(root, { binary: true });
      return new Blob([view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer], { type: 'model/stl' });
    }
    const { OBJExporter } = await import('three/addons/exporters/OBJExporter.js');
    return new Blob([new OBJExporter().parse(root)], { type: 'text/plain' });
  }
  cameraState(): NonNullable<ViewportState['camera']> {
    return { position: [this.camera.position.x, this.camera.position.y, this.camera.position.z], target: [this.controls.target.x, this.controls.target.y, this.controls.target.z], projection: this.camera instanceof THREE.OrthographicCamera ? 'orthographic' : 'perspective' };
  }
  /** Follows the host's size; called directly by a page that is not painted. */
  resize() {
    this.needsRender = true;
    const width = Math.max(this.host.clientWidth, 1), height = Math.max(this.host.clientHeight, 1); this.renderer.setSize(width, height);
    if (this.camera instanceof THREE.PerspectiveCamera) this.camera.aspect = width / height;
    else { const half = (this.camera.top - this.camera.bottom) / 2; this.camera.left = -half * width / height; this.camera.right = half * width / height; }
    this.applyOffset(); this.refresh();
  }
  clearModel() { this.settle(); this.disposeModel(); this.onPick(null); this.bounds.makeEmpty(); this.grid.visible = false; this.renderer.clippingPlanes = []; this.needsRender = true; }
  private blend = (shader: THREE.WebGLProgramParametersWithUniforms) => {
    Object.assign(shader.uniforms, this.fade);
    shader.fragmentShader = 'uniform float uFade; uniform vec3 uPaper;\n' + shader.fragmentShader.replace('#include <dithering_fragment>', '#include <dithering_fragment>\n gl_FragColor.rgb = mix(gl_FragColor.rgb, uPaper, uFade);');
  };
  private disposeGroup(group: THREE.Group) {
    group.traverse(o => { if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) { o.geometry.dispose(); (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m.dispose()); } });
  }
  private disposeModel() {
    this.clearMarks(); this.showing = undefined; this.shown = 0; this.fade.uFade.value = 0; this.starts.clear(); this.replaced = undefined; this.outline = undefined;
    this.clearHighlight(); this.disposeGroup(this.model);
    this.model.clear(); this.meshes = []; this.edges = []; this.originals.clear(); this.measurementFrames.clear(); this.identity = undefined;
  }
  dispose() { this.settle(); this.disposed = true; cancelAnimationFrame(this.frameId); this.observer.disconnect(); this.controls.dispose(); this.disposeModel(); this.scene.environment?.dispose(); this.grid.dispose(); this.disposeGroup(this.field); this.renderer.dispose(); this.renderer.domElement.removeEventListener('pointerdown', this.pointerDown); this.renderer.domElement.removeEventListener('pointerup', this.pointerUp); this.renderer.domElement.remove(); }
}
