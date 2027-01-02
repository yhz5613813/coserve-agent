import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { NativePlugins } from '../server/native-plugins.js';

async function fixture(t:TestContext) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'native-update-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const plugins=new NativePlugins(root);
  const id='sample', parent=path.join(root,'native-plugins'), folder=path.join(parent,id);
  const gate=path.join(parent,'.updating-'+id);
  const readers=async()=>(await fs.readdir(parent)).filter(name=>name.startsWith('.running-'+id+'.'));
  async function install(label:string) {
    await fs.mkdir(path.join(folder,'client'),{recursive:true});
    await fs.mkdir(path.join(folder,'resources'));
    await fs.writeFile(path.join(folder,'provider.json'),JSON.stringify({
      id,apiVersion:1,version:'1',entry:'provider.ts',settings:'client/settings.json',
      format:label,resources:['child.ts','leaf.ts','required.ts','sibling.js'],
    }));
    await fs.writeFile(path.join(folder,'client/settings.json'),JSON.stringify({label}));
    await fs.writeFile(path.join(folder,'config.json'),'{}');
    await fs.writeFile(path.join(folder,'provider.ts'),`
      export function createProvider(host) {
        return {
          async settings(action,body) {
            if(action==='enable') await host.writeConfig(body);
            if(action==='test') await body();
            return await host.readConfig();
          },
          async actions(){return {offers:[],warnings:[]}},
          async saveCopy(file){return file},
          async inspectReference(){throw Error('inspection failed')},
          async inspectActive(){return {bodies:[],parameters:[],warnings:[]}},
          async exportModel(){
            const child=await import(new URL('./resources/child.ts',import.meta.url).href);
            return Buffer.from('${label}:'+await child.read());
          },
        };
      }
    `);
    await fs.writeFile(path.join(folder,'resources','child.ts'),`
      import {createRequire} from 'node:module';
      import {value} from './sibling.js';
      const required=createRequire(import.meta.url)('./required.ts');
      export async function read(){
        const leaf=await import(new URL('./leaf.ts',import.meta.url).href);
        return leaf.value+':'+required.value+':'+value;
      }
    `);
    for (const name of ['leaf','required'])
      await fs.writeFile(path.join(folder,'resources',name+'.ts'),`export const value:string='${label}';`);
    await fs.writeFile(path.join(folder,'resources','sibling.js'),`export const value='${label}';`);
  }
  await install('First');
  return {root,plugins,id,folder,gate,readers,install};
}

for (const api of [undefined,2]) test('interactive API '+api+' protects sketch semantics and detaches on shutdown',async t=>{
  const {plugins,id,folder}=await fixture(t);
  await fs.writeFile(path.join(folder,'provider.ts'),`
    export function createProvider(){
      let releases=0;
      return {
        interactiveApi:${api},
        async interactive(owner,command){return {plane:command.plane}},
        releaseWindows(){ releases++ },
        async settings(){ return {releases} }
      };
    }
  `);
  const {provider}=await plugins.load(id);
  if (api===2) assert.deepEqual(await provider.interactive!('owner',{plane:'YZ'}),{plane:'YZ'});
  else assert.equal(provider.interactive,undefined);
  await plugins.releaseWindows();
  assert.deepEqual(await provider.settings('status',{}),{releases:1});
});

test('an update refuses loading and every previously obtained provider operation',async t=>{
  const {plugins,id,gate,readers}=await fixture(t);
  const {provider}=await plugins.load(id);
  await fs.mkdir(gate);
  for (const operation of [
    ()=>plugins.load(id,false),()=>provider.settings('enable',{changed:true}),()=>provider.actions(),
    ()=>provider.exportModel('run',undefined,{}),()=>provider.saveCopy('file'),
    ()=>provider.inspectReference!({bytes:Buffer.alloc(0)}),()=>provider.inspectActive!(),
  ]) await assert.rejects(operation(),{status:409});
  assert.deepEqual(await readers(),[]);
  await fs.rmdir(gate);
  assert.deepEqual(await provider.settings('status',{}),{});
  await assert.rejects(provider.inspectReference!({bytes:Buffer.alloc(0)}),/inspection failed/);
  assert.deepEqual(await readers(),[]);
});

test('concurrent calls keep independent markers until each asynchronous operation settles',async t=>{
  const {plugins,id,readers}=await fixture(t);
  const {provider}=await plugins.load(id,false);
  await provider.settings('test',async()=>{
    const first=await readers();
    assert.equal(first.length,1);
    assert.match(first[0],new RegExp('^\\.running-sample\\.'+process.pid+'\\.[0-9a-f-]{36}$'));
    await provider.settings('test',async()=>assert.equal((await readers()).length,2));
    assert.deepEqual(await readers(),first);
  });
  assert.deepEqual(await readers(),[]);
});

test('a file gate or a sharing violation on its metadata is an update conflict',async t=>{
  const {plugins,id,gate,readers}=await fixture(t);
  await fs.writeFile(gate,'');
  await assert.rejects(plugins.load(id),{status:409});
  const stat=fs.lstat;
  for (const code of ['EPERM','EACCES','EBUSY']) {
    const probe=t.mock.method(fs,'lstat',async (file:string)=>{
      if (file===gate) throw Object.assign(new Error(code),{code});
      return stat(file);
    });
    await assert.rejects(plugins.load(id),{status:409});
    assert.ok(probe.mock.calls.some(call=>call.arguments[0]===gate));
    probe.mock.restore();
  }
  assert.deepEqual(await readers(),[]);
});

test('reader cleanup retries a sharing violation and never replaces an export result or error',async t=>{
  const {plugins,id,readers}=await fixture(t);
  const {provider}=await plugins.load(id);
  const unlink=fs.unlink;
  let busy=1;
  const remove=t.mock.method(fs,'unlink',async (file:string)=>{
    if (busy-->0) throw Object.assign(new Error('busy'),{code:'EBUSY'});
    return unlink(file);
  });
  const log=t.mock.method(console,'error',()=>{});
  const run=()=>provider.exportModel('run',undefined,{});
  const result=await run();
  assert.equal(remove.mock.callCount(),2);
  assert.deepEqual(await readers(),[]);
  assert.equal(log.mock.callCount(),0);
  busy=Infinity;
  assert.deepEqual(await run(),result);
  assert.equal(log.mock.callCount(),1);
  await assert.rejects(provider.inspectReference!({bytes:Buffer.alloc(0)}),/inspection failed/);
  assert.equal(log.mock.callCount(),2);
});

test('desktop stdin closure drains admitted calls across plugin instances before exit',{timeout:15000},async t=>{
  const {root,readers}=await fixture(t);
  const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',`
    import {once} from 'node:events';
    import {NativePlugins} from './server/native-plugins.ts';
    await import('./server/index.ts');
    const root=process.env.STUDIO_DATA_DIR;
    const {provider}=await new NativePlugins(root).load('sample');
    await provider.settings('test',async()=>{
      const end=once(process.stdin,'end');
      process.send('entered');
      await end;
      const status=await new NativePlugins(root).load('sample').then(()=>200,error=>error.status);
      process.send(status);
    });
  `],{
    cwd:new URL('../',import.meta.url),stdio:['pipe','ignore','inherit','ipc'],
    env:{...process.env,STUDIO_DATA_DIR:root,STUDIO_PORT:'0',STUDIO_PARENT_PIPE:'1'},
  });
  t.after(()=>{ if (child.exitCode===null) child.kill(); });
  const messages:unknown[]=[];
  child.on('message',message=>{
    messages.push(message);
    if (message==='entered') child.stdin!.end();
  });
  assert.deepEqual(await once(child,'exit'),[0,null]);
  assert.deepEqual(messages,['entered',503]);
  assert.deepEqual(await readers(),[]);
});

test('an upgrade during menu preparation prevents actions on the old installation',async t=>{
  const {plugins,gate,readers}=await fixture(t);
  const menu=await plugins.menu(async()=>{
    await fs.mkdir(gate);
    return undefined;
  });
  assert.deepEqual(menu.offers,[]);
  assert.deepEqual(menu.actionFailures,[{provider:'sample',warningIndex:0}]);
  assert.equal(menu.warnings.length,1);
  assert.deepEqual(await readers(),[]);
});

test('a same-version replacement invalidates pending calls and reloads chained imports and metadata',async t=>{
  const {plugins,id,folder,gate,install,readers}=await fixture(t);
  const old=await plugins.load(id);
  assert.equal(String(await old.provider.exportModel('run',undefined,{})),'First:First:First:First');
  await fs.mkdir(gate);
  await fs.rename(folder,folder+'-backup');
  await install('Second');
  await fs.rmdir(gate);
  await assert.rejects(old.provider.settings('enable',{changed:true}),{status:409});
  await assert.rejects(old.provider.exportModel('run',undefined,{}),{status:409});
  const current=await plugins.load(id);
  assert.equal(current.format,'Second');
  assert.deepEqual((await plugins.describe(id)).settings,{label:'Second'});
  assert.deepEqual(await current.provider.settings('status',{}),{});
  assert.equal(String(await current.provider.exportModel('run',undefined,{})),'Second:Second:Second:Second');
  assert.deepEqual(await readers(),[]);
});

test('a rejected factory can retry without changing generation and successful loads share one instance',async t=>{
  const {plugins,id,folder,readers}=await fixture(t);
  await fs.writeFile(path.join(folder,'provider.ts'),`
    let attempts=0;
    export async function createProvider(){
      if (++attempts===1) throw Error('factory unavailable');
      return {async settings(){return attempts}};
    }
  `);
  await assert.rejects(plugins.load(id),/factory unavailable/);
  assert.deepEqual(await readers(),[]);
  const [first,second]=await Promise.all([plugins.load(id),plugins.load(id)]);
  assert.equal(first.provider,second.provider);
  assert.equal(await first.provider.settings('status',{}),2);
  assert.deepEqual(await readers(),[]);
});

test('an entry evaluation failure retries the same installation with a fresh module URL',async t=>{
  const {plugins,id,folder,readers}=await fixture(t);
  await fs.writeFile(path.join(folder,'provider.ts'),`
    import {existsSync} from 'node:fs';
    if (!existsSync(new URL('./ready',import.meta.url))) throw Error('entry unavailable');
    export function createProvider(){return {async settings(){return 'ready'}}}
  `);
  await assert.rejects(plugins.load(id),/entry unavailable/);
  await fs.writeFile(path.join(folder,'ready'),'');
  const {provider}=await plugins.load(id);
  assert.equal(await provider.settings('status',{}),'ready');
  assert.deepEqual(await readers(),[]);
});

test('resource-only replacements invalidate handles and reload lazy imports and require',async t=>{
  const {plugins,id,folder,readers}=await fixture(t);
  const old=await plugins.load(id);
  assert.equal(String(await old.provider.exportModel('run',undefined,{})),'First:First:First:First');
  for (const file of ['leaf.ts','required.ts','sibling.js']) {
    await fs.writeFile(path.join(folder,'resources',file),"export const value='Updated';");
  }
  await assert.rejects(old.provider.settings('enable',{changed:true}),{status:409});
  const {provider}=await plugins.load(id);
  assert.deepEqual(await provider.settings('status',{}),{});
  assert.equal(String(await provider.exportModel('run',undefined,{})),'First:Updated:Updated:Updated');
  assert.deepEqual(await readers(),[]);
});
