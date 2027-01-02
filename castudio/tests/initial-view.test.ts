import assert from 'node:assert/strict';
import test from 'node:test';
import { initialView, viewSlot, type ViewMemory } from '../src/scene/initial-view.js';
import type { Stance } from '../src/scene/renderer.js';

const stance: Stance = { direction: [1, 0, 0], pan: [0, .2, 0], zoom: 1.5 };
test('the first model grows with or without a camera saved by a previous workbench', () => {
  const store: ViewMemory = { parts: new Map(), restored: { part: 'a', stance } };
  assert.deepEqual(initialView({ store, part: 'a' }, false), { grow: true, stance });
  assert.deepEqual(initialView({ store, part: 'b' }, false), { grow: true, stance: undefined });
});
test('switching back restores the latest camera without replaying, rebuilds and comparison stay independent', () => {
  const latest = { ...stance, zoom: 2 };
  const store: ViewMemory = { parts: new Map([['a', latest]]), restored: { part: 'a', stance } };
  assert.deepEqual(initialView({ store, part: 'a' }, false), { grow: false, stance: latest });
  assert.deepEqual(initialView({ store, part: 'a' }, true), { grow: false, stance: undefined });
  assert.deepEqual(initialView(undefined, false), { grow: false, stance: undefined });
});

test('rebuild paths share a camera while equally named imports and different parts stay independent', () => {
  const store: ViewMemory = { parts: new Map([[viewSlot('a','builds/1/design.step'), stance]]),
    restored: {part:'a', file:'imports/gear/design.step', stance} };
  const open = (file: string, part = 'a') => initialView({store, part, file}, false).stance;
  assert.equal(open('builds/2/design.step'), stance);
  assert.equal(open('builds/2/design.step', 'b'), undefined);
  assert.equal(open('imports/gear/design.step'), stance);
  assert.equal(open('imports/plate/design.step'), undefined);
  assert.equal(open('parametric/exports/2/design.step'), undefined);
});
