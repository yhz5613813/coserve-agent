import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { apiGuard } from '../server/app.js';
import { changeEvidenceRoute } from '../server/change-evidence.js';
import { Builds } from '../server/builds.js';
import { Events } from '../server/events.js';
import { History } from '../server/history.js';
import { HttpError, jsonWrite, Store } from '../server/storage.js';

const python = process.env.STUDIO_CAD_INSPECTION_TEST_PYTHON;

test('an agent can measure only an intact STEP belonging to this build and current revision', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-changes-'));
  const store = new Store(root);
  await store.init();
  const { id } = await store.createProject('test'), history = new History(store);
  const run = randomUUID(), stepPath = 'candidate.step';
  const bytes = await fs.readFile(new URL('./fixtures/stepped-boss.step', import.meta.url));
  const hash = createHash('sha256').update(bytes).digest('hex');
  const work = path.join(root, 'build-work', run);
  await fs.mkdir(work, { recursive: true });
  await fs.writeFile(path.join(work, stepPath), bytes);
  const record = { id: run, engine: 'cadflow', state: 'succeeded', baseRevision: null, artifacts: [{ path: stepPath, size: bytes.length, hash }] };
  const manifest = path.join(store.projectRoot(id), 'builds', run, 'run.json');
  await jsonWrite(manifest, record);
  if (python) await jsonWrite(path.join(root, 'parametric-runtime.json'), { python });
  const app = express();
  app.use('/api', apiGuard, express.json());
  changeEvidenceRoute(app, store, new Builds(store, history, new Events()), history);
  app.use((err: HttpError, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(err.status ?? 500).end(); });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => { server.close(); await fs.rm(root, { recursive: true, force: true }); });
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/projects/' + id + '/change-evidence';
  const check = (options = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ run, stepPath, revision: null, ...options }) });
  assert.equal((await check({ before: '/tmp/untrusted.step' })).status, 400);
  assert.equal((await check({ pairs: [[1, 1]] })).status, 400);
  const projection = { sha256: hash, first: [1], second: [2], direction: [1, 0, 0] };
  assert.equal((await check({ projection: { ...projection, sha256: '0'.repeat(64) } })).status, 409);
  assert.equal((await check({ projection, pairs: [[1, 2]] })).status, 400);
  const focusBounds = [0, 1, 2, 0, 3, 4];
  for (const bounds of [[0, 1, 2], [1, 2, 3, 0, 4, 5], [0, 1, '2', 3, 4, 5], null]) {
    assert.equal((await check({ focusBounds: bounds })).status, 400);
  }
  assert.equal((await check({ focusBounds, projection })).status, 400);
  assert.equal((await check({ focusBounds, pairs: [[1,2]] })).status, 400);
  for (const values of [{ first: [] }, { second: [1] }, { first: [0] }, { first: [1, 1] },
    { second: [2.2] }, { direction: [0, 0, 0] }, { direction: [1, 2] }, { path: '/other.step' }]) {
    assert.equal((await check({ projection: { ...projection, ...values } })).status, 400);
  }
  const readings = [{ kind: 'count', part: '基座', count: 2 }, { kind: 'count', part: '盖板', count: 1 }];
  for (const options of [{ readings: {} }, { readings: [{ kind: 'count', part: '基座' }] }, { readings, pairs: [[1, 2]] }, { readings, projection }])
    assert.equal((await check(options)).status, 400);
  assert.equal((await check({ stepPath: '../other.step' })).status, 400);
  assert.equal((await check({ revision: randomUUID() })).status, 409);
  assert.equal((await check({ run: randomUUID() })).status, 404);
  if (python) {
    const response = await check();
    assert.equal(response.status, 200);
    const evidence = await response.json();
    assert.equal(evidence.sha256, hash);
    assert.equal(evidence.body_count, 1);
    assert.equal(evidence.bodies[0].index, 1);
    assert.equal(evidence.components, undefined);
    const sidecar = path.join(work, '.cadflow-preview', hash + '.components.json');
    await jsonWrite(sidecar, {source_sha256:hash, stepPath, names:['基座']});
    assert.deepEqual([evidence.structure.groups.count, evidence.structure.overlaps.pairs, evidence.readings], [1, 0, undefined]);
    const named = await (await check({focusBounds, readings})).json();
    assert.deepEqual(named.readings.map((r: { status: string }) => r.status), ['differs', 'unchecked']);
    assert.equal(named.layout, undefined);
    assert.deepEqual(named.components, {status:'matched', total:1, items:[{name:'基座',ids:[1]}]});
    assert.equal(named.bodies[0].component, '基座');
    await jsonWrite(sidecar, {source_sha256:hash, stepPath:'other.step', names:['错误组件']});
    const stale = await (await check()).json();
    assert.deepEqual(stale.components, {status:'unresolved'});
    assert.equal(stale.bodies[0].component, undefined);

    const fixture = await fs.readFile(new URL('./fixtures/delta-assembly.step', import.meta.url));
    const sha256 = createHash('sha256').update(fixture).digest('hex');
    await fs.writeFile(path.join(work, stepPath), fixture);
    await jsonWrite(manifest, { ...record, artifacts: [{ path: stepPath, size: fixture.length, hash: sha256 }] });
    const measured = await check({ projection: { ...projection, sha256 } });
    assert.equal(measured.status, 200);
    const spans = await measured.json();
    if (spans.projection_mm) {
      assert.ok(Math.abs(spans.projection_mm.signed_gap - 50) < 1e-4);
      assert.ok(Math.abs(spans.projection_mm.first.span - 210) < 1e-4);
      const reversed = await check({ projection: { ...projection, sha256, direction: [-1,0,0] } });
      assert.ok(Math.abs((await reversed.json()).projection_mm.signed_gap + 470) < 1e-4);
    } else assert.match(spans.warning, /measure_along/);
    await fs.writeFile(path.join(work, stepPath), bytes);

    // Publishing a selected assembly renames it to the Python entry stem.
    const previous = randomUUID(), archive = 'builds/' + previous;
    const saved = path.join(store.workspace(id), archive);
    await fs.mkdir(saved, { recursive: true });
    await fs.writeFile(path.join(saved, stepPath), bytes);
    await fs.writeFile(path.join(saved, 'detail.step'), 'a different previous solid');
    const base = await history.publish(id, { requestId: previous, primarySource: 'design.py', sources: [], archive },
      new Map([['design.step', bytes]]), null);
    await fs.writeFile(path.join(work, 'detail.step'), bytes);
    await jsonWrite(manifest, { ...record, baseRevision: base.id,
      artifacts: [...record.artifacts, { path: 'detail.step', size: bytes.length, hash }] });
    const same = await check({ revision: base.id });
    assert.equal(same.status, 200);
    assert.deepEqual((await same.json()).baseline, { stepPath: 'design.step', sha256: hash });
    const sibling = await check({ revision: base.id, stepPath: 'detail.step' });
    assert.equal(sibling.status, 200);
    assert.equal((await sibling.json()).baseline, null);
  }
  await fs.writeFile(path.join(work, stepPath), Buffer.alloc(bytes.length));
  const current = (await history.publications(id))[0]?.id ?? null;
  assert.equal((await check({ revision: current })).status, 409);

  const archive = 'builds/' + run;
  const archived = path.join(store.workspace(id), archive);
  await fs.mkdir(archived, { recursive: true });
  const assembly = await fs.readFile(new URL('./fixtures/delta-assembly.step', import.meta.url));
  const model = { path: stepPath, size: assembly.length, hash: createHash('sha256').update(assembly).digest('hex') };
  await fs.writeFile(path.join(archived, stepPath), assembly);
  const detail = Buffer.from('other export');
  await fs.writeFile(path.join(archived, 'detail.step'), detail);
  const publication = await history.publish(id, { requestId: run, archive, primarySource: 'design.py', sources: [] },
    new Map([['design.step', assembly]]), current);
  const revision = publication.id;
  const published = { ...record, baseRevision: current, publishedRevision: revision, artifacts: [model,
    { path: 'detail.step', size: detail.length, hash: createHash('sha256').update(detail).digest('hex') }] };
  await jsonWrite(manifest, published);
  assert.equal((await check({ revision: current })).status, 409);
  const publications = history.publications.bind(history);
  const reads = t.mock.method(history, 'publications', publications);
  reads.mock.mockImplementationOnce(async () => [{ ...publication, formats: ['design.step', 'second.stp'] }]);
  assert.equal((await check({ revision })).status, 409);
  for (const wrong of ['detail.step', 'short.step']) assert.equal((await check({ revision, stepPath: wrong })).status, 409);
  assert.equal((await check({ revision, projection: { ...projection, sha256: '0'.repeat(64) } })).status, 409);
  for (const change of [
    { publishedRevision: randomUUID(), baseRevision: revision },
    { artifacts: [...published.artifacts, model] },
    { artifacts: [...published.artifacts, { ...model, path: 'another.step' }] },
    { artifacts: [...published.artifacts, { ...published.artifacts[1], path: stepPath }] },
    { artifacts: [{ ...model, hash: '0'.repeat(64) }] },
    { artifacts: [{ ...model, path: 'detail.step' }] },
  ]) {
    await jsonWrite(manifest, { ...published, ...change });
    assert.equal((await check({ revision, stepPath: 'design.step' })).status, 409);
  }
  await jsonWrite(manifest, published);
  const find = (body: object) => fetch(url.replace('change-evidence', 'locate-component'), { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await find({ revision })).status, 400);
  assert.equal((await find({ revision, target: { part: '垫块', at: 'left' } })).status, 400);
  assert.equal((await find({ revision: current ?? 'old', target: { part: '垫块' } })).status, 409);
  const unnamed = await find({ revision, target: { part: '垫块' } });
  assert.equal(unnamed.status, 200);
  assert.equal((await unnamed.json()).status, 'unchecked');
  if (python) {
    const count = (await (await check({ revision })).json()).body_count;
    await jsonWrite(path.join(work, '.cadflow-preview', model.hash + '.components.json'),
      { source_sha256: model.hash, stepPath, names: Array.from({ length: count }, (_, i) => '垫块' + (i + 1)) });
    assert.deepEqual(await (await find({ revision, target: { part: '垫块1' } })).json(), { status: 'unique', ids: [1] });
  }
  // The working copy has changed. The read-only view must use the publication snapshot.
  for (const name of [stepPath, 'design.step']) {
    const response = await check({ revision, stepPath: name, pairs: [[1, 2]] });
    if (!python) {
      assert.equal(response.status, 422);
      continue;
    }
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.stepPath, name);
    assert.equal(report.sha256, model.hash);
    assert.deepEqual(report.contacts[0].pair, [1, 2]);
    assert.equal(report.contacts[0].status, 'separated');
    assert.equal(report.baseline, null);
    assert.equal(report.changes, null);
  }
  if (python) {
    reads.mock.mockImplementationOnce(publications);
    reads.mock.mockImplementationOnce(async () => [], reads.mock.callCount() + 1);
    assert.equal((await check({ revision })).status, 409);
  }
});
