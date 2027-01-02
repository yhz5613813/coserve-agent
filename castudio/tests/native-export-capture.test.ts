import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { replayDesign } from '../../plugins/coserve-catia/resources/design_history.js';
import { netDrivers } from '../../plugins/coserve-catia/resources/design_net.js';
import { encodePublication, verifiedCapture } from '../server/builds.js';
import { currentCapture, frozenDesign, frozenPublication, observedDesign, stockBoundary } from '../server/design-context.js';
import { declarations } from '../server/design-diff.js';
import { History } from '../server/history.js';
import { manifestReader, modelRecord } from '../server/native-export.js';
import { checkSelection, NativePlugins } from '../server/native-plugins.js';
import { offeredToken } from './native-selection.js';
import { Parameters } from '../server/parameters.js';
import { Store, jsonWrite } from '../server/storage.js';
import { parseDesignRecord, type DesignFeature, type DesignRecord } from '../shared/design-record.js';

const sha = (bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
const poles = [[[0,0,0],[0,4,3]],[[13,0,0],[13,4,1]]];
const grid = {poles,weights:[[1,1],[1,1]],uDegree:1,vDegree:1,uKnots:[0,1],vKnots:[0,1],uMults:[2,2],vMults:[2,2]};
const base = {id:'body',id_source:'auto',inputs:[],
  frame:{origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]}} satisfies Pick<DesignFeature,'id'|'id_source'|'inputs'|'frame'>;
const solid:DesignFeature = {...base,op:'make_cylinder_rsolid',params:{radius:6,height:24,bottom_face_center:[-8,13,7],axis:[1,2,3]},
  parameter_refs:{radius:['R']},direct_parameters:{radius:'R'}};
const surface:DesignFeature = {...base,op:'make_bezier_surface_rface',params:{control_points:poles,weights:null},
  parameter_refs:{'control_points.0.1.2':['R']},parameter_scales:{'control_points.0.1.2':{parameter:'R',op:'divide',constant:2}}};

test('frozen exports isolate obsolete capture links while retaining history, explicit graphs and current proof',async t=>{
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'native-capture-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store = new Store(dir);
  await store.init();
  const history = new History(store);
  const plugins = new NativePlugins(dir);
  const safety='Save open documents first.';
  const notice='仅保留当前尺寸。要联动，请发布本次构建，旧模型需先重建。';
  const offers=[{id:'history',source:true,caution:safety},{id:'tool',source:false,caution:safety}];
  const provider={actions:async()=>({offers,warnings:[safety,'Other warning']})};
  t.mock.method(plugins,'list',async()=>[{id:'older',enabled:true}]);
  t.mock.method(plugins,'load',async()=>({provider,format:'CATPart',actionFormats:new Map()}));
  const source='body.py', file='body.step', bytes=Buffer.from('published STEP');
  for (const node of [solid,surface]) {
    const design:DesignRecord = {version:2,engine:'GraphSession',root:node.id,nodes:[node],parameters:[{name:'R',value:6}]};
    for (const [analysis,control_analysis,explicit] of [[2],[3],[4],[4,1],[4,'2'],[4,2],[null],[undefined],[undefined,undefined,true]] as const) {
      const script=explicit ? 'R = cad.Var("R", 6)\n' : '# ---- params ----\nR = 6\n';
      const {id} = await store.createProject('Capture');
      const root=store.workspace(id), requestId=randomUUID(), archive='builds/'+requestId;
      const claim=analysis==null ? analysis : {version:1,analysis,control_analysis,parameters:['R'],
        ...(node===surface && control_analysis===2 && {surface_grid_analysis:1})};
      const manifest={id:requestId,source,sourceHash:sha(script),source_sha256:sha(bytes),
        design_status:'captured',design_record:design,design_capture:claim};
      await fs.writeFile(path.join(root,source),script);
      const name=archive+'/studio-build-manifest.json';
      await jsonWrite(path.join(root,name),manifest);
      const release=await history.publish(id,{requestId,archive,primarySource:source,sources:[source]},new Map([[file,bytes]]),null);
      const publication=await frozenPublication(history,id,release,await history.publications(id));
      const read=manifestReader(publication,root,file);
      const saved=await modelRecord(root,file,await publication.selected.file(file),archive,read,true);
      assert.ok(saved?.design && parseDesignRecord(saved.design));
      assert.deepEqual(saved.manifest,await fs.readFile(path.join(root,name)));
      assert.deepEqual((await frozenDesign(publication))?.record,design);
      const blocked=analysis!==undefined && control_analysis!==2;
      assert.equal(saved.legacyCapture,blocked ? true : undefined);
      const input=async()=>({root,source:file,archive,revision:release.id,bytes:Buffer.from(bytes),readPublished:read});
      const menu=await plugins.menu(input);
      const gridWithheld=node===surface && analysis===undefined && !explicit;
      assert.equal(menu.offers[0].caution,blocked ? safety+' '+notice : gridWithheld
        ? safety+' 部分曲面坐标公式未核实。请用配套引擎重新构建并发布。' : safety);
      await checkSelection(input,menu.offers[0].token);
      assert.equal(menu.offers[1].caution,safety);
      assert.equal(menu.offers[1].token,undefined);
      assert.deepEqual(menu.warnings,blocked || gridWithheld ? ['Other warning'] : [safety,'Other warning']);
      assert.equal(saved.observedAnalysis,control_analysis===2 ? 4 : undefined);
      assert.equal(saved.observedControlAnalysis,control_analysis===2 ? 2 : undefined);
      assert.deepEqual(saved.observedParameters,control_analysis===2 ? ['R'] : undefined);
      if (!blocked && !gridWithheld) assert.deepEqual(saved.design,design);
      else {
        assert.deepEqual(saved.design.nodes[0].params,node.params);
        assert.deepEqual(saved.design.nodes[0].untraced_parameters,['R']);
      }
      if (node===solid) {
        const replay=await replayDesign(saved.design);
        assert.ok(replay?.kind==='prism' && replay.features.length);
        assert.deepEqual(replay.drivers.map(d=>d.name),blocked ? [] : ['R']);
      } else {
        const net=netDrivers(saved.design,grid);
        if (blocked || gridWithheld) assert.equal(net,undefined);
        else assert.deepEqual(net?.drivers.map(d=>d.name),['R']);
      }
    }
  }
});

for (const evidence of ['workplanes','heading_ids']) {
  test('selection rejects loss of '+evidence+' even with identical STEP, revision and manifest',async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'native-selection-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const store=new Store(dir);
    await store.init();
    const {id}=await store.createProject('selection');
    const history=new History(store), root=store.workspace(id), requestId=randomUUID(), archive='builds/'+requestId;
    const source='body.step', script='body.py', bytes=Buffer.from('selected STEP');
    const feature={...solid,label:'Blank',parameter_refs:{},direct_parameters:undefined};
    const design_record={version:2,engine:'GraphSession',nodes:[feature],root:feature.id,parameters:[]};
    const value=evidence==='workplanes' ? [{id:'plane:1',label:'Datum',features:[feature.id]}] : [feature.id];
    const design_capture={version:1,analysis:4,parameters:[],[evidence]:value};
    await fs.writeFile(path.join(root,script),'# part');
    await jsonWrite(path.join(root,archive,'studio-build-manifest.json'),{id:requestId,source:script,sourceHash:sha('# part'),
      source_sha256:sha(bytes),design_status:'captured',design_record,design_capture});
    const release=await history.publish(id,{requestId,archive,primarySource:script,sources:[script]},new Map([[source,bytes]]),null);
    const read=manifestReader(await frozenPublication(history,id,release,[release]),root,source);
    const input=async()=>({root,source,archive,revision:release.id,bytes:Buffer.from(bytes),readPublished:read});
    const detached=async()=>({...await input(),readPublished:(file:string)=>read(file)});
    const current=await modelRecord(root,source,bytes,archive,read,true);
    const lost=await modelRecord(root,source,bytes,archive,(await detached()).readPublished,true);
    const field=evidence==='workplanes' ? 'observedWorkplanes' : 'observedHeadingIds';
    assert.deepEqual(current?.[field],value);
    assert.equal(lost?.[field],undefined);
    assert.deepEqual(lost?.manifest,current?.manifest);
    assert.equal(lost?.legacyCapture,current?.legacyCapture);
    const offered=await offeredToken(t,input);
    await checkSelection(input,offered);
    await assert.rejects(checkSelection(detached,offered),{status:409});
  });
}

test('only receipted headings on the frozen script or notebook identify labeled features, independently of inputs',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'native-headings-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store=new Store(dir);
  await store.init();
  const history=new History(store), receipt=path.join(dir,'receipt.json');
  const file='part.step', bytes=Buffer.from('published STEP');
  const first='name:Boss:make_cylinder_rsolid', last='name:part:make_translate_rshape';
  const heading_ids=[last,first];
  for (const notebook of [false,true]) for (const linked of [false,true]) {
    const {id}=await store.createProject('Headings');
    const root=store.workspace(id), requestId=randomUUID();
    const archive=(notebook ? 'parametric/exports/' : 'builds/')+requestId;
    const source=notebook ? 'parametric/part.py' : 'part.py';
    const script=(linked ? '# ---- params ----\nR = 6\n' : '')+'# ---- feature: Boss ----\n';
    const parameters=linked ? [{name:'R',value:6}] : [];
    const design=parseDesignRecord({version:2,engine:'GraphSession',root:last,parameters,nodes:[
      {...solid,id:first,id_source:'name',label:'Boss',...(!linked && {parameter_refs:{},direct_parameters:undefined})},
      {...base,id:last,id_source:'name',label:'Boss',op:'make_translate_rshape',inputs:[first],params:{vector:[3,4,5]},parameter_refs:{}},
    ]});
    assert.ok(design);
    const claim={version:1,analysis:4,parameters:parameters.map(p=>p.name),heading_ids,...(linked && {control_analysis:2})};
    const payload=Buffer.from(JSON.stringify({design_record:design,design_capture:claim}));
    await jsonWrite(receipt,{[file]:sha(payload)});
    assert.equal(await verifiedCapture(receipt,file,payload,{...claim,heading_ids:[first]},design,parameters),undefined);
    const design_capture=await verifiedCapture(receipt,file,payload,claim,design,parameters);
    assert.deepEqual(design_capture,claim);
    const manifest={source_sha256:sha(bytes),design_record:design,design_capture,
      ...(notebook ? {notebook_sha256:sha(script),template:'blank',parameters:linked ? {R:6} : {}}
        : {id:requestId,source,sourceHash:sha(script),design_status:'captured'})};
    await fs.mkdir(path.dirname(path.join(root,source)),{recursive:true});
    await fs.writeFile(path.join(root,source),script);
    const name=archive+(notebook ? '/blank.build.json' : '/studio-build-manifest.json');
    await jsonWrite(path.join(root,name),manifest);
    if (notebook) await jsonWrite(path.join(root,'parametric/published.json'),{template:'blank',source:archive+'/blank.step',manifest});
    const release=await history.publish(id,{requestId,archive,primarySource:source,sources:[source]},new Map([[file,bytes]]),null);
    const publication=await frozenPublication(history,id,release,await history.publications(id));
    const verified=await frozenDesign(publication);
    assert.ok(verified);
    assert.deepEqual(await observedDesign(publication,verified),{observedHeadingIds:heading_ids,
      ...(linked && {observedAnalysis:4,observedControlAnalysis:2,observedParameters:['R']})});
    const live=await modelRecord(root,file,bytes,archive);
    assert.equal(live?.observedHeadingIds,undefined);
    assert.equal(live?.observedParameters,undefined);
    if (linked) assert.equal(live?.legacyCapture,true);
    const saved=await modelRecord(root,file,bytes,archive,manifestReader(publication,root,file));
    assert.deepEqual(saved?.design,verified.record);
    assert.deepEqual(saved?.observedHeadingIds,heading_ids);
    assert.deepEqual(saved?.observedParameters,linked ? ['R'] : undefined);
    assert.equal(saved?.observedAnalysis,linked ? 4 : undefined);
  }
});

test('a receipted sidecar-only build keeps frozen headings but cannot authorize a driver',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sidecar-headings-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store=new Store(dir);
  await store.init();
  const history=new History(store), receipt=path.join(dir,'receipt.json');
  const source='part.py', file='part.step', bytes=Buffer.from('published STEP');
  const script=Buffer.from('import cadflow as cad\n# ---- feature: Boss ----\nbody = cad.make_cylinder_rsolid(6, 24)\n');
  const declared=declarations(source,script)!;
  assert.deepEqual(declared,[]);
  const {id}=await store.createProject('Sidecar only');
  const root=store.workspace(id), requestId=randomUUID(), archive='builds/'+requestId;
  await fs.writeFile(path.join(root,source),script);
  await jsonWrite(path.join(root,'part.parameters.json'),{version:1,title:'Part',constraints:[],
    parameters:[{name:'R',value:6,unit:'mm',type:'number',label:'Radius',min:1,max:20}]});
  const sidecar=await new Parameters(store,history).read(id,source);
  const values=sidecar.document!.parameters.map(({name,value,unit})=>({name,value,unit}));
  // Even an explicit graph mapping must stay isolated from a title-only receipt.
  const design:DesignRecord={version:2,engine:'GraphSession',root:solid.id,parameters:values,nodes:[{...solid,label:'Boss'}]};
  const claim={version:1,analysis:4,parameters:[],heading_ids:[solid.id]};
  assert.equal(currentCapture(claim,design),false);
  const payload=Buffer.from(JSON.stringify({design_record:design,design_capture:claim,source_sha256:sha(bytes)}));
  await jsonWrite(receipt,{[file]:sha(payload)});
  const verify=(inputs:typeof values)=>verifiedCapture(receipt,file,payload,claim,design,declared,inputs);
  assert.equal(await verify([]),undefined);
  assert.equal(await verify([{...values[0],value:8}]),undefined);
  assert.equal(await verify([{...values[0],name:'S'}]),undefined);
  assert.equal(await verify([{...values[0],unit:'cm'}]),undefined);
  assert.equal(await verifiedCapture(receipt,file,payload,claim,design,values,values),undefined);
  assert.equal(await verifiedCapture(receipt,'other.step',payload,claim,design,declared,values),undefined);
  assert.equal(await verifiedCapture(receipt,file,Buffer.concat([payload,Buffer.from(' ')]),claim,design,declared,values),undefined);
  const design_capture=await verify(values);
  assert.deepEqual(design_capture,claim);
  const manifest={id:requestId,source,sourceHash:sha(script),source_sha256:sha(bytes),design_status:'captured',
    parameters:{path:sidecar.path,hash:sidecar.hash,values},design_record:design,design_capture};
  await jsonWrite(path.join(root,archive,'studio-build-manifest.json'),manifest);
  const release=await history.publish(id,{requestId,archive,primarySource:source,sources:[source,sidecar.path]},new Map([[file,bytes]]),null);
  const publication=await frozenPublication(history,id,release,await history.publications(id));
  const verified=await frozenDesign(publication);
  assert.ok(verified);
  assert.deepEqual(await observedDesign(publication,verified),{observedHeadingIds:[solid.id]});
  const selected={...publication.selected,file:async (name:string)=>name===sidecar.path
    ? Buffer.from('{}') : publication.selected.file(name)};
  assert.equal(await frozenDesign({...publication,selected}),undefined);
  const reader=manifestReader(publication,root,file);
  assert.equal((await modelRecord(root,file,bytes,archive))?.observedHeadingIds,undefined);
  assert.equal((await modelRecord(root,file,bytes,archive,n=>reader(n)))?.observedHeadingIds,undefined);
  assert.equal((await modelRecord(root,file,Buffer.from('other STEP'),archive,reader))?.issue,'stale');
  const saved=await modelRecord(root,file,bytes,archive,reader);
  assert.deepEqual(saved?.observedHeadingIds,[solid.id]);
  assert.equal(saved?.legacyCapture,true);
  assert.equal(saved.observedAnalysis,undefined);
  assert.equal(saved.observedParameters,undefined);
  assert.equal(saved.observedStock,undefined);
  assert.ok(saved.design);
  assert.deepEqual(saved.design.nodes[0].untraced_parameters,['R']);
  assert.deepEqual(saved.design.nodes[0].parameter_refs,{});
  assert.equal(saved.design.nodes[0].direct_parameters,undefined);
  assert.deepEqual((await replayDesign(saved.design))?.drivers,[]);
  for(const bad of [{...claim,analysis:3},{...claim,heading_ids:['missing']},{...claim,heading_ids:[solid.id,solid.id]}]){
    const raw=Buffer.from(JSON.stringify({...manifest,design_capture:bad}));
    await jsonWrite(receipt,{[file]:sha(raw)});
    assert.equal(await verifiedCapture(receipt,file,raw,bad,design,declared,values),undefined);
  }
});

test('invalid headings lose only display evidence and cannot unlock unobserved drivers',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'invalid-headings-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const receipt=path.join(dir,'receipt.json'), archive='builds/'+randomUUID(), file='part.step', bytes=Buffer.from('STEP');
  const parameters=[{name:'R',value:6}], coverage={version:1,analysis:4,control_analysis:2,parameters:['R']};
  const design:DesignRecord={version:2,engine:'GraphSession',root:'moved',parameters,nodes:[
    {...solid,label:'Boss'}, {...base,id:'moved',op:'make_translate_rshape',inputs:[solid.id],params:{vector:[3,4,5]},parameter_refs:{}},
  ]};
  for (const heading_ids of [null,[],solid.id,[solid.id,solid.id],['moved'],[solid.id,'unknown'],[1],[solid.id]]) {
    const claim={...coverage,heading_ids};
    const payload=Buffer.from(JSON.stringify({design_capture:claim,design_record:design}));
    await jsonWrite(receipt,{[file]:sha(payload)});
    assert.deepEqual(await verifiedCapture(receipt,file,payload,claim,design,parameters),
      Array.isArray(heading_ids) && heading_ids.length===1 && heading_ids[0]===solid.id ? claim : coverage);
    const empty={...claim,parameters:[]};
    const raw=Buffer.from(JSON.stringify({design_capture:empty,design_record:design,source_sha256:sha(bytes)}));
    await jsonWrite(receipt,{[file]:sha(raw)});
    assert.equal(await verifiedCapture(receipt,file,raw,empty,design,[]),undefined);
    const saved=await modelRecord(dir,file,bytes,archive,async()=>raw);
    assert.equal(saved?.legacyCapture,true);
    assert.equal(saved?.design?.nodes[0].direct_parameters,undefined);
    assert.equal(saved?.observedHeadingIds,undefined);
    assert.equal(saved?.observedParameters,undefined);
  }
  const store=new Store(dir);
  await store.init();
  const history=new History(store), source='part.py', script='# ---- params ----\nR = 6\n';
  for (const claim of [{...coverage,parameters:[],heading_ids:[solid.id]},
    {...coverage,analysis:3,heading_ids:[solid.id]}, {...coverage,heading_ids:[solid.id,'moved']}]) {
    const {id}=await store.createProject('Invalid headings');
    const root=store.workspace(id), requestId=randomUUID(), folder='builds/'+requestId;
    await fs.writeFile(path.join(root,source),script);
    await jsonWrite(path.join(root,folder,'studio-build-manifest.json'),{id:requestId,source,sourceHash:sha(script),
      source_sha256:sha(bytes),design_status:'captured',design_record:design,design_capture:claim});
    const release=await history.publish(id,{requestId,archive:folder,primarySource:source,sources:[source]},new Map([[file,bytes]]),null);
    const publication=await frozenPublication(history,id,release,await history.publications(id));
    const saved=await modelRecord(root,file,bytes,folder,manifestReader(publication,root,file));
    const blocked=claim.analysis!==4 || !claim.parameters.length;
    assert.equal(saved?.legacyCapture,blocked ? true : undefined);
    assert.deepEqual(saved?.design?.nodes[0].direct_parameters,blocked ? undefined : solid.direct_parameters);
    assert.deepEqual(saved?.observedParameters,blocked ? undefined : ['R']);
    assert.equal(saved?.observedHeadingIds,undefined);
  }
});

test('Graph stock is the unshared body before the entire cylindrical suffix',()=>{
  const box:DesignFeature={...base,id:'base',op:'make_box_rsolid',parameter_refs:{},
    params:{width:64,height:43,depth:13,bottom_face_center:[0,0,0]}};
  const cut=(id:string,...inputs:string[]):DesignFeature=>({...base,id,inputs,op:'make_cut_rsolid',parameter_refs:{},
    params:{tool_count:inputs.length-1,skip_non_intersecting:false,tracking_policy:'full'}});
  const mirror=(id:string,input:string):DesignFeature=>({...base,id,inputs:[input],op:'make_mirror_rshape',
    params:{plane_normal:[2,3,-1],plane_origin:[7,3,9]},parameter_refs:{}});
  const record=(nodes:DesignFeature[])=>{
    const design=parseDesignRecord({version:2,engine:'GraphSession',nodes,root:nodes.at(-1)!.id,parameters:[{name:'R',value:6}]});
    assert.ok(design);
    return design;
  };
  const blanks=[box,{...box,id:'other'}];
  const mixed=[...blanks,{...solid,id:'pilot',parameter_refs:{},direct_parameters:undefined},cut('stock','base','other','pilot')];
  assert.equal(stockBoundary(record(mixed),'base'),false);
  for (const prefix of [mixed,[...blanks,cut('stock','base','other')],
    [...blanks,{...base,id:'stock',op:'make_union_rsolid',inputs:['base','other'],params:{input_count:2},parameter_refs:{}}]]) {
    const design=record([...prefix,mirror('placed','stock'),solid,mirror('copy',solid.id),
      cut('first','placed','copy',solid.id),mirror('middle','first'),{...solid,id:'last'},
      cut('second','middle','last'),mirror('installed','second')]);
    assert.deepEqual(design.nodes.filter(n=>stockBoundary(design,n.id)).map(n=>n.id),['stock']);
  }
  const shared=record([...mixed,mirror('reused','pilot'),cut('final','stock','reused')]);
  assert.equal(stockBoundary(shared,'stock'),false);
  assert.equal(stockBoundary(record([box,solid,cut('final','base',solid.id)]),'base'),false);
  assert.equal(stockBoundary(record([{...surface,id:'face'},solid,cut('final','face',solid.id)]),'face'),false);
});

test('publication drops headings before stock and removes empty heading-only captures from both notebook copies',()=>{
  const limit=2*1024*1024;
  for (const notebook of [false,true]) for (const linked of [false,true]) {
    const claim={version:1,analysis:4,parameters:linked ? ['R'] : [],...(linked && {stock:{node:'body',step:'STEP'}})};
    const capture={...claim,heading_ids:['body']};
    const manifest={design_record:{version:2},design_capture:capture,padding:''};
    const publication=notebook ? {manifest} : manifest;
    const size=()=>Buffer.byteLength(JSON.stringify(publication));
    manifest.padding='x'.repeat(limit-size());
    const atLimit=JSON.stringify(publication);
    assert.equal(encodePublication(publication,capture,[],limit),atLimit);
    manifest.padding+='x';
    const full=JSON.stringify(publication);
    assert.equal(encodePublication(publication,capture),full);
    const saved=JSON.parse(encodePublication(publication,capture,[],limit));
    assert.ok(size()<=limit);
    assert.deepEqual((saved.manifest ?? saved).design_capture,linked ? claim : undefined);
    assert.deepEqual(manifest.design_capture,linked ? claim : undefined);
    assert.deepEqual((saved.manifest ?? saved).design_record,manifest.design_record);
  }
});

test('frozen V4 derived grid warns only source actions and invalidates the pre-withholding token',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'grid-menu-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store=new Store(dir);
  await store.init();
  const history=new History(store), plugins=new NativePlugins(dir);
  const {id}=await store.createProject('Grid menu');
  const root=store.workspace(id), requestId=randomUUID(), archive='builds/'+requestId;
  const source='body.py', file='body.step', script='# ---- params ----\nR = 6\n', bytes=Buffer.from('published STEP');
  const design_record:DesignRecord={version:2,engine:'GraphSession',root:surface.id,nodes:[surface],parameters:[{name:'R',value:6}]};
  const design_capture={version:1,analysis:4,control_analysis:2,parameters:['R']};
  const manifest={id:requestId,source,sourceHash:sha(script),source_sha256:sha(bytes),design_status:'captured',design_record,design_capture};
  await fs.writeFile(path.join(root,source),script);
  const name=archive+'/studio-build-manifest.json';
  await jsonWrite(path.join(root,name),manifest);
  const release=await history.publish(id,{requestId,archive,primarySource:source,sources:[source]},new Map([[file,bytes]]),null);
  const publication=await frozenPublication(history,id,release,await history.publications(id));
  const readPublished=manifestReader(publication,root,file);
  const input=async()=>({root,source:file,archive,revision:release.id,bytes:Buffer.from(bytes),readPublished});
  const saved=await modelRecord(root,file,bytes,archive,readPublished);
  assert.equal(saved?.observedControlAnalysis,2);
  assert.equal(saved?.legacyCapture,undefined);
  assert.equal(saved?.withheldSurfaceGrid,true);
  const raw=async()=>Buffer.from(JSON.stringify({...manifest,design_capture:{...design_capture,surface_grid_analysis:1}}));
  const unverified=await modelRecord(root,file,bytes,archive,raw);
  assert.equal(unverified?.observedSurfaceGridAnalysis,undefined);
  assert.equal(unverified?.design?.nodes[0].parameter_scales,undefined);

  const safety='Save open documents first.';
  const offers=[{id:'net',source:true,caution:safety},{id:'tool',source:false,caution:safety}];
  const provider={actions:async()=>({offers,warnings:[]})};
  t.mock.method(plugins,'list',async()=>[{id:'plugin',enabled:true}]);
  t.mock.method(plugins,'load',async()=>({provider,format:'CATPart',actionFormats:new Map()}));
  const menu=await plugins.menu(input);
  assert.deepEqual(menu.offers.map(o=>o.id),['net','tool']);
  assert.equal(menu.offers[0].caution,safety+' 部分曲面坐标公式未核实。请用配套引擎重新构建并发布。');
  assert.equal(menu.offers[1].caution,safety);
  assert.equal(menu.offers[1].token,undefined);
  // Same frozen bytes and revision, before the host started withholding grid formulas.
  const oldToken=createHash('sha256').update(JSON.stringify([root,file,archive,release.id,null,bytes.length]))
    .update(bytes).update(await readPublished(name)).digest('hex');
  await assert.rejects(checkSelection(input,oldToken),{status:409});
  await checkSelection(input,menu.offers[0].token);
});

test('legacy menu reuses the token snapshot and leaves existing notices and unrelated tools alone',async t=>{
  const plugins=new NativePlugins('');
  const notice='仅保留当前尺寸。要联动，请发布本次构建，旧模型需先重建。';
  const offers=[{id:'history',source:true},{id:'net',source:true,caution:notice},
    {id:'other',source:true,caution:'Check clearance.'}];
  const provider={actions:async()=>({offers,warnings:[notice]})};
  t.mock.method(plugins,'list',async()=>[{id:'plugin',enabled:true}]);
  t.mock.method(plugins,'load',async()=>({provider,format:'CATPart',actionFormats:new Map()}));
  const bytes=Buffer.from('STEP'), archive='builds/'+randomUUID();
  const design_record:DesignRecord={version:2,engine:'GraphSession',root:solid.id,nodes:[solid],parameters:[{name:'R',value:6}]};
  const readPublished=t.mock.fn(async()=>Buffer.from(JSON.stringify({source_sha256:sha(bytes),design_record,design_capture:{version:1,analysis:3,parameters:['R']}})));
  const menu=await plugins.menu(async()=>({root:'',source:'body.STP',bytes,archive,readPublished}));
  assert.equal(readPublished.mock.callCount(),1);
  assert.deepEqual(menu.offers.map(o=>o.caution),[notice,notice,'Check clearance. '+notice]);
  const assembly=await plugins.menu(async()=>({root:'',source:'assembly.json',bytes:Buffer.from('{"components":[]}'),
    resolveComponent:async()=>{throw Error('unexpected component');}}));
  assert.equal(assembly.offers[0].caution,undefined);
});

test('an explicit bad capture cannot bypass STEP or graph validation',async()=>{
  const bytes=Buffer.from('STEP'), archive='builds/'+randomUUID();
  const lookup=(digest:string)=>modelRecord('','body.step',bytes,archive,async()=>Buffer.from(JSON.stringify({
    source_sha256:digest,design_capture:{version:1,analysis:3},design_record:{version:2,nodes:[]}
  })));
  assert.equal((await lookup('stale'))?.issue,'stale');
  assert.equal((await lookup(sha(bytes)))?.issue,'invalid');
});
