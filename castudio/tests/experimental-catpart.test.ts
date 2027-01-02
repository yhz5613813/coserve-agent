import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bundledCheckout, profileRefusal, readBundledCatpart, stepSolidMenu, checkedWeightUses, experimentalCatpart, labConfig, catpartSource } from '../server/experimental-catpart.js';
import { manifestReader } from '../server/native-export.js';
import { HttpError } from '../server/storage.js';

const archive = 'builds/01234567-abcd-9876-6543-0123456789ab';
const source = 'current.step';
const name = archive+'/studio-build-manifest.json';
const frame = {origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
const stock = {id:'stock',id_source:'auto',op:'box',inputs:[],frame,params:{width:10,depth:12,height:14},parameter_refs:{}};
const box = {version:2,engine:'Model',root:'stock',parameters:[],nodes:[stock]};

test('desktop runtime requires the pinned service resources and rejects redirected packages', async t => {
  const service = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'studio-host-')));
  t.after(()=>fs.rm(service,{recursive:true,force:true}));
  const pin = '08ee0785dff2818c22aef735969b19c8c355eb3d';
  const runtime = path.join(service,'resources','catpart',pin);
  assert.equal(bundledCheckout(service),undefined);
  await fs.mkdir(path.join(runtime,'catre'),{recursive:true});
  await fs.writeFile(path.join(runtime,'catre','__init__.py'),'');
  await fs.mkdir(path.join(runtime,'tools'));
  await fs.writeFile(path.join(runtime,'REVISION'),pin+'\r\n');
  assert.equal(bundledCheckout(service),undefined);
  await fs.writeFile(path.join(runtime,'LICENSE'),'test license');
  assert.equal(bundledCheckout(service),undefined);
  await fs.writeFile(path.join(runtime,'PROVENANCE.txt'),'fixture source');
  assert.equal(bundledCheckout(service),runtime);

  const python = process.env.STUDIO_CATPART_PYTHON ?? process.env.STUDIO_CATPART_BUNDLED_PYTHON;
  const script = path.join(service,'scripts','experimental-catpart.py');
  await fs.mkdir(path.dirname(script));
  await fs.copyFile(new URL('../scripts/experimental-catpart.py',import.meta.url),script);
  const check = (bundled:boolean)=>execFileSync(python!,['-I','-B','-c',`
import pathlib, runpy, sys
check = runpy.run_path(sys.argv[1])['_check_runtime']
check(pathlib.Path(sys.argv[2]), bundled=sys.argv[3] == "true")
`,script,runtime,String(bundled)],{cwd:service,env:{PATH:service,SystemRoot:process.env.SystemRoot},stdio:'pipe'});
  if (python) {
    check(true);
    assert.throws(()=>check(false),/git/);
  }
  await fs.writeFile(path.join(runtime,'REVISION'),pin+'0');
  assert.equal(bundledCheckout(service),undefined);
  if (python) assert.throws(()=>check(true),/Invalid bundled CATPart runtime/);
  await fs.writeFile(path.join(runtime,'REVISION'),pin);
  const outside = path.join(service,'projects');
  await fs.mkdir(outside);
  await fs.symlink(outside,path.join(runtime,'tools','nested'),'junction');
  if (python) assert.throws(()=>check(true),/Invalid bundled CATPart runtime/);
  await fs.rename(path.join(runtime,'tools'),path.join(service,'old-tools'));
  await fs.symlink(outside,path.join(runtime,'tools'),'junction');
  assert.equal(bundledCheckout(service),undefined);
});

test('a restored STEP can only use the matching publication, even if a live manifest matches its bytes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'studio-published-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const bytes = Buffer.from('restored STEP');
  const design_record = box;
  const manifest = {source_sha256:createHash('sha256').update(bytes).digest('hex'),design_status:'captured',design_record};
  await fs.mkdir(path.join(root,archive),{recursive:true});
  await fs.writeFile(path.join(root,name),JSON.stringify({...manifest,revision:'live'}));
  const input = {root,source,archive,bytes};
  const live = await catpartSource(input);
  assert.ok(live);
  const identities = [input, {...input,revision:'a'}, {...input,revision:'b'},
    {...input,componentIdentity:{partId:'arm'}}, {...input,componentIdentity:{partId:'leg'}},
    {...input,componentIdentity:{partId:'arm',restore:'snapshot'}}];
  const selections=await Promise.all(identities.map(candidate=>catpartSource(candidate)));
  assert.ok(selections.every(Boolean));
  assert.equal(new Set(selections.map(selection=>selection?.token)).size,identities.length);
  const published = Buffer.from(JSON.stringify({...manifest,revision:'original'}));
  const restored = await catpartSource({...input,readPublished:async relative=>{
    assert.equal(relative,name);
    return published;
  }});
  assert.deepEqual(restored?.manifest,published);
  assert.notEqual(restored?.token,live.token);
  assert.equal(await catpartSource({...input,readPublished:async()=>{throw new HttpError(404,'no record');}}),undefined);
  const stale = Buffer.from(JSON.stringify({...manifest,source_sha256:'older'}));
  assert.equal(await catpartSource({...input,readPublished:async()=>stale}),undefined);
});

test('only a verified solid publication supplies writer headings, independently of parameters', async () => {
  const root=os.tmpdir(), bytes=Buffer.from('published STEP');
  const digest=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
  const release={id:path.basename(archive),archive,requestId:'capture',createdAt:'2026-01-01',
    primarySource:'part.py',sources:['part.py'],formats:[source]};
  const script=Buffer.from('# Base plate\n');
  const body={...stock,id_source:'section',label:'Base plate'};
  const surface={...body,op:'bezier_surface',params:{points:[[[0,0,1],[0,2,1]],[[2,0,0],[2,2,3]]]}};
  for (const node of [body,surface]) {
    const manifest=Buffer.from(JSON.stringify({id:release.id,source:release.primarySource,sourceHash:digest(script),
      engine:'cadflow',source_sha256:digest(bytes),design_status:'captured',design_record:{...box,nodes:[node]},
      design_capture:{version:1,analysis:4,parameters:[],heading_ids:[node.id]}},null,2));
    const files=new Map([[release.primarySource,script],[source,bytes],[name,manifest]]);
    const origin={file:async(key:string)=>files.get(key)!,hash:(key:string)=>files.has(key) ? digest(files.get(key)!) : undefined};
    const readPublished=manifestReader({release,original:release,origin,selected:origin},root,source);
    const input={root,source,archive,bytes};
    const checked=await catpartSource({...input,readPublished});
    assert.ok(checked);
    assert.deepEqual(checked.headingIds,node===body ? [node.id] : undefined);
    assert.deepEqual(checked.parameters,[]);
    assert.deepEqual(checked.manifest,manifest);
    const unverified=await catpartSource({...input,readPublished:key=>readPublished(key)});
    assert.ok(unverified);
    assert.equal(unverified.headingIds,undefined);
    if (node===body) assert.notEqual(checked.token,unverified.token);
    else assert.equal(checked.token,unverified.token);
  }
});

test('spline reference inputs require current frozen observations and complete mappings per length', async () => {
  const root=os.tmpdir(), bytes=Buffer.from('published spline STEP');
  const input={root,source,archive,bytes};
  const digest=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
  const release={id:path.basename(archive),archive,requestId:'capture',createdAt:'2026-01-01',
    primarySource:'part.py',sources:['part.py'],formats:[source]};
  const script=Buffer.from('# ---- params ----\nRise = 7\nSpan = 12\n');
  const parameters=[{name:'Rise',value:7},{name:'Span',value:12}];
  const face={...stock,op:'bezier_surface',params:{points:[[[0,0,7],[0,5,2]],[[12,0,1],[9,5,4]]]},
    parameter_refs:{'points.0.0.2':['Rise'],'points.1.0.0':['Span']},
    direct_parameters:{'points.0.0.2':'Rise','points.1.0.0':'Span'}};
  const claim={version:1,analysis:4,parameters:parameters.map(p=>p.name)};
  const current={...claim,control_analysis:2};
  function reader(node:typeof face & {parameter_refs:Record<string,string[]>;untraced_parameters?:string[]},design_capture:typeof claim=current) {
    const manifest=Buffer.from(JSON.stringify({id:release.id,source:release.primarySource,sourceHash:digest(script),
      engine:'cadflow',geometry_kind:'surface',source_sha256:digest(bytes),design_status:'captured',
      design_record:{...box,parameters,nodes:[node]},design_capture},null,2));
    const files=new Map([[release.primarySource,script],[source,bytes],[name,manifest]]);
    const origin={file:async(key:string)=>files.get(key)!,hash:(key:string)=>files.has(key) ? digest(files.get(key)!) : undefined};
    return manifestReader({release,original:release,origin,selected:origin},root,source);
  }
  async function surface(readPublished:ReturnType<typeof manifestReader>,expected:string[]) {
    const part=await catpartSource({...input,readPublished});
    assert.ok(part);
    assert.equal(part.kind,'surface');
    assert.deepEqual(part.referenceInputs,new Set(expected));
    return part;
  }

  const published=reader(face);
  const verified=await surface(published,['Rise','Span']);
  const unattested=await surface(key=>published(key),[]);
  assert.deepEqual(unattested.manifest,verified.manifest);
  assert.notEqual(unattested.token,verified.token);
  await surface(reader(face,claim),[]);
  await surface(reader(face,{...current,parameters:['Rise','Span','Rise']}),[]);
  await surface(reader({...face,untraced_parameters:['Rise']}),['Span']);
  await surface(reader({...face,parameter_refs:{...face.parameter_refs,'points.1.1.2':['Rise']}}),['Span']);
});

test('source weights require observed slot bindings and preserve only writer-proved carrier slots', async () => {
  const root=os.tmpdir(), bytes=Buffer.from('weighted spline STEP');
  const digest=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
  const release={id:path.basename(archive),archive,requestId:'capture',createdAt:'2026-01-01',
    primarySource:'part.py',sources:['part.py'],formats:[source]};
  const script=Buffer.from('# ---- params ----\nPull = 1.375\nOther = 1.375\n');
  const parameters=['Pull','Other'].map(name=>({name,value:1.375,unit:'1'}));
  const face={...stock,op:'bezier_surface',
    params:{points:[[[0,0,0],[0,3,1],[0,6,2]],[[5,0,1],[5,3,2],[5,6,0]]],
      weights:[[1.375,1,2.75],[1,1.375,1.375]]},
    parameter_refs:{'weights.0.2':['Pull'],'weights.1.1':['Pull'],'weights.1.2':['Other']},
    direct_parameters:{'weights.1.1':'Pull','weights.1.2':'Other'},
    parameter_scales:{'weights.0.2':{parameter:'Pull',op:'multiply',constant:2}}};
  async function publication(observed:boolean) {
    const manifest=Buffer.from(JSON.stringify({id:release.id,source:release.primarySource,sourceHash:digest(script),
      engine:'cadflow',geometry_kind:'surface',source_sha256:digest(bytes),design_status:'captured',
      design_record:{...box,parameters,nodes:[face]},
      design_capture:{version:1,analysis:4,parameters:['Pull','Other'],...(observed && {control_analysis:2})}}));
    const files=new Map([[release.primarySource,script],[source,bytes],[name,manifest]]);
    const origin={file:async(key:string)=>files.get(key)!,hash:(key:string)=>files.has(key) ? digest(files.get(key)!) : undefined};
    const readPublished=manifestReader({release,original:release,origin,selected:origin},root,source);
    const part=await catpartSource({root,source,archive,bytes,readPublished});
    assert.ok(part);
    return part;
  }
  const part=await publication(true);
  const points=[['a','b'],['c','d'],['e','f']];
  type Use=NonNullable<Parameters<typeof checkedWeightUses>[0]['reference_weight_uses']>[number];
  const direct:Use={name:'Pull',sourceSlot:[2,2],weight:1.375,carrierSlot:[2,1]};
  const scaled:Use={name:'Pull',sourceSlot:[1,3],weight:2.75,carrierSlot:[3,2]};
  const other:Use={name:'Other',sourceSlot:[2,3],weight:1.375,carrierSlot:[3,1]};
  const complete=[direct,scaled,other];
  const check=(uses:Use[],grid=points,record=part)=>
    checkedWeightUses({reference_points:grid,reference_weight_uses:uses},record);
  const extra={...direct,point:'untrusted',root:'not a driver'};
  assert.deepEqual(check([extra,scaled,other]),complete);
  const sourceOnly=complete.map(({name,sourceSlot,weight})=>({name,sourceSlot,weight}));
  const refined=[...points,['g','h']];
  assert.deepEqual(check(sourceOnly,refined),sourceOnly);
  assert.deepEqual(check(sourceOnly),sourceOnly);
  assert.equal(check(complete,refined),undefined);
  const legacy=await publication(false);
  assert.equal(check(complete,points,legacy),undefined);
  assert.deepEqual(checkedWeightUses({reference_points:points},legacy),[]);
  assert.equal(checkedWeightUses({reference_points:points},part),undefined);
  assert.equal(check([direct,scaled]),undefined);
  assert.equal(check([direct,other]),undefined);
  assert.equal(check([direct,sourceOnly[1],other]),undefined);
  assert.equal(check([direct,direct,other]),undefined);
  assert.equal(check([direct,{...scaled,carrierSlot:direct.carrierSlot},other]),undefined);
  const invalid:Use[]=[{...direct,name:'Other'},{...direct,sourceSlot:[1,1]},{...direct,sourceSlot:[3,1]},
    {...direct,sourceSlot:[0,1]},{...direct,weight:0},
    {...direct,carrierSlot:[1,3]},{...direct,carrierSlot:[1.5,1]}];
  assert.equal(check([direct,{...scaled,weight:1.375},other]),undefined);
  for (const row of invalid) assert.equal(check([row,scaled,other]),undefined);
});

test('the lab menu excludes unsupported operations and inconsistent geometry kinds', async () => {
  const bytes = Buffer.from('menu');
  const source_sha256 = createHash('sha256').update(bytes).digest('hex');
  const menu = (node:object,geometry_kind='solid')=>catpartSource({root:os.tmpdir(),bytes,source,archive,
    readPublished:async()=>Buffer.from(JSON.stringify({source_sha256,geometry_kind,design_record:{...box,nodes:[node]}}))});
  assert.ok(await menu(stock));
  assert.equal(await menu({...stock,op:'sphere',params:{radius:2}}),undefined);
  assert.equal(await menu(stock,'sheet'),undefined);
  assert.equal(await menu(stock,'surface'),undefined);
});

test('an extrusion consumes the profile, while a bare face stays a sheet even under placement',async()=>{
  const bytes=Buffer.from('profile'), source_sha256=createHash('sha256').update(bytes).digest('hex');
  const read=(nodes:{id:string}[],engine='Model',geometry_kind?:string)=>catpartSource({
    root:os.tmpdir(),source,bytes,archive,readPublished:async()=>Buffer.from(JSON.stringify({
      engine:'cadflow',source_sha256,design_status:'captured',geometry_kind,
      design_record:{...box,engine,nodes,root:nodes.at(-1)!.id},
    })),
  });
  const outline={...stock,id:'outline',op:'polyline',params:{points:[[1,3,0],[6,3,0],[6,-1,0],[1,-1,0]],closed:true}};
  const face={...stock,id:'support',op:'face',inputs:['outline'],params:{}};
  const pad={...stock,id:'pad',op:'extrude',inputs:['support'],params:{x:0,y:0,z:-3}};
  const move={...stock,id:'move',op:'translate',inputs:['support'],params:{x:7,y:2,z:1}};
  const sheet=await read([outline,face,move]);
  const solid=await read([outline,face,pad,{...move,inputs:['pad']}]);
  assert.equal(sheet?.kind,'surface');
  assert.equal(solid?.kind,'solid');
  const missing={python:path.join(os.tmpdir(),'absent-python'),checkout:'',git:undefined,skeleton:false};
  assert.equal(await profileRefusal(missing,sheet!),undefined);
  assert.equal(await profileRefusal(missing,(await read([stock]))!),undefined);
  await assert.rejects(profileRefusal(missing,solid!), (e:unknown)=>e instanceof HttpError && e.status===503 && e.message.includes('Python'));
  await assert.rejects(profileRefusal({...missing,bundled:true},solid!),
    (e:unknown)=>e instanceof HttpError && e.status===503 && e.message==='无法检查 CATPart 轮廓。');
  assert.equal(await read([outline,face,pad],'Model','surface'),undefined);
  assert.equal(await read([outline]),undefined);
  const circle={...stock,id:'ring',op:'make_circle_face',params:{radius:3,center:[10,16,2],normal:[0,0,1]}};
  const round={...pad,op:'make_extrude_rsolid',inputs:['ring'],params:{direction:[0,0,1],distance:6}};
  assert.equal((await read([circle,round],'GraphSession'))?.kind,'solid');
  assert.equal(await read([circle],'GraphSession','solid'),undefined);
});

test('solid history uses binary owners and limits despite identical formula labels',
  {skip:!process.env.STUDIO_CATPART_PYTHON},()=>{
  const script=fileURLToPath(new URL('../scripts/experimental-catpart.py',import.meta.url));
  const rows=JSON.parse(execFileSync(process.env.STUDIO_CATPART_PYTHON!,['-I','-B','-c',`
import json, runpy, sys
from pathlib import Path
from types import SimpleNamespace as Row
sys.path.insert(0, str(Path(sys.argv[1]).parent))
history = runpy.run_path(sys.argv[1])['_history_features']
spec = Row(target=str, alias=str)
chain = [Row(operation=1, sketch=2, kind='Pocket'), Row(operation=3, sketch=None, kind='Hole')]
edits = [dict(index=i, operation_id=str(i), source_id=str(i), transform_ids=[], group_ids=[]) for i in range(2)]
graph = dict(parameters={'A': 10, 'B': 11}, lengths={}, formulas={})
links = dict(source_parameters={'a':'A', 'b':'B'}, parameters_mm={'a':1, 'b':2}, bindings=[])
def bind(feature, kind, role, limit=None, *, datum=False, combined=False):
    n = 20 + len(links['bindings'])
    graph['lengths'][n] = dict(feature=feature, owner_kind=kind, role=role, limit=limit)
    graph['formulas'][n] = dict(serial=n+100, name='Depth', inputs=[10,11] if combined else [10])
    terms = [dict(name='a'), dict(name='b')] if combined else [dict(name='a')]
    links['bindings'].append(dict(target=n, relation=n+100, feature_index=int(feature == 3), datum=datum, terms=terms))
bind(2, 'ConstraintDYS', 'Radius')
bind(1, 'Limit', 'Depth', 'StartLimit')
bind(1, 'Limit', 'Length', 'EndLimit', combined=True)
bind(2, 'ConstraintDYS', 'Length')
bind(2, 'ConstraintDYS', 'Offset')
bind(1, 'Limit', 'Length')
bind(2, 'ConstraintDYS', None)
bind(4, 'GSMPointCoord', 'X', datum=True)
bind(5, 'GSMPlaneOffset', 'Offset', datum=True)
bind(3, 'Hole', 'Diameter')
bind(3, 'HoleLimit', 'Depth', 'StartLimit')
print(json.dumps([r['driverInputs'] for r in history(spec, chain, edits, graph, links)]))
`,script],{cwd:path.dirname(script),encoding:'utf8'}));
  const input=(owner:string,dimension:string,name='a')=>({name,formula:'Depth',target:{owner,dimension}});
  assert.deepEqual(rows,[
    [input('sketch','radius'),input('operation','start-limit'),input('operation','end-limit'),
      input('operation','end-limit','b'),input('sketch','constraint'),input('sketch','offset'),
      {name:'a',formula:'Depth'},{name:'a',formula:'Depth'}],
    [input('operation','diameter'),input('operation','depth')],
  ]);
});

test('profile preflight uses the isolated compiler for placed, slanted and tilted extrusions',
  {skip:!process.env.STUDIO_CATPART_PYTHON},async()=>{
  const config={python:process.env.STUDIO_CATPART_PYTHON!,checkout:'',git:undefined,skeleton:false};
  const bytes=Buffer.from('profile menu'),source_sha256=createHash('sha256').update(bytes).digest('hex');
  async function eligible(engine:string,nodes:{id:string;params:object}[]) {
    const part=await catpartSource({root:os.tmpdir(),source,bytes,archive,readPublished:async()=>Buffer.from(JSON.stringify({
      engine:'cadflow',source_sha256,design_status:'captured',geometry_kind:'solid',
      design_record:{...box,engine,nodes,root:nodes.at(-1)!.id},
    }))});
    assert.ok(part);
    return (await profileRefusal(config,part)) === undefined;
  }
  const loop={...stock,id:'loop',op:'polyline',params:{closed:true,points:[[1,3,0],[6,3,0],[6,-1,0],[1,-1,0]]}};
  const face={...stock,id:'face',op:'face',inputs:['loop'],params:{}};
  const prism={...stock,id:'prism',op:'extrude',inputs:['face'],params:{x:0,y:0,z:-3}};
  const move={...stock,id:'move',op:'translate',inputs:['prism'],params:{x:7,y:2,z:1}};
  assert.equal(await eligible('Model',[loop,face,prism,move]),true);
  assert.equal(await eligible('Model',[loop,face,{...prism,params:{x:1,y:0,z:3}}]),false);
  assert.equal(await eligible('Model',[loop,face,{...prism,params:{x:3,y:0,z:0}}]),false);

  // Both prisms are perpendicular to their wire. Only one has datum-aligned sides.
  for (const tilted of [false,true]) {
    const points=[[2,3,1],[14,3,1],[14,tilted?7:8,tilted?4:1],[2,tilted?7:8,tilted?4:1]];
    const edges=points.map((start,i)=>({...stock,id:'e'+i,op:'make_line_redge',params:{start,end:points[(i+1)%points.length]}}));
    const wire={...stock,id:'wire',op:'make_wire_from_edges_rwire',inputs:edges.map(e=>e.id),params:{edge_count:edges.length}};
    const pad={...stock,id:'pad',op:'make_extrude_rsolid',inputs:['wire'],params:{direction:tilted?[0,-.6,.8]:[0,0,1],distance:3}};
    assert.equal(await eligible('GraphSession',[...edges,wire,pad]),!tilted);
  }
});

test('a single supported surface is eligible only with its matched CADFlow publication', async () => {
  const bytes=Buffer.from('sheet');
  const source_sha256=createHash('sha256').update(bytes).digest('hex');
  const input={root:os.tmpdir(),bytes,source,archive,revision:'sheet-revision'};
  const face={...stock,op:'bezier_surface',params:{points:[[[0,0,1],[0,2,1]],[[2,0,0],[2,2,3]]]}};
  const design_record={...box,nodes:[face]};
  const sheet={engine:'cadflow',source_sha256,design_status:'captured',design_record};
  const read=(record:object)=>catpartSource({...input,readPublished:async()=>Buffer.from(JSON.stringify(record))});
  const staticSheet=await read(sheet);
  assert.equal(staticSheet?.kind,'surface');
  assert.equal(staticSheet?.referenceInputs.size,0);
  assert.deepEqual(staticSheet?.referenceSurface,{path:[face.id],kind:'Bezier'});
  assert.equal(await read({engine:'cadflow',source_sha256,geometry_kind:'surface'}),undefined);
  const outline={...stock,id:'wire',op:'polyline',params:{points:[[0,0,0],[3,0,0],[3,2,0],[0,2,0]],closed:true}};
  const plane={...stock,op:'face',params:{},inputs:['wire']};
  const rectangle=(wire:typeof outline)=>read({...sheet,design_record:{...box,nodes:[wire,plane]}});
  assert.equal((await rectangle(outline))?.kind,'surface');
  assert.equal(await rectangle({...outline,params:{...outline.params,closed:false}}),undefined);
  const explicit=(last:number[],closed:boolean)=>rectangle({...outline,params:{points:[...outline.params.points,last],closed}});
  for (const closed of [false,true]) {
    assert.equal((await explicit([0,0,0],closed))?.kind,'surface');
    assert.equal(await explicit([1e-12,0,0],closed),undefined);
    assert.equal(await explicit([3,0,0],closed),undefined);
  }
  assert.equal(await read({...sheet,geometry_kind:'solid'}),undefined);
  assert.equal(await read({...sheet,source_sha256:'outdated'}),undefined);
  assert.equal(await read({...sheet,design_status:'failed'}),undefined);
  assert.equal(await read({...sheet,design_record:{...box,nodes:[{...face,op:'fit_surface'}]}}),undefined);
  assert.equal(await read({engine:'cadflow',source_sha256}),undefined);
});

// Point at a previously checked solid publication directory containing input.step and input.build.json.
test('notebook captures preserve the source through native outline and checked edge-notch export',
  {skip:!labConfig()?.bundled}, async t => {
  const config=labConfig()!;
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'studio-notebook-capture-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  execFileSync(config.python,['-I','-B','-c',`from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.STEPControl import STEPControl_Writer, STEPControl_AsIs
from OCP.gp import gp_Ax2, gp_Pnt, gp_Dir
for name, tool in [('outline', BRepPrimAPI_MakeBox(gp_Pnt(6,5,-1),6,9,17)),
                   ('notch', BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(0,6,-1),gp_Dir(0,0,1)),2,16))]:
    writer = STEPControl_Writer()
    writer.Transfer(BRepAlgoAPI_Cut(BRepPrimAPI_MakeBox(10,12,14).Shape(),tool.Shape()).Shape(), STEPControl_AsIs)
    writer.Write(name+'.step')`],{cwd:root,windowsHide:true,timeout:120_000});
  const folder='parametric/exports/example';
  const input=async (name:string,design_record:object,fields:object={})=>{
    const bytes=await fs.readFile(path.join(root,name+'.step'));
    const manifest=Buffer.from(JSON.stringify({source_sha256:createHash('sha256').update(bytes).digest('hex'),
      engine:'cadflow 0.2.0',geometry_kind:'solid',schema_version:1,template:'blank',design_record,...fields}));
    return {root,source:folder+'/blank.step',archive:folder,bytes,readPublished:async()=>manifest};
  };
  const outline={...box,root:'pad',nodes:[
    {...stock,id:'line',op:'polyline',params:{closed:true,points:[[0,0,0],[10,0,0],[10,5,0],[6,5,0],[6,12,0],[0,12,0]]}},
    {...stock,id:'face',op:'face',inputs:['line'],params:{}},
    {...stock,id:'pad',op:'extrude',inputs:['face'],params:{x:0,y:0,z:14}},
  ]};
  const shape=await input('outline',outline);
  const native=await catpartSource(shape);
  assert.ok(native);
  assert.equal(await profileRefusal(config,native),undefined);
  assert.ok((await experimentalCatpart(root,config,async()=>shape,native.token,128*1024*1024)).bytes.length);
  const notch=(y:number)=>({...box,root:'cut',nodes:[stock,
    {...stock,id:'bore',op:'cylinder',frame:{...frame,origin:[0,y,-1]},params:{radius:2,height:16}},
    {...stock,id:'cut',op:'cut',inputs:['stock','bore'],params:{}},
  ]});
  const part=await input('notch',notch(6));
  const candidate=await catpartSource(part);
  assert.ok(candidate);
  assert.equal((await profileRefusal(config,candidate))?.code,'primitive-profile');
  const menu=await stepSolidMenu(config,root,part,new Map());
  assert.ok(menu && 'experimentalCatpart' in menu && menu.geometryOnly);
  const token=menu.experimentalCatpart;
  const limit=128*1024*1024;
  const exported=await experimentalCatpart(root,config,async()=>part,token,limit);
  // The reference reader receives only the CATPart, without access to a source STEP.
  const recovered=await readBundledCatpart(root,exported.bytes,limit);
  assert.ok(recovered);
  const step=recovered.toString('latin1');
  assert.match(step,/^ISO-10303-21;/);
  assert.match(step,/CYLINDRICAL_SURFACE\s*\(/);
  assert.equal(step.match(/MANIFOLD_SOLID_BREP\s*\(/g)?.length,1);
  const mismatch=await stepSolidMenu(config,root,await input('notch',notch(7)),new Map());
  assert.ok(mismatch && 'catpartRefusal' in mismatch && mismatch.catpartRefusal.code==='source-mismatch');
  assert.equal(await stepSolidMenu(config,root,await input('notch',notch(6),{schema_version:0}),new Map()),undefined);
});

const sample = process.env.STUDIO_CATPART_TEST_INPUT;
test('isolated writer verifies a real published solid and returns CATPart bytes', {skip:!sample}, async t => {
  const config = labConfig();
  assert.ok(config,'Set STUDIO_CATPART_PYTHON and STUDIO_CATPART_CHECKOUT to trusted absolute paths');
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'studio-real-solid-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const read = async()=>({root,source,archive,bytes:await fs.readFile(path.join(sample!,'input.step')),
    readPublished:async (relative:string)=>{
      assert.equal(relative,name);
      return fs.readFile(path.join(sample!,'input.build.json'));
    }});
  const solid = await catpartSource(await read());
  assert.ok(solid);
  const result = await experimentalCatpart(root,config,read,solid.token,128*1024*1024);
  assert.ok(result.bytes.length);
  assert.equal(result.sourceSha256,createHash('sha256').update((await read()).bytes).digest('hex'));
  assert.equal(result.referenceSkeleton,config.skeleton);
  assert.equal(result.linkage==='none',Object.keys(result.unavailable).length===solid.parameters.length);
});

test('Studio permits independent native features while direct CLI links remain mandatory', {skip:!labConfig()}, async t => {
  const config = labConfig()!;
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'studio-independent-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const options = {cwd:root,windowsHide:true,timeout:120_000};
  execFileSync(config.python,['-I','-B','-c',`from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.STEPControl import STEPControl_Writer, STEPControl_AsIs
writer = STEPControl_Writer()
writer.Transfer(BRepPrimAPI_MakeBox(10.,12.,14.).Shape(), STEPControl_AsIs)
writer.Write("current.step")`],options);
  const bytes = await fs.readFile(path.join(root,source));
  const source_sha256 = createHash('sha256').update(bytes).digest('hex');
  const design_record = {...box,parameters:[{name:'Allowance',value:4}],nodes:[{...stock,untraced_parameters:['Allowance']}]};
  const manifest = Buffer.from(JSON.stringify({source_sha256,design_record}));
  const read = async()=>({root,source,archive,revision:'revision-id',bytes,readPublished:async()=>manifest});
  const solid = await catpartSource(await read());
  assert.ok(solid);
  const result = await experimentalCatpart(root,config,read,solid.token,128*1024*1024);
  assert.ok(result.bytes.length);
  assert.equal(result.linkage,'none');
  assert.deepEqual(result.unavailable,{Allowance:'untraced source dependency'});
  assert.equal(result.revision,'revision-id');
  assert.equal(result.sourceSha256,source_sha256);
  assert.equal(result.referenceSkeleton,config.skeleton);
  await fs.writeFile(path.join(root,'manifest.json'),manifest);
  const script = fileURLToPath(new URL('../scripts/experimental-catpart.py',import.meta.url));
  if (!config.bundled) assert.throws(()=>execFileSync(config.python,['-B',script,'--catre',config.checkout,'--link-parameters',
    source,'manifest.json','strict.CATPart'],{...options,stdio:'pipe'}),/No complete driver could be linked/);

  const mixed = {...design_record,parameters:[...design_record.parameters,{name:'Height',value:14}],
    nodes:[{...design_record.nodes[0],parameter_refs:{height:['Height']},direct_parameters:{height:'Height'}}]};
  const readMixed = async()=>({...await read(),readPublished:async()=>Buffer.from(JSON.stringify({source_sha256,design_record:mixed}))});
  const traced = await catpartSource(await readMixed());
  assert.ok(traced);
  assert.equal(traced.legacyCapture,false);
  const partial = await experimentalCatpart(root,{...config,skeleton:false},readMixed,traced.token,128*1024*1024);
  assert.equal(partial.linkage,'partial');
  assert.deepEqual(partial.unavailable,result.unavailable);
  assert.deepEqual(partial.parameterLinks?.linked.map(link=>link.name),['Height']);

  const claim = {version:1,analysis:4,parameters:['Height','Allowance']};
  const release={id:path.basename(archive),archive,requestId:'capture',createdAt:'2026-01-01',
    primarySource:'part.py',sources:['part.py'],formats:[source]};
  const code=Buffer.from('# ---- params ----\nHeight = 14\nAllowance = 4\n');
  const digest=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
  for (const capture of [{...claim,analysis:3},claim,{...claim,control_analysis:2}]) {
    const legacy = Buffer.from(JSON.stringify({id:release.id,source:release.primarySource,sourceHash:digest(code),
      engine:'cadflow',design_status:'captured',source_sha256,design_record:mixed,design_capture:capture},null,2));
    const files=new Map([[release.primarySource,code],[source,bytes],[name,legacy]]);
    const origin={file:async(key:string)=>files.get(key)!,hash:(key:string)=>files.has(key) ? digest(files.get(key)!) : undefined};
    // A frozen older publication and an unfrozen current claim both lack verified control flow.
    const readPublished='control_analysis' in capture ? async()=>legacy
      : manifestReader({release,original:release,origin,selected:origin},root,source);
    const readLegacy = async()=>({...await read(),readPublished});
    const obsolete = await catpartSource(await readLegacy());
    assert.ok(obsolete?.legacyCapture);
    assert.notEqual(obsolete.token,digest(legacy));
    await assert.rejects(experimentalCatpart(root,config,readLegacy,digest(legacy),128*1024*1024),{status:409});
    const independent = await experimentalCatpart(root,config,readLegacy,obsolete.token,128*1024*1024);
    assert.ok(independent.bytes.length);
    assert.equal(independent.linkage,'none');
    assert.ok('sourceParameters' in independent && 'operations' in independent && 'operations' in partial);
    assert.deepEqual(independent.sourceParameters,{});
    assert.deepEqual(independent.operations,partial.operations);
    assert.deepEqual(independent.parameterLinks,{linked:[],unbound:mixed.parameters.map(p=>p.name)});
    assert.deepEqual(independent.historyFeatures?.map(f=>[f.step,f.kind,f.sourceId,f.driverInputs]),[[1,'pad',stock.id,[]]]);
    for (const key of claim.parameters) assert.match(independent.unavailable[key],/regenerate the model/);
  }

  const wrong = {...design_record,nodes:[{...design_record.nodes[0],params:{...stock.params,width:11}}]};
  const readWrong = async()=>({...await read(),readPublished:async()=>Buffer.from(JSON.stringify({source_sha256,design_record:wrong}))});
  const mismatched = await catpartSource(await readWrong());
  assert.ok(mismatched);
  await assert.rejects(experimentalCatpart(root,config,readWrong,mismatched.token,128*1024*1024),
    (error:unknown)=>error instanceof HttpError && error.status===422 && /STEP 与建模记录不一致|STEP and design record disagree/.test(error.message));
});
