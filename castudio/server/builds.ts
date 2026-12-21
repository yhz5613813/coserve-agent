import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuildRun } from '../shared/types.js';
import { Store, HttpError, jsonRead, jsonWrite, foreignTopLevel, safePath, supportedModels } from './storage.js';
import { History } from './history.js';
import { Runtime } from './runtime.js';
import { Parameters, parameterPath } from './parameters.js';
import { parameterEdits, sourceParameters, withSourceValues } from '../shared/source-parameters.js';
import { runProcess } from './process.js';
import type { Events } from './events.js';
import { tr } from '../shared/i18n.js';
import { outsideRequest } from './locale.js';
import { checksPassed, type CadInspectionJob } from '../shared/cad-inspections.js';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// A retry without inspectionRun must not bypass a failure on the same immutable STEP.
export function requireResolvedChecks(records: CadInspectionJob[], build: string, model: string, hash: string) {
  for (const job of records) {
    if (job.source.build !== build || job.source.path !== model || job.source.sha256 !== hash) continue;
    if (job.state === 'queued' || job.state === 'running') throw new HttpError(409, tr('该模型仍在检查，请等检查结束再发布', 'This model is still being checked; publish after the check finishes'));
    if (job.state !== 'succeeded' || job.result?.source.sha256 !== hash) continue;
    for (const check of job.result.features?.checks ?? []) {
      const { request, actual, target } = check;
      const mismatch = check.status === 'unknown' && request.tolerance == null && typeof request.evidence === 'string'
        && !request.evidence.startsWith('【参考】') && typeof actual === 'number' && typeof target === 'number'
        && target === request.target && Math.abs(actual - target) >= 0.0001;
      if (check.status === 'fail' || mismatch)
        throw new HttpError(409, tr('该候选有未解决的尺寸偏差，请修正后重新构建并检查：', 'This candidate has unresolved dimension deviations; fix them, then rebuild and check again: ') + String(request.evidence ?? request.kind));
    }
  }
}

export function checkedPublication(job: CadInspectionJob, build: string, model: string | undefined, hash: string | undefined) {
  if (job.source.build !== build || !model || job.source.path !== model || job.source.sha256 !== hash ||
      job.stale || job.staleInputs?.length || job.result?.source.sha256 !== hash)
    throw new HttpError(409, tr('检查与待发布 STEP 不一致或已过期，请重新检查', 'The check does not match the STEP to publish or is out of date; run the check again'));
  const checks = job.result?.features?.checks;
  if (job.state !== 'succeeded' || !checks || !checksPassed(checks))
    throw new HttpError(409, tr('检查未完成、缺少局部检查或仍有未通过的项目', 'The check is incomplete, missing local checks, or still has failing items'));
  return { run: job.id, sha256: job.source.sha256, count: checks.length };
}
/** A STEP data section with at least one solid, shell, surface model or curve set; header-only exports have none. */
const stepGeometry = /=\s*\(?\s*(MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS|FACETED_BREP|SHELL_BASED_SURFACE_MODEL|GEOMETRIC_CURVE_SET)\s*\(/i;
const activeState =(run: BuildRun) => ['preparing', 'running'].includes(run.state);
const launcher = fileURLToPath(new URL('../resources/parametric/feature_preview.py', import.meta.url));
async function previewNames(workspace: string, run: BuildRun) {
  const models = run.artifacts.filter(a => /\.stp$|\.step$/i.test(a.path));
  if (models.length !== 1) return;
  try {
    const file = await safePath(workspace, '.cadflow-preview/index.json');
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 256 * 1024) return;
    const { model, names, regions } = JSON.parse(await fs.readFile(file, 'utf8'));
    if (model === models[0].path && Array.isArray(names) && names.length >= 1 && names.length <= 24
      && names.every(n => typeof n === 'string' && n.length <= 120)) {
      if (Array.isArray(regions) && regions.length <= 512 && regions.every(row => Array.isArray(row) && row.length === 7
        && typeof row[0] === 'string' && row[0].length <= 120 && row.slice(1).every(Number.isFinite))) run.featureRegions = regions;
      return names;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') run.log += '\n无法读取特征预览记录';
  }
}
export class Builds {
  private active = new Map<string, { run: BuildRun; controller: AbortController; done: Promise<void> }>();
  readonly runtime: Runtime;
  constructor(private store: Store, private history: History, private events: Events) { this.runtime = new Runtime(store.root); }
  private root(project: string, run?: string) {
    if (run !== undefined && !/^[a-f0-9-]{36}$/.test(run)) throw new HttpError(400, tr('构建编号无效', 'Invalid build ID'));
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
    if (!run) throw new HttpError(404, tr('构建不存在', 'Build not found')); return run;
  }
  async recover() {
    for (const project of await this.store.records()) for (const run of await this.list(project.id)) if (activeState(run)) {
      run.state = 'interrupted'; run.error = '服务在构建期间中断；原项目未被构建产物覆盖，请重新构建'; run.finishedAt = new Date().toISOString(); await this.persist(project.id, run);
    }
  }
  /** Omitted engine preserves the configured CAD runtime; gmsh explicitly uses the thermal geometry environment. */
  async start(project: string, source: unknown, expectedSource: unknown, expectedParameters?: unknown, engine: unknown = 'cadflow', candidate?: string, target?: { partId?: string; baseRevision?: string | null; parameterEdit?: unknown }) {
    if (engine !== 'cadflow' && engine !== 'gmsh') throw new HttpError(400, tr('构建引擎必须为 cadflow 或 gmsh', 'Build engine must be cadflow or gmsh'));
    const release = this.store.acquire(project, '构建');
    let dispatched = false;
    try {
      const record = await this.store.project(project); await this.history.recover(project);
      if (target?.partId !== undefined && target.partId !== record.partId) throw new HttpError(409, tr('零件已更换', 'The part has changed'));
      const creating = expectedSource === null && typeof candidate === 'string';
      if (typeof source !== 'string' || !/\.py$/i.test(source) || (!creating && typeof expectedSource !== 'string')) throw new HttpError(400, tr('请选择已保存的 Python 源码', 'Choose a saved Python source file'));
      if (foreignTopLevel(project).has(source.split(/[\\/]/)[0].toLowerCase())) throw new HttpError(409, tr('请在目标零件中构建源码', 'Build the source in its target part'));
      const file = await safePath(this.store.workspace(project), source, !creating);
      if (creating && (/^[.]|[\\/]|[ _-]v\d+\.py$/i.test(source) || (await fs.readdir(this.store.workspace(project))).some(n => /\.py$/i.test(n))))
        throw new HttpError(409, tr('请使用已有主入口或指定唯一的新源码文件名', 'Use the existing main entry or give a unique new source file name'));
      const stat = creating ? null : await fs.stat(file);
      if (stat && (!stat.isFile() || stat.size > 2 * 1024 * 1024)) throw new HttpError(413, tr('源码文件超过 2 MB', 'Source file exceeds 2 MB'));
      const bytes = creating ? null : await fs.readFile(file);
      const saved = bytes?.toString('utf8') ?? null;
      if (saved !== expectedSource) {
        if (typeof expectedSource === 'string' && saved?.replace(/\r?\n$/, '') === expectedSource)
          throw new HttpError(409, tr('expectedSource 缺少文件末尾的换行符，请保留原文的 ' + (saved.endsWith('\r\n') ? 'CRLF' : 'LF') + ' 后重试', 'expectedSource is missing the trailing newline; keep the original ' + (saved.endsWith('\r\n') ? 'CRLF' : 'LF') + ' and retry'));
        throw new HttpError(409, tr('源码已变化，请刷新并保存后构建', 'The source has changed; refresh and save before building'));
      }
      const parameters = creating ? { hash: null, document: null } : await new Parameters(this.store, this.history).read(project, source);
      if ((expectedParameters ?? null) !== parameters.hash) throw new HttpError(409, tr('参数已变化，请重新载入参数后构建', 'Parameters have changed; reload them before building'));
      const runtime = engine === 'gmsh'
        ? await jsonRead<{executable?: string}>(path.join(this.store.root, 'thermal-runtime.json'), {})
        : await this.runtime.config();
      const executable = runtime.executable;
      if (typeof executable !== 'string' || !executable || /[\0\r\n]/.test(executable) || (engine === 'gmsh' && !path.isAbsolute(executable))) throw new HttpError(422, tr('请先配置 Gmsh 热几何 Python 解释器的绝对路径', 'Configure the absolute path of the Gmsh thermal geometry Python interpreter first'));
      const run: BuildRun = { id: randomUUID(), source, sourceHash: bytes ? digest(bytes) : '', executable, engine, createdAt: new Date().toISOString(), state: 'preparing', log: '', truncated: false, artifacts: [] };
      const current = (await this.history.publications(project))[0];
      run.baseRevision = current?.id ?? null;
      if (target?.baseRevision !== undefined && run.baseRevision !== target.baseRevision) throw new HttpError(409, tr('当前修订已变化', 'The current revision has changed'));
      if (target?.parameterEdit !== undefined) {
        const edit = target.parameterEdit;
        if (!edit || typeof edit !== 'object' || candidate !== undefined || typeof expectedSource !== 'string'
          || !('revision' in edit) || !('line' in edit) || !('name' in edit) || !('from' in edit) || !('to' in edit)
          || typeof edit.name !== 'string' || typeof edit.to !== 'number' || !Number.isFinite(edit.to))
          throw new HttpError(400, tr('请提供修订、特征行、参数名、原值和目标值', 'Provide the revision, feature line, parameter name, original value and target value'));
        if (!current || edit.revision !== current.id || source !== current.primarySource
          || !(await this.history.file(project, current.id, source)).equals(bytes!))
          throw new HttpError(409, tr('选区对应的源码或版本已变化，请重新定位', 'The source or version behind the selection has changed; locate it again'));
        const { nodes } = await this.history.features(project, current.id);
        const name = edit.name;
        const uses = nodes.filter(n => n.source === source && n.kind === 'feature' && n.inputs.includes(name));
        const matches = sourceParameters(expectedSource).filter(p => p.name === name);
        if (uses.length !== 1 || uses[0].line !== edit.line || matches.length !== 1 || matches[0].value !== edit.from)
          throw new HttpError(409, tr('参数共享、来源不唯一或原值已变化，请检查特征定义。line 应为 feature 行号。修改共享参数需核对所有受影响特征后提交完整 candidate。', 'The parameter is shared, has more than one source, or its original value has changed; check the feature definition. line must be the feature line number. To change a shared parameter, review every affected feature and submit a complete candidate.'));
        const { min, max } = matches[0];
        if ((min !== undefined && edit.to < min) || (max !== undefined && edit.to > max))
          throw new HttpError(400, tr('目标值超出参数范围', 'Target value is outside the parameter range'));
        candidate = withSourceValues(expectedSource, { [name]: edit.to });
      }
      if (candidate !== undefined) {
        if (typeof candidate !== 'string' || Buffer.byteLength(candidate) > 2_000_000) throw new HttpError(400, tr('候选源码无效', 'Invalid candidate source'));
        if (current && current.primarySource !== source) throw new HttpError(409, tr('请修改原主入口 ', 'Edit the original main entry ') + current.primarySource);
        run.candidateHash = digest(Buffer.from(candidate));
        run.edits = parameterEdits(bytes?.toString('utf8') ?? '', candidate);
      }
      if (parameters.document && parameters.hash) run.parameters = { path: parameters.path, hash: parameters.hash, values: parameters.document.parameters.map(({ name, value, unit }) => ({ name, value, unit })) };
      await this.persist(project, run);
      const controller = new AbortController();
      const done = outsideRequest(() => Promise.resolve().then(() => this.execute(project, run, controller.signal, candidate))).finally(() => { this.active.delete(project); release(); this.events.emit(project, 'build_changed', { id: run.id }); });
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
      const source = candidate ?? await fs.readFile(entry, 'utf8');
      const trace = run.engine === 'cadflow' && /\b(?:import|from)\s+cadflow\b/.test(source) && /\.export_step\s*\(/.test(source);
      const result = await runProcess(run.executable, trace ? ['-u', launcher, entry] : ['-u', entry], { cwd: workspace, signal, timeout: 10 * 60 * 1000, output: text => {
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
      if (trace) run.featurePreview = await previewNames(workspace, run);
    } catch (error) { run.state = signal.aborted ? 'cancelled' : 'failed'; run.error = (error as Error).message; run.artifacts = []; }
    finally { run.finishedAt = new Date().toISOString(); await this.persist(project, run); }
  }
  async cancel(project: string, id: string) {
    const run = await this.read(project, id), active = this.active.get(project);
    if (active?.run.id === id) { active.controller.abort(); await active.done; }
    return this.read(project, run.id);
  }
  async preview(project: string, id: string, index: number) {
    const run = await this.read(project, id);
    if (run.state !== 'succeeded' || !Number.isInteger(index) || !run.featurePreview?.[index]) throw new HttpError(404, tr('没有此特征预览', 'No such feature preview'));
    const file = await safePath(this.workspace(project, id), `.cadflow-preview/${index}.stl`);
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new HttpError(413, tr('预览帧无效', 'Invalid preview frame'));
    const bytes = await fs.readFile(file);
    if (bytes.length < 84 || bytes.readUInt32LE(80) * 50 + 84 !== bytes.length) throw new HttpError(422, tr('预览网格无效', 'Invalid preview mesh'));
    return bytes;
  }
  async file(project: string, id: string, relative: string) {
    const run = await this.read(project, id), artifact = run.artifacts.find(a => a.path === relative);
    if (run.state !== 'succeeded' || !artifact) throw new HttpError(404, tr('没有可下载的成功产物', 'No successful artifact to download'));
    const file = await safePath(this.workspace(project, id), relative), stat = await fs.stat(file);
    if (!stat.isFile() || stat.size !== artifact.size || stat.size > 128 * 1024 * 1024) throw new HttpError(409, tr('构建产物已变化', 'The build artifact has changed'));
    const bytes = await fs.readFile(file); if (digest(bytes) !== artifact.hash) throw new HttpError(409, tr('构建产物已变化', 'The build artifact has changed')); return bytes;
  }
  async publish(project: string, id: string, archiveOnly = false, scope?: { partId?: string; baseRevision?: string | null; primaryModel?: string; confirmFiles?: string; relationPin?: import('./relations.js').RelationPin }, inspection?: CadInspectionJob, recordsFor?: (project: string) => Promise<CadInspectionJob[]>) {
    const release = this.store.acquire(project);
    const staging = path.join(this.root(project, id), 'publish');
    try {
      await this.history.recover(project); const run = await this.read(project, id);
      if (scope?.partId !== undefined && scope.partId !== (await this.store.project(project)).partId) throw new HttpError(409, tr('零件已更换', 'The part has changed'));
      if (scope?.baseRevision !== undefined && scope.baseRevision !== run.baseRevision) throw new HttpError(409, tr('构建基线与修改目标不符', 'The build baseline does not match the edit target'));
      if (run.state !== 'succeeded' || !run.artifacts.length) throw new HttpError(409, tr('构建没有可保存的成功产物', 'The build has no successful artifacts to save'));
      const steps = run.artifacts.map(a => a.path).filter(name => /\.(step|stp)$/i.test(name));
      if (!archiveOnly && steps.length > 1 && !run.publishedRevision && !steps.includes(scope?.primaryModel ?? ''))
        throw Object.assign(new HttpError(409, tr('请选择主 STEP 模型', 'Choose the main STEP model')), { models: steps });
      const model = steps.length === 1 ? steps[0] : scope?.primaryModel;
      const modelHash = run.artifacts.find(a => a.path === model)?.hash;
      if (!archiveOnly && model && modelHash && recordsFor && !run.publishedRevision)
        requireResolvedChecks(await recordsFor(project), id, model, modelHash);
      const checked = inspection && checkedPublication(inspection, id, model, modelHash);
      const prefix = `builds/${id}`, target = await safePath(this.store.workspace(project), prefix, false);
      if (run.artifacts.some(a => a.path === 'studio-build-manifest.json')) throw new HttpError(409, tr('构建产物使用了保留的 studio-build-manifest.json 文件名', 'A build artifact uses the reserved file name studio-build-manifest.json'));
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
          throw new HttpError(409, tr('请使用原主入口 ' + previous.primarySource + ' 或明确派生零件', 'Use the original main entry ' + previous.primarySource + ' or explicitly derive a new part'));
        if (/^(builds|parametric\/exports)\//i.test(run.source)) throw new HttpError(409, tr('归档源码不能作为主入口', 'Archived source cannot be the main entry'));
        const outputs = new Map<string, Buffer>(), edits = new Map<string, Buffer>();
        const stem = path.posix.basename(run.source, path.posix.extname(run.source));
        for (const artifact of run.artifacts) {
          if (steps.length > 1 && steps.includes(artifact.path) && artifact.path !== scope?.primaryModel) continue;
          if (!/\.(step|stp|fcstd|scadpkg|stl|glb|obj)$/i.test(artifact.path)) continue;
          const ext = path.extname(artifact.path).toLowerCase().replace('.stp', '.step').replace('.fcstd', '.FCStd');
          const name = stem + ext;
          if (outputs.has(name)) throw new HttpError(409, tr('多个同格式模型，请明确主模型后发布', 'Several models share a format; choose the main model before publishing'));
          const bytes = await fs.readFile(await safePath(target, artifact.path));
          if (digest(bytes) !== artifact.hash) throw new HttpError(409, tr('归档产物已变化', 'The archived artifact has changed'));
          outputs.set(name, bytes);
        }
        if (run.candidateHash) {
          const bytes = await fs.readFile(await safePath(this.workspace(project, id), run.source));
          if (digest(bytes) !== run.candidateHash || !outputs.size) throw new HttpError(409, tr('候选源码已变化或缺少模型', 'The candidate source has changed or has no model'));
          edits.set(run.source, bytes);
        }
        const sources = await this.history.sourcePaths(project, run.revision!, parameterPath(run.source));
        if (!run.sourceHash) sources.push(run.source);
        const publication = await this.history.publish(project, { requestId: id, primarySource: run.source, sources, archive: prefix, inspection: checked }, outputs, run.baseRevision ?? null, edits, async () => {
          const { changes } = await this.history.compare(project, run.revision!);
          if (changes.some(c => sources.includes(c.path) || c.path === parameterPath(run.source) || (/\.py$/i.test(c.path) && !/^(builds|parametric)\//.test(c.path))))
            throw new HttpError(409, tr('构建后源码或参数已变化，请重新构建', 'The source or parameters changed after the build; rebuild'));
        }, scope?.confirmFiles, scope?.relationPin);
        run.publishedRevision = publication.id;
        await this.persist(project, run);
        // Clients show the published CAD (STEP first) without the user picking it from the file list.
        const model = run.artifacts.find(a => /\.(step|stp)$/i.test(a.path)) ?? run.artifacts.find(a => supportedModels.test(a.path) && !/\.zip$/i.test(a.path));
        this.events.emit(project, 'artifacts_changed', model ? { open: publication.formats.find(f => /\.step$/i.test(f)) ?? publication.formats[0] ?? `${prefix}/${model.path}` } : {});
        return { path: prefix };
      };
      if (run.published) { if (run.publishedRevision) return { path: run.published }; return await finalize(); }
      try { await fs.access(target); throw new HttpError(409, tr('目标目录已存在，保留已有成果', 'The target folder already exists; existing results are kept')); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      await fs.mkdir(staging, { recursive: true });
      for (const artifact of run.artifacts) {
        const bytes = await this.file(project, id, artifact.path), file = await safePath(staging, artifact.path, false);
        await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes);
      }
      let native_tree;
      if (modelHash && /^[a-f0-9]{64}$/.test(modelHash)) {
        const file = await safePath(this.workspace(project,id),'.cadflow-preview/'+modelHash+'.json',false);
        const stat = await fs.stat(file).catch(()=>null);
        if (stat?.isFile() && stat.size<256*1024) {
          const record = await jsonRead<any>(file,null).catch(()=>null);
          if (record?.source_sha256===modelHash) native_tree=record.native_tree;
        }
      }
      await jsonWrite(path.join(staging, 'studio-build-manifest.json'), { native_tree, source_sha256:modelHash, id, source: run.source, sourceHash: run.candidateHash ?? run.sourceHash, parameters: run.parameters, executable: run.executable, engine: run.engine, revision: run.revision, createdAt: run.createdAt, artifacts: run.artifacts });
      await this.history.snapshot(project, '保存构建产物前');
      await fs.mkdir(path.dirname(target), { recursive: true }); await fs.rename(staging, target);
      run.published = prefix; await this.persist(project, run);
      return await finalize();
    } finally { release(); }
  }
  async dispose() { for (const active of this.active.values()) active.controller.abort(); await Promise.allSettled([...this.active.values()].map(a => a.done)); }
}
