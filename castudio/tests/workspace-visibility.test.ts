import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';

test('retained workspace releases streams and ignores stale files after reactivation', async t => {
  const { window } = new JSDOM('<main></main>', {
    url: 'https://studio.test/?embedded=1&hostVisibility=1&harness=dsh&project=p&client=s',
    referrer: 'https://host.test/', pretendToBeVisual: true,
  });
  const { document, sessionStorage, localStorage } = window;
  const sent: {type: string; page: string; seq?: number; error?: string}[] = [];
  const parent = { postMessage: (data: typeof sent[number]) => sent.push(data) };
  Object.defineProperty(window, 'parent', { value: parent });
  const streams = new Set<Stream>();
  class Stream extends EventTarget {
    constructor(readonly url: string) { super(); streams.add(this); }
    close() { assert.ok(streams.delete(this)); }
  }
  const project = { id: 'p', name: 'Project', partId: 'base', slug: 'default' };
  const child = { id: 'p--a', name: 'Child', partId: 'other', slug: 'a' };
  let version = 1;
  let pending: Promise<Response> | undefined;
  const calls: string[] = [];
  const files = (modified: number) => Response.json([{ path: 'a.glb', name: 'a.glb', kind: 'model', modified, size: 10 }]);
  const fetch = async (url: string) => {
    calls.push(url);
    if (url === 'api/projects') return Response.json([project]);
    if (url.includes('/target?')) return Response.json(null);
    if (url.endsWith('/parts')) return Response.json([{ ...project, name: 'Base ' + version, currentRevision: 'r' + version }, child]);
    if (url.endsWith('/files')) return pending ?? files(version);
    return Response.json([]);
  };
  class ResizeObserver { observe() {} disconnect() {} }
  for (const [key, value] of Object.entries({ window, document, sessionStorage, localStorage, fetch, ResizeObserver,
    requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame,
    EventSource: Stream, IS_REACT_ACT_ENVIRONMENT: true, matchMedia: () => ({ matches: false }) })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else Reflect.deleteProperty(globalThis, key); });
  }
  // Render the workbench without a CSS loader or WebGL context.
  const hooks = registerHooks({ load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' };
    if (url.endsWith('/SourceEditor.tsx')) return { format: 'module', shortCircuit: true,
      source: "import { createElement } from 'react'; export const SourceEditor = props => createElement('pre', null, props.value)" };
    if (url.endsWith('/Viewport.tsx')) return { format: 'module', shortCircuit: true,
      source: "import { createElement } from 'react'; export const Viewport = props => createElement('output', null, props.url)" };
    return next(url, context);
  } });
  t.after(() => hooks.deregister());
  const { default: App } = await import('../src/App.js');
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.querySelector('main')!);
  try {
    await act(async () => root.render(createElement(App)));
    const page = sent.find(item => item.type === 'castudio:ready')!.page;
    const send = (data: object) => act(async () => {
      window.dispatchEvent(new window.MessageEvent('message', { origin: 'https://host.test', source: window.parent,
        data: { type: 'castudio:visibility', sessionId: 's', projectId: 'p', page, ...data } }));
    });
    await send({ visible: true, page: 'old' });
    assert.equal(calls.length, 0);
    await send({ visible: true });
    assert.equal(streams.size, 1);
    const viewport = document.querySelector('output')!;
    let resolveOld!: (response: Response) => void;
    pending = new Promise<Response>(resolve => { resolveOld = resolve; });
    await act(async () => { [...streams][0].dispatchEvent(new Event('open')); });
    pending = undefined;
    for (version = 2; version <= 6; version++) {
      await send({ visible: false });
      assert.equal(streams.size, 0);
      await send({ visible: true });
      assert.equal(streams.size, 1);
      assert.equal(document.querySelector('output'), viewport);
      assert.equal(document.querySelector('.part-picker strong')?.textContent, 'Base ' + version);
      assert.equal(new URL(viewport.textContent!, document.baseURI).searchParams.get('v'), JSON.stringify([version, 10, null]));
    }
    const current = viewport.textContent;
    await act(async () => resolveOld(files(1)));
    assert.equal(viewport.textContent, current);
    pending = new Promise<Response>(resolve => { resolveOld = resolve; });
    await act(async () => { [...streams][0].dispatchEvent(new Event('open')); });
    pending = undefined;
    await send({ visible: false });
    await act(async () => resolveOld(files(99)));
    assert.equal(viewport.textContent, current);
    await send({ visible: true });
    await send({ visible: false });
    const before = calls.length;
    await send({ type: 'castudio:open', seq: 1, part: 'default', partId: 'base', revision: 'r1' });
    assert.equal(calls.length, before);
    await send({ visible: true });
    assert.ok(sent.find(item => item.type === 'castudio:opened' && item.seq === 1)?.error);
    await send({ type: 'castudio:open', seq: 2, part: 'default', partId: 'base', revision: 'r' + version });
    assert.ok(sent.some(item => item.type === 'castudio:opened' && item.seq === 2 && !item.error));
    sessionStorage.setItem(JSON.stringify(['castudio-draft', 's', 'other']), JSON.stringify({ path: 'part.py', text: 'unsaved', base: 'saved' }));
    await send({ type: 'castudio:open', seq: 3, part: 'a', partId: 'other' });
    assert.equal(streams.size, 2);
    const editor = document.querySelector('.source-dock pre');
    assert.equal(editor?.textContent, 'unsaved');
    await send({ visible: false });
    assert.equal(streams.size, 0);
    await send({ visible: true });
    assert.equal(streams.size, 2);
    assert.equal(document.querySelector('.part-picker strong')?.textContent, 'Child');
    assert.equal(document.querySelector('.source-dock pre'), editor);
    assert.equal(editor?.textContent, 'unsaved');
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
  assert.equal(streams.size, 0);
});
