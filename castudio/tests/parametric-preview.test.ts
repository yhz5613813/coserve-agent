import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notebookModel } from '../src/components/ParametricPanel';

test('a notebook event opens the published alias even when the part and template names differ', () => {
  const archive = 'parametric/exports/job';
  const current = { archive, formats:['shaft.step', 'shaft.scadpkg'] };
  assert.equal(notebookModel(archive + '/plate.scadpkg', current), 'shaft.scadpkg');
  assert.equal(notebookModel(archive + '/plate.step', current), 'shaft.step');
  assert.equal(notebookModel(archive + '/plate.scadpkg', {archive, formats:['surface.stp']}), 'surface.stp');
  assert.equal(notebookModel('parametric/exports/old/plate.step', current), undefined);
  assert.equal(notebookModel(archive + '/plate.step', {archive, formats:['shaft.scadpkg']}), undefined);
});

test('root aliases and legacy workspaces with visible archives keep their exact paths', () => {
  assert.equal(notebookModel('shaft.step', {formats:['other.step']}), 'shaft.step');
  const visible = 'parametric/exports/job/plate.step';
  assert.equal(notebookModel(visible), visible);
});
