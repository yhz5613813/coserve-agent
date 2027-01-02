import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { api } from '../src/api';
import { BuildStatusUnknown, waitForBuild, ManualAdjustments, checkedRebuildScope, publishAndRefresh, startParameterBuild } from '../src/components/ParameterControls';

test('manual rebuild cannot adopt a replacement part or newer publication before submission', () => {
  const project = { id: 'slot', partId: 'part' };
  const row = { ...project, currentRevision: 'r1', slug: 'slot', name: 'Part' };
  assert.deepEqual(checkedRebuildScope(project, row, 'r1'), { partId: 'part', baseRevision: 'r1' });
  assert.throws(() => checkedRebuildScope(project, undefined, 'r1'));
  assert.throws(() => checkedRebuildScope(project, { ...row, partId: 'replacement' }, 'r1'));
  assert.throws(() => checkedRebuildScope(project, { ...row, currentRevision: 'r2' }, 'r1'));
  assert.throws(() => checkedRebuildScope(project, row, null));
});

test('publication is committed even if the next files or history request fails', async t => {
  t.mock.method(api, 'publishBuild', async () => ({ path: 'builds/run' }));
  const warnings: unknown[] = [];
  const failure = new Error('files unavailable');
  await publishAndRefresh('slot', { id: 'run' }, undefined, async path => {
    assert.equal(path, 'builds/run');
    throw failure;
  }, error => warnings.push(error));
  assert.deepEqual(warnings, [failure]);
});

test('a missing publish receipt and an unconfirmed revision remain unknown without another POST', async t => {
  const publish = t.mock.method(api, 'publishBuild', async () => { throw new TypeError('publish interrupted'); });
  const read = t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'run', state: 'succeeded' }));
  await assert.rejects(publishAndRefresh('slot', { id: 'run' }, undefined, async () => assert.fail(), () => assert.fail()),
    error => error instanceof BuildStatusUnknown && error.runId === 'run');
  assert.equal(publish.mock.callCount(), 1);
  assert.equal(read.mock.callCount(), 3);
  for (const { arguments: [url, init] } of read.mock.calls) {
    assert.equal(url, 'api/projects/slot/builds/run');
    assert.equal(init?.method ?? 'GET', 'GET');
  }
});

test('sidecar edits go to one build with the original hash and never write the workspace', async t => {
  const scope = { partId: 'part', baseRevision: 'r1', parameterDraft: { client: 'chat', windowId: 'page' } };
  const values = { width: 42 };
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'build rejected' }, { status: 409 }));
  const change = { baseRevision: 'r1', source: 'model.py', text: 'width = 20', hash: 'original' };
  await assert.rejects(startParameterBuild('slot', scope, { ...change, parameters: { hash: 'original', values } }), /build rejected/);
  assert.equal(send.mock.callCount(), 1);
  await assert.rejects(startParameterBuild('slot', scope, { ...change, hash: null, candidate: 'width = 42' }), /build rejected/);
  assert.equal(send.mock.callCount(), 2);
  const bodies = send.mock.calls.map(({ arguments: [url, init] }) => {
    assert.equal(url, 'api/projects/slot/builds');
    assert.equal(init?.method, 'POST');
    return JSON.parse(String(init?.body));
  });
  const common = { ...scope, manualRebuild: true, source: change.source, expectedSource: change.text, engine: 'cadflow' };
  assert.deepEqual(bodies, [
    { ...common, expectedParameters: 'original', manualParameters: values },
    { ...common, expectedParameters: null, candidate: 'width = 42' },
  ]);
});

test('history identifies same-label controls, preserves zero and omits absent values and unitless', () => {
  const html = renderToStaticMarkup(createElement(ManualAdjustments, { edits: [
    { name: 'inlet', label: 'Port', from: 0, to: 12, unit: 'mm' },
    { name: 'drain', label: 'Port', to: 3, unit: 'unitless' },
  ] }));
  assert.match(html, /Port · inlet 0 → 12 mm/);
  assert.match(html, /Port · drain 3/);
  assert.doesNotMatch(html, /undefined|unitless/);
});

test('publish retries carry the same part and original baseline, including first publication', async t => {
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ path: 'builds/run' }));
  for (const baseRevision of [null, 'r1', 'r1']) {
    const scope = { partId: 'part', baseRevision };
    await publishAndRefresh('slot', { id: 'run' }, scope, async () => {}, () => assert.fail());
    const [url, init] = send.mock.calls.at(-1)!.arguments;
    assert.equal(url, 'api/projects/slot/builds/run/publish');
    assert.deepEqual(JSON.parse(String(init?.body)), scope);
  }
  await api.publishBuild('slot', 'legacy');
  assert.equal(send.mock.calls.at(-1)!.arguments[1]?.body, '{}');
});

test('failed receipt lookup does not reject an already auto-published build', async t => {
  t.mock.method(api, 'publishBuild', async () => { throw new Error('receipt unavailable'); });
  const warnings: unknown[] = [];
  await publishAndRefresh('slot', { id: 'run', publishedRevision: 'r2' }, { partId: 'part', baseRevision: 'r1' },
    async () => assert.fail(), error => warnings.push(error));
  assert.match(String(warnings[0]), /receipt unavailable/);
});

test('missing start response does not retry a write or guess another client’s latest run', async t => {
  const send = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('network interruption'); });
  await assert.rejects(waitForBuild('slot', () => api.startBuild('slot', 'part.py', 'width=20')),
    error => error instanceof BuildStatusUnknown && !error.runId);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(send.mock.calls[0].arguments[1]?.method, 'POST');
});

test('a dropped poll recovers the same committed build without a second submission', async t => {
  let polls = 0;
  const send = t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') return Response.json({ id: 'run', state: 'running' });
    if (++polls === 1) throw new TypeError('lost poll');
    return Response.json({ id: 'run', state: 'succeeded', publishedRevision: 'r2' });
  });
  const run = await waitForBuild('slot', () => api.startBuild('slot', 'part.py', 'width=20'));
  assert.equal(run.publishedRevision, 'r2');
  assert.deepEqual(send.mock.calls.map(c => c.arguments[0]), [
    'api/projects/slot/builds', 'api/projects/slot/builds/run', 'api/projects/slot/builds/run',
  ]);
  assert.deepEqual(send.mock.calls.map(c => c.arguments[1]?.method ?? 'GET'), ['POST', 'GET', 'GET']);
});

test('poll failures stop after three reads and keep the result unknown', async t => {
  const send = t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) =>
    init?.method === 'POST' ? Response.json({ id: 'run', state: 'preparing' }) : new Response('', { status: 503 }));
  await assert.rejects(waitForBuild('slot', () => api.startBuild('slot', 'part.py', 'width=20')),
    error => error instanceof BuildStatusUnknown && error.runId === 'run');
  assert.deepEqual(send.mock.calls.map(c => c.arguments[1]?.method ?? 'GET'), ['POST', 'GET', 'GET', 'GET']);
});

test('publish response lost after commit is resolved by reading that exact run', async t => {
  const send = t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') throw new TypeError('lost receipt');
    return Response.json({ id: 'run', state: 'succeeded', publishedRevision: 'r2', published: 'builds/run' });
  });
  let path = '';
  await publishAndRefresh('slot', { id: 'run' }, undefined, async result => { path = result; }, () => assert.fail());
  assert.equal(path, 'builds/run');
  assert.deepEqual(send.mock.calls.map(c => c.arguments[1]?.method ?? 'GET'), ['POST', 'GET']);
});

test('a confirmed terminal failure still reports the build error', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'run', state: 'failed', error: 'invalid geometry' }));
  await assert.rejects(waitForBuild('slot', () => api.startBuild('slot', 'part.py', 'width=20')),
    error => error instanceof Error && !(error instanceof BuildStatusUnknown) && error.message === 'invalid geometry');
});

test('a rejected build or publication reports its actual conflict without poll retries', async t => {
  const send=t.mock.method(globalThis,'fetch', async () => Response.json({error:'Baseline changed'}, {status:409}));
  const conflict=(e:unknown)=>e instanceof Error && !(e instanceof BuildStatusUnknown) && e.message==='Baseline changed';
  await assert.rejects(waitForBuild('slot',()=>api.startBuild('slot','part.py','W=20')),conflict);
  await assert.rejects(publishAndRefresh('slot',{id:'run'},undefined,async()=>assert.fail(),()=>assert.fail()),conflict);
  assert.equal(send.mock.callCount(),2);
});
