/** Exercise assembly dependency changes and structural handoffs with controlled /files responses. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { AssemblyPanel, modelVersion } from '../src/components/AssemblyPanel';
import { StructuralPanel } from '../src/components/StructuralPanel';
import type { Artifact } from '../shared/types';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const host = document.createElement('main');
document.body.append(host);
const root = createRoot(host);
const original = globalThis.fetch;
const assembly: Artifact = { path:'assembly.json', name:'assembly.json', size:10, modified:1, kind:'model', category:'cad', detail:'' };
let reads = 0;
const inspected: string[] = [];
// Chromium can finish reading a Response body on a later task than React's act().
async function until(ready:()=>boolean) {
  for(let frame=0;frame<60&&!ready();frame++)
    await act(async()=>{await new Promise(requestAnimationFrame);});
}
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/assembly')) {
    reads++;
    return Response.json({ version:1, exists:true, etag:'unchanged', components:[{
      id:'a', part:'shaft', path:'shaft.step', name:'shaft', missing:reads === 2 ? 'removed' : undefined,
    }] });
  }
  if (String(url).endsWith('/structural/inspect')) {
    inspected.push(JSON.parse(String(init?.body)).source);
    return Response.json({ components:[], named_selections:{top:[5]}, surfaces:[] });
  }
  throw Error('Unexpected URL ' + url);
};
const show = (assemblyFingerprint?:string) => act(async () => root.render(
  <AssemblyPanel projectId="slot" parts={[]} treeRequest={0} ready={false} active={false}
    revision={modelVersion({...assembly,assemblyFingerprint})}/>));
const step = {...assembly, path:'shaft.step', name:'shaft.step'};
const inspect = (files:Artifact[], initialSource=step.path) => act(async () => root.render(
  <StructuralPanel projectId="slot" partName="shaft" active={false} files={files} initialSource={initialSource}/>));
try {
  await show('a');
  await show('a');
  await show('missing');
  await until(()=>!!host.querySelector('.component-tree [data-tone=fail]'));
  if (reads !== 2 || !host.querySelector('.component-tree [data-tone=fail]')) throw Error('Component removal did not refresh the assembly');
  await show('b');
  await until(()=>!host.querySelector('.component-tree [data-tone=fail]'));
  if (host.querySelector('.component-tree [data-tone=fail]')) throw Error('Replacement component still missing');
  await show();
  await show();
  if (Number(reads) !== 4) throw Error('Legacy assembly revision is unstable');
  if (modelVersion(step) === modelVersion({...step,size:11})) throw Error('Size ignored at equal mtime');
  await inspect([step], 'parametric/exports/old/shaft.step');
  await inspect([]);
  if (inspected.length) throw Error('Structural inspection used a missing or archived path');
  await inspect([step]);
  const force = () => host.querySelector<HTMLInputElement>('.load-row input[type=number]')!;
  const faces = () => host.querySelectorAll<HTMLSelectElement>('.load-row select')[1];
  await until(()=>!!faces());
  const count = () => faces().options[0].textContent;
  const empty = count();
  await act(async () => {
    faces().value = 'top';
    faces().dispatchEvent(new Event('change', {bubbles:true}));
    force().focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(force(),'125');
    force().dispatchEvent(new Event('input',{bubbles:true}));
  });
  await act(async () => force().blur());
  await inspect([{...step}]);
  if (count() === empty) throw Error('An unchanged STEP lost selected faces');
  await inspect([{...step,size:11}]);
  await until(()=>!!faces()&&count()===empty);
  if (count() !== empty || force().value !== '125') throw Error('STEP replacement must clear faces and keep the force');
  if (inspected.join() !== 'shaft.step,shaft.step') throw Error('STEP inspection missed replacement or repeated an unchanged read');
  document.title = 'Assembly and structural refresh passed';
} finally {
  await act(async () => root.unmount());
  globalThis.fetch = original;
  host.remove();
}
