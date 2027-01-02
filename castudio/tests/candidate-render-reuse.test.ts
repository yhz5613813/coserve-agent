import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import express, { type Express, type Request, type Response } from 'express';
import { Builds } from '../server/builds.js';
import { Events } from '../server/events.js';
import { History } from '../server/history.js';
import { candidateViewsRoute } from '../server/reference-file.js';
import { jsonWrite, Store } from '../server/storage.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const camera = { position: [12, -80, 30], target: [12, 0, 6], up: [0, 0, 1], height: 24 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'candidate-reuse-'));
  const store = new Store(root);
  const history = new History(store);
  const builds = new Builds(store, history, new Events());
  const folders: string[] = [];
  t.after(async () => {
    await builds.dispose();
    await fs.rm(root, { recursive: true, force: true });
    for (const cwd of folders) await assert.rejects(fs.stat(path.dirname(cwd)), { code: 'ENOENT' });
  });
  await store.init();
  const { id } = await store.createProject('target');
  const run = randomUUID(), stepPath = 'body.step';
  const file = path.join(root, 'build-work', run, stepPath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const runtime = path.join(root, 'parametric-runtime.json');
  await jsonWrite(runtime, { python: process.execPath });
  const stage = async (name: string) => {
    const bytes = await fs.readFile(new URL('./fixtures/' + name, import.meta.url));
    await fs.writeFile(file, bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    await jsonWrite(path.join(store.projectRoot(id), 'builds', run, 'run.json'), {
      id: run, state: 'succeeded', artifacts: [{ path: stepPath, size: bytes.length, hash }],
    });
    return hash;
  };
  const hash = await stage('stepped-boss.step');
  const worker = {
    render: async (_signal: AbortSignal): Promise<Buffer> => png,
  };
  let handle!: (req: Request, res: Response) => Promise<void>;
  const app = { post(_path: string, handler: typeof handle) { handle = handler; } } as Express;
  candidateViewsRoute(app, store, builds, history, async (_, _args, { cwd, signal }) => {
    folders.push(cwd);
    const image = await worker.render(signal!);
    await fs.writeFile(path.join(cwd, 'views.png'), image);
    return { code: 0, timedOut: false };
  });
  function start(options: object = {}, project = id) {
    const req: Request = Object.assign(Object.create(express.request), {
      body: { run, stepPath, ...options }, params: { id: project }, headers: {},
    });
    const joined = deferred<void>();
    const res = new EventEmitter() as Response;
    res.on('newListener', name => { if (name === 'close') joined.resolve(); });
    let output: { sha256: string; views: { pngBase64: string } } | undefined;
    res.json = value => { output = value; return res; };
    const done = handle(req, res).then(() => output);
    return { done, joined: joined.promise, cancel() { res.destroyed = true; res.emit('close'); } };
  }
  return { start, folders, worker, stage, file, runtime, hash, store, id, run, stepPath, history };
}

test('rechecks the actual STEP and runtime on hits and keeps four most recently used views', async t => {
  const { start, folders, stage, file, runtime, hash } = await fixture(t);
  assert.equal((await start().done)?.sha256, hash);
  assert.equal((await start({ viewSet: 'primary' }).done)?.views.pngBase64, png.toString('base64'));
  const detail = (frame: object) => start({ viewSet: 'detail', camera: frame }).done;
  await detail(camera);
  await detail({ height: 24, up: camera.up, position: camera.position, target: camera.target });
  assert.equal(folders.length, 2);
  await detail({ ...camera, target: [13, 0, 6] });
  await detail({ ...camera, position: [11, -80, 30] });
  await start().done;
  await detail({ ...camera, up: [0, 1, 0] });
  await start().done;
  assert.equal(folders.length, 5);
  await detail(camera);
  assert.equal(folders.length, 6);
  await jsonWrite(runtime, { python: path.join(os.tmpdir(), 'other-python') });
  await start().done;
  assert.equal(folders.length, 7);
  const replacement = await stage('delta-assembly.step');
  assert.equal((await start().done)?.sha256, replacement);
  assert.equal(folders.length, 8);
  await fs.writeFile(file, Buffer.alloc((await fs.stat(file)).size));
  await assert.rejects(start().done, { status: 409 });
  assert.equal(folders.length, 8);
});

test('a disconnected caller cannot cancel another reader or leave an abandoned render cached', async t => {
  const { worker, start, folders, hash } = await fixture(t);
  const started = deferred<AbortSignal>(), finish = deferred<Buffer>();
  worker.render = signal => { started.resolve(signal); return finish.promise; };
  const first = start();
  const signal = await started.promise;
  const second = start();
  await second.joined;
  first.cancel();
  assert.equal(signal.aborted, false);
  finish.resolve(png);
  assert.equal(await first.done, undefined);
  assert.equal((await second.done)?.sha256, hash);
  await start().done;
  assert.equal(folders.length, 1);

  const abandoned = deferred<AbortSignal>(), late = deferred<Buffer>();
  worker.render = signal => { abandoned.resolve(signal); return late.promise; };
  const opposite = { viewSet: 'opposite' };
  const last = start(opposite);
  const stopped = await abandoned.promise;
  last.cancel();
  assert.equal(stopped.aborted, true);
  worker.render = async () => png;
  assert.equal((await start(opposite).done)?.sha256, hash);
  late.resolve(png);
  assert.equal(await last.done, undefined);
  await start(opposite).done;
  assert.equal(folders.length, 3);
});

test('a rejected worker and invalid PNG leave no reusable result', async t => {
  const { worker, start, folders, hash } = await fixture(t);
  worker.render = async () => { throw new Error('failed'); };
  await assert.rejects(start().done, { status: 422 });
  worker.render = async () => Buffer.from('partial');
  await assert.rejects(start().done, { status: 422 });
  worker.render = async () => png;
  assert.equal((await start().done)?.sha256, hash);
  assert.equal(folders.length, 3);
});

test('isolates projects, builds and publications and rechecks the live revision after rendering', async t => {
  const { start, folders, worker, store, history, file, id, run, stepPath, hash } = await fixture(t);
  await start().done;
  const other = await store.createProject('other');
  const bytes = await fs.readFile(file);
  await jsonWrite(path.join(store.projectRoot(other.id), 'builds', run, 'run.json'), {
    id: run, state: 'succeeded', artifacts: [{ path: stepPath, size: bytes.length, hash }],
  });
  assert.equal((await start({}, other.id).done)?.sha256, hash);
  assert.equal(folders.length, 2);
  await fs.writeFile(path.join(store.workspace(id), 'design.py'), '# fixture');
  const publish = (base: string | null) => history.publish(id, {
    requestId: randomUUID(), primarySource: 'design.py', sources: ['design.py'], archive: 'builds/' + randomUUID(),
  }, new Map([[stepPath, bytes]]), base);
  const { id: revision } = await publish(null);
  const saved = { run: undefined, revision };
  assert.equal((await start(saved).done)?.sha256, hash);
  assert.equal((await start(saved).done)?.sha256, hash);
  assert.equal(folders.length, 3);
  worker.render = async () => { await publish(revision); return png; };
  await assert.rejects(start({ ...saved, viewSet: 'opposite' }).done, { status: 409 });
  await assert.rejects(start(saved).done, { status: 409 });
  assert.equal(folders.length, 4);
});
