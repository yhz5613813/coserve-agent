import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Express } from 'express';
import { tr } from '../shared/i18n.js';
import type { Builds } from './builds.js';
import type { History } from './history.js';
import { runProcess } from './process.js';
import { requireHarness, rendererPython } from './reference-file.js';
import { checkRelative, HttpError, type Store } from './storage.js';
import { checkReading, locate, nameSets, type Solid, validReadings, validTarget } from './structure.js';

const worker = fileURLToPath(new URL('../resources/parametric/change_evidence.py', import.meta.url));
const factsWorker = fileURLToPath(new URL('../resources/parametric/structure_facts.py', import.meta.url));
const FACTS_SECONDS = 10;
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const step = /\.ste?p$/i;

/** The two disjoint selections refer to the same immutable STEP, not to viewport mesh numbers. */
function validProjection(value: unknown): value is { sha256: string; first: number[]; second: number[]; direction: number[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { sha256, first, second, direction } = value as Record<string, unknown>;
  if (Object.keys(value).length !== 4 || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)
    || !Array.isArray(direction) || direction.length !== 3 || !direction.every(Number.isFinite)
    || !direction.some(n => n !== 0)) return false;
  if (!Array.isArray(first) || !Array.isArray(second) || !first.length || !second.length
    || first.length > 64 || second.length > 64) return false;
  const ids = [...first, ...second];
  return ids.every(i => Number.isSafeInteger(i) && i > 0) && new Set(ids).size === ids.length;
}

// Keep repeated instances addressable by solid number. A design name is a hint, never a verified role.
function componentSummary(names: string[], priority: number[]) {
  const groups = new Map<string, number[]>();
  for (const id of priority) {
    if (id <= names.length) groups.set(names[id - 1], []);
  }
  for (const [i, name] of names.entries()) {
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(i + 1);
  }
  const items = [];
  let budget = 4096;
  for (const [name, ids] of groups) {
    const item = { name, ids };
    budget -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (budget < 0 || items.length === 24) break;
    items.push(item);
  }
  return { status: items.length === groups.size ? 'matched' : 'partial', total: groups.size, items };
}

type Facts = { structure: object; layout: Solid[] } | { unavailable: string };
const measuredFacts = new Map<string, Facts>();

/** Count overlaps and contact groups once per STEP digest. A failed count is reported, never read as zero. */
async function structureFacts(python: string, cwd: string, file: string, sha256: string, signal: AbortSignal): Promise<Facts> {
  const known = measuredFacts.get(sha256);
  if (known) return known;
  let output = '';
  const result = await runProcess(python, ['-B', factsWorker], {
    cwd, input: JSON.stringify({ after: file, seconds: FACTS_SECONDS }), timeout: 45_000, signal,
    output: text => { if (output.length <= 512 * 1024) output += text; },
  });
  let facts;
  try { facts = JSON.parse(output); } catch { /* A truncated or failed report has no usable counts. */ }
  if (result.timedOut || result.code !== 0 || !facts || (!facts.unavailable && (!facts.structure || !Array.isArray(facts.layout))))
    facts = { unavailable: 'structure measurement failed' };
  // Retry a failure only after a minute. A heavy model would otherwise use the full time on every read.
  if (facts.unavailable) setTimeout(() => { if (measuredFacts.get(sha256) === facts) measuredFacts.delete(sha256); }, 60_000).unref();
  measuredFacts.set(sha256, facts);
  if (measuredFacts.size > 8) measuredFacts.delete(measuredFacts.keys().next().value!);
  return facts;
}

/** Measure intact build artifacts. Never accept filesystem paths for the comparison baseline. */
export function changeEvidenceRoute(app: Express, store: Store, builds: Builds, history: History) {
  app.post('/api/projects/:id/change-evidence', async (req, res) => {
    requireHarness(req);
    const id = req.params.id;
    const { run, revision, stepPath, pairs = [], projection, focusBounds, readings } = req.body ?? {};
    if (typeof run !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(run)
      || !(revision === null || (typeof revision === 'string' && revision.length))
      || typeof stepPath !== 'string' || !step.test(stepPath) || /[:\\]/.test(stepPath)
      || !Array.isArray(pairs) || pairs.length > 8 || pairs.some(p => !Array.isArray(p) || p.length !== 2
        || p[0] === p[1] || p.some(i => !Number.isSafeInteger(i) || i < 1))
      || (projection !== undefined && (pairs.length || !validProjection(projection)))
      || (focusBounds !== undefined && (pairs.length || projection !== undefined || !Array.isArray(focusBounds)
        || focusBounds.length !== 6 || !focusBounds.every(Number.isFinite)
        || [0, 1, 2].some(i => focusBounds[i] > focusBounds[i + 3])))
      || (readings !== undefined && (pairs.length || projection !== undefined || !validReadings(readings)))
      || Object.keys(req.body).some(k => !['run', 'revision', 'stepPath', 'pairs', 'projection', 'focusBounds', 'readings'].includes(k)))
      throw new HttpError(400, tr('请指定构建、修订、STEP 和有效的实体对。', 'Specify a build, revision, STEP and valid solid pairs.'));
    checkRelative(stepPath);
    const stale = () => new HttpError(409, tr('模型版本已变化，请重新核对。', 'Revision changed. Recheck the current model.'));
    const job = await builds.read(id, run);
    const [base] = await history.publications(id);
    if ((base?.id ?? null) !== revision || job.id !== run || job.state !== 'succeeded') throw stale();
    const steps = job.artifacts.filter(a => step.test(a.path));
    const published = job.publishedRevision !== undefined;
    if (!published && job.baseRevision !== revision) throw stale();
    const formats = base?.formats.filter(p => step.test(p)) ?? [];
    const files = base && (published || (!projection && formats.length)) ? await history.revisionFiles(id, base.id) : undefined;
    let artifact: typeof steps[number];
    let bytes: Buffer;
    if (published) {
      if (!base || !files || job.publishedRevision !== revision || base.archive !== 'builds/' + run || base.requestId !== run) throw stale();
      // Publication renames the chosen export. Both names must identify the same immutable STEP.
      const [name] = formats;
      if (formats.length !== 1 || !name) throw stale();
      const hash = files.hash(name);
      const matches = steps.filter(a => a.hash === hash);
      artifact = matches[0];
      if (!hash || matches.length !== 1 || !artifact || (stepPath !== artifact.path && stepPath !== name)
        || steps.some(a => a !== artifact && (a.path === stepPath || a.path === artifact.path))
        || files.hash(base.archive + '/' + artifact.path) !== hash) throw stale();
      bytes = await files.file(name);
    } else {
      const matches = steps.filter(a => a.path === stepPath);
      if (matches.length !== 1) throw stale();
      artifact = matches[0];
      bytes = await builds.file(id, run, stepPath);
    }
    if (bytes.length > 128 * 1024 * 1024) throw new HttpError(413, tr('STEP 超过 128 MB。', 'STEP exceeds 128 MB.'));
    const sha256 = digest(bytes);
    if (bytes.length !== artifact.size || artifact.hash !== sha256 || (projection && projection.sha256 !== sha256)) throw stale();
    const oldSteps = projection || published ? [] : formats;
    // Publication renames the chosen STEP to match the Python entry. A sibling
    // export is comparable only if its old archive digest equals the published one.
    const archived = files && base?.archive.startsWith('builds/') ? files.hash(base.archive + '/' + stepPath) : undefined;
    const comparable = oldSteps.length === 1 && steps.length === 1 ? oldSteps
      : oldSteps.filter(name => archived && files?.hash(name) === archived);
    const oldPath = comparable.length === 1 ? comparable[0] : undefined;
    const old = files && oldPath ? await files.file(oldPath) : undefined;
    if (old && old.length > 128 * 1024 * 1024) throw new HttpError(413, tr('原始 STEP 超过 128 MB。', 'Baseline STEP exceeds 128 MB.'));
    const python = await rendererPython(store);
    if (res.destroyed) return;
    const stop = new AbortController();
    res.once('close', () => stop.abort());
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-change-'));
    try {
      const after = path.join(cwd, 'candidate.step'), before = path.join(cwd, 'baseline.step');
      await fs.writeFile(after, bytes, { mode: 0o600 });
      if (old) await fs.writeFile(before, old, { mode: 0o600 });
      let output = '';
      const [result, facts] = await Promise.all([runProcess(python, ['-B', worker], {
        cwd, input: JSON.stringify({ after, before: old ? before : undefined, pairs, projection, focusBounds }), timeout: 45_000,
        signal: stop.signal, output: text => { if (output.length <= 64 * 1024) output += text; },
      }), pairs.length || projection ? undefined : structureFacts(python, cwd, after, sha256, stop.signal)]);
      if (res.destroyed) return;
      const invalid = new HttpError(422, tr('无法核对这份 STEP 的几何变化，请检查实体编号与文件。', 'STEP comparison unavailable. Check solid indices and file.'));
      if (result.timedOut || result.code !== 0 || output.length > 64 * 1024) throw invalid;
      let report;
      try { report = JSON.parse(output); } catch { throw invalid; }
      if (!Number.isSafeInteger(report?.body_count) || !Array.isArray(report.bodies)
        || !Array.isArray(report.contacts) || report.contacts.length !== pairs.length) throw invalid;
      let labels: string[] | undefined;
      if (job.engine === 'cadflow') {
        const names = await builds.componentNames(id, run, artifact.path, sha256, report.body_count);
        if (names === null) report.components = { status: 'unresolved' };
        if (names) {
          labels = names;
          const priority = pairs.flat().concat(projection?.first ?? [], projection?.second ?? []);
          for (const body of report.bodies) {
            body.component = names[body.index - 1];
            priority.push(body.index);
          }
          report.components = componentSummary(names, priority);
        }
      }
      if (facts) {
        report.structure = 'structure' in facts ? facts.structure : facts;
        if (readings) report.readings = readings.map((reading: Parameters<typeof checkReading>[2]) => 'layout' in facts
          ? checkReading(facts.layout, labels, reading) : { status: 'unchecked', note: facts.unavailable });
        if (labels && report.readings?.some((result: { note?: string }) => /^no component (?:has this name|is named)/.test(result.note ?? ''))) report.names = nameSets(labels);
      }
      if (((await history.publications(id))[0]?.id ?? null) !== revision) throw stale();
      res.json({ ...report, run, revision, stepPath, sha256,
        baseline: old ? { stepPath: oldPath, sha256: digest(old) } : null });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  app.post('/api/projects/:id/locate-component', async (req, res) => {
    requireHarness(req);
    const id = req.params.id;
    const { revision, target } = req.body ?? {};
    if (typeof revision !== 'string' || !revision || !validTarget(target) || Object.keys(req.body).some(k => !['revision', 'target'].includes(k)))
      throw new HttpError(400, tr('请指定修订和要查找的零件。', 'Specify a revision and the component to find.'));
    const [base] = await history.publications(id);
    if (!base || base.id !== revision) throw new HttpError(409, tr('模型版本已变化，请重新核对。', 'Revision changed. Recheck the current model.'));
    const formats = base.formats.filter(p => step.test(p));
    if (formats.length !== 1) { res.json({ status: 'unchecked', note: 'the publication has no single STEP' }); return; }
    const bytes = await (await history.revisionFiles(id, base.id)).file(formats[0]);
    const sha256 = digest(bytes), python = await rendererPython(store);
    if (res.destroyed) return;
    const stop = new AbortController();
    res.once('close', () => stop.abort());
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-locate-'));
    try {
      const file = path.join(cwd, 'published.step');
      await fs.writeFile(file, bytes, { mode: 0o600 });
      const facts = await structureFacts(python, cwd, file, sha256, stop.signal);
      if (res.destroyed) return;
      if (!('layout' in facts)) { res.json({ status: 'unchecked', note: facts.unavailable }); return; }
      const run = base.archive.startsWith('builds/') ? await builds.read(id, base.archive.slice('builds/'.length)) : undefined;
      const [artifact] = run?.artifacts.filter(a => a.hash === sha256) ?? [];
      const names = run?.engine === 'cadflow' && artifact
        ? await builds.componentNames(id, run.id, artifact.path, sha256, facts.layout.length) : undefined;
      res.json(locate(facts.layout, names ?? undefined, target));
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
}
