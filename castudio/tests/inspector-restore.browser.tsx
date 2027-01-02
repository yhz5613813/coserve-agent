/** Load as a Vite module on a blank page. All API responses are local fixtures. */
import { act, useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { setLangResolver } from '../shared/i18n';
import { PartInspector } from '../src/components/PartInspector';
import { api } from '../src/api';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
setLangResolver(() => 'en');
const host = document.createElement('main');
document.body.append(host);
const root = createRoot(host);
const files: [] = [];
const noop = () => {};
const gate = () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
};
const restore = gate(), history = gate(), parameters = gate();
let revision = 'r2', restoring = false, builds = 0;
const source = (width: number) => '# ---- params ----\nwidth = ' + width + '\nheight = 12';
api.source = async () => {
  if (revision === 'r3') await parameters.wait;
  return source(revision === 'r3' ? 42 : 20);
};
api.parameters = async () => ({ path: '', hash: null, document: null });
window.fetch = async (url, init) => {
  const path = String(url);
  if (path.endsWith('/publications/r1/restore')) {
    const body = JSON.parse(String(init?.body));
    if (body.baseRevision !== 'r2' || body.partId !== 'part') throw new Error('Wrong restore target');
    await restore.wait;
    revision = 'r3';
    return Response.json({});
  }
  if (path.endsWith('/publications')) {
    if (revision === 'r3') await history.wait;
    return Response.json([revision, 'r1'].map(id => ({ id, createdAt: '2026-01-01', primarySource: 'part.py', formats: [] })));
  }
  if (path.endsWith('/features')) return Response.json({ revision, nodes: [], models: [] });
  return Response.json([]);
};
function Fixture() {
  const [dirty, setDirty] = useState(false), [refresh, setRefresh] = useState(0);
  const track = useCallback((state: { dirty: boolean }) => setDirty(state.dirty), []);
  return <PartInspector messageScope={{ page: 'inspector-test', sessionId: 'fixture' }} project={{ id: 'slot', partId: 'part', name: 'Part', createdAt: '', updatedAt: '' }}
    files={files} meshes={[]} treeRequest={0} visibility={noop} partName="Part" assembly={noop} hasAssembly={false}
    active loading={false} blocked={false} agent={false} source="part.py" sliderDirty={dirty} onEdit={track}
    sections={{ parameters: true, tree: false, features: false, analysis: false, history: true }} setSections={noop}
    assemblyPanel={null} panels={{ structural: null, thermal: null }} analysisMode="model" inspect={noop}
    analyze={noop} compare={noop} openSource={noop} publicationRefresh={refresh}
    onRestoring={value => { restoring = value; }} restored={async () => setRefresh(n => n + 1)}
    rebuild={async change => {
      builds++;
      if (change.baseRevision !== 'r3' || change.text !== source(42) || !change.candidate?.includes('height = 18'))
        throw new Error('Second edit used a stale baseline');
      return false;
    }}/>;
}
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name)!;
const inputs = () => host.querySelectorAll<HTMLInputElement>('input[type=number]');
const edit = (i: number, value: string) => act(async () => {
  const input = inputs()[i];
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
await act(async () => root.render(<Fixture/>));
await edit(0, '30');
if (!button('Restore as new version').disabled) throw new Error('Restore allowed with a draft');
await act(async () => button('Revert').click());
await act(async () => button('Restore as new version').click());
await act(async () => button('Confirm restore').click());
if (!restoring || !inputs()[0].disabled) throw new Error('Sliders not locked during restore');
await act(async () => restore.release());
await act(async () => parameters.release());
if ([...inputs()].some(i => !i.disabled)) throw new Error('Sliders unlocked before history arrived');
await act(async () => history.release());
if (restoring || inputs()[0].disabled || inputs()[0].value !== '42') throw new Error('Restored controls stale');
await edit(1, '18');
await act(async () => host.querySelector<HTMLButtonElement>('.pc-bar button')!.click());
if (builds !== 1) throw new Error('Second edit did not build');
document.title = 'Inspector restore passed';
