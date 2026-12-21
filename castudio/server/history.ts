import { parameterLinks } from '../shared/parameter-links.js';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { FileChange, Revision, RevisionComparison, RevisionFileDiff, RevisionKind } from '../shared/types.js';
import { foreignTopLevel, HttpError, jsonRead, jsonWrite, safePath, Store } from './storage.js';
import { checkStep, type RelationPin } from './relations.js';
import { tr } from '../shared/i18n.js';

type Entry = { path: string; hash: string; size: number };
type Snapshot = Revision & { entries: Entry[] };
type Publication = {
  id: string; requestId: string; primarySource: string; sources: string[]; formats: string[];
  createdAt: string; restoredFrom?: string; archive: string;
  inspection?: { run: string; sha256: string; count: number };
};
type Journal = { backup: string; paths?: string[]; requestId?: string };
const ignored = new Set(['node_modules', '__pycache__', 'venv']);
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const fingerprint = (entries: Entry[]) => digest(JSON.stringify(entries));
const metadata = ({ entries, ...revision }: Snapshot): Revision => revision;

// Revision data lives outside the Agent workspace. Blobs are immutable and deduplicated.
export class History {
  constructor(readonly store: Store, private readonly checkDrafts?: (id: string) => Promise<void>) {}
  private root(id: string) { return path.join(this.store.projectRoot(id), 'history'); }
  private blob(id: string, hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new HttpError(400, '无效历史摘要');
    return path.join(this.root(id), 'blobs', hash);
  }
  private async scan(id: string, save: boolean): Promise<Entry[]> {
    await this.store.project(id);
    const root = this.store.workspace(id), skipTop = foreignTopLevel(id), entries: Entry[] = []; let total = 0;
    if (save) await fs.mkdir(path.join(this.root(id), 'blobs'), { recursive: true });
    const visit = async (dir: string, depth: number) => {
      if (depth > 32) throw new HttpError(413, '项目目录过深，无法完整记录历史');
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        // A root project's `parts/` holds other parts' files, which have their own history.
        if (entry.name.startsWith('.') || ignored.has(entry.name) || (depth === 0 && skipTop.has(entry.name))) continue;
        const file = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) throw new HttpError(409, '请移除项目中的符号链接后再记录历史');
        if (entry.isDirectory()) { await visit(file, depth + 1); continue; }
        if (!entry.isFile()) throw new HttpError(409, '项目包含无法记录的特殊文件');
        const stat = await fs.stat(file);
        total += stat.size;
        if (stat.size > 128 * 1024 * 1024 || total > 2 * 1024 ** 3 || entries.length >= 10000) throw new HttpError(413, '历史容量限制：单文件 128 MB、项目 2 GB、10000 个文件');
        const bytes = await fs.readFile(file), after = await fs.stat(file);
        if (stat.size !== bytes.length || stat.mtimeMs !== after.mtimeMs) throw new HttpError(409, '文件在记录期间发生变化，请重试');
        const hash = digest(bytes);
        entries.push({ path: path.relative(root, file).split(path.sep).join('/'), hash, size: bytes.length });
        if (save) {
          const target = this.blob(id, hash);
          try { await fs.access(target); }
          catch { const temporary = `${target}.${randomUUID()}.tmp`; await fs.writeFile(temporary, bytes); await fs.rename(temporary, target); }
        }
      }
    };
    await visit(root, 0);
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }
  async list(id: string): Promise<Revision[]> {
    await this.store.project(id);
    return jsonRead(path.join(this.root(id), 'index.json'), []);
  }
  async snapshot(id: string, label: string, kind: RevisionKind = 'manual'): Promise<Revision> {
    const entries = await this.scan(id, true);
    const value: Snapshot = { id: randomUUID(), label: label.trim().slice(0, 160) || '保存版本', kind, createdAt: new Date().toISOString(), files: entries.length, bytes: entries.reduce((sum, e) => sum + e.size, 0), fingerprint: fingerprint(entries), entries };
    await jsonWrite(path.join(this.root(id), `${value.id}.json`), value);
    await jsonWrite(path.join(this.root(id), 'index.json'), [metadata(value), ...await this.list(id)]);
    return metadata(value);
  }
  private async read(id: string, revision: string): Promise<Snapshot> {
    await this.store.project(id);
    if (!/^[a-f0-9-]{36}$/.test(revision)) throw new HttpError(400, '无效版本编号');
    const value = await jsonRead<Snapshot | null>(path.join(this.root(id), `${revision}.json`), null);
    if (!value) throw new HttpError(404, '版本不存在');
    if (value.fingerprint !== fingerprint(value.entries)) throw new HttpError(409, '版本记录损坏');
    return value;
  }
  private async bytes(id: string, entry: Entry) {
    const bytes = await fs.readFile(this.blob(id, entry.hash));
    if (digest(bytes) !== entry.hash || bytes.length !== entry.size) throw new HttpError(409, `历史文件校验失败：${entry.path}`);
    return bytes;
  }
  async sourcePaths(id: string, revision: string, parameters: string) {
    const { entries } = await this.read(id, revision);
    return entries.map(e => e.path).filter(name => name === parameters || (/\.py$/i.test(name) && !/^(builds|parametric)\//.test(name)));
  }
  async file(id: string, revision: string, relative: string): Promise<Buffer> {
    const value = await this.read(id, revision), entry = value.entries.find(e => e.path === relative);
    if (!entry) throw new HttpError(404, '该版本没有此文件');
    return this.bytes(id, entry);
  }
  async materialize(id: string, revision: string, target: string, signal: AbortSignal) {
    const value = await this.read(id, revision);
    await fs.mkdir(target, { recursive: true });
    for (const entry of value.entries) {
      signal.throwIfAborted();
      const file = await safePath(target, entry.path, false);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, await this.bytes(id, entry));
    }
    return value.entries;
  }
  async compare(id: string, revision: string): Promise<RevisionComparison> {
    const value = await this.read(id, revision), current = await this.scan(id, false);
    const before = new Map(value.entries.map(e => [e.path, e])), after = new Map(current.map(e => [e.path, e]));
    const changes: FileChange[] = [];
    for (const relative of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      const a = before.get(relative), b = after.get(relative);
      if (a?.hash !== b?.hash) changes.push({ path: relative, status: !a ? 'added' : !b ? 'deleted' : 'modified', beforeSize: a?.size ?? 0, afterSize: b?.size ?? 0 });
    }
    return { revision: metadata(value), fingerprint: fingerprint(current), changes, models: value.entries.filter(e => /\.(glb|gltf|stl|obj|step|stp|scadpkg)$/i.test(e.path)).map(({ path, size }) => ({ path, size })) };
  }
  async diff(id: string, revision: string, relative: string): Promise<RevisionFileDiff> {
    const value = await this.read(id, revision), entry = value.entries.find(e => e.path === relative);
    const file = await safePath(this.store.workspace(id), relative, false);
    const stat = await fs.stat(file).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
    const text = /\.(py|json|md|txt|ts|js|yaml|yml|toml|csv|svg|dxf)$/i.test(relative);
    const truncated = (entry?.size ?? 0) > 200000 || (stat?.size ?? 0) > 200000;
    if (!text || truncated) return { path: relative, before: null, after: null, binary: !text, truncated };
    return { path: relative, before: entry ? (await this.bytes(id, entry)).toString('utf8') : null, after: stat ? await fs.readFile(file, 'utf8') : null, binary: false, truncated: false };
  }
  private async apply(id: string, snapshot: Snapshot, paths?: string[]) {
    const root = this.store.workspace(id), current = (await this.scan(id, false)).filter(e => !paths || paths.includes(e.path));
    if (paths) snapshot = { ...snapshot, entries: snapshot.entries.filter(e => paths.includes(e.path)) };
    const targets = new Set(snapshot.entries.map(e => e.path));
    // Validate every destination and blob before changing any project file.
    for (const entry of snapshot.entries) {
      const file = await safePath(root, entry.path, false);
      const stat = await fs.stat(file).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
      if (stat && !stat.isFile()) throw new HttpError(409, `文件与目录冲突：${entry.path}`);
      await this.bytes(id, entry);
    }
    for (const entry of snapshot.entries) {
      if (current.some(e => e.path === entry.path && e.hash === entry.hash)) continue;
      const file = await safePath(root, entry.path, false);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const temporary = path.join(path.dirname(file), `.studio-restore-${randomUUID()}.tmp`);
      await fs.writeFile(temporary, await this.bytes(id, entry));
      try { await fs.rename(temporary, file); } finally { await fs.unlink(temporary).catch(() => {}); }
    }
    for (const entry of current) if (!targets.has(entry.path)) await fs.unlink(await safePath(root, entry.path));
  }
  async recover(id: string) {
    const journal = path.join(this.root(id), 'pending.json');
    const pending = await jsonRead<Journal | null>(journal, null);
    if (!pending) return;
    if (!pending.requestId || !(await this.publications(id)).some(p => p.requestId === pending.requestId))
      await this.apply(id, await this.read(id, pending.backup), pending.paths);
    await fs.unlink(journal);
  }
  /** Newest first. The atomic replacement of this index commits all formats together. */
  async publications(id: string): Promise<Publication[]> {
    await this.store.project(id);
    return this.store.publicationIndex<Publication>(id);
  }
  /** Source annotations in the frozen revision, never inferred from imported STEP topology. */
  async features(id: string, revision: string) {
    const publication = (await this.publications(id)).find(p => p.id === revision);
    if (!publication) throw new HttpError(404, tr('发布修订不存在', 'Published revision not found'));
    type Node = { source: string; line: number; kind: string; name: string; inputs: string[]; parameters: string[]; constraints: string[] };
    const nodes: Node[] = [];
    for (const source of publication.sources.filter(name => name.endsWith('.py'))) {
      const lines = (await this.file(id, revision, source)).toString('utf8').split(/\r?\n/);
      const declared = new Set<string>();
      let current: Node | undefined;
      for (const [index, line] of lines.entries()) {
        const marker = line.match(/^\s*# ---- (params|feature): (.+?) ----\s*$/);
        if (marker) {
          const args = lines[index - 1]?.match(/^def _\(([^)]*)\):/)?.[1];
          current = { source, line: index + 1, kind: marker[1], name: marker[2],
            inputs: args ? args.split(',').map(s => s.trim()) : [], parameters: [], constraints: [] };
          nodes.push(current);
        } else if (/^(@|def |class )/.test(line)) current = undefined;
        else if (current) {
          const constraint = line.match(/^\s*# constraint: (.+)/);
          if (constraint) current.constraints.push(constraint[1]);
          const assignment = line.match(/^\s*([A-Za-z_]\w*)\s*=(?!=)/);
          if (current.kind === 'params' && assignment) {
            declared.add(assignment[1]);
            current.parameters.push(line.trim());
          }
          // Plain scripts can use module-level parameters without notebook cell arguments.
          if (current.kind === 'feature') {
            const code = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#.*$/g, '');
            for (const token of code.match(/\b[A-Za-z_]\w*\b/g) ?? []) {
              if (declared.has(token) && !current.inputs.includes(token)) current.inputs.push(token);
            }
          }
        }
      }
    }
    const snapshot = await this.read(id, revision);
    const models = snapshot.entries.filter(e => publication.formats.includes(e.path)).map(({ path, hash }) => ({ path, hash }));
    return { revision, primarySource: publication.primarySource, models, nodes, parameterLinks: parameterLinks(nodes) };
  }
  /** Confirmation covers only the observed files, bytes and base revision. */
  async checkOutputs(id: string, names: string[], confirmation?: string, snapshot?: Entry[]) {
    const current = (await this.publications(id))[0];
    const prior = current && await this.read(id, current.id);
    const entries = snapshot ?? await this.scan(id, false);
    const conflicts = entries.filter(e => (names.includes(e.path) || current?.formats.includes(e.path))
      && (!current?.formats.includes(e.path) || prior?.entries.find(old => old.path === e.path)?.hash !== e.hash));
    if (!conflicts.length) return;
    const confirmFiles = digest(JSON.stringify([id, current?.id, conflicts]));
    if (confirmFiles !== confirmation) {
      const detail = conflicts.map(e => e.path + ' (' + e.size + ' B)').join('、');
      throw Object.assign(new HttpError(409, '磁盘文件与发布记录不同或已有同名文件：' + detail + '。确认后将先保存到历史，再替换或移出当前目录。'), { confirmFiles });
    }
  }
  async publish(id: string, spec: Omit<Publication, 'id' | 'createdAt' | 'formats'>, outputs: Map<string, Buffer>,
    base: string | null, edits = new Map<string, Buffer>(), check?: () => Promise<void>, confirmation?: string, pin?: RelationPin) {
    const list = await this.publications(id), previous = list[0];
    const duplicate = list.find(p => p.requestId === spec.requestId);
    if (duplicate) {
      if (duplicate.archive !== spec.archive) throw new HttpError(409, '请求编号已用于其他发布');
      return duplicate;
    }
    if ((previous?.id ?? null) !== base) throw new HttpError(409, '当前修订已变化，请重新构建');
    const formats = [...outputs.keys()];
    const measurements = await checkStep(this.store, id, outputs, pin);
    const changes = new Map<string, Buffer | null>([...outputs, ...edits]);
    for (const old of previous?.formats ?? []) if (!outputs.has(old)) changes.set(old, null);
    const backup = await this.snapshot(id, '切换修订前', 'before-restore');
    const before = await this.read(id, backup.id);
    await this.checkOutputs(id, formats, confirmation, before.entries);
    await check?.();
    await this.checkDrafts?.(id);
    // The editor can save while the asynchronous baseline checks are running.
    for (const name of changes.keys()) {
      const file = await safePath(this.store.workspace(id), name, false);
      const actual = await fs.readFile(file).then(digest, error => { if (error.code === 'ENOENT') return undefined; throw error; });
      if (actual !== before.entries.find(e => e.path === name)?.hash) throw new HttpError(409, '确认期间磁盘文件已变化，请重新检查 ' + name);
    }
    const journal = path.join(this.root(id), 'pending.json');
    await jsonWrite(journal, { backup: backup.id, paths: [...changes.keys()], requestId: spec.requestId });
    try {
      for (const [name, bytes] of changes) {
        const file = await safePath(this.store.workspace(id), name, false);
        if (!bytes) { await fs.rm(file, { force: true }); continue; }
        await fs.mkdir(path.dirname(file), { recursive: true });
        const tmp = path.join(path.dirname(file), '.studio-publish-' + randomUUID());
        await fs.writeFile(tmp, bytes);
        try { await fs.rename(tmp, file); } finally { await fs.rm(tmp, { force: true }); }
      }
      const revision = await this.snapshot(id, '发布 · ' + spec.primarySource);
      const saved = await this.read(id, revision.id);
      for (const name of [...spec.sources, ...changes.keys()]) {
        const bytes = changes.get(name);
        const expected = bytes === undefined ? before.entries.find(e => e.path === name)?.hash : bytes && digest(bytes);
        if (saved.entries.find(e => e.path === name)?.hash !== (expected ?? undefined)) throw new HttpError(409, '发布中途文件变化 ' + name);
      }
      const publication = { ...spec, formats, id: revision.id, createdAt: revision.createdAt, ...(measurements && { measurements }) };
      await jsonWrite(path.join(this.root(id), 'publications.json'), [publication, ...list]);
      return publication;
    } finally { await this.recover(id); }
  }
  /** Restore only owned sources and outputs. Independent files and newer archives stay in place. */
  async restorePublication(id: string, revision: string, base: string, requestId: string, confirmation?: string) {
    const list = await this.publications(id), current = list[0], target = list.find(p => p.id === revision);
    const duplicate = list.find(p => p.requestId === requestId);
    if (duplicate) {
      if (duplicate.restoredFrom !== revision) throw new HttpError(409, tr('请求编号已用于其他修订', 'This request ID was already used for another revision'));
      return duplicate;
    }
    if (!target) throw new HttpError(404, tr('发布修订不存在', 'Published revision not found'));
    const edits = new Map<string, Buffer>(), outputs = new Map<string, Buffer>();
    for (const name of target.formats) outputs.set(name, await this.file(id, revision, name));
    for (const name of target.sources) edits.set(name, await this.file(id, revision, name));
    if (target.archive.startsWith('parametric/')) edits.set('parametric/published.json', await this.file(id, revision, 'parametric/published.json'));
    return this.publish(id, { requestId, restoredFrom: revision, archive: target.archive, primarySource: target.primarySource, sources: target.sources }, outputs, base, edits, async () => {
      const { changes } = await this.compare(id, current.id);
      if (changes.some(c => current.sources.includes(c.path) || edits.has(c.path))) throw new HttpError(409, tr('存在未发布源码，请先保存并发布', 'There is unpublished source; save and publish it first'));
    }, confirmation);
  }
  async restore(id: string, revision: string, expectedFingerprint: string, confirmation?: string) {
    await this.recover(id);
    const target = await this.read(id, revision), comparison = await this.compare(id, revision);
    await this.checkDrafts?.(id);
    if (comparison.fingerprint !== expectedFingerprint) throw new HttpError(409, tr('项目已发生变化，请刷新差异后再恢复', 'The project has changed; refresh the differences before restoring'));
    const releases = await this.publications(id);
    if (releases.length) {
      if (!releases.some(p => p.id === revision)) throw new HttpError(409, tr('请从发布历史恢复，内部检查点可单独读取文件', 'Restore from publish history; files in internal checkpoints can be read individually'));
      const backup = await this.snapshot(id, '恢复发布前', 'before-restore');
      await this.restorePublication(id, revision, releases[0].id, randomUUID(), confirmation);
      return { backup, restored: metadata(target) };
    }
    const backup = await this.snapshot(id, `恢复前 · ${target.label}`, 'before-restore');
    if (backup.fingerprint !== expectedFingerprint) throw new HttpError(409, tr('项目在备份期间发生变化，请刷新差异后再恢复', 'The project changed during backup; refresh the differences before restoring'));
    const journal = path.join(this.root(id), 'pending.json');
    await jsonWrite(journal, { backup: backup.id });
    try {
      await this.apply(id, target);
      await this.snapshot(id, `已恢复 · ${target.label}`, 'after-restore');
      await fs.unlink(journal);
      return { backup, restored: metadata(target) };
    } catch (error) {
      try { await this.recover(id); }
      catch { throw new HttpError(500, tr('恢复中断，原项目已保存在恢复前版本中；请检查磁盘后重启以恢复原文件', 'Restore was interrupted; the original project is saved in the pre-restore version. Check the disk, then restart to recover the original files')); }
      throw error;
    }
  }
}
