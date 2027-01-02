import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { Store } from '../server/storage.js';
import { setLangResolver } from '../shared/i18n.js';
import { PartSwitcher } from '../src/components/PartSwitcher.js';

test('row deletion follows the confirmed identity across switches, errors and replacement', async t => {
  const { window } = new JSDOM('<main></main>', { url: 'https://studio.test' });
  const { document } = window;
  for (const [key, value] of Object.entries({ window, document, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else Reflect.deleteProperty(globalThis, key); });
  }
  const { createRoot } = await import('react-dom/client');
  setLangResolver(() => 'en');
  const root = createRoot(document.querySelector('main')!);
  const parts = [
    { id: 'p', slug: 'default', name: 'Base', partId: 'root' },
    { id: 'p--a', slug: 'a', name: 'Gear', partId: 'first' },
    { id: 'p--b', slug: 'b', name: 'Shaft', partId: 'second' },
  ];
  const calls: [string, string?][] = [];
  const render = (current: string) => act(async () => root.render(createElement(PartSwitcher, {
    projectId: 'p', parts, current, hasAssembly: false, onAssembly() {}, onImport() {},
    onSwitch() { assert.fail('Delete must not select the row'); },
    onRename: async () => null, onCreate: async () => 'Server duplicate',
    onDelete: async (slug, id) => {
      calls.push([slug, id]);
      if (calls.length === 1) throw new Error('Busy');
      return null;
    },
  })));
  const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
  const click = (selector: string) => act(async () => button(selector).click());
  await render('default');
  await click('.part-picker');
  assert.equal(document.querySelectorAll('.part-delete').length, 2);
  assert.equal(document.querySelector('.part-menu-row:first-child .part-delete'), null);
  await click('[aria-label="Delete part · Gear"]');
  assert.equal(document.activeElement?.textContent, 'Cancel');
  assert.equal(calls.length, 0);
  await render('b');
  assert.match(document.querySelector('.part-confirm')!.textContent!, /Gear.*parts\/a\//);
  await click('.danger');
  assert.equal(document.querySelector('[role=alert]')?.textContent, 'Busy');
  await click('.danger');
  assert.deepEqual(calls, [['a', 'first'], ['a', 'first']]);
  await click('.part-picker');
  await click('[aria-label="Delete part · Shaft"]');
  parts[2] = { ...parts[2], partId: 'replacement' };
  await render('b');
  assert.ok(button('.danger').disabled);
  await click('.button:not(.danger)');
  assert.equal(calls.length, 2);

  await click('.part-picker');
  const create = [...document.querySelectorAll('button')].find(item => item.textContent === 'New part')!;
  await act(async () => create.click());
  const input = document.querySelector('input')!;
  for (const [name, message] of [[' gEaR ', /already exists/], ['Late duplicate', /Server duplicate/]] as const) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, name);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await click('[aria-label="Create part"]');
    assert.match(document.querySelector('[role=alert]')!.textContent!, message);
    assert.equal(input.value, name);
  }
  await act(async () => root.unmount());
  window.close();
});

test('a queued delete cannot remove the default, a busy part or a replacement at the same slug', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'part-switcher-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  await store.init();
  const root = await store.createProject('Project');
  const part = await store.createPart(root.id, 'Gear');
  await assert.rejects(store.deletePart(root.id, 'default'), { status: 400 });
  const release = store.acquire(part.id, 'Agent');
  await assert.rejects(store.deletePart(root.id, part.slug, part.partId), { status: 409 });
  release();
  await store.deletePart(root.id, part.slug, part.partId);
  const replacement = store.createPart(root.id, 'Gear');
  await assert.rejects(store.deletePart(root.id, part.slug, part.partId), { status: 409 });
  assert.equal((await store.project(part.id)).partId, (await replacement).partId);
});
