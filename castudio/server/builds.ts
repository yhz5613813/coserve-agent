import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { BuildRun } from '../shared/types.js';
import { Store, HttpError, jsonRead, jsonWrite, foreignTopLevel, safePath, supportedModels } from './storage.js';
import { History } from './history.js';
import { Runtime } from './runtime.js';
import { Parameters, parameterPath } from './parameters.js';
import { parameterEdits } from '../shared/source-parameters.js';
import { runProcess } from './process.js';
import type { Events } from './events.js';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** A STEP data section with at least one solid, shell, surface model or curve set; header-only exports have none. */
const stepGeometry = /=\s*\(?\s*(MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS|FACETED_BREP|SHELL_BASED_SURFACE_MODEL|GEOMETRIC_CURVE_SET)\s*\(/i;
const activeState =(run: BuildRun) => ['preparing', 'running'].includes(run.state);
export class Builds {
  private active = new Map<string, { run: BuildRun; controller: AbortController; done: Promise<void> }>();
  readonly runtime: Runtime;
  constructor(private store: Store, private history: History, private events: Events) { this.runtime = new Runtime(store.root); }
  private root(project: string, run?: string) {
    if (run !== undefined && !/^[a-f0-9-]{36}$/.test(run)) throw new HttpError(400, '构建编号无效');
    return path.join(this.store.projectRoot(project), 'builds', run || '');
  }
  private workspace(project: string, run: string) {
    this.root(project, run);
    // Keep Python working directories short: relative file APIs on Windows can
    // still hit MAX_PATH even when Node accepts a namespaced long path.
    return path.join(this.store.root, 'build-work', run);
  }
  private async persist(project: string, run: BuildRun) { await jsonWrite(path.join(this.root(project, run.id), 'run.json'), run); this.events.emit(project, 'build_changed', { id: run.id }); }
  async list(project: string) {
    await this.store.project(project);
    const dirs = await fs.readdir(this.root(project)).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    const runs = await Promise.all(dirs.filter(id => /^[a-f0-9-]{36}$/.test(id)).map(async id => {
      try { return await this.read(project, id); }
      catch (error) { if (error instanceof HttpError && error.status === 404) return null; throw error; }
    }));
    return runs.filter((run): run is BuildRun => run !== null).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async read(project: string, id: string): Promise<BuildRun> {
    await this.store.project(project);
    const active = this.active.get(project);
    if (active?.run.id === id) {
      // Expose a terminal state only after its record is durable and its lock is released.
      if (!activeState(active.run)) await active.done;
      return structuredClone(active.run);
    }
    const run = await jsonRead<BuildRun | null>(path.join(this.root(project, id), 'run.json'), null);
    if (!run) throw new HttpError(404, '构建不存在'); return run;
  }
  async recover() {
    for (const project of await this.store.records()) for (const run of await this.list(project.id)) if (activeState(run)) {
      run.state = 'interrupted'; run.error = '服务在构建期间中断；原项目未被构建产物覆盖，请重新构建'; run.finishedAt = new Date().toISOString(); await this.persist(project.id, run);
    }
  }
  /** Omitted engine preserves the configured CAD runtime; gmsh explicitly uses the thermal geometry environment. */
  async start(project: string, source: unknown, expectedSource: unknown, expectedParameters?: unknown, engine: unknown = 'cadflow', candidate?: string, target?: { partId?: string; baseRevision?: string | null }) {
    if (engine !== 'cadflow' && engine !== 'gmsh') throw new HttpError(400, '构建引擎必须为 cadflow 或 gmsh');
    const release = this.store.acquire(project, '构建');
    let dispatched = false;
    try {
      const record = await this.store.project(project); await this.history.recover(project);
      if (target?.partId !== undefined && target.partId !== record.partId) throw new HttpError(409, '零件已更换');
      const creating = expectedSource === null && typeof candidate === 'string';
      if (typeof source !== 'string' || !/\.py$/i.test(source) || (!creating && typeof expectedSource !== 'string')) throw new HttpError(400, '请选择已保存的 Python 源码');
      if (foreignTopLevel(project).has(source.split(/[\\/]/)[0].toLowerCase())) throw new HttpError(409, '请在目标零件中构建源码');
      const file = await safePath(this.store.workspace(project), source, !creating);
      if (creating && (/^[.]|[\\/]|[ _-]v\d+\.py$/i.test(source) || (await fs.readdir(this.store.workspace(project))).some(n => /\.py$/i.test(n))))
        throw new HttpError(409, '请使用已有主入口或指定唯一的新源码文件名');
      const stat = creating ? null : await fs.stat(file);
      if (stat && (!stat.isFile() || stat.size > 2 * 1024 * 1024)) throw new HttpError(413, '源码文件超过 2 MB');
      const bytes = creating ? null : await fs.readFile(file);
      if ((bytes?.toString('utf8') ?? null) !== expectedSource) throw new HttpError(409, '源码已变化，请刷新并保存后构建');
      const parameters = creating ? { hash: null, document: null } : await new Parameters(this.store, this.history).read(project, source);
      if ((expectedParameters ?? null) !== parameters.hash) throw new HttpError(409, '参数已变化，请重新载入参数后构建');
      const runtime = engine === 'gmsh'
        ? await jsonRead<{executable?: string}>(path.join(this.store.root, 'thermal-runtime.json'), {})
        : await this.runtime.config();
      const executable = runtime.executable;
      if (typeof executable !== 'string' || !executable || /[\0\r\n]/.test(executable) || (engine === 'gmsh' && !path.isAbsolute(executable))) throw new HttpError(422, '请先配置 Gmsh 热几何 Python 解释器的绝对路径');
      const run: BuildRun = { id: randomUUID(), source, sourceHash: bytes ? digest(bytes) : '', executable, engine, createdAt: new Date().toISOString(), state: 'preparing', log: '', truncated: false, artifacts: [] };
      const current = (await this.history.publications(project))[0];
      run.baseRevision = current?.id ?? null;
      if (target?.baseRevision !== undefined && run.baseRevision !== target.baseRevision) throw new HttpError(409, '当前修订已变化');
      if (candidate !== undefined) {
        if (typeof candidate !== 'string' || Buffer.byteLength(candidate) > 2_000_000) throw new HttpError(400, '候选源码无效');
        if (current && current.primarySource !== source) throw new HttpError(409, '请修改原主入口 ' + current.primarySource);
        run.candidateHash = digest(Buffer.from(candidate));
        run.edits = parameterEdits(bytes?.toString('utf8') ?? '', candidate);
      }
      if (parameters.document && parameters.hash) run.parameters = { path: parameters.path, hash: parameters.hash, values: parameters.document.parameters.map(({ name, value, unit }) => ({ name, value, unit })) };
      await this.persist(project, run);
      const controller = new AbortController();
      const done = Promise.resolve().then(() => this.execute(project, run, controller.signal, candidate)).finally(() => { this.active.delete(project); release(); this.events.emit(project, 'build_changed', { id: run.id }); });
      this.active.set(project, { run, controller, done }); dispatched = true;
      void done.catch(error => console.error('构建记录保存失败：', (error as Error).message));
      return structuredClone(run);
    } finally { if (!dispatched) release(); }
  }
  private async execute(project: string, run: BuildRun, signal: AbortSignal, candidate?: string) {
    try {
      const before = await this.history.snapshot(project, `构建 ${run.source} 前`); run.revision = before.id;
      const workspace = this.workspace(project, run.id);
      const originals = new Map((await this.history.materialize(project, before.id, workspace, signal)).map(e => [e.path, e.hash]));
      if ((originals.get(run.source) ?? '') !== run.sourceHash) throw new Error('源码在构建准备期间发生变化，请重试');
      if ((originals.get(parameterPath(run.source)) ?? null) !== (run.parameters?.hash ?? null)) throw new Error('参数在构建准备期间发生变化，请重新载入后重试');
      signal.throwIfAborted(); run.state = 'running'; await this.persist(project, run);
      const entry = await safePath(workspace, run.source, !!run.sourceHash);
      if (candidate !== undefined) {
        await fs.writeFile(entry, candidate);
        originals.set(run.source, run.candidateHash!);
      }
      for (const name of (await this.history.publications(project))[0]?.formats ?? []) {
        await fs.rm(await safePath(workspace, name, false), { force: true });
        originals.delete(name);
      }
      const result = await runProcess(run.executable, ['-u', entry], { cwd: workspace, signal, timeout: 10 * 60 * 1000, output: text => {
        if (!text) return; run.log += text;
        if (run.log.length > 512000) { run.log = run.log.slice(-512000); run.truncated = true; }
      } });
      run.exitCode = result.code;
      if (signal.aborted) throw new Error('构建已取消');
      if (result.timedOut) throw new Error('构建超过 10 分钟，已终止');
      if (result.code !== 0) throw new Error(`脚本退出码 ${result.code}；请查看日志`);
      let total = 0, files = 0;
      const scan = async (dir: string, depth: number) => {
        signal.throwIfAborted(); if (depth > 32) throw new Error('构建产物目录过深');
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.') || ['node_modules', 'venv', '__pycache__'].includes(entry.name)) continue;
          if (entry.isSymbolicLink()) throw new Error('构建产物包含符号链接，拒绝发布');
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) { await scan(file, depth + 1); continue; }
          if (!entry.isFile()) throw new Error('构建产物包含特殊文件');
          const stat = await fs.stat(file); total += stat.size;
          if (++files > 10000 || stat.size > 128 * 1024 * 1024 || total > 2 * 1024 ** 3) throw new Error('构建目录超过容量限制');
          const bytes = await fs.readFile(file), hash = digest(bytes), relative = path.relative(workspace, file).split(path.sep).join('/');
          if (originals.get(relative) === hash) continue;
          // gmsh writes a header-only STEP without error when the OCC model was not synchronized; CATIA then opens an empty part.
          if (/\.(step|stp)$/i.test(entry.name) && !stepGeometry.test(bytes.toString('latin1'))) throw new Error(`${relative} 不含任何实体、曲面或曲线（gmsh 需在 gmsh.write 之前调用 gmsh.model.occ.synchronize()）`);
          run.artifacts.push({ path: relative, size: stat.size, hash });
        }
      };
      await scan(workspace, 0); signal.throwIfAborted(); run.state = 'succeeded';
      if (digest(await fs.readFile(entry)) !== originals.get(run.source)) throw new Error('构建修改了主入口，拒绝发布');
    } catch (error) { run.state = signal.aborted ? 'cancelled' : 'failed'; run.error = (error as Error).message; run.artifacts = []; }
    finally { run.finishedAt = new Date().toISOString(); await this.persist(project, run); }
  }
  async cancel(project: string, id: string) {
    const run = await this.read(project, id), active = this.active.get(project);
    if (active?.run.id === id) { active.controller.abort(); await active.done; }
    return this.read(project, run.id);
  }
  async file(project: string, id: string, relative: string) {
    const run = await this.read(project, id), artifact = run.artifacts.find(a => a.path === relative);
    if (run.state !== 'succeeded' || !artifact) throw new HttpError(404, '没有可下载的成功产物');
    const file = await safePath(this.workspace(project, id), relative), stat = await fs.stat(file);
    if (!stat.isFile() || stat.size !== artifact.size || stat.size > 128 * 1024 * 1024) throw new HttpError(409, '构建产物已变化');
    const bytes = await fs.readFile(file); if (digest(bytes) !== artifact.hash) throw new HttpError(409, '构建产物已变化'); return bytes;
  }
  async publish(project: string, id: string, archiveOnly = false, scope?: { partId?: string; baseRevision?: string | null; primaryModel?: string; confirmFiles?: string; relationPin?: import('./relations.js').RelationPin }) {
    const release = this.store.acquire(project);
    const staging = path.join(this.root(project, id), 'publish');
    try {
      await this.history.recover(project); const run = await this.read(project, id);
      if (scope?.partId !== undefined && scope.partId !== (await this.store.project(project)).partId) throw new HttpError(409, '零件已更换');
      if (scope?.baseRevision !== undefined && scope.baseRevision !== run.baseRevision) throw new HttpError(409, '构建基线与修改目标不符');
      if (run.state !== 'succeeded' || !run.artifacts.length) throw new HttpError(409, '构建没有可保存的成功产物');
      const steps = run.artifacts.map(a => a.path).filter(name => /\.(step|stp)$/i.test(name));
      if (!archiveOnly && steps.length > 1 && !run.publishedRevision && !steps.includes(scope?.primaryModel ?? ''))
        throw Object.assign(new HttpError(409, '请选择主 STEP 模型'), { models: steps });
      const prefix = `builds/${id}`, target = await safePath(this.store.workspace(project), prefix, false);
      if (run.artifacts.some(a => a.path === 'studio-build-manifest.json')) throw new HttpError(409, '构建产物使用了保留的 studio-build-manifest.json 文件名');
      const finalize = async () => {
        await this.store.touch(project);
        if (archiveOnly || (!run.candidateHash && !run.artifacts.some(a => /\.(step|stp|fcstd|scadpkg|stl|glb|obj)$/i.test(a.path)))) {
          run.publishedRevision = (await this.history.snapshot(project, '归档构建产物 ' + run.source)).id;
          await this.persist(project, run);
          this.events.emit(project, 'artifacts_changed', {});
          return { path: prefix };
        }
        const previous = (await this.history.publications(project))[0];
        if (previous && !previous.archive.startsWith('parametric/') && previous.primarySource !== run.source)
          throw new HttpError(409, '请使用原主入口 ' + previous.primarySource + ' 或明确派生零件');
        if (/^(builds|parametric\/exports)\//i.test(run.source)) throw new HttpError(409, '归档源码不能作为主入口');
        const outputs = new Map<string, Buffer>(), edits = new Map<string, Buffer>();
        const stem = path.posix.basename(run.source, path.posix.extname(run.source));
        for (const artifact of run.artifacts) {
          if (steps.length > 1 && steps.includes(artifact.path) && artifact.path !== scope?.primaryModel) continue;
          if (!/\.(step|stp|fcstd|scadpkg|stl|glb|obj)$/i.test(artifact.path)) continue;
          const ext = path.extname(artifact.path).toLowerCase().replace('.stp', '.step').replace('.fcstd', '.FCStd');
          const name = stem + ext;
          if (outputs.has(name)) throw new HttpError(409, '多个同格式模型，请明确主模型后发布');
          const bytes = await fs.readFile(await safePath(target, artifact.path));
          if (digest(bytes) !== artifact.hash) throw new HttpError(409, '归档产物已变化');
          outputs.set(name, bytes);
        }
        if (run.candidateHash) {
          const bytes = await fs.readFile(await safePath(this.workspace(project, id), run.source));
          if (digest(bytes) !== run.candidateHash || !outputs.size) throw new HttpError(409, '候选源码已变化或缺少模型');
          edits.set(run.source, bytes);
        }
        const sources = await this.history.sourcePaths(project, run.revision!, parameterPath(run.source));
        if (!run.sourceHash) sources.push(run.source);
        const publication = await this.history.publish(project, { requestId: id, primarySource: run.source, sources, archive: prefix }, outputs, run.baseRevision ?? null, edits, async () => {
          const { changes } = await this.history.compare(project, run.revision!);
          if (changes.some(c => sources.includes(c.path) || c.path === parameterPath(run.source) || (/\.py$/i.test(c.path) && !/^(builds|parametric)\//.test(c.path))))
            throw new HttpError(409, '构建后源码或参数已变化，请重新构建');
        }, scope?.confirmFiles, scope?.relationPin);
        run.publishedRevision = publication.id;
        await this.persist(project, run);
        // Clients show the published CAD (STEP first) without the user picking it from the file list.
        const model = run.artifacts.find(a => /\.(step|stp)$/i.test(a.path)) ?? run.artifacts.find(a => supportedModels.test(a.path) && !/\.zip$/i.test(a.path));
        this.events.emit(project, 'artifacts_changed', model ? { open: publication.formats.find(f => /\.step$/i.test(f)) ?? publication.formats[0] ?? `${prefix}/${model.path}` } : {});
        return { path: prefix };
      };
      if (run.published) { if (run.publishedRevision) return { path: run.published }; return await finalize(); }
      try { await fs.access(target); throw new HttpError(409, '目标目录已存在，保留已有成果'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      await fs.mkdir(staging, { recursive: true });
      for (const artifact of run.artifacts) {
        const bytes = await this.file(project, id, artifact.path), file = await safePath(staging, artifact.path, false);
        await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes);
      }
      await jsonWrite(path.join(staging, 'studio-build-manifest.json'), { id, source: run.source, sourceHash: run.candidateHash ?? run.sourceHash, parameters: run.parameters, executable: run.executable, engine: run.engine, revision: run.revision, createdAt: run.createdAt, artifacts: run.artifacts });
      await this.history.snapshot(project, '保存构建产物前');
      await fs.mkdir(path.dirname(target), { recursive: true }); await fs.rename(staging, target);
      run.published = prefix; await this.persist(project, run);
      return await finalize();
    } finally { release(); }
  }
  async dispose() { for (const active of this.active.values()) active.controller.abort(); await Promise.allSettled([...this.active.values()].map(a => a.done)); }
}
