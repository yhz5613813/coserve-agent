import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { recordPublication, reviewParameters, type ParameterContext, type ParameterEdits } from '../src/parameter-review.js';

const clean = (): ParameterEdits => ({ dirty: false, working: false });
function setup(t: TestContext) {
  const live: ParameterContext = {
    name: 'Bracket', project: 'part', epoch: 1, slider: clean(), table: clean(),
    blocked: false, settled: async () => true,
  };
  const draft = (apply: () => Promise<boolean>): ParameterEdits => ({
    dirty: true, working: false, review: { snapshot: {}, details: 'Width 20 → 33', apply },
  });
  const start = (checkPick = false) => {
    const { port1, port2 } = new MessageChannel();
    t.after(() => { port1.close(); port2.close(); });
    reviewParameters(port2, () => live, checkPick);
    return {
      send: (value: string) => port1.postMessage(value),
      read: () => new Promise<unknown>(resolve => { port1.onmessage = e => resolve(e.data); }),
    };
  };
  return { live, draft, start };
}

test('only consecutive local publications of the same part can advance a staged target', async t => {
  const { live, start } = setup(t);
  const first = recordPublication(undefined, 'a', null, 'r1');
  live.publication = recordPublication(first, 'a', 'r1', 'r2');
  assert.deepEqual(await start().read(), { state: 'clean', publication: { partId: 'a', from: [null, 'r1'], to: 'r2' } });
  assert.deepEqual(recordPublication(live.publication, 'a', 'external', 'r4').from, ['external']);
  assert.deepEqual(recordPublication(live.publication, 'b', 'r2', 'r3').from, ['r2']);
});

test('no confirmation for clean parameters or a source-only draft, even with writes disabled', async t => {
  const { live, start } = setup(t);
  for (live.blocked of [false, true]) assert.deepEqual(await start().read(), { state: 'clean' });
  live.settled = async () => false;
  assert.deepEqual(await start().read(), { state: 'blocked' });
});

test('an unquoted visible selection sends only its label and requires an explicit choice', async t => {
  const { live, start, draft } = setup(t);
  let quotes = 0;
  live.pick = { identity: { excerpt: 'private' }, details: '3 meshes', quote: () => { quotes++; } };
  assert.deepEqual(await start().read(), { state: 'clean' });
  const quote = start(true);
  assert.deepEqual(await quote.read(), { state: 'pick', details: '3 meshes' });
  quote.send('quote');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(quotes, 1);
  const stale = start(true);
  await stale.read();
  live.pick = { ...live.pick, identity: {} };
  stale.send('quote');
  assert.deepEqual(await stale.read(), { state: 'blocked' });
  assert.equal(quotes, 1);
  live.slider = draft(async () => true);
  const omit = start(true);
  await omit.read();
  omit.send('omit');
  assert.deepEqual(await omit.read(), { state: 'dirty', kind: 'slider', details: 'Bracket\nWidth 20 → 33' });
  assert.equal(quotes, 1);
});

for (const kind of ['slider', 'table'] as const) {
  test(kind + ' applies once and waits for the server to clear the draft before releasing chat', async t => {
    const { live, draft, start } = setup(t);
    let applied = 0;
    let release!: (value: boolean) => void;
    const guard = new Promise<boolean>(resolve => { release = resolve; });
    let started!: () => void;
    const beginning = new Promise<void>(resolve => { started = resolve; });
    live.settled = () => { started(); return guard; };
    live[kind] = draft(async () => { applied++; live[kind] = clean(); return true; });
    const channel = start();
    assert.deepEqual(await channel.read(), { state: 'dirty', kind, details: 'Bracket\nWidth 20 → 33' });
    assert.equal(applied, 0);
    let sent = false;
    const receipt = channel.read().then(data => { sent = true; return data; });
    channel.send('apply');
    channel.send('apply');
    await beginning;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent, false);
    release(true);
    assert.deepEqual(await receipt, { state: 'applied' });
    assert.equal(applied, 1);
  });
}

test('a stale, concurrent, invalid or cancelled edit cannot be applied', async t => {
  const { live, draft, start } = setup(t);
  let calls = 0;
  const edit = () => draft(async () => { calls++; return true; });
  live.slider = edit();
  for (const update of [() => { live.epoch++; }, () => { live.slider = edit(); },
    () => { live.blocked = true; }]) {
    const request = start();
    await request.read();
    update();
    request.send('apply');
    assert.deepEqual(await request.read(), { state: 'blocked' });
  }
  live.blocked = false;
  const cancelled = start();
  await cancelled.read();
  cancelled.send('cancel');
  cancelled.send('apply');
  live.table = edit();
  assert.deepEqual(await start().read(), { state: 'blocked' });
  live.slider = clean();
  live.table = { dirty: true, working: false };
  assert.deepEqual(await start().read(), { state: 'blocked' });
  assert.equal(calls, 0);
});

test('a failed build, unconfirmed publication or new edit during commit keeps the message', async t => {
  const { live, draft, start } = setup(t);
  for (const action of [async () => false, async () => { throw Error('build'); },
    async () => { live.slider = clean(); return false; },
    async () => { live.epoch++; live.slider = clean(); return true; },
    async () => { live.slider = clean(); live.settled = async () => { live.table = { dirty: true, working: false }; return true; }; return true; }]) {
    live.slider = draft(action);
    const request = start();
    await request.read();
    request.send('apply');
    assert.deepEqual(await request.read(), { state: 'blocked' });
  }
});
