/** A poll begun before publication must never replace the freshly published state. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ParametricPanel } from '../src/components/ParametricPanel';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const host = document.createElement('main');
document.body.append(host);
const root = createRoot(host);
const selected: string[] = [];
const step = { name: 'shaft.step', path: 'shaft.step', kind: 'model', category: 'cad', size: 1, modified: 1, detail: '' } as const;
const render = (active: boolean, currentRevision = 'r2', available = true) => act(async () => root.render(
  <ParametricPanel projectId="slot" active={active} changed={async () => {}}
    files={available ? [step] : []}
    part={{id:'slot', slug:'default', name:'shaft', currentRevision, formats:['shaft.scadpkg',step.path]}}
    simulate={path => selected.push('simulate:'+path)} open={path => selected.push('open:'+path)} importModel={() => {}} />));
const original = globalThis.fetch;
const before = { exists: true, template: 'plate', currentRevision: 'r1', job: { state: 'running' } };
const after = { ...before, currentRevision: 'r2', job: { state: 'succeeded' },
  published: { template: 'plate', source: 'parametric/exports/run/plate.step', createdAt: 1 } };
let reads = 0, published = false;
let release!: (value: Response) => void;
const pending = new Promise<Response>(resolve => { release = resolve; });
// A real Response.json() may finish after the render that started its read.
async function until(ready:()=>boolean) {
  for(let frame=0;frame<60&&!ready();frame++)
    await act(async()=>{await new Promise(requestAnimationFrame);});
}
globalThis.fetch = async (url, init) => {
  if (init?.method === 'POST') {
    if (!String(url).endsWith('/publish')) throw Error('Unexpected action');
    published = true;
    return Response.json({});
  }
  if (++reads === 3) return pending;
  return Response.json(published ? after : reads === 1 ? before : { ...before, job: undefined });
};
try {
  await render(true);
  await until(()=>!!host.querySelectorAll<HTMLButtonElement>('ol button')[2] && !host.querySelectorAll<HTMLButtonElement>('ol button')[2].disabled);
  await act(async () => { host.querySelectorAll<HTMLButtonElement>('ol button')[2].click(); });
  await render(false);
  await render(true);
  await until(()=>!!host.querySelector('.ui-actions button:not(:disabled):first-child'));
  await render(false);
  await render(true);
  await act(async () => { host.querySelector<HTMLButtonElement>('.ui-actions button')!.click(); });
  await until(()=>published&&!!host.querySelector('.ui-section'));
  if (!published || !host.querySelector('.ui-section')) throw Error('Missing published STEP');
  await act(async () => release(Response.json(before)));
  if (!host.querySelector('.ui-section')) throw Error('Stale poll replaced the published STEP');
  const actions = () => [...host.querySelectorAll<HTMLButtonElement>('.ui-section .ui-actions button')];
  await act(async () => { for (const button of actions()) button.click(); });
  if (selected.join() !== 'open:shaft.step,simulate:shaft.step') throw Error('Published actions used an archive or wrong format');
  await render(true, 'r3');
  if (actions().some(button => !button.disabled)) throw Error('Old publication adopted a new revision');
  await render(true, 'r2', false);
  if (actions().some(button => !button.disabled)) throw Error('Missing STEP still offered');
  document.title = 'Publication refresh passed';
} finally {
  await act(async () => root.unmount());
  globalThis.fetch = original;
  host.remove();
}
