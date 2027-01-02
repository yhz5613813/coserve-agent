/** Bundle with esbuild --bundle --jsx=automatic and load the JS and CSS on a blank page. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { setLangResolver } from '../shared/i18n.js';
import { api } from '../src/api';
import { ParameterControls } from '../src/components/ParameterControls';
import '../src/studio.css';
import '../src/inspector.css';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
api.source = async () => `# ---- params ----
hole_diameter = 8
drain = 8  # 孔径
inlet = 7  # Port
return_dia = 9  # Port
width = 20`;
api.parameters = async () => ({ path: '', hash: null, document: null });
const host = document.createElement('main');
host.className = 'studio embedded-workspace';
host.style.width = '320px';
document.body.append(host);
const root = createRoot(host);
for (const locale of ['en', 'zh'] as const) {
  setLangResolver(() => locale);
  await act(async () => root.render(<ParameterControls projectId="test" source="part.py" version="v1"
    locked={false} edits={[]} rebuild={async () => false} onEdit={() => {}} onCount={() => {}} />));
  const expected = locale === 'zh' ? ['孔径 · hole_diameter', '孔径 · drain'] : ['Hole diameter', '孔径'];
  expected.push('Port · inlet', 'Port · return_dia', locale === 'zh' ? '宽度' : 'Width');
  const rows = host.querySelectorAll('.pc-row');
  if (rows.length !== expected.length) throw new Error('Missing parameter controls');
  rows.forEach((row, i) => {
    const slider = expected[i] + (locale === 'zh' ? ' 滑块' : ' slider');
    if (row.querySelector('label > span')?.textContent !== expected[i]
      || row.querySelector('input[type=number]')?.getAttribute('aria-label') !== expected[i]
      || row.querySelector('input[type=range]')?.getAttribute('aria-label') !== slider)
      throw new Error(`Unexpected ${locale} caption for ${expected[i]}`);
  });
}
// Even when file timestamps do not change, a publication invalidates old drafts.
let dirty = false, success = false, width = 20;
api.source = async () => '# ---- params ----\nwidth = ' + width;
const render = (revision: string) => act(async () => root.render(
  <ParameterControls projectId="test" source="part.py" version="unchanged" baseRevision={revision}
    locked={false} edits={[]} onCount={() => {}} onEdit={state => { dirty = state.dirty; }}
    rebuild={async change => {
      if (change.baseRevision !== 'r2' || !change.candidate?.includes('width = 42')) throw new Error('Wrong rebuild baseline');
      if (success) width = 42;
      return success;
    }} />));
const input = () => host.querySelector<HTMLInputElement>('input[type=number]')!;
const edit = () => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), '42');
  input().dispatchEvent(new Event('input', { bubbles: true }));
});
const click = () => act(async () => host.querySelector('button')!.click());
await render('r1');
await edit();
await render('r2');
if (!dirty || !host.querySelector('[role=alert]') || !host.textContent?.includes('42')) throw new Error('Lost stale draft');
await click();
await edit();
await click();
if (!dirty || input().value !== '42') throw new Error('Rejected build lost draft');
success = true;
let finishRead!: () => void;
const slowRead = new Promise<void>(resolve => { finishRead = resolve; });
api.source = async () => {
  await slowRead;
  return '# ---- params ----\nwidth = ' + width;
};
await click();
if (input() && (!input().disabled || input().value === '20')) throw new Error('Old input exposed while reloading');
await act(async () => finishRead());
if (dirty || input().value !== '42' || host.querySelector('.pc-bar')) throw new Error('Published values did not refresh');
// AI can relink a model to another script with identical text before its revision event arrives.
await act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), '48');
  input().dispatchEvent(new Event('input', { bubbles: true }));
});
const relink = (source: string) => act(async () => root.render(
  <ParameterControls projectId="test" source={source} version="unchanged" baseRevision="r2"
    locked={false} edits={[]} onCount={() => {}} onEdit={state => { dirty = state.dirty; }}
    rebuild={async () => { throw new Error('Cannot submit another script’s draft'); }} />));
for (const path of ['other.py', '', 'third.py']) {
  await relink(path);
  if (!dirty || input() || !host.querySelector('[role=alert]') || !host.textContent?.includes('48'))
    throw new Error('Source change exposed the previous draft for rebuilding or lost it');
}
await click();
if (dirty || input().value !== '42') throw new Error('Cannot discard the old script’s draft');
// A rejected manual build can finish after the agent has already published a replacement.
let rejectBuild!: (success: boolean) => void;
const building = new Promise<boolean>(resolve => { rejectBuild = resolve; });
await act(async () => root.render(
  <ParameterControls projectId="test" source="third.py" version="unchanged" baseRevision="r2"
    locked={false} edits={[]} onCount={() => {}} onEdit={state => { dirty = state.dirty; }}
    rebuild={() => building} />));
await act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), '51');
  input().dispatchEvent(new Event('input', { bubbles: true }));
});
await click();
if (!input().disabled) throw new Error('Editing available during submission');
await relink('replacement.py');
await act(async () => rejectBuild(false));
if (!dirty || input() || !host.textContent?.includes('51') || !host.textContent.includes('third.py'))
  throw new Error('Rejected rebuild dropped the original draft after relinking');
await act(async () => root.unmount());
host.remove();
document.title = 'Parameter captions passed';
