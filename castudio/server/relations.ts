import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Euler, Vector3 } from 'three';
import type { Assembly } from '../shared/types.js';
import type { History } from './history.js';
import { HttpError, jsonRead, rootOf, safePath, Store } from './storage.js';
import { runProcess } from './process.js';

type XYZ = [number, number, number];
type Anchor = { name: string; point: XYZ; direction?: XYZ; component?: string; partId?: string; revision?: string; path?: string };
type Offset = { a: string; b: string; axis: 'x' | 'y' | 'z'; mm: number; tolerance: number; evidence: string; toleranceSource: string };
export type Relations = { anchors: Anchor[]; offsets: Offset[] };
export type Binding = { partId: string; relations?: { step?: Relations; assembly?: Relations }; relationVersion?: number };
export type RelationPin = { sessionId: string; version: number };
export const targetPath = (store: Store, id: string, client: string) =>
  path.join(store.projectRoot(rootOf(id)), 'targets', createHash('sha256').update(client).digest('hex') + '.json');

const vector = (v: unknown): v is XYZ => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const label = (s: unknown) => typeof s === 'string' && s.trim() && s.length <= 512;

// Each drawing contributes an interval for B - A. A negative cycle means even
// the most favourable combination of tolerances cannot satisfy all views.
export function validateRelations(plan: Relations) {
  if (!Array.isArray(plan?.anchors) || !Array.isArray(plan.offsets) || !plan.offsets.length
    || plan.anchors.length > 128 || plan.offsets.length > 128 || JSON.stringify(plan).length > 32768)
    throw new HttpError(400, '需要具名基准与偏移约束，最多各 128 项');
  const names = new Map<string, Anchor>();
  for (const a of plan.anchors) {
    if (!label(a?.name) || names.has(a.name) || !vector(a.point)
      || (a.component !== undefined
        ? ![a.component, a.partId, a.revision, a.path].every(label) || a.direction !== undefined
        : !vector(a.direction) || !a.direction.some(Boolean))) throw new HttpError(400, '基准名称重复、射线无效或装配引用不完整');
    names.set(a.name, a);
  }
  for (const r of plan.offsets) {
    if (!names.has(r?.a) || !names.has(r.b) || r.a === r.b || !['x','y','z'].includes(r.axis)
      || !Number.isFinite(r.mm) || !Number.isFinite(r.tolerance) || r.tolerance < 0
      || !label(r.evidence) || !label(r.toleranceSource)) throw new HttpError(400, '偏移需要两个已知基准、方向、毫米数、公差与来源');
    const axis = 'xyz'.indexOf(r.axis);
    if ([names.get(r.a), names.get(r.b)].some(anchor => anchor?.direction?.[axis] === 0))
      throw new HttpError(400, '射线垂直于测量轴，读到的是输入位置而非表面位置：' + r.evidence);
  }
  for (const axis of ['x','y','z']) {
    const edges = plan.offsets.filter(r => r.axis === axis);
    const upper = new Map([...names.keys()].map(n => [n, 0]));
    for (let i = 0; i < names.size; i++) {
      let changed = false;
      for (const r of edges) {
        for (const [a,b,d] of [[r.a,r.b,r.mm], [r.b,r.a,-r.mm]] as const) {
          const bound = upper.get(a)! + d + r.tolerance;
          if (upper.get(b)! <= bound + 1e-9) continue;
          if (i === names.size - 1) throw new HttpError(409, axis + ' 方向约束冲突，请核对 ' + edges.map(e => e.evidence).join('、'));
          upper.set(b, bound);
          changed = true;
        }
      }
      if (!changed) break;
    }
  }
  const assembly = !!plan.anchors[0].component;
  if (plan.anchors.some(a => !!a.component !== assembly)) throw new HttpError(400, '零件与装配基准不能混用');
  return assembly ? 'assembly' : 'step';
}

async function pinnedRelations(store: Store, id: string, pin?: RelationPin) {
  if (pin === undefined) return;
  if (!label(pin?.sessionId)) throw new HttpError(400, '缺少约束会话');
  const binding = await jsonRead<Binding | null>(targetPath(store, id, pin.sessionId), null);
  if (!binding || binding.partId !== (await store.project(id)).partId || (binding.relationVersion ?? 0) !== pin.version)
    throw new HttpError(409, '零件或约束已更新，请重新读取');
  return binding.relations;
}

function verify(plan: Relations, points: Map<string, Vector3>) {
  return plan.offsets.map(r => {
    const actual = points.get(r.b)![r.axis] - points.get(r.a)![r.axis];
    if (!Number.isFinite(actual) || Math.abs(actual - r.mm) > r.tolerance + 1e-9)
      throw new HttpError(409, `${r.a} → ${r.b} 沿 ${r.axis} 实测 ${actual} mm，要求 ${r.mm} ± ${r.tolerance} mm（${r.evidence}）`);
    return { ...r, actual };
  });
}

export async function checkAssembly(history: History, id: string, assembly: Assembly, pin?: RelationPin) {
  const store = history.store;
  const plan = (await pinnedRelations(store, id, pin))?.assembly;
  if (!plan) return;
  const points = new Map<string, Vector3>();
  const parts = await store.parts(rootOf(id));
  const verified = new Set<string>();
  for (const a of plan.anchors) {
    const c = assembly.components.find(c => c.id === a.component);
    const part = parts.find(p => p.partId === a.partId);
    if (!c || !part || c.part !== part.slug || c.path !== a.path) throw new HttpError(409, '装配引用已变化：' + a.name);
    const key = JSON.stringify([part.id, a.revision, c.path]);
    if (!verified.has(key)) {
      const current = (await history.publications(part.id))[0];
      if (!current || current.id !== a.revision || !current.formats.includes(c.path)) throw new HttpError(409, '装配零件修订已变化：' + a.name);
      const saved = await history.file(part.id, current.id, c.path);
      const disk = await fs.readFile(await safePath(store.workspace(part.id), c.path));
      if (!saved.equals(disk)) throw new HttpError(409, '装配模型在发布后已变化：' + a.name);
      verified.add(key);
    }
    const [x,y,z] = c.rotation.map(deg => deg * Math.PI / 180);
    points.set(a.name, new Vector3(...a.point).applyEuler(new Euler(x,y,z,'XYZ')).add(new Vector3(...c.position)));
  }
  return verify(plan, points);
}

export async function checkStep(store: Store, id: string, outputs: Map<string, Buffer>, pin?: RelationPin) {
  const plan = (await pinnedRelations(store, id, pin))?.step;
  if (!plan) return;
  const step = [...outputs].find(([name]) => /\.ste?p$/i.test(name));
  if (!step) throw new HttpError(409, '当前关系需要 STEP 回读，未生成 STEP');
  const runtime = await jsonRead<{ python?: string }>(path.join(store.root, 'parametric-runtime.json'), {});
  if (!runtime.python || !path.isAbsolute(runtime.python)) throw new HttpError(422, '关系复测需要参数化 Python 环境');
  const dir = await fs.mkdtemp(path.join(store.projectRoot(id), 'relation-'));
  try {
    await fs.writeFile(path.join(dir, 'candidate.step'), step[1]);
    await fs.writeFile(path.join(dir, 'anchors.json'), JSON.stringify(plan.anchors));
    const script = fileURLToPath(new URL('../resources/parametric/cad_inspect.py', import.meta.url));
    let log = '';
    const result = await runProcess(runtime.python, ['-u', script, 'candidate.step', '--output', '.', '--anchors', 'anchors.json'],
      { cwd: dir, timeout: 120000, output: text => { log = (log + text).slice(-1500); } });
    if (result.code !== 0 || result.timedOut) throw new HttpError(409, 'STEP 基准复测失败：' + log);
    const hits = await jsonRead<XYZ[]>(path.join(dir, 'anchors-out.json'), []);
    const points = new Map<string, Vector3>();
    plan.anchors.forEach((a,i) => {
      if (!vector(hits[i])) throw new HttpError(409, '未定位到基准：' + a.name);
      points.set(a.name, new Vector3(...hits[i]));
    });
    return { anchors: plan.anchors, offsets: verify(plan, points) };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
