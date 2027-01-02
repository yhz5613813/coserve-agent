import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {catpartSource,profileRefusal} from '../server/experimental-catpart.js';
import {HttpError} from '../server/storage.js';

async function prism(x:number, points=[[0,0,0],[6,0,0],[6,4,0],[0,4,0]]) {
  const frame={origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
  const common={id_source:'auto',frame,parameter_refs:{}};
  const nodes=[
    {...common,id:'wire',op:'polyline',params:{closed:true,points},inputs:[]},
    {...common,id:'face',op:'face',params:{},inputs:['wire']},
    {...common,id:'pad',op:'extrude',params:{x,y:0,z:3},inputs:['face']},
  ];
  const bytes=Buffer.from('preflight');
  const source_sha256=createHash('sha256').update(bytes).digest('hex');
  const design_record={version:2,engine:'Model',parameters:[],nodes,root:'pad'};
  const part=await catpartSource({root:os.tmpdir(),source:'part.step',bytes,
    archive:'builds/01234567-abcd-9876-6543-0123456789ab',
    readPublished:async()=>Buffer.from(JSON.stringify({source_sha256,design_record}))});
  assert.ok(part);
  return part;
}

test('an overlapping compiler check cannot bypass runtime trust or cover another manifest',async()=>{
  const config={python:process.execPath,checkout:'',git:undefined,skeleton:false};
  const part=await prism(0);
  const pending=new Map([[part.token,Promise.resolve('supported')]]);
  const unavailable=(error:unknown)=>error instanceof HttpError && error.status===503;
  await assert.rejects(profileRefusal(config,{...part,projects:path.dirname(process.execPath)},pending),unavailable);
  assert.equal(await profileRefusal(config,part,pending),undefined);
  // Node rejects the Python flags. A failed check must leave no entry for a retry.
  await assert.rejects(profileRefusal(config,await prism(1),pending),unavailable);
  assert.deepEqual([...pending.keys()],[part.token]);
});

test('completed checks release both supported and refused results',{skip:!process.env.STUDIO_CATPART_PYTHON},async()=>{
  const config={python:process.env.STUDIO_CATPART_PYTHON!,checkout:'',git:undefined,skeleton:false};
  const pending=new Map<string,Promise<string>>();
  const [straight,slanted]=await Promise.all([prism(0),prism(1)]);
  const results=await Promise.all([straight,slanted].map(part=>profileRefusal(config,part,pending)));
  assert.equal(results[0],undefined);
  assert.equal(results[1]?.code,'unsupported-profile');
  assert.equal(pending.size,0);
});

test('split sides use the outline writer while explicit rectangle closure retains dimensions',async()=>{
  assert.equal((await prism(0,[[0,0,0],[2,0,0],[6,0,0],[6,4,0],[0,4,0]])).fixedHistory,true);
  assert.equal((await prism(0,[[0,0,0],[6,0,0],[6,4,0],[0,4,0],[0,0,0]])).fixedHistory,false);
});
