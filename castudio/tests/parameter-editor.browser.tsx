/** Bundle as a browser module. Verify the parameter table's chat handoff without a model request. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../src/api';
import { ParameterEditor } from '../src/components/ParameterEditor';
import type { ParameterEdits } from '../src/parameter-review';
import type { ParameterState } from '../shared/parameters';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const host = document.createElement('main');
document.body.append(host);
const root = createRoot(host);
let edits: ParameterEdits = { dirty: false, working: false };
let saves = 0, syncs = 0, builds = 0;
const state = (value: number): ParameterState => ({
  path: 'plate.parameters.json', hash: 'version-' + value,
  document: { version: 1, title: 'Plate', constraints: [], parameters: [
    { name: 'width', label: 'Width', value, min: 1, max: 100, unit: 'mm', type: 'number' },
  ] },
});
const { parameters, saveParameters } = api;
api.parameters = async () => state(20);
api.saveParameters = async (project, source, hash, values) => {
  saves++;
  if (project !== 'part' || source !== 'plate.py' || hash !== 'version-20' || values.width !== 33)
    throw Error('Wrong parameter target or baseline');
  return state(values.width);
};
try {
  await act(async () => root.render(<ParameterEditor projectId="part" source="plate.py" disabled={false}
    changed={async () => { syncs++; }} run={async () => { builds++; }}
    confirmDiscard={() => { throw Error('No discard requested'); }} editState={value => { edits = value; }}/>));
  const input = host.querySelector('input')!;
  const change = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await change('20.0');
  if (edits.dirty || edits.review) throw Error('Equivalent values must not trigger confirmation');
  await change('105');
  if (!edits.dirty || edits.review) throw Error('Invalid table can never be applied');
  await change('33');
  const review = (edits as ParameterEdits).review;
  if (!review?.details.includes('20 → 33 mm') || saves) throw Error('Missing table change or premature save');
  await act(async () => { if (!await review.apply()) throw Error('Save failed'); });
  if (edits.dirty || edits.working || edits.review || input.value !== '33' || saves !== 1 || syncs !== 1 || builds)
    throw Error('Table must save and sync once without submitting a separate build');
  document.title = 'Parameter editor passed';
} finally {
  await act(async () => root.unmount());
  Object.assign(api, { parameters, saveParameters });
  host.remove();
}
