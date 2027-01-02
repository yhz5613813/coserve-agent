/** Run on a blank Vite page. Exercise the app's real switcher while startBuild is pending. */
import { createRoot } from 'react-dom/client';
import App from '../src/App';
import { api } from '../src/api';
import { setLangResolver } from '../shared/i18n';

setLangResolver(() => 'en');
const host = document.createElement('div');
document.body.append(host);
const root = createRoot(host);
Object.assign(window, { EventSource: class { close() {} } });
const slot = { id: 'slot', partId: 'slot-id', slug: 'slot', name: 'Bracket', primarySource: 'part.py', currentRevision: 'r1', formats: ['part.obj'] };
const project = { id: 'root', partId: 'root-id', slug: 'default', name: 'Base' };
let starts = 0, deleted = false, reads = 0, finish!: () => void;
const gate = new Promise<void>(resolve => { finish = resolve; });
const revision = { id: 'past', label: 'Old', kind: 'manual', createdAt: '2026-01-01', files: 1, bytes: 20 };
api.source = async () => '# ---- params ----\nwidth = ' + (slot.currentRevision === 'r1' ? 20 : 25);
api.parameters = async () => ({ path: '', hash: null, document: null });
let editorBase: string | null | undefined;
api.startBuild = async (_id, _source, _text, _hash, scope, candidate) => {
  if (!candidate) { editorBase = scope?.baseRevision; throw new Error('End editor probe'); }
  starts++;
  await gate;
  throw new TypeError('Start response lost');
};
window.fetch = async (url, init) => {
  const path = String(url);
  if (init?.method === 'DELETE') deleted = true;
  if (path.endsWith('/history')) return Response.json([revision]);
  if (path.endsWith('/compare')) return Response.json({ revision, fingerprint: 'before', models: [], changes: [{ path: 'part.py', status: 'modified' }] });
  if (path.endsWith('/restore')) { slot.currentRevision = 'r2'; return Response.json({}); }
  if (path.endsWith('/projects')) return Response.json([project]);
  if (path.endsWith('/parts')) return Response.json([project, slot]);
  if (path.endsWith('/slot/files')) return Response.json([{ name: 'part.py', path: 'part.py', modified: 1, kind: 'source' }, { name: 'part.obj', path: 'part.obj', modified: 1, kind: 'model' }]);
  if (path.endsWith('/slot/publications')) {
    reads++;
    return Response.json([{ ...slot, id: slot.currentRevision, createdAt: '2026-01-01' }]);
  }
  if (path.endsWith('/features')) return Response.json({ revision: slot.currentRevision, nodes: [], models: [] });
  if (path.includes('part.obj')) return new Response('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
  return Response.json([]);
};
const wait = async (ready: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (ready()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timeout waiting for ' + ready);
};
const picker = () => host.querySelector<HTMLButtonElement>('.part-picker')!;
const menu = async (trigger: HTMLButtonElement, label: string) => {
  trigger.click();
  const item = () => [...host.querySelectorAll<HTMLButtonElement>('[role=menu] button')].find(b => b.textContent === label);
  await wait(() => !!item());
  item()!.click();
  await wait(() => !item());
};
const input = () => host.querySelector<HTMLInputElement>('.pc input[type=number]');
root.render(<App/>);
await wait(() => picker()?.title.includes('Base'));
await menu(picker(), 'Bracket');
await wait(() => input()?.disabled === false);
// Restore with no event stream and unchanged mtimes. The next editor build must use the new revision.
host.querySelector<HTMLButtonElement>('[aria-label="Source"]')!.click();
await wait(() => host.querySelector<HTMLSelectElement>('.source-bar select')?.value === 'part.py');
await menu(host.querySelector<HTMLButtonElement>('[aria-label="More tools"]')!, 'Project history');
await wait(() => !!host.querySelector('.revision-summary button'));
host.querySelector<HTMLButtonElement>('.revision-summary button')!.click();
await wait(() => !!host.querySelector('.restore-review .primary'));
host.querySelector<HTMLButtonElement>('.restore-review .primary')!.click();
await wait(() => !!host.querySelector('.history-success'));
host.querySelector<HTMLButtonElement>('.history-modal [aria-label="Close"]')!.click();
await wait(() => input()?.disabled === false && input()?.value === '25');
host.querySelectorAll<HTMLButtonElement>('.source-bar .text-button')[1].click();
await wait(() => editorBase === 'r2');
await wait(() => input()?.disabled === false);
Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), '42');
input()!.dispatchEvent(new Event('input', { bubbles: true }));
await wait(() => !!host.querySelector('.pc-bar button'));
await menu(host.querySelector<HTMLButtonElement>('[aria-label="More tools"]')!, 'Project history');
if (host.querySelector('.history-modal') || input()?.value !== '42') throw new Error('History bypassed draft guard');
host.querySelector<HTMLButtonElement>('.pc-bar button')!.click();
await wait(() => starts === 1);
await menu(picker(), 'Base');
if (!picker().title.includes('Bracket') || host.querySelector('.ui-confirm')) throw new Error('Switched mid-build');
await menu(picker(), 'Delete part');
host.querySelector<HTMLButtonElement>('.part-switcher .danger')!.click();
await wait(() => !!host.querySelector('.part-error'));
if (deleted || host.querySelector('.ui-confirm')) throw new Error('Deleted mid-build');
const before = reads;
finish();
await wait(() => reads > before && input()?.disabled === false);
const message = host.querySelector('.toast')?.textContent;
if (!message?.includes('status unknown') || message.includes('No new version')) throw new Error('Ambiguous POST reported as failure: ' + message);
if (starts !== 1 || input()?.value !== '42') throw new Error('Lost draft or duplicated build after a missing start receipt');
root.unmount();
document.title = 'Inspector switch passed';
