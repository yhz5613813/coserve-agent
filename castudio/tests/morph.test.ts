import assert from 'node:assert/strict';
import test from 'node:test';
import { morphStarts } from '../src/scene/morph.js';

const quad = (x: number, z: number) => [0, 0, z, x, 0, z, x, 1, z, 0, 1, z];
const index = [0, 1, 2, 0, 2, 3];

test('a rebuilt face starts where the same face was', () => {
  const faces = [{ first: 0, last: 1 }];
  assert.deepEqual([...morphStarts({ positions: quad(10, 2), index, faces }, { positions: quad(14, 5), index, faces })], quad(10, 2));
});

test('another tessellation is stretched between the bounds of both versions', () => {
  const after = { positions: [...quad(20, 5), 10, 0.5, 5], index: [0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4], faces: [{ first: 0, last: 3 }] };
  assert.deepEqual([...morphStarts({ positions: quad(10, 2), index, faces: [{ first: 0, last: 1 }] }, after)], [...quad(10, 2), 5, 0.5, 2]);
});

test('shapes with different faces fall back to their overall bounds', () => {
  const starts = morphStarts({ positions: quad(10, 2), index, faces: [{ first: 0, last: 0 }, { first: 1, last: 1 }] }, { positions: [...quad(20, 5), 10, 0.5, 5], index: [0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4], faces: [{ first: 0, last: 3 }] });
  assert.equal(Math.max(...starts), 10);
});
