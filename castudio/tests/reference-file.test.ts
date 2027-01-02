import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { apiGuard } from '../server/app.js';
import { Builds } from '../server/builds.js';
import { Events } from '../server/events.js';
import { History } from '../server/history.js';
import { NativePlugins } from '../server/native-plugins.js';
import { candidateViewsRoute, referenceFileRoute } from '../server/reference-file.js';
import { HttpError, jsonWrite, Store } from '../server/storage.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const geometry = { summary: { solid_count: 1 }, inferences: { bore_candidate_faces: [] }, truncated: ['cylinders'] };

async function fixture(t: TestContext, ready = true, builtin?: typeof import('../server/experimental-catpart.js').readBundledCatpart) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'reference-test-'));
  const store = new Store(root);
  await store.init();
  const project = await store.createProject('Reference');
  const workspace = store.workspace(project.id);
  const before = await fs.readdir(workspace);
  await jsonWrite(path.join(root, 'parametric-runtime.json'), { python: process.execPath });
  const app = express(), plugins = new NativePlugins(root);
  const folders: string[] = [], inputs: string[] = [];
  app.use('/api', apiGuard);
  referenceFileRoute(app, store, plugins, 64, async (_, args, { cwd, output }) => {
    folders.push(cwd);
    assert.equal(path.basename(args[1]), 'reference_file.py');
    if (args[2] === '--check') return { code: ready ? 0 : 1, timedOut: false };
    const input = await fs.readFile(path.join(cwd, 'source.step'), 'utf8');
    inputs.push(input);
    output('private diagnostic ' + cwd);
    if (input === 'invalid') await jsonWrite(path.join(cwd, 'geometry.json'), { summary: { solid_count: 1, valid_brep: false } });
    else if (['empty', 'sheet', 'wire'].includes(input)) {
      const size = [4, input === 'sheet' ? 5 : 0, 0];
      await jsonWrite(path.join(cwd, 'geometry.json'), {
        summary: { solid_count: 0, valid_brep: true, bbox_mm: input === 'empty' ? null : { min: [0, 0, 0], max: size, size } },
        topology: { face_count: input === 'sheet' ? 1 : 0 },
      });
    }
    else if (input !== 'broken') await jsonWrite(path.join(cwd, 'geometry.json'), geometry);
    if (input !== 'step') return { code: 1, timedOut: false };
    await fs.writeFile(path.join(cwd, 'views.png'), Buffer.from(png, 'base64'));
    return { code: 0, timedOut: false };
  }, builtin ?? (async () => undefined));
  app.use((error: HttpError, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status || 500).json({ error: error.message });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/projects/';
  const post = async (name: string, bytes = 'step', extra?: string, id = project.id, headers?: HeadersInit) => {
    const body = new FormData();
    body.append('file', new Blob([bytes]), name);
    if (extra === 'file') body.append('file', new Blob(['other']), name);
    else if (extra) body.append(extra, '/private/other.step');
    const response = await fetch(base + id + '/reference-file', { method: 'POST', body, headers });
    return { status: response.status, body: await response.json() };
  };
  const clean = async () => {
    assert.deepEqual(await fs.readdir(workspace), before);
    assert.deepEqual(await store.project(project.id), project);
    for (const folder of folders) await assert.rejects(fs.stat(folder), { code: 'ENOENT' });
  };
  return { post, plugins, inputs, clean, root };
}

test('candidate and published views retain STEP indices and isolate cached selections', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'candidate-labels-'));
  const store = new Store(root);
  await store.init();
  const { id } = await store.createProject('Views');
  const history = new History(store), builds = new Builds(store, history, new Events());
  const run = randomUUID(), stepPath = 'out/body.step', bytes = Buffer.from('STEP');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const file = path.join(root, 'build-work', run, stepPath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
  await jsonWrite(path.join(store.projectRoot(id), 'builds', run, 'run.json'), {
    id: run, state: 'succeeded', artifacts: [{ path: stepPath, size: bytes.length, hash: sha256 }],
  });
  await jsonWrite(path.join(root, 'parametric-runtime.json'), { python: process.execPath });
  const app = express(), calls: string[][] = [];
  app.use('/api', apiGuard, express.json());
  candidateViewsRoute(app, store, builds, history, async (_, args, { cwd }) => {
    calls.push(args.slice(4));
    if (args.at(-1) === '99') return { code: 4, timedOut: false };
    if (args.at(-1) === '98') return { code: 5, timedOut: false };
    await fs.writeFile(path.join(cwd, 'views.png'), Buffer.from(png, 'base64'));
    return { code: 0, timedOut: false };
  });
  app.use((error: HttpError, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status || 500).json({ error: error.message });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await builds.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/projects/' + id + '/candidate-views';
  const post = (options: object, source: object = { run }) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...source, stepPath, ...options }),
  });
  for (const [field, limit] of [['excludeBodies', 64], ['labelBodies', 12]] as const) {
    for (const ids of [null, 1, [], [false], ['1'], [-1], [0], [1.5], [1, 1], [2 ** 53], Array.from({ length: limit + 1 }, (_, i) => i + 1)])
      assert.equal((await post({ [field]: ids })).status, 400);
  }
  for (const invalid of [{ includeBodies: [1], excludeBodies: [2] }, { includeBodies: [1], labelBodies: [2] },
    { excludeBodies: [1], labelBodies: [1] }]) assert.equal((await post(invalid)).status, 400);
  assert.equal(calls.length, 0);
  const marked = { excludeBodies: [1], labelBodies: [3, 2] };
  const result = { stepPath, sha256, viewSet: 'primary', views: { layout: ['isometric', 'top', 'front', 'right'], pngBase64: png } };
  for (const options of [{}, { excludeBodies: [1] }, marked, { ...marked, excludeBodies: [4] }, marked])
    assert.deepEqual(await (await post(options)).json(), { run, ...result, ...options });
  assert.deepEqual(calls, [[], ['--exclude-bodies', '1'], ['--exclude-bodies', '1', '--label-bodies', '3', '2'],
    ['--exclude-bodies', '4', '--label-bodies', '3', '2']]);
  await fs.writeFile(file, Buffer.alloc(bytes.length));
  assert.equal((await post(marked)).status, 409);
  await fs.writeFile(path.join(store.workspace(id), 'design.py'), '# source');
  const { id: revision } = await history.publish(id, {
    requestId: randomUUID(), primarySource: 'design.py', sources: ['design.py'], archive: 'builds/' + randomUUID(),
  }, new Map([[stepPath, bytes]]), null);
  assert.deepEqual(await (await post(marked, { revision })).json(), { revision, ...result, ...marked });
  assert.equal((await post(marked, { revision: randomUUID() })).status, 409);
  for (const options of [{ labelBodies: [99] }, { excludeBodies: [99] }, { excludeBodies: [98] }])
    assert.equal((await post(options, { revision })).status, 400);
});

test('STEP attachment returns only measured data and ordered views, with no project changes', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.post('../private.STP'), { status: 200, body: {
    format: 'STEP', geometry, views: { layout: ['isometric', 'top', 'front', 'right'], pngBase64: png },
  } });
  const partial = await f.post('model.step', 'render failure');
  assert.equal(partial.status, 200);
  assert.equal(partial.body.views, null);
  assert.ok(partial.body.viewWarning);
  assert.deepEqual(partial.body.geometry, geometry);
  const failed = await f.post('model.step', 'broken');
  assert.equal(failed.status, 422);
  assert.equal(failed.body.code, 'REFERENCE_INSPECTION_FAILED');
  assert.doesNotMatch(JSON.stringify([partial, failed]), /private|castudio-reference-file-/);
  await f.clean();
});

test('reference route rejects paths, multiple files, invalid projects, extensions and sizes before inspection', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('p.step', 'step', 'path')).status, 400);
  assert.equal((await f.post('p.step', 'step', 'file')).status, 400);
  assert.equal((await f.post('p.step', 'step', undefined, 'missing')).status, 404);
  assert.equal((await f.post('p.CATProduct')).status, 400);
  assert.equal((await f.post('p.step', '')).status, 400);
  assert.equal((await f.post('p.step', 'x'.repeat(65))).status, 413);
  assert.deepEqual(f.inputs, []);
  assert.equal((await f.post('p.step', 'x'.repeat(64))).status, 200);
  await f.clean();
});

test('CATPart without a bundled reader requires the enabled plugin and uses only its STEP for views', async t => {
  const f = await fixture(t, true, async () => undefined);
  assert.equal((await f.post('p.CATPart')).body.code, 'CATIA_PLUGIN_REQUIRED');
  const structure = { bodies: [{ name: 'Body', features: [{ name: 'Pad.1', type: 'Pad' }] }], parameters: [], warnings: [] };
  const load = t.mock.method(f.plugins, 'load', async () => ({ provider: {} }));
  assert.equal((await f.post('p.CATPart')).body.code, 'CATIA_PLUGIN_OUTDATED');
  load.mock.mockImplementation(async () => { throw new HttpError(409, 'disabled'); });
  assert.equal((await f.post('p.CATPart')).body.code, 'CATIA_PLUGIN_REQUIRED');
  load.mock.mockImplementation(async () => ({ provider: {
    inspectReference: async ({ bytes }: { bytes: Buffer }) => {
      assert.equal(bytes.toString(), 'native bytes');
      return { step: Buffer.from('step'), structure: { ...structure, path: '/private', warnings: ['file /private/model.step'] } };
    },
  } }));
  const result = await f.post('p.catpart', 'native bytes');
  assert.equal(result.status, 200);
  assert.deepEqual(load.mock.calls[2].arguments, ['coserve-catia', true]);
  assert.deepEqual(result.body.native, { ...structure, warnings: ['[redacted]'] });
  assert.equal(result.body.format, 'CATPart');
  assert.equal(result.body.views.pngBase64, png);
  assert.deepEqual(f.inputs, ['step']);
  load.mock.mockImplementation(async () => ({ provider: { inspectReference: async () => ({
    step: Buffer.from('step'), structure: { ...structure, warnings: ['x'.repeat(65537)] },
  }) } }));
  const large = await f.post('p.CATPart');
  assert.deepEqual(large.body.native.bodies, []);
  assert.match(large.body.native.warnings[0], /省略|omitted/);
  load.mock.mockImplementation(async () => ({ provider: { inspectReference: async () => { throw new Error('private log'); } } }));
  const failed = await f.post('p.CATPart');
  assert.equal(failed.status, 422);
  assert.doesNotMatch(failed.body.error, /private log/);
  await f.clean();
});

test('CATPart retries void geometry once but keeps sheets and wires even without views', async t => {
  const calls: string[] = [];
  const f = await fixture(t, true, async (_projects, bytes) => {
    calls.push(bytes.toString());
    return Buffer.from(calls.length === 1 ? 'step' : 'empty');
  });
  t.mock.method(f.plugins, 'load', async () => ({ provider: {
    inspectReference: async ({ bytes }: { bytes: Buffer }) => ({
      step: bytes, structure: { bodies: [], parameters: [], warnings: ['plugin'] },
    }),
  } }));
  for (const input of ['sheet', 'wire']) {
    const result = await f.post('p.CATPart', input);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.native.warnings, ['plugin']);
    assert.equal(result.body.geometry.summary.solid_count, 0);
  }
  const recovered = await f.post('p.CATPart', 'empty');
  assert.equal(recovered.body.geometry.summary.solid_count, 1);
  assert.equal((await f.post('p.CATPart', 'empty')).status, 422);
  assert.deepEqual(calls, ['empty', 'empty']);
  assert.deepEqual(f.inputs, ['sheet', 'wire', 'empty', 'step', 'empty', 'empty']);
  await f.clean();
});

test('foreign multipart and unavailable CAD runtime never reach the CATIA plugin', async t => {
  const f = await fixture(t, false);
  const load = t.mock.method(f.plugins, 'load');
  const attempts: HeadersInit[] = [{ origin: 'https://foreign.example' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }];
  for (const headers of attempts) {
    assert.equal((await f.post('p.CATPart', 'native', undefined, undefined, headers)).status, 403);
  }
  assert.equal((await f.post('p.CATPart')).body.code, 'CAD_RUNTIME_REQUIRED');
  assert.equal(load.mock.callCount(), 0);
  await f.clean();
});

test('only known native states select a localized error and no plugin text is returned', async t => {
  const f = await fixture(t);
  const load = t.mock.method(f.plugins, 'load', async () => ({ provider: {} }));
  for (const [state, code] of Object.entries({
    disabled: 'CATIA_PLUGIN_REQUIRED', unsupported: 'CATIA_UNSUPPORTED',
    installed: 'CATIA_CONNECTION_REQUIRED', 'not-installed': 'CATIA_CONNECTION_REQUIRED', 'invalid-path': 'CATIA_CONNECTION_REQUIRED',
    'wrong-instance': 'CATIA_INSTANCE_MISMATCH', 'session-mismatch': 'CATIA_INSTANCE_MISMATCH',
    busy: 'CATIA_BUSY', 'user-busy': 'CATIA_BUSY', 'name-conflict': 'CATIA_BUSY', 'license-unavailable': 'CATIA_LICENSE_UNAVAILABLE',
    'runtime-missing': 'CAD_RUNTIME_REQUIRED', timeout: 'REFERENCE_INSPECTION_FAILED', '/private/state': 'REFERENCE_INSPECTION_FAILED',
  })) {
    load.mock.mockImplementation(async () => ({ provider: { inspectReference: async () => {
      throw Object.assign(new HttpError(409, '/private/log'), { code: state });
    } } }));
    const result = await f.post('p.CATPart');
    assert.equal(result.body.code, code, state);
    assert.ok(result.body.error);
    assert.doesNotMatch(JSON.stringify(result.body), /private/);
  }
  await f.clean();
});

test('CATPart prefers a working plugin and retries the original bytes once on any failed conversion', async t => {
  const calls: string[] = [];
  const f = await fixture(t, true, async (_projects, bytes) => {
    calls.push(bytes.toString());
    if (bytes.toString() === 'unsupported') throw new Error('/private/error');
    return Buffer.from('step');
  });
  const folder = path.join(f.root, 'native-plugins', 'coserve-catia');
  const gate = path.join(f.root, 'native-plugins', '.updating-coserve-catia');
  const ref = (data: string) => f.post('part.CATPart', data);
  assert.equal((await ref('absent')).status, 200);
  await fs.mkdir(path.join(folder, 'client'), { recursive: true });
  await jsonWrite(path.join(folder, 'provider.json'), {
    id: 'coserve-catia', apiVersion: 1, version: '1', entry: 'provider.ts',
    settings: 'client/settings.json', format: 'CATPart', resources: [],
  });
  await jsonWrite(path.join(folder, 'client/settings.json'), {});
  await fs.writeFile(path.join(folder, 'provider.ts'), `
    export function createProvider() {
      return { async inspectReference({bytes}) {
        const value = bytes.toString();
        bytes.fill(0);
        if (value === 'malformed') return {step:Buffer.from('step'),structure:{bodies:[{}],parameters:[],warnings:[]}};
        if (value === 'invalid' || value === 'bad-step') return {step:Buffer.from(value === 'invalid' ? 'invalid' : 'broken'),structure:{bodies:[],parameters:[],warnings:['private']}};
        if (value !== 'connected') throw Object.assign(new Error('private'), {code:value});
        return { step: Buffer.from('step'), structure: { bodies: [], parameters: [], warnings: ['plugin'] } };
      }};
    }`);
  const native = (await ref('off')).body.native;
  assert.match(native.warnings[0], /只读|geometry only/i);
  assert.deepEqual(native.parameters, []);
  await jsonWrite(path.join(folder, 'config.json'), {});
  assert.deepEqual((await ref('connected')).body.native.warnings, ['plugin']);
  const failures = ['installed', 'busy', 'user-busy', 'name-conflict', 'wrong-instance', 'timeout',
    'disabled', 'license-unavailable', 'malformed', 'bad-step', 'invalid', 'unknown'];
  for (const value of failures) {
    const result = await ref(value);
    assert.equal(result.status, 200, value);
    assert.deepEqual(result.body.native, native);
    assert.deepEqual(result.body.geometry, geometry);
    assert.equal(result.body.views.pngBase64, png);
  }
  assert.equal(f.inputs.filter(input => input === 'broken').length, 1);
  assert.deepEqual((await ref('connected')).body.native.warnings, ['plugin']);
  await fs.writeFile(gate, 'updating');
  assert.equal((await ref('changing')).status, 200);
  await fs.unlink(gate);
  await fs.unlink(path.join(folder, 'config.json'));
  assert.equal((await ref('off-again')).status, 200);
  const failed = await ref('unsupported');
  assert.equal(failed.body.code, 'CATPART_GEOMETRY_UNSUPPORTED');
  assert.doesNotMatch(JSON.stringify(failed.body), /private/);
  await jsonWrite(path.join(folder, 'config.json'), {});
  await fs.unlink(path.join(folder, 'provider.ts'));
  assert.equal((await ref('broken-install')).status, 200);
  assert.deepEqual(calls, ['absent', 'off', ...failures, 'changing', 'off-again', 'unsupported', 'broken-install']);
  await f.clean();
});
