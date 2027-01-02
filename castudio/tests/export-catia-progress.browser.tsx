/** Bundle with esbuild and run in a blank DOM, using a controlled clock and pending requests. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ExportMenu } from '../src/components/ExportMenu';
import { setLangResolver } from '../shared/i18n';

Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
const host = document.body.appendChild(document.createElement('main'));
const root = createRoot(host);
const asset = {path:'a.step',name:'a.step',modified:1,size:1,kind:'model' as const,category:'cad' as const,detail:''};
const part = {provider:'coserve-catia',id:'history',label:'History',source:true,token:'current',format:'CATPart'};
const requests:string[] = [];
let offers:object[] = [part];
let posted = '';
let status = ()=>Response.json({freecad:false});
let resolveRequest:(response:Response)=>void;
window.fetch = async (url,init)=>{
  if (init?.method==='POST') {
    requests.push(String(url));
    posted = String(init.body);
    return new Promise<Response>(resolve=>{ resolveRequest=resolve; });
  }
  return String(url).includes('/actions') ? Response.json({offers,warnings:[]}) : status();
};
let now = 0;
Object.defineProperty(performance,'now',{value:()=>now});
const ticks = new Map<number,TimerHandler>();
let serial = 0;
const browser:Window = window;
browser.setInterval = handler=>{ ticks.set(++serial,handler); return serial; };
browser.clearInterval = id=>{ if (id!==undefined) ticks.delete(id); };
const advance = async (ms:number)=>act(async ()=>{
  now+=ms;
  for (const tick of ticks.values()) if (typeof tick==='function') tick();
});
const click = async (selector:string)=>act(async ()=>{ host.querySelector<HTMLButtonElement>(selector)!.click(); });
const has = (text:string)=>host.textContent.includes(text);
const noEstimate = ()=>!has('预计') && !has('估时') && !has('estimate');
const submit = ()=>host.querySelector<HTMLButtonElement>('.export-submit')!;
function check(ok:boolean,label:string) {
  if (!ok) throw new Error(label+' '+host.textContent);
}

async function test() {
  const store = new Map<string,string>();
  Object.defineProperty(window,'localStorage',{value:{getItem:(key:string)=>store.get(key) ?? null,
    setItem:(key:string,value:string)=>store.set(key,value)}});
  await act(async ()=>root.render(<ExportMenu asset={asset} projectId="p" files={[asset]} meshes={[]} viewport={{current:null}}/>));
  async function openPart() {
    await click('.export-trigger');
    await act(async ()=>{
      const format = host.querySelector<HTMLSelectElement>('.export-format select')!;
      format.value='CATPart';
      format.dispatchEvent(new Event('change',{bubbles:true}));
    });
  }
  await openPart();
  check(noEstimate(),'cold start');
  await act(async ()=>{ submit().click(); submit().click(); });
  const focus = document.activeElement;
  await advance(29000);
  check(submit().disabled && noEstimate() && has('已用 0:29') && !has('无需重复导出'),'slow update');
  await advance(1000);
  check(has('无需重复导出') && !has('对话框') && document.activeElement===focus,'background readback without focus change');
  await act(async ()=>{ window.dispatchEvent(new Event('blur')); });
  check(ticks.size===0,'hidden menu releases timer');
  await advance(35000);
  await click('.export-trigger');
  check(has('1:05') && has('无需重复导出') && submit().disabled && requests.length===1,'resume without relaunch');
  await act(async ()=>resolveRequest(Response.json({path:'a.CATPart',name:'a.CATPart'})));
  check(has('另存副本') && !has('无需重复导出') && requests.length===2 && requests[1].endsWith('/save-copy'),'copy stage');
  await advance(60000);
  await act(async ()=>resolveRequest(Response.json({path:null})));
  check(!submit().disabled && !ticks.size && !has('已用') && has('写出用时 1:05'),'completion excludes save dialog');
  store.clear();
  await click('.export-submit');
  check(has('0:00') && !has('无需重复导出'),'fresh clock');
  await act(async ()=>resolveRequest(Response.json({error:'更新失败'},{status:422})));
  check(has('更新失败') && !ticks.size && !submit().disabled,'failed export');
  async function write(ms:number, name='Bracket.CATPart') {
    await click('.export-more');
    await click('.export-save');
    await advance(ms);
    if (name.startsWith('Other.')) check(!ticks.size && !has('已用') && !has('无需重复导出'),'unrelated plugin in flight');
    await act(async ()=>resolveRequest(Response.json({path:name,name})));
  }
  await write(60000,'invalid.step');
  await write(9000);
  await write(11000);
  check(noEstimate(),'insufficient samples');
  await write(10000);
  check(has('预计总耗时约 0:10') && has('写出用时 0:10'),'local median excludes failures and invalid files');
  await click('.export-submit');
  await advance(3000);
  check(has('已用 0:03') && has('预计总耗时约 0:10'),'local running estimate');
  await advance(9000);
  check(has('已超过预计时间') && has('已用 0:12'),'overrun');
  await act(async ()=>resolveRequest(Response.json({error:'更新失败'},{status:422})));
  await click('.export-trigger');
  offers=[];
  status=()=>Response.json({error:'无法检查 CATPart 轮廓。'},{status:503});
  await openPart();
  check(has('无法检查 CATPart 轮廓。') && submit().disabled && !host.querySelector('option[value="local"]'),'preflight error');
  await click('.export-trigger');
  status=()=>Response.json({freecad:false,experimentalCatpart:'token',catpartKind:'solid',catpartBundled:true});
  await openPart();
  check(noEstimate() && !has('本机 CATIA'),'isolated route');
  const before = requests.length;
  await act(async ()=>{ submit().click(); submit().click(); });
  await advance(31000);
  check(has('已用 0:31') && noEstimate() && !has('等待 CATIA') && !has('无需重复导出') && requests.length===before+1,'built-in timer only');
  await act(async ()=>resolveRequest(Response.json({error:'超过面数限制'},{status:422})));
  check(has('超过面数限制') && has('可改用 STEP'),'built-in refusal');
  for (const ms of [3000,4000,4500]) await write(ms);
  check(has('预计总耗时约 0:04') && has('写出用时 0:05') && !ticks.size,'built-in estimate and actual');
  check(![...store.values()].join('').includes('Bracket'),'no filenames');
  await click('.export-submit');
  await advance(1000);
  check(has('已用 0:01') && has('预计总耗时约 0:04'),'built-in running estimate');
  await act(async ()=>resolveRequest(Response.json({error:'写入失败'},{status:422})));
  await write(20000);
  check(noEstimate(),'suppress unstable estimates');
  await click('.export-trigger');
  const sheet = {...asset,name:'Shell.step',path:'Shell.step'};
  await act(async ()=>root.render(<ExportMenu asset={sheet} projectId="p" files={[sheet]} meshes={[]} viewport={{current:null}}/>));
  let sheetCount = 1;
  status=()=>Response.json({freecad:false,experimentalCatpart:'token',catpartKind:'surface',catpartBundled:true,sheetCount});
  await openPart();
  check(has('曲面仅保留导出时的形状') && !has('独立曲面'),'single sheet');
  await click('.export-trigger');
  sheetCount=3;
  await openPart();
  check(has('3 张独立曲面 · 静态') && noEstimate() && !has('本机 CATIA'),'multiple sheets');
  await click('.export-trigger');
  setLangResolver(()=>'en');
  await openPart();
  check(has('3 separate sheets · static') && noEstimate(),'English sheets');
  setLangResolver(()=>'zh');
  await click('.export-trigger');
  const history = store.get('castudio.catpart.timing.v1');
  const assembly = {...asset,name:'assembly.json',path:'assembly.json'};
  const modes = ['assembly','assembly-geometry','assembly-net','assembly-rebuild-net'];
  const generator = {provider:part.provider,source:false,format:'CATPart'};
  offers = [
    ...modes.map(id=>({...part,id,label:id==='assembly' ? '重建总成（ZIP）' : id,format:'zip'})),
    {...generator,id:'skeleton',label:'新建实体与点线面骨架'},
    {...generator,id:'layout',label:'自定义凸台和骨架',groups:[{name:'bosses',label:'凸台',maxRows:32,fields:[{name:'radius',label:'半径',initial:12}]}]},
    {...part,id:'archive',format:'zip',label:'Archive'},
    {...generator,provider:'other',id:'skeleton',label:'Other'},
  ];
  await act(async ()=>root.render(<ExportMenu asset={assembly} projectId="p" files={[assembly]} meshes={[]} viewport={{current:null}}/>));
  await click('.export-trigger');
  const pick = async (value:string)=>act(async ()=>{
    const format = host.querySelector<HTMLSelectElement>('.export-format select')!;
    format.value=value;
    format.dispatchEvent(new Event('change',{bubbles:true}));
  });
  for (const id of [...modes,'skeleton','layout']) {
    await pick('coserve-catia:'+id);
    check(!has('写出用时') && !host.querySelector('.export-routes'),'no previous duration or part routes');
    if (id==='layout') {
      await click('details.export-settings summary');
      await click('.native-group-heading button');
    }
    const count = requests.length;
    await click('.export-submit');
    if (id==='layout') check(JSON.parse(posted).parameters.bosses.length===2 && !JSON.parse(posted).path,'generator rows and source');
    if (id==='assembly') {
      await click('.export-trigger');
      await click('.export-trigger');
    }
    await advance(32000);
    check(has('已用 0:32') && has('无需重复导出') && noEstimate() && !has('本机 CATIA') && requests.length===count+1,id+' elapsed');
    const name = modes.includes(id) ? 'Assembly.zip' : 'Skeleton.CATPart';
    await act(async ()=>resolveRequest(Response.json({name,path:name})));
    await advance(5000);
    check(has('正在另存副本') && !ticks.size,id+' copy');
    await act(async ()=>resolveRequest(Response.json({path:name})));
    check(has('写出用时 0:32') && noEstimate() && !has('已用') && requests.length===count+2,id+' actual');
  }
  for (const value of ['coserve-catia:archive','other:skeleton']) {
    await pick(value);
    check(!has('写出用时'),'no timing leakage');
    await write(31000,value==='other:skeleton' ? 'Other.CATPart' : 'Other.zip');
    check(!has('写出用时') && !has('无需重复导出') && noEstimate(),value+' untimed');
  }
  check(history===store.get('castudio.catpart.timing.v1'),'no assembly or generator samples');
  await act(async ()=>root.unmount());
}

void test().then(()=>console.log('CATIA export progress passed'));
