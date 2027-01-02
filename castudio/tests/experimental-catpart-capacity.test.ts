import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import express from 'express';
import { Events } from '../server/events.js';
import { History } from '../server/history.js';
import { exportRoutes } from '../server/exports.js';
import test from 'node:test';
import { catpartSource, profileRefusal } from '../server/experimental-catpart.js';
import { HttpError, Store } from '../server/storage.js';

const frame={origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
const common={id_source:'auto',frame,parameter_refs:{}};
const bytes=Buffer.from('capacity test');
const source_sha256=createHash('sha256').update(bytes).digest('hex');
async function part(nodes:{id:string;op:string;params:object;inputs:string[]}[]) {
  const design_record={version:2,engine:'Model',parameters:[],nodes,root:nodes.at(-1)!.id};
  const input={root:os.tmpdir(),bytes,source:'current.step',archive:'builds/01234567-abcd-9876-6543-0123456789ab',
    readPublished:async()=>Buffer.from(JSON.stringify({engine:'cadflow',source_sha256,design_record,design_status:'captured'}))};
  const candidate=await catpartSource(input);
  assert.ok(candidate);
  return candidate;
}

test('extended layouts distinguish native history from support for a linked skeleton',async()=>{
  const outline=await part([
    {...common,id:'web',op:'polyline',params:{points:[[0,0,0],[15,0,0],[15,4,0],[4,4,0],[4,11,0],[0,11,0]],closed:true},inputs:[]},
    {...common,id:'face',op:'face',params:{},inputs:['web']},
    {...common,id:'section',op:'extrude',params:{x:0,y:0,z:5},inputs:['face']},
  ]);
  assert.equal(outline.fixedHistory,true);
  const stock={...common,id:'base',op:'cylinder',params:{radius:12,height:8},inputs:[]};
  const tool={...common,id:'tool',op:'cylinder',params:{radius:4,height:8},inputs:[]};
  const boss={...common,id:'offset',op:'translate',params:{x:1,y:2,z:8},inputs:['tool']};
  const shaft=await part([stock,tool,boss,{...common,id:'join',op:'union',params:{},inputs:['base','offset']}]);
  assert.equal(shaft.fixedHistory,true);
  const bored=await part([stock,tool,{...common,id:'cut',op:'cut',params:{},inputs:['base','tool']}]);
  assert.equal(bored.fixedHistory,false);
  const rectangular=await part([
    {...stock,op:'box',params:{width:50,depth:40,height:12}},
    {...tool,op:'box',params:{width:5,depth:6,height:9}},
    {...common,id:'cut',op:'cut',params:{},inputs:['base','tool']},
  ]);
  assert.equal(rectangular.hasCircles,false);
  assert.equal(rectangular.fixedHistory,false);
  await assert.rejects(profileRefusal({python:'/missing/python',checkout:'',git:undefined,skeleton:false},rectangular),
    (error:unknown)=>error instanceof HttpError && error.status===503);
});

test('cylinder primitives require capacity preflight even without an extrusion',async()=>{
  const candidate=await part([{...common,id:'blank',op:'cylinder',params:{radius:300,height:12},inputs:[]}]);
  assert.equal(candidate.hasExtrusion,false);
  await assert.rejects(profileRefusal({python:'/missing/python',checkout:'',git:undefined,skeleton:false},candidate),
    (error:unknown)=>error instanceof HttpError && error.status===503 && !error.message.includes('/missing'));
});

test('unavailable built-in preflight keeps native status and both plugin actions usable',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'capacity-route-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=new Store(root);
  await store.init();
  const {id}=await store.createProject('capacity');
  const folder='builds/01234567-abcd-9876-6543-0123456789ab';
  const dir=path.join(store.workspace(id),folder);
  await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(dir,'part.step'),bytes);
  const blank={...common,id:'blank',op:'cylinder',params:{radius:3,height:12},inputs:[]};
  const design_record={version:2,engine:'Model',parameters:[],nodes:[blank],root:blank.id};
  await fs.writeFile(path.join(dir,'studio-build-manifest.json'),JSON.stringify({source_sha256,design_record}));
  const plugin=path.join(root,'native-plugins','fixture');
  await fs.mkdir(path.join(plugin,'client'),{recursive:true});
  await fs.writeFile(path.join(plugin,'provider.json'),JSON.stringify({apiVersion:1,id:'fixture',version:'1',
    entry:'provider.ts',settings:'client/settings.json',format:'CATPart',resources:[]}));
  for (const file of ['config.json','client/settings.json']) await fs.writeFile(path.join(plugin,file),'{}');
  await fs.writeFile(path.join(plugin,'provider.ts'),`
    export function createProvider() {
      return {async actions(){return {offers:[{id:'convert',source:true},{id:'alternate',source:true}],warnings:[]}},
        async exportModel(action,input){return input.bytes}};
    }`);
  const app=express();
  app.use(express.json());
  const env=process.env;
  try {
    process.env={...env,STUDIO_CATPART_PYTHON:path.join(root,'private-python'),STUDIO_CATPART_CHECKOUT:root};
    delete process.env.STUDIO_CATPART_BUNDLED_PYTHON;
    exportRoutes(app,store,new History(store),async (_id,fn)=>fn(),new Events());
  } finally { process.env=env; }
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>{server.closeAllConnections();server.close();});
  await once(server,'listening');
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  const url=`http://127.0.0.1:${address.port}/api/projects/${id}/native-export`;
  const source=folder+'/part.step';
  const response=await fetch(url+'?path='+source);
  assert.equal(response.status,200);
  const status=await response.json();
  assert.equal(typeof status.freecad,'boolean');
  assert.equal(status.experimentalCatpart,undefined);
  assert.equal(status.unsupportedProfile,undefined);
  assert.equal(status.catpartRefusal.code,'preflight-unavailable');
  assert.match(status.catpartRefusal.message,/Python/);
  assert.doesNotMatch(status.catpartRefusal.message,/private-python|ENOENT/);
  const {offers}=await (await fetch(url+'/actions?path='+source)).json();
  assert.deepEqual(offers.map((o:{id:string})=>o.id),['convert','alternate']);
  const saved=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({provider:'fixture',action:'convert',path:source,token:offers[0].token,parameters:{}})});
  assert.equal(saved.status,201);
});

test('a retained transform chain can exceed offline replay without losing its graph',
  {skip:!process.env.STUDIO_CATPART_PYTHON},async()=>{
    const nodes=[{...common,id:'block',op:'box',params:{width:60,depth:40,height:12},inputs:[] as string[]},
      ...Array.from({length:300},(_,i)=>({...common,id:'pose'+i,op:'translate',params:{x:1,y:0,z:0},
        inputs:[i ? 'pose'+(i-1) : 'block']}))];
    const candidate=await part(nodes);
    assert.equal(JSON.parse(candidate.manifest.toString()).design_record.nodes.length,301);
    const issue=await profileRefusal({python:process.env.STUDIO_CATPART_PYTHON!,checkout:'',git:undefined,skeleton:false},candidate);
    assert.equal(issue?.code,'history-limit');
    assert.deepEqual(issue?.alternatives,['STEP']);
  });

test('isolated compiler refusals offer STEP without leaking model names or suggesting a plugin',
  {skip:!process.env.STUDIO_CATPART_PYTHON},async()=>{
    const candidate=await part([
      {...common,id:'wire',op:'polyline',params:{closed:true,points:[[0,0,0],[6,0,0],[6,4,0],[0,4,0]]},inputs:[]},
      {...common,id:'face',op:'face',params:{},inputs:['wire']},
      {...common,id:'privateModelName',op:'extrude',params:{x:1,y:0,z:3},inputs:['face']},
    ]);
    const issue=await profileRefusal({python:process.env.STUDIO_CATPART_PYTHON!,checkout:'',git:undefined,skeleton:false},candidate);
    assert.equal(issue?.code,'unsupported-profile');
    assert.deepEqual(issue?.alternatives,['STEP']);
    assert.match(issue!.message,/STEP/);
    assert.doesNotMatch(issue!.message,/privateModelName|CATIA|Traceback/);
  });
