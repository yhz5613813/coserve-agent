import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import type { Express } from 'express';
import { Store, HttpError, jsonRead, jsonWrite, rootOf, safePath } from './storage.js';
import { namedPartStep } from './step-names.js';
import { History } from './history.js';
import { runProcess } from './process.js';
import { tr } from '../shared/i18n.js';
import { outsideRequest } from './locale.js';

const resource = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../resources/parametric');
const delay = (n:number) => new Promise(ok=>setTimeout(ok,n));
async function pythonSources(root:string,relative=''):Promise<string[]>{
  const result:string[]=[];
  for(const entry of await fs.readdir(path.join(root,relative),{withFileTypes:true})){
    const name=path.join(relative,entry.name);
    if(entry.isDirectory()&&!['exports','__marimo__','__pycache__','.sca-editor'].includes(entry.name))result.push(...await pythonSources(root,name));
    else if(entry.isFile()&&entry.name.endsWith('.py'))result.push(name);
  }
  return result.sort();
}
type Worker = { port:number; abort:AbortController; done:Promise<unknown>; log:string; ended:boolean; ready:boolean };
const templates:Record<string,{entry:string;record:string;created:string}>={
  cylinder:{entry:'cylinder.py',record:'cylinder.build.json',created:'创建参数化圆柱'},
  plate:{entry:'plate.py',record:'plate.build.json',created:'创建参数化平板'},
  blank:{entry:'blank.py',record:'blank.build.json',created:'创建空白参数化程序'},
};
const sha256=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
/** `finished(id, open)` runs after a publish of project `id` has recorded its final job state; `open` is the published preview on success. `progress` runs when a publish starts and before a cell command is forwarded. */
export function parametricRoutes(app:Express, store:Store, history:History, finished:(id:string,open?:string)=>void=()=>{}, progress:(id:string,operation:string)=>void=()=>{}) {
  const workers=new Map<string,Worker>(), starting=new Map<string,Promise<Worker>>();
  const builds=new Map<string,AbortController>();
  const jobStates=new Map<string,any>();
  const workspace=(id:string)=>path.join(store.workspace(id),'parametric');
  // parametric/program.json records which template created the program; projects without it predate templates and are cylinders.
  async function program(id:string){
    const record=await jsonRead<any>(path.join(workspace(id),'program.json'),null);
    if(record){
      if(!Object.hasOwn(templates,record.template)||!/^[\w-]+\.py$/.test(record.entry))throw new HttpError(422,'参数化程序记录无效：parametric/program.json');
      return {template:String(record.template),entry:String(record.entry)};
    }
    return await fs.access(path.join(workspace(id),'cylinder.py')).then(()=>({template:'cylinder',entry:'cylinder.py'}),()=>null);
  }
  const config=()=>jsonRead<any>(path.join(store.root,'parametric-runtime.json'),null);
  const endpoint=(id:string)=>`/api/projects/${id}/parametric`;
  // Document-relative, served by parametric-proxy.ts on the CAStudio origin under any gateway prefix.
  const editorUrl=(id:string)=>`pm/${encodeURIComponent(id)}/`;
  async function stop(id:string) {
    workers.get(id)?.abort.abort();
    const pending=starting.get(id);if(pending)await pending.catch(()=>{});
    const worker=workers.get(id);if(worker){worker.abort.abort();await worker.done;workers.delete(id);}
  }
  // The editor page serves before its marimo kernel boots: kernel_state is starting | ready | failed (editor/server.py health).
  const health=async(port:number)=>{
    try{const r=await fetch(`http://127.0.0.1:${port}/api/health`,{signal:AbortSignal.timeout(1000)});return r.ok?await r.json() as {kernel_state?:string;kernel_error?:string|null}:null;}
    catch{return null;}
  };
  async function ensure(id:string,parent:string):Promise<Worker> {
    await store.project(id);
    const present=workers.get(id);
    if(present&&!present.ended&&present.ready){
      // A worker whose kernel failed or whose editor stopped answering is replaced, so the next start retries it.
      const state=await health(present.port);if(state&&state.kernel_state!=='failed')return present;
      await stop(id);
    }
    const pending=starting.get(id);if(pending)return pending;
    const task=(async()=>{
      const runtime=await config();if(!runtime)throw new HttpError(422,'未配置参数化建模环境');
      const prog=await program(id);if(!prog)throw new HttpError(422,tr('请先创建参数化程序','Create a parametric program first'));
      const socket=net.createServer();await new Promise<void>(ok=>socket.listen(0,'127.0.0.1',ok));
      const port=(socket.address() as net.AddressInfo).port;await new Promise<void>(ok=>socket.close(()=>ok()));
      const worker:Worker={port,abort:new AbortController(),done:Promise.resolve(),log:'',ended:false,ready:false};
      workers.set(id,worker);
      worker.done=runProcess(runtime.python,['-u',path.join(resource,'bridge.py'),'serve',workspace(id),String(port),parent,prog.entry],
        {cwd:workspace(id),signal:worker.abort.signal,timeout:24*60*60*1000,output:t=>{worker.log=(worker.log+t).slice(-24000);}})
        .catch(e=>{worker.log+='\n'+e.message;}).finally(()=>{worker.ended=true;});
      for(let n=0;n<600;n++){
        if(worker.ended)throw new HttpError(422,worker.log);
        const state=await health(port);
        if(state?.kernel_state==='failed'){worker.abort.abort();await worker.done;throw new HttpError(422,tr(`参数化建模内核启动失败：${state.kernel_error||'未知错误'}\n${worker.log.slice(-4000)}`,`Parametric modeling kernel failed to start: ${state.kernel_error||'unknown error'}\n${worker.log.slice(-4000)}`));}
        if(state){worker.ready=true;return worker;}
        await delay(500);
      }
      worker.abort.abort();await worker.done;throw new HttpError(504,tr('参数化建模服务启动超时：','Parametric modeling service timed out while starting: ')+worker.log);
    })();
    starting.set(id,task);try{return await task;}finally{starting.delete(id);}
  }
  const base='/api/projects/:id/parametric';
  app.get('/api/parametric/runtime',async(_q,r)=>r.json({configured:!!await config(),upstream:'cadflow 0.2.0',commit:'0.2.0'}));
  app.get(base,async(q,r)=>{
    await store.project(String(q.params.id));const w=workers.get(String(q.params.id));
    const id=String(q.params.id),current=(await history.publications(id))[0];
    const published=current ? (current.archive.startsWith('parametric/') ? JSON.parse((await history.file(id,current.id,'parametric/published.json')).toString()) : null)
      : await jsonRead(path.join(workspace(id),'published.json'),null);
    const job=jobStates.get(String(q.params.id))||await jsonRead<any>(path.join(workspace(String(q.params.id)),'job.json'),null);
    if(job?.state==='running'&&!builds.has(String(q.params.id))){job.state='interrupted';await jsonWrite(path.join(workspace(String(q.params.id)),'job.json'),job);}
    const prog=await program(String(q.params.id));
    // The kernel can fail after the page opened; the panel offers a restart, which /start performs for a failed kernel.
    const kernel=w&&!w.ended&&w.ready?await health(w.port).then(h=>h?{state:h.kernel_state??'ready',error:h.kernel_error??null}:{state:'failed',error:tr('编辑器无响应','The editor is not responding')}):null;
    r.json({exists:!!prog,kernel,template:prog?.template??null,entry:prog?.entry??null,
      running:!!w&&!w.ended,url:w&&!w.ended&&w.ready?editorUrl(String(q.params.id)):null,published,job,log:w?.log});
  });
  app.post(base+'/template',async(q,r)=>{
    const id=String(q.params.id);await store.project(id);const release=store.acquire(id);
    try{
      const name=String(q.body?.template??'cylinder');
      if(!Object.hasOwn(templates,name))throw new HttpError(400,tr('未知的参数化模板','Unknown parametric template'));
      const template=templates[name];
      const root=workspace(id);await fs.mkdir(root,{recursive:true});
      // `replace:true` swaps the template of an existing program: the editor stops, the old template files leave the workspace and stay in the history snapshot.
      const existing=await program(id);
      if(existing&&q.body?.replace!==true)throw new HttpError(409,tr('参数化程序已存在','A parametric program already exists'));
      if(existing&&builds.has(id))throw new HttpError(409,tr('正在发布 CAD，请稍候','Publishing CAD; please wait'));
      if(existing)await stop(id);
      await history.snapshot(id,existing?'更换参数化模板前':'创建参数化建模工作区前');
      const destination=await safePath(root,template.entry,false);
      const source=path.join(resource,'templates',template.entry);
      if(existing?.entry===template.entry){
        const temporary=path.join(root,'.template-'+randomUUID());
        try{
          await fs.copyFile(source,temporary);
          await fs.rename(temporary,destination);
        }finally{await fs.rm(temporary,{force:true});}
      }else{
        await fs.copyFile(source,destination,fs.constants.COPYFILE_EXCL).catch(error=>{
          if(error.code==='EEXIST')throw new HttpError(409,tr('目标文件已存在，请保留独立源码并选择其他模板','The target file already exists; keep that separate source and choose another template'));
          throw error;
        });
      }
      await jsonWrite(path.join(root,'program.json'),{template:name,entry:template.entry});
      if(existing&&existing.entry===templates[existing.template].entry&&existing.entry!==template.entry)
        await fs.rm(await safePath(root,existing.entry,false),{force:true});
      await history.snapshot(id,template.created);r.status(201).json({template:name,source:`parametric/${template.entry}`});
    }finally{release();}
  });
  app.post(base+'/start',async(q,r)=>{
    if(builds.has(String(q.params.id)))throw new HttpError(409,tr('正在发布 CAD，请稍候','Publishing CAD; please wait'));
    const id=String(q.params.id);await ensure(id,`http://127.0.0.1:${process.env.STUDIO_PORT||4317}`);r.json({url:editorUrl(id),agentApi:endpoint(id)});
  });
  app.post(base+'/stop',async(q,r)=>{await store.project(String(q.params.id));await stop(String(q.params.id));r.json({ok:true});});
  // A constrained proxy for the built-in agent: no arbitrary upstream URL or path.
  const operations=new Set(['snapshot','cells','sdk','workspace','studio/selected']);
  const commands=new Set(['cells/edit','cells/insert','cells/delete','cells/run','workspace/open','studio/select']);
  app.all(base+'/agent/{*operation}',async(q,r)=>{
    await store.project(String(q.params.id));const operation=Array.isArray(q.params.operation)?q.params.operation.join('/'):String(q.params.operation);
    if(!(q.method==='GET'?operations:commands).has(operation)||!['GET','POST'].includes(q.method))throw new HttpError(400,tr('不支持的建模操作','Unsupported modeling operation'));
    if(builds.has(String(q.params.id)))throw new HttpError(409,tr('正在发布 CAD，请稍候','Publishing CAD; please wait'));
    const pending=starting.get(String(q.params.id));if(pending)await pending;
    const w=workers.get(String(q.params.id));if(!w||w.ended||!w.ready)throw new HttpError(409,tr('请先打开参数化建模','Open parametric modeling first'));
    if(q.method==='POST')progress(String(q.params.id),operation);
    const response=await fetch(`http://127.0.0.1:${w.port}/api/${operation}`,{method:q.method,headers:{'Content-Type':'application/json'},body:q.method==='POST'?JSON.stringify(q.body):undefined,signal:AbortSignal.timeout(q.method==='POST'?60*60*1000:120000)});
    r.status(response.status).type(response.headers.get('content-type')||'application/json').send(Buffer.from(await response.arrayBuffer()));
  });
  app.post(base+'/publish',async(q,r)=>{
    const id=String(q.params.id);await store.project(id);
    // An editor that is still starting cannot confirm its saved state yet; wait for it before taking the lock.
    const pending=starting.get(id);if(pending)await pending.catch(()=>{});
    if(builds.has(id))throw new HttpError(409,tr('已有参数化构建正在进行','A parametric build is already running'));
    const release=store.acquire(id,'发布参数化模型');const runtime=await config();if(!runtime){release();throw new HttpError(422,tr('未配置参数化建模环境','Parametric modeling environment is not configured'));}
    const abort=new AbortController();builds.set(id,abort);
    try{
      await history.recover(id);
      if(q.body?.partId!==undefined&&q.body.partId!==(await store.project(id)).partId)throw new HttpError(409,tr('零件已更换','The part has changed'));
      const releases=await history.publications(id);
      const requestId=q.body?.requestId ?? randomUUID();
      if(typeof requestId!=='string'||!requestId||requestId.length>128)throw new HttpError(400,tr('请求编号无效','Invalid request ID'));
      const prior=releases.find(p=>p.requestId===requestId);
      if(prior){
        if(prior.restoredFrom||!prior.archive.startsWith('parametric/'))throw new HttpError(409,tr('请求编号已用于其他操作','This request ID was already used for another operation'));
        builds.delete(id);release();r.json({id:path.basename(prior.archive),state:'succeeded',revision:prior.id});return;
      }
      const baseRevision=releases[0]?.id??null;
      if(q.body?.baseRevision!==undefined&&q.body.baseRevision!==baseRevision)throw new HttpError(409,tr('当前修订已变化','The current revision has changed'));
      const w=workers.get(id);
      const editorSettled=async(worker:Worker)=>{
        const response=await fetch(`http://127.0.0.1:${worker.port}/api/castudio/settled`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(q.body.editor),signal:AbortSignal.timeout(5000)});
        const state=await response.json() as {ready:boolean;error?:string};
        if(!response.ok)throw new HttpError(response.status,state.error||'无法确认编辑状态');
        return state.ready;
      };
      if(w&&!w.ended){
        if(!w.ready)throw new HttpError(409,tr('参数化编辑器尚未就绪，请稍后发布','The parametric editor is not ready yet; publish later'));
        if(!q.body?.editor)throw new HttpError(409,tr('请通过建模面板发布，以确认编辑内容已保存','Publish from the modeling panel so saved edits can be confirmed'));
        let settled=false;
        for(let n=0;n<240;n++){
          if(abort.signal.aborted)throw new HttpError(409,tr('已取消发布','Publish cancelled'));
          if(await editorSettled(w)){settled=true;break;}await delay(500);
        }
        if(!settled)throw new HttpError(409,tr('编辑保存或建模尚未完成，请等待后重新发布','Saving edits or modeling is not finished; wait, then publish again'));
      }
      const prog=await program(id);if(!prog)throw new HttpError(422,tr('请先创建参数化程序','Create a parametric program first'));
      const template=templates[prog.template];
      const part=(await store.parts(rootOf(id))).find(p=>p.id===id)!;
      const stem=releases[0]?.archive.startsWith('parametric/') ? path.parse(releases[0].formats[0]).name
        : /^[a-zA-Z0-9_-]+$/.test(part.name) ? part.name : path.parse(prog.entry).name;
      await history.checkOutputs(id,[stem+'.step',stem+'.scadpkg'],q.body?.confirmFiles);
      await history.snapshot(id,'参数化 CAD 发布前');
      const rid=randomUUID(),root=workspace(id),output=path.join(root,'exports',rid);
      await safePath(root,prog.entry);
      const snapshot=path.join(output,'source');await fs.mkdir(snapshot,{recursive:true});
      // Freeze all local Python modules and their hashes. The editor keeps running; the build reads only this copy, so the exports describe exactly the frozen source.
      const frozen:Record<string,string>={};
      for(const name of await pythonSources(root)){
        await fs.mkdir(path.dirname(path.join(snapshot,name)),{recursive:true});await fs.copyFile(await safePath(root,name),path.join(snapshot,name));
        frozen[name]=sha256(await fs.readFile(path.join(snapshot,name)));
      }
      const unchanged=async(directory:string)=>{
        const names=await pythonSources(directory);
        return JSON.stringify(names)===JSON.stringify(Object.keys(frozen).sort())&&(await Promise.all(names.map(async name=>sha256(await fs.readFile(path.join(directory,name)))===frozen[name]))).every(Boolean);
      };
      const job:any={id:rid,state:'running',createdAt:new Date().toISOString(),log:'',sourceHash:frozen[prog.entry]};
      jobStates.set(id,job);
      await jsonWrite(path.join(root,'job.json'),job);
      const task=async()=>{
        let finalState='succeeded';
        try{
          // Per-cell caching is disabled in the runtime (bridge.py, stage 1), so building from a copy costs nothing extra. Saved slider values stay keyed to the live notebook path, hence params_from.
          const result=await runProcess(runtime.python,['-u',path.join(resource,'bridge.py'),'build',path.join(snapshot,prog.entry),output,prog.template,path.join(root,prog.entry)],
            {cwd:snapshot,signal:abort.signal,timeout:60*60*1000,output:t=>{job.log=(job.log+t).slice(-32000);}});
          job.exitCode=result.code;job.timedOut=result.timedOut;
          if(result.code!==0||result.timedOut||abort.signal.aborted)throw Error('CAD 进程退出码 '+result.code+(result.timedOut?'（超时）':'')+'\n'+job.log.slice(-5000));
          if(!await unchanged(snapshot))throw Error('构建期间冻结的源码被修改，产物未发布');
          const manifest=await jsonRead<any>(path.join(output,template.record),null);
          const step=`${prog.template}.step`;
          const stepFile=path.join(output,step),bytes=await fs.readFile(stepFile);
          if(!manifest||manifest.source_sha256!==sha256(bytes))throw Error('CAD 与构建记录不匹配');
          const named=Buffer.from(namedPartStep(bytes.toString('utf8'),part.name));
          await fs.writeFile(stepFile,named);
          manifest.source_sha256=sha256(named);await jsonWrite(path.join(output,template.record),manifest);
          const archive='parametric/exports/'+rid;
          const surface=manifest.geometry_kind==='surface';
          const published={template:prog.template,source:archive+'/'+step,preview:archive+'/'+(surface?step:prog.template+'.scadpkg'),manifest,createdAt:new Date().toISOString(),sourceChangedDuringBuild:false};
          const formats=new Map([[stem+'.step',named]]);
          if(!surface){
            const preview=await fs.readFile(await safePath(output,prog.template+'.scadpkg'));
            if(!preview.length)throw Error('缺少预览包');
            formats.set(stem+'.scadpkg',preview);
          }
          const sources=Object.keys(frozen).map(name=>'parametric/'+name.split(path.sep).join('/'));
          const edits=new Map([['parametric/published.json',Buffer.from(JSON.stringify(published))]]);
          const revision=await history.publish(id,{requestId,archive,primarySource:'parametric/'+prog.entry,sources},formats,baseRevision,edits,async()=>{
            if(w&&!await editorSettled(w))throw Error('编辑器存在未保存内容');
            abort.signal.throwIfAborted();
            if(!await unchanged(root)||JSON.stringify(await program(id))!==JSON.stringify(prog))throw Error('构建期间源码已变化，请重新发布');
          },q.body?.confirmFiles,q.body?.relationPin);
          job.published=published;job.revision=revision.id;
        }catch(e){finalState=abort.signal.aborted?'cancelled':'failed';job.error=(e as Error).message;}
        finally{
          try{await jsonWrite(path.join(root,'job.json'),{...job,state:finalState});}
          finally{job.state=finalState;jobStates.delete(id);builds.delete(id);release();finished(id,job.state==='succeeded'?job.published?.preview:undefined);}
        }
      };
      progress(id,'publish');
      void outsideRequest(task).catch(error=>console.error('参数化发布记录保存失败',error));r.status(202).json(job);
    }catch(e){jobStates.delete(id);builds.delete(id);release();throw e;}
  });
  app.post(base+'/cancel',async(q,r)=>{await store.project(String(q.params.id));builds.get(String(q.params.id))?.abort();r.json({ok:true});});
  const workerPort=(id:string)=>{const w=workers.get(id);return w&&!w.ended&&w.ready?w.port:null;};
  return {workerPort,dispose:async()=>{for(const abort of builds.values())abort.abort();await Promise.allSettled([...workers.keys()].map(stop));}};
}
