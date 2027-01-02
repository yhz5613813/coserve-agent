import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { type DesignRecord, referenceWeightInputs, verifiedReferenceInputs } from '../shared/design-record.js';
import { tr } from '../shared/i18n.js';
import { indexHistoryDrivers } from '../shared/native-history.js';
import { modelRecord } from './native-export.js';
import type { NativeHistoryFeature, NativeInput, NativeParameterLinks } from './native-plugins.js';
import { HttpError, inside } from './storage.js';

const run = promisify(execFile);
const writer = fileURLToPath(new URL('../scripts/experimental-catpart.py', import.meta.url));
const service = fileURLToPath(new URL('../', import.meta.url));
const revision = '08ee0785dff2818c22aef735969b19c8c355eb3d';

// The desktop supplies only its interpreter. Never discover code in project settings or on PATH.
export function bundledCheckout(serviceDir:string) {
  const root = path.join(realpathSync(serviceDir),'resources','catpart',revision);
  try {
    if (path.relative(root,realpathSync(root)) !== '' || !lstatSync(root).isDirectory()) return;
    for (const dir of ['catre','tools']) if (!lstatSync(path.join(root,dir)).isDirectory()) return;
    for (const file of ['catre/__init__.py','REVISION','LICENSE','PROVENANCE.txt'])
      if (!lstatSync(path.join(root,file)).isFile()) return;
    const pin = readFileSync(path.join(root,'REVISION'),'utf8');
    if (pin === revision || pin === revision+'\n' || pin === revision+'\r\n') return root;
  } catch (error) {
    if (!['ENOENT','ENOTDIR','EACCES','ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

// Only the operator can opt in. The ordinary project Python setting accepts user code.
export function labConfig() {
  if (!lstatSync(writer,{throwIfNoEntry:false})?.isFile()) return;
  const bundled = process.env.STUDIO_CATPART_BUNDLED_PYTHON;
  if (bundled !== undefined) {
    const checkout = bundledCheckout(service);
    if (checkout && path.isAbsolute(bundled) && statSync(bundled,{throwIfNoEntry:false})?.isFile())
      return {python:bundled,checkout,git:undefined,skeleton:false,bundled:true};
    return;
  }
  const {STUDIO_CATPART_PYTHON:python,STUDIO_CATPART_CHECKOUT:checkout,STUDIO_CATPART_GIT:git} = process.env;
  if (python && checkout && path.isAbsolute(python) && path.isAbsolute(checkout) && (!git || path.isAbsolute(git)))
    return {python,checkout,git,skeleton:process.env.STUDIO_CATPART_REFERENCE_SKELETON === '1'};
}

// Mirror independent_design._OPS for menu eligibility. The writer still validates the complete solid.
const solidOps = {
  Model:new Set(['box','cylinder','cut','union','translate','rotate','mirror','scale','fillet',
    'polyline','circle_profile','face','extrude']),
  GraphSession:new Set(['make_box_rsolid','make_cylinder_rsolid','make_cut_rsolid','make_union_rsolid',
    'make_translate_rshape','make_rotate_rshape','make_mirror_rshape','make_select_redge','make_fillet_rsolid',
    'make_rectangle_face','make_rectangle_wire','make_circle_face','make_circle_wire','make_polyline_wire',
    'make_line_redge','make_circle_redge','make_wire_from_edges_rwire','make_face_from_wire_rface','make_extrude_rsolid']),
};
const solidRoots = new Set(['box','cylinder','cut','union','extrude','fillet','make_fillet_rsolid',
  'make_box_rsolid','make_cylinder_rsolid','make_cut_rsolid','make_union_rsolid','make_extrude_rsolid']);

const splineOps = new Set(['make_bspline_surface_rface','make_bezier_surface_rface','bezier_surface']);
const sheetMoves = new Set(['translate','rotate','mirror','scale','make_translate_rshape','make_rotate_rshape','make_mirror_rshape']);

// Mirror independent_extended.layout. A repeated closing point keeps the
// rectangle on the dimension-linked path.
function extendedPolyline(points:unknown) {
  if (!Array.isArray(points)) return false;
  return points.length>5 || (points.length===5 && JSON.stringify(points[0])!==JSON.stringify(points[4]));
}

export async function catpartSource(input:NativeInput, projects=input.root) {
  const {root,source,bytes,archive} = input;
  const record = await modelRecord(root,source,bytes,archive,input.readPublished,true);
  if (!record?.manifest || !record.manifestInfo || record.issue) return;
  const {engine,geometry_kind,design_status} = record.manifestInfo;
  const design = record.design;
  if (!design || record.capture) return;
  const nodes=design.nodes;
  let i=nodes.length-1;
  while (i>0 && sheetMoves.has(nodes[i].op)) i--;
  let kind:'solid'|'surface';
  let sheetPaths:string[][]|undefined;
  // A wire and its face alone are not a solid. The operation consuming the
  // profile, before any outer placements, decides which writer can handle it.
  if (solidRoots.has(nodes[i].op) && nodes.every(node=>solidOps[design.engine].has(node.op))) {
    if (geometry_kind !== undefined && geometry_kind !== 'solid') return;
    kind='solid';
  } else {
    if (engine !== 'cadflow' || design_status!=='captured' || (geometry_kind !== undefined && geometry_kind !== 'surface')) return;
    // Only outer placements are supported. Check the actual boundary against
    // the source in the writer before a rectangle is accepted.
    const face=nodes[i];
    if (face.params.uv_outer != null || face.params.uv_holes != null) return;
    const wire=nodes[i-1];
    const points = wire?.params.points;
    const last = Array.isArray(points) ? points[4] : undefined;
    const plane = face.op==='face' && wire?.op==='polyline' && Array.isArray(points)
      && ((points.length===4 && wire.params.closed===true)
        || (points.length===5 && Array.isArray(points[0]) && Array.isArray(last)
          && points[0].every((v,j)=>v===last[j])));
    const lineWire = face.op==='make_face_from_wire_rface' && wire?.op==='make_wire_from_edges_rwire'
      && wire.inputs.length===4 && nodes.slice(0,i-1).every(n=>n.op==='make_line_redge');
    if (face.op==='sew' || face.op==='sew_faces_rshell') {
      // Count occurrences in topological order before expanding a shared DAG.
      // The three datum planes and each sheet consume 33 CGM records even
      // without a net. Actual pole and line counts are checked by the writer.
      const byId=new Map<string,{node:typeof face;count:number;bytes:number}>();
      for (const node of nodes) {
        let count=0, bytes=0;
        if (splineOps.has(node.op)) {
          if (node.params.uv_outer!=null || node.params.uv_holes!=null ||
              (node.params.weights!=null && (!Array.isArray(node.params.weights) ||
                node.params.weights.some(row=>!Array.isArray(row) || row.some(w=>w!==1))))) return;
          count=1;
        } else {
          if (!sheetMoves.has(node.op) && node.op!=='sew' && node.op!=='sew_faces_rshell') return;
          if (new Set(node.inputs).size!==node.inputs.length) return;
          for (const id of node.inputs) {
            const child=byId.get(id);
            if (!child) return;
            count+=child.count;
            bytes+=child.bytes;
          }
        }
        bytes+=count*Buffer.byteLength(JSON.stringify(node.id));
        if (33*(count+3)>=65536 || bytes>4*1024*1024) return;
        byId.set(node.id,{node,count,bytes});
      }
      const pending=[{id:design.root,index:0}];
      sheetPaths=[];
      while (pending.length) {
        const top=pending[pending.length-1];
        const {inputs}=byId.get(top.id)!.node;
        if (top.index<inputs.length) pending.push({id:inputs[top.index++],index:0});
        else {
          if (!inputs.length) sheetPaths.push(pending.map(item=>item.id));
          pending.pop();
        }
      }
      if (sheetPaths.length<2) return;
    } else if (!plane && !lineWire && !splineOps.has(face.op)) return;
    kind='surface';
  }
  const referenceInputs = kind==='surface' && splineOps.has(nodes[i].op) && record.observedAnalysis===4 && record.observedControlAnalysis===2
    ? verifiedReferenceInputs(design,record.observedParameters ?? []) : new Set<string>();
  // The same bytes can be opened outside their verified publication. A change
  // of capture authority between selection and writing invalidates the menu.
  const headingIds=kind==='solid' && record.observedHeadingIds?.length ? record.observedHeadingIds : undefined;
  const legacyCapture=kind==='solid' && record.legacyCapture===true;
  const token = createHash('sha256')
    .update(JSON.stringify([root,source,archive,input.revision,input.componentIdentity]))
    .update('\0').update(record.manifest)
    .update(legacyCapture || headingIds ? '\0solid-evidence:'+JSON.stringify({legacyCapture,headingIds}) : '')
    .update(referenceInputs.size ? '\0reference-poles:'+JSON.stringify([...referenceInputs]) : '').digest('hex');
  const operations=new Set(nodes.map(n=>n.op));
  const fixedHistory=kind==='solid' && (nodes.some(n=>n.op==='fillet' || n.op==='make_fillet_rsolid' ||
    (n.op==='polyline' || n.op==='make_polyline_wire') && extendedPolyline(n.params.points) ||
    n.op==='make_wire_from_edges_rwire' && n.inputs.length>4) ||
    (operations.has('union') || operations.has('make_union_rsolid')) &&
    !['cut','make_cut_rsolid','box','make_box_rsolid'].some(op=>operations.has(op)) &&
    nodes.some(n=>n.op.includes('circle') || n.op.includes('cylinder')));
  return {token,kind,manifest:record.manifest,parameters:design.parameters.map(p=>p.name),fixedHistory,
    checkPlacement:kind==='solid' && nodes.some(n=>n.op==='rotate' || n.op==='make_rotate_rshape' ||
      [n.frame.x_axis,n.frame.y_axis,n.frame.z_axis].some(a=>a.some(v=>v!==0 && Math.abs(v)!==1))),
    hasBoolean:kind==='solid' && ['cut','union','make_cut_rsolid','make_union_rsolid'].some(op=>operations.has(op)),
    referenceInputs, sheetPaths,
    referenceWeightNode:referenceInputs.size && Array.isArray(nodes[i].params.weights) ? nodes[i] : undefined,
    referenceSurface:kind==='surface' && splineOps.has(nodes[i].op) ? {
      path:nodes.slice(i).reverse().map(n=>n.id),
      kind:nodes[i].op==='make_bspline_surface_rface' ? 'BSpline' as const : 'Bezier' as const,
    } : undefined,
    labels:new Map(design.parameters.map(p=>[p.name,p.label])),
    projects, hasExtrusion:kind==='solid' && nodes.some(n=>n.op==='extrude' || n.op==='make_extrude_rsolid'),
    hasCircles:kind==='solid' && nodes.some(n=>n.op.includes('circle') || n.op.includes('cylinder')),
    featureIds:new Set(design.nodes.map(node=>node.id)),
    headingIds,legacyCapture};
}

type ReferenceCoordinate = {u:number;v:number;axis:'X'|'Y'|'Z';scale:number};
type ReferenceLink = {name:string;root:string;label?:string;coordinates:ReferenceCoordinate[]};
type ReferenceGrid = {path:string[];kind:'Bezier'|'BSpline';points:string[][];inventoryOnly?:true};
type ReferenceTerm = {name:string;scale:number};
type Slot = [number,number];
type ReferenceWeightUse = {name:string;sourceSlot:Slot;weight:number;carrierSlot?:Slot};
type ReferenceReport = {
  reference_points:string[][];
  reference_weight_uses?:ReferenceWeightUse[];
  reference_links?:{
    source_parameters:Record<string,string>;formula_count:number;
    native_constraints:boolean;stored_values_verified:boolean;sheet_follows_datums:boolean;
    bindings:(Omit<ReferenceCoordinate,'scale'> & (ReferenceTerm | {terms:ReferenceTerm[]}))[];
  };
};

function validSlot(slot:unknown):slot is Slot {
  return Array.isArray(slot) && slot.length===2 && slot.every(n=>Number.isSafeInteger(n) && n>0);
}

/** An empty result means no approved weights. Undefined rejects an incomplete or inconsistent grid report. */
export function checkedWeightUses(report:ReferenceReport, source:NonNullable<Awaited<ReturnType<typeof catpartSource>>>) {
  const node=source.referenceWeightNode, weights=node?.params.weights;
  const {reference_weight_uses:uses,reference_points:points}=report;
  const pending=node ? referenceWeightInputs(node,source.referenceInputs) : new Map<string,string>();
  if (uses===undefined && !pending.size) return [];
  if (!Array.isArray(weights) || !Array.isArray(uses) || !uses.length || uses.length!==pending.size) return;
  const carriers=new Set<string>();
  const result:ReferenceWeightUse[]=[];
  for (const row of uses) {
    if (!row || !validSlot(row.sourceSlot)) return;
    const {name,sourceSlot,weight,carrierSlot}=row;
    const [u,v]=sourceSlot, key=`weights.${u-1}.${v-1}`;
    const line=weights[u-1];
    if (typeof name!=='string' || pending.get(key)!==name || !Array.isArray(line) ||
        !Number.isFinite(weight) || weight<=0 || line[v-1]!==weight) return;
    pending.delete(key);
    if (carrierSlot!==undefined) {
      if (!validSlot(carrierSlot) || !points[carrierSlot[0]-1]?.[carrierSlot[1]-1] ||
          carriers.has(carrierSlot.join('/')) ||
          !((weights.length===points.length && line.length===points[0].length) ||
            (weights.length===points[0].length && line.length===points.length))) return;
      carriers.add(carrierSlot.join('/'));
    }
    result.push({name,sourceSlot,weight,...(carrierSlot && {carrierSlot})});
  }
  if (carriers.size && carriers.size!==result.length) return;
  return result;
}

// Only report coordinates actually linked in the finished carrier. These
// dimensions move the reference net and never count as surface drivers.
function poleLinks(report:ReferenceReport, source:NonNullable<Awaited<ReturnType<typeof catpartSource>>>) {
  const links=report.reference_links;
  if (!links || links.native_constraints!==true || links.stored_values_verified!==true ||
      links.sheet_follows_datums!==false || !Array.isArray(links.bindings) ||
      !links.bindings.length || links.bindings.length!==links.formula_count) return;
  const roots=new Map<string,ReferenceLink>();
  for (const [name,root] of Object.entries(links.source_parameters)) {
    if (!source.referenceInputs.has(name) || typeof root!=='string' || !root.trim() || roots.has(root)) return;
    roots.set(root,{name,root,label:source.labels.get(name),coordinates:[]});
  }
  const slots=new Set<string>();
  for (const binding of links.bindings) {
    const {u,v,axis}=binding;
    const slot=[u,v,axis].join('/');
    if (!Number.isSafeInteger(u) || !Number.isSafeInteger(v) || !report.reference_points[u-1]?.[v-1]
      || !['X','Y','Z'].includes(axis) || slots.has(slot)) return;
    slots.add(slot);
    for (const term of 'terms' in binding ? binding.terms : [binding]) {
      const link=roots.get(term.name);
      if (!link || !Number.isFinite(term.scale) || !term.scale) return;
      link.coordinates.push({u,v,axis,scale:term.scale});
    }
  }
  const values=[...roots.values()];
  if (values.length && values.every(row=>row.coordinates.length)) return values;
}

// Resolve only a native Git binary. The writer also calls git by name, so give it only that directory.
async function trustedGit(projects:string, explicit?:string) {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  const candidates = explicit ? [explicit] : (process.env.PATH ?? '').split(path.delimiter)
    .filter(dir=>path.isAbsolute(dir)).map(dir=>path.join(dir,name));
  for (const candidate of candidates) {
    if (path.basename(candidate).toLowerCase() !== name) continue;
    const binary = await fs.realpath(candidate).catch((error:NodeJS.ErrnoException)=>{
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
    if (!binary || inside(projects,binary) || inside(projects,await fs.realpath(path.dirname(candidate)))) continue;
    if ((await fs.stat(binary)).isFile()) return candidate;
  }
  throw new HttpError(503,tr('请配置项目外的 Git 可执行文件。','Configure a trusted Git executable outside the projects directory.'));
}

// A dedicated embedded Python can have prefix == base_prefix. Check actual isolation and search paths.
const isolated = `import pathlib, runpy, sys
sys.argv.pop(0)
projects = pathlib.Path(sys.argv.pop()).resolve()
if not sys.flags.isolated or not sys.flags.no_user_site or any(pathlib.Path(p).resolve().is_relative_to(projects) for p in sys.path):
    sys.exit("Expected an isolated Python environment outside projects")
sys.path.insert(0, str(pathlib.Path(sys.argv[0]).parent))`;
// Use only the pinned writer. Some upstream modules optionally import a
// separately licensed parser called 'catpart' if the Python environment has it.
const launch = `${isolated}
bundled = sys.argv.pop(1) == "bundled"
if bundled:
    sys.modules["catpart"] = None
runpy.run_path(sys.argv[0])["main"](workbench=True, bundled=bundled)`;

type WriterConfig = NonNullable<ReturnType<typeof labConfig>>;
type Part = NonNullable<Awaited<ReturnType<typeof catpartSource>>>;

async function checkedRuntime(config:WriterConfig, root:string, env:NodeJS.ProcessEnv, cwd:string, failure:HttpError) {
  const checkout = await fs.realpath(config.checkout);
  if (inside(root,checkout) || (config.bundled ? checkout !== bundledCheckout(service)
    : !(await fs.lstat(path.join(checkout,'.git'))).isDirectory())) throw failure;
  const git = config.bundled ? undefined : await trustedGit(root,config.git);
  env.PATH=path.dirname(git ?? config.python)+(process.platform==='win32' ? '' : ':/usr/bin:/bin');
  // Both Python entry points pin HEAD before importing the writer's capacity rules.
  if (git) {
    const status = await run(git,['--no-optional-locks','-C',checkout,'-c','core.fsmonitor=false',
      'status','--porcelain','--ignored','--untracked-files=all'],{cwd,env,timeout:10_000,windowsHide:true});
    if (status.stdout) throw failure;
  }
  return checkout;
}

function refusal(code:string) {
  let message:string;
  switch (code) {
    case 'axis-profile': message=tr('此方向无法保留原始特征，且未通过静态实体核对。',
      'The original features cannot be preserved in this orientation and a static solid was not verified.'); break;
    case 'primitive-profile': message=tr('此特征组合无法保留建模历史，且未通过静态实体核对。可导出 STEP。',
      'This combination of features cannot retain its history and a static solid was not verified. Export STEP instead.'); break;
    case 'history-limit': message=tr('历史已超出内置回放容量（最多 2,048 次展开、256 层）。',
      'This history exceeds the built-in replay limit of 2,048 expanded nodes or 256 levels.'); break;
    case 'upper-rectangular-pocket': message=tr('内置写入暂不支持从顶面切入的矩形盲槽。',
      'The built-in writer does not yet support rectangular blind pockets from the top face.'); break;
    case 'coaxial-cuts': message=tr('内置写入暂不支持这种同轴孔组合。',
      'The built-in writer does not yet support this combination of coaxial cuts.'); break;
    case 'geometry-record-limit': message=tr('几何记录超出内置容量。若启用了参考骨架，可关闭后重试，或分组导出。',
      'Too many geometry records. Turn off the optional skeleton if enabled, or export separate groups.'); break;
    case 'pad-limit': message=tr('内置阶梯轴最多支持 11 级圆柱拉伸。',
      'The built-in writer supports up to 11 circular Pads in a stepped shaft.'); break;
    case 'outline-limit': message=tr('轮廓需为闭合正交多边形，最多 40 条边。',
      'Use a closed orthogonal outline with at most 40 edges.'); break;
    case 'feature-limit': message=tr('当前内置写入最多支持 18 次独立圆孔切除。',
      'The built-in writer currently supports up to 18 separate circular cuts.'); break;
    case 'display-rank': message=tr('圆弧显示所需的顶点过多。请减少孔数或简化圆形轮廓。',
      'The circular display needs too many vertices. Reduce the hole count or simplify circular profiles.'); break;
    case 'display-chord': message=tr('圆弧显示无法满足弦高误差要求。请检查圆弧半径和孔到外缘的间距。',
      'The circular display cannot meet the chord tolerance. Check radii and clearance to the outer rim.'); break;
    case 'pocket-depth': message=tr('请从外表面开孔，盲孔底厚需至少保留 0.01 mm。',
      'Start the cut at an exterior face and leave at least 0.01 mm under blind holes.'); break;
    case 'pocket-spacing': message=tr('请检查孔间距和孔到外缘的间距，避免相交或相切。',
      'Check hole spacing and edge clearance for intersections or tangencies.'); break;
    case 'source-mismatch': return {code,message:tr('STEP 与建模记录不一致。请重新构建后导出。',
      'STEP and design record disagree. Rebuild before exporting.'),alternatives:[]};
    case 'writer-refused': message=tr('内置写入器未能生成可核对的 CATPart。请检查建模记录并重新构建。',
      'The writer could not produce a checked CATPart. Review the design record and rebuild.'); break;
    case 'unsupported-profile': message=tr('内置写入器不支持此轮廓或特征组合。请简化模型。',
      'The built-in writer cannot represent this profile or feature combination. Simplify the model.'); break;
    default: return;
  }
  return {code,message:message+tr('也可直接使用 STEP。',' You can also use STEP directly.'),alternatives:['STEP']};
}

const checkProfile = `${isolated}
import json
design = json.load(sys.stdin.buffer)['design_record']
checkout = pathlib.Path(sys.argv[1]) if sys.argv[1] else None
if sys.argv[2] == "bundled":
    sys.modules["catpart"] = None
print(runpy.run_path(sys.argv[0])['check_profile'](design, checkout, sys.argv[2] == 'bundled'))`;

/** With a route's pending map, share only concurrent compiler output for the same
 * manifest and evidence. Standalone callers always run their own check. */
export async function profileRefusal(config:WriterConfig, part:Part, pending?:Map<string,Promise<string>>) {
  if (!(config.bundled && part.checkPlacement) && !part.hasExtrusion && !part.hasCircles && !part.hasBoolean && !part.fixedHistory &&
      (part.kind!=='solid' || part.featureIds.size<=256)) return;
  const failure = new HttpError(503,config.bundled ? tr('无法检查 CATPart 轮廓。','Could not check the CATPart profile.')
    : tr('内置写入轮廓检查失败，请检查独立 Python 环境。',
    'Built-in profile check failed. Check the isolated Python environment.'));
  try {
    const root = await fs.realpath(part.projects);
    if (inside(root,await fs.realpath(config.python)) || inside(root,await fs.realpath(path.dirname(config.python)))
      || inside(root,await fs.realpath(writer))) throw failure;
    const env:NodeJS.ProcessEnv = {};
    if (process.platform==='win32') env.SystemRoot=process.env.SystemRoot;
    const checkout = (config.bundled && part.checkPlacement) || part.hasCircles || part.hasBoolean || part.fixedHistory
      ? await checkedRuntime(config,root,env,path.dirname(writer),failure) : '';
    let result=pending?.get(part.token);
    if (!result) {
      const check = run(config.python,['-I','-S','-B','-X','utf8','-c',checkProfile,writer,checkout,
        config.bundled ? 'bundled' : 'checkout',root],
        {cwd:path.dirname(writer),env,timeout:10_000,windowsHide:true});
      result=Promise.all([check,pipeline([part.manifest],check.child.stdin!)])
        .then(([{stdout}])=>stdout.trim()).finally(()=>pending?.delete(part.token));
      pending?.set(part.token,result);
    }
    const code=await result;
    if (code==='supported') return;
    const issue=refusal(code);
    if (issue) return issue;
  } catch {
    throw failure;
  }
  throw failure;
}

// This path deliberately has no source parameter bindings. A stale or invalid
// publication is never an invitation to bypass the publication checks.
const stepPrefix = 'step-solid:';
// Keep in sync with independent_step_solid._screen. Reject before spawning OCCT.
const maxInferredStep = 2_000_000;
const stepRefusal=(code:string,message:string)=>({catpartRefusal:{code,message,alternatives:['STEP']}});
async function stepIdentity(input:NativeInput) {
  const {root,source,archive,revision,bytes,componentIdentity}=input;
  if (bytes.length>maxInferredStep) return stepRefusal('step-size-limit',
    tr('按 STEP 重建仅支持不超过 2 MB 的文件。','STEP reconstruction is limited to files up to 2 MB.'));
  if (!bytes.subarray(0,512).includes('ISO-10303-21')) return;
  const record=await modelRecord(root,source,bytes,archive,input.readPublished,true);
  // An archive file may be selected directly, outside the current publication.
  const managed=archive || /^(?:builds|parametric\/exports)\//i.test(source);
  if (record?.issue || (managed && !record?.manifest) || (record?.manifestInfo?.design_status==='captured' && !record.design))
    return stepRefusal('invalid-step-record',tr('STEP 与建模记录不符或记录缺失，请重新构建。','STEP and build record do not match or the record is missing. Rebuild the part.'));
  if (record?.manifestInfo?.geometry_kind!==undefined && record.manifestInfo.geometry_kind!=='solid') return;
  let axisDesign:DesignRecord|undefined;
  if (record?.design && !record.capture) {
    const {nodes,engine}=record.design;
    if (nodes.some(node=>splineOps.has(node.op))) return;
    if (!record.manifestInfo || (!record.manifestInfo.notebookSolid && record.manifestInfo.design_status!=='captured')) return;
    if (nodes.every(node=>solidOps[engine].has(node.op))) {
      // The isolated worker must independently confirm the feature layout
      // refusal and replay the captured solid against the exact input bytes.
      // Older publications omit geometry_kind. Require verified primitives,
      // a single closed STEP solid and complete replay even for those records.
      if ((!record.manifestInfo.notebookSolid && record.manifestInfo.engine!=='cadflow') ||
          !nodes.some(n=>['cylinder','make_cylinder_rsolid','box','make_box_rsolid',
            'polyline','make_polyline_wire','make_wire_from_edges_rwire','circle_profile',
            'make_rectangle_wire','make_rectangle_face','make_circle_wire','make_circle_face','make_circle_redge'].includes(n.op))) return;
      axisDesign=record.design;
    }
  }
  const token=stepPrefix+createHash('sha256').update(JSON.stringify([root,source,archive,revision,componentIdentity]))
    .update('\0').update(record?.manifest ?? '').update('\0').update(bytes).digest('hex');
  return {token,axisDesign};
}

/** Only the internal desktop runtime may decode binary attachments. No project interpreter. */
export async function readBundledCatpart(projects:string, bytes:Buffer, limit:number) {
  const config=labConfig();
  if (!config?.bundled) return;
  const failure=new HttpError(422,tr('内置解析无法确认完整实体，请提供 STEP 或启用 CATIA 插件。',
    'Cannot verify the complete solid. Provide STEP or enable the CATIA plugin.'));
  if (bytes.length>16*1024*1024 || bytes.subarray(0,8).toString('latin1')!=='V5_CFV2\0') throw failure;
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'studio-native-reference-'));
  try {
    return await decodeReference(config,cwd,projects,bytes,limit,failure);
  } finally {
    await fs.rm(cwd,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
}

async function decodeReference(config:WriterConfig,cwd:string,projects:string,bytes:Buffer,limit:number,failure:HttpError) {
  const root=await fs.realpath(projects);
  for (const location of [config.python,path.dirname(config.python),writer,cwd])
    if (inside(root,await fs.realpath(location))) throw failure;
  const env:NodeJS.ProcessEnv={TMPDIR:cwd,TEMP:cwd,TMP:cwd,HOME:cwd};
  if (process.platform==='win32') Object.assign(env,{SystemRoot:process.env.SystemRoot,USERPROFILE:cwd});
  const checkout=await checkedRuntime(config,root,env,cwd,failure);
  const script=isolated+'\nsys.modules["catpart"] = None\nrunpy.run_path(sys.argv[0])["workbench_reference"](pathlib.Path(sys.argv[1]))';
  await fs.writeFile(path.join(cwd,'reference.CATPart'),bytes,{flag:'wx',mode:0o600});
  const {stdout}=await run(config.python,['-I','-B','-X','utf8','-c',script,writer,checkout,root],
    {cwd,env,windowsHide:true,timeout:60_000,maxBuffer:1024*1024});
  const report=JSON.parse(stdout.trim().split('\n').at(-1)!);
  const output=path.join(cwd,'reference.stp');
  const file=await fs.lstat(output);
  if (!file.isFile() || !file.size || file.size>limit || report.source!==createHash('sha256').update(bytes).digest('hex'))
    throw failure;
  const step=await fs.readFile(output);
  if (report.step!==createHash('sha256').update(step).digest('hex')) throw failure;
  return step;
}

const inferredLaunch = `${isolated}
sys.modules["catpart"] = None
runpy.run_path(sys.argv[0])["workbench_step_solid"](pathlib.Path(sys.argv[1]), sys.argv[2]=="write", axis=sys.argv[3]=="axis")`;

async function inferSolid(config:WriterConfig, projects:string, input:NativeInput, axisDesign?:DesignRecord, limit?:number) {
  const failure=new HttpError(503,tr('STEP 实体检查未完成，请检查内置写入环境。','STEP solid check failed. Check the built-in writer.'));
  if (!config.bundled) throw failure;
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'studio-step-solid-'));
  try {
    const root=await fs.realpath(projects);
    for (const location of [config.python,path.dirname(config.python),writer,cwd])
      if (inside(root,await fs.realpath(location))) throw failure;
    const env:NodeJS.ProcessEnv={TMPDIR:cwd,TEMP:cwd,TMP:cwd,HOME:cwd};
    if (process.platform==='win32') Object.assign(env,{SystemRoot:process.env.SystemRoot,USERPROFILE:cwd});
    const checkout=await checkedRuntime(config,root,env,cwd,failure);
    await fs.writeFile(path.join(cwd,'source.step'),input.bytes,{flag:'wx'});
    if (axisDesign) await fs.writeFile(path.join(cwd,'axis.json'),JSON.stringify(axisDesign),{flag:'wx'});
    const {stdout}=await run(config.python,['-I','-B','-X','utf8','-c',inferredLaunch,writer,checkout,
      limit===undefined ? 'probe' : 'write',axisDesign ? 'axis' : 'plain',root],
      {cwd,env,windowsHide:true,timeout:limit===undefined ? 25_000 : 120_000,maxBuffer:1024*1024});
    const report=JSON.parse(stdout.trim().split('\n').at(-1)!);
    const sourceSha256=createHash('sha256').update(input.bytes).digest('hex');
    if (report.source!==sourceSha256) throw failure;
    if (report.supported===false) return {reason:typeof report.reason==='string' ? report.reason : 'unclassified'};
    if (report.supported!==true) throw failure;
    if (limit===undefined) return {sourceSha256};
    const file=path.join(cwd,'result.CATPart'), stat=await fs.lstat(file);
    if (!stat.isFile() || stat.size>limit || !stat.size)
      throw new HttpError(422,tr('CATPart 文件无效或过大。','Invalid or oversized CATPart file.'));
    const bytes=await fs.readFile(file);
    if (createHash('sha256').update(bytes).digest('hex')!==report.output ||
        bytes.subarray(0,7).toString('latin1')!=='V5_CFV2') throw failure;
    if (report.explicitSolid !== undefined &&
        (report.explicitSolid !== true || report.geometryRelease !== '2022Fall@3DExperience')) throw failure;
    return {sourceSha256,bytes,explicitSolid:report.explicitSolid===true};
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw failure;
  } finally { await fs.rm(cwd,{recursive:true,force:true}); }
}

// Map worker diagnostics to fixed text. Never expose paths, STEP names or Python errors.
function unsupportedStep(reason?:string) {
  switch (reason) {
    case 'assembly': return tr('检测到装配结构。请用 CATIA 插件导出装配，或选择单个零件。','Assembly detected. Use the CATIA plugin for the assembly or select one part.');
    case 'multiple-solids': return tr('文件包含多个实体。请单独导出各实体或使用 STEP。','Multiple solids detected. Export each solid separately or use STEP.');
    case 'sealed-void': return tr('该实体有独立封闭内腔。请使用 STEP 保留内腔。','The solid has a separate enclosed cavity. Use STEP to preserve it.');
    case 'elliptic-trim': return tr('暂不能完整写入此椭圆裁剪边界。可导出 STEP。','This elliptic trim cannot be preserved. STEP export is available.');
    case 'trim-deviation': return tr('曲面边界与三维边不一致，无法确认闭合实体。请检查原始 STEP。','Surface trims disagree with 3D edges. Check the original STEP.');
    case 'swept-or-spline': return tr('检测到旋转或样条曲面，内置写入尚不能保留完整实体。可导出 STEP。','Swept or spline faces cannot yet be written as a complete solid. Export STEP instead.');
    case 'sphere-or-torus': return tr('球面或环面与其他边界组合，暂不能完整写入。可导出 STEP。','This combination of spherical or toroidal faces and trims is unsupported. Export STEP instead.');
    case 'cone': return tr('暂不支持此锥面或其裁剪边界。可导出 STEP。','This conical face or its trims are unsupported. Export STEP instead.');
    case 'curved-trims': return tr('暂不支持此实体的曲面相贯边界。可导出 STEP。','The intersecting surface trims are unsupported. Export STEP instead.');
    case 'layout': return tr('已识别闭合实体，暂不支持此轮廓、孔位或方向。','Closed solid detected. This profile, hole layout or orientation is unsupported.');
    default: return tr('未识别为可写入的毫米制单实体。可导出 STEP。','Expected one supported millimetre solid. STEP export is available.');
  }
}

/** Probe only the internal bundled writer. Reuse concurrent checks, never stale results. */
export async function stepSolidMenu(config:WriterConfig, projects:string, input:NativeInput, pending:Map<string,Promise<string>>) {
  if (!config.bundled) return;
  try {
    const identity=await stepIdentity(input);
    if (!identity || !('token' in identity)) return identity;
    const {token,axisDesign}=identity;
    let check=pending.get(token);
    if (!check) {
      if (pending.size>=4) throw new HttpError(503,tr('请等当前检查完成后重试。','Retry after the current checks finish.'));
      check=inferSolid(config,projects,input,axisDesign).then(result=>result.sourceSha256 ? 'supported' : 'refused:'+result.reason)
        .finally(()=>pending.delete(token));
      pending.set(token,check);
    }
    const status=await check;
    if (status==='supported') return {experimentalCatpart:token,catpartKind:'solid',geometryOnly:true};
    if (status==='refused:source-mismatch') return {catpartRefusal:refusal('source-mismatch')!};
    return stepRefusal('unsupported-step-solid',unsupportedStep(status.slice('refused:'.length)));
  } catch (error) {
    if (!(error instanceof HttpError) || error.status!==503) throw error;
    return {catpartRefusal:{code:'preflight-unavailable',message:error.message,alternatives:['STEP']}};
  }
}

export async function experimentalCatpart(projects:string, config:NonNullable<ReturnType<typeof labConfig>>,
  read:()=>Promise<NativeInput>, token:string, limit:number) {
  const input = await read();
  const stale = new HttpError(409,tr('STEP 或建模记录已变更或无效，请重新构建并打开导出菜单。',
    'STEP or design record changed or is invalid. Rebuild and reopen the export menu.'));
  if (token.startsWith(stepPrefix)) {
    const identity=await stepIdentity(input);
    if (!config.bundled || !identity || !('token' in identity) || identity.token!==token) throw stale;
    if (config.skeleton) throw new HttpError(422,tr('STEP 实体没有参考骨架。','STEP solids have no reference skeleton.'));
    const result=await inferSolid(config,projects,input,identity.axisDesign,limit);
    if (!result.bytes) throw new HttpError(422,unsupportedStep(result.reason));
    const current=await stepIdentity(await read());
    if (!current || !('token' in current) || current.token!==token) throw stale;
    return {bytes:result.bytes,sourceSha256:result.sourceSha256,revision:input.revision,catpartKind:'solid' as const,
      ...(result.explicitSolid && {explicitSolid:true,geometryRelease:'2022Fall@3DExperience'}),
      geometryOnly:true,historyFeatures:undefined,parameterLinks:undefined,referenceGrid:undefined,
      referenceLinks:undefined,referenceWeightUses:undefined,linkage:'none' as const,unavailable:{},referenceSkeleton:false,formatRelease:'R21',
      crossVersionVerified:false,catiaVerified:false,offlineOnly:true,
      verificationStages:{generated:true,opened:false,parameterUpdated:false,reopened:false,geometryCompared:false}};
  }
  const source=await catpartSource(input);
  if (!source || source.token !== token) throw stale;
  if (config.skeleton && source.fixedHistory) throw new HttpError(422,
    tr('此构造暂不支持附加参考骨架。','A reference skeleton is unavailable for this construction.'));
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'studio-catpart-'));
  const runtimeError = new HttpError(503,config.bundled ? tr('内置 CATPart 写入器不可用。','The built-in CATPart writer is unavailable.')
    : tr('请检查独立实验环境、OCCT 和受信任的干净 catre 检出目录。',
      'Check the isolated lab environment, OCCT and trusted clean catre checkout.'));
  try {
    const root = await fs.realpath(projects);
    if (inside(root,await fs.realpath(config.python))
      || inside(root,await fs.realpath(path.dirname(config.python))) || inside(root,await fs.realpath(writer))) throw runtimeError;
    const env:NodeJS.ProcessEnv = {TMPDIR:cwd,TEMP:cwd,TMP:cwd,HOME:cwd};
    if (process.platform === 'win32') {
      env.SystemRoot = process.env.SystemRoot;
      env.USERPROFILE = cwd;
    }
    const checkout=await checkedRuntime(config,root,env,cwd,runtimeError);
    const options = {cwd,env,timeout:120_000,maxBuffer:4*1024*1024,windowsHide:true};
    await fs.writeFile(path.join(cwd,'source.step'),input.bytes);
    await fs.writeFile(path.join(cwd,'manifest.json'),source.manifest);
    // Only verified publication evidence may authorize titles in the Workbench writer.
    if (source.headingIds) await fs.writeFile(path.join(cwd,'headings.json'),JSON.stringify(source.headingIds));
    if (config.skeleton && source.referenceInputs.size)
      await fs.writeFile(path.join(cwd,'reference-inputs.json'),JSON.stringify([...source.referenceInputs]));
    const args = ['-I','-B','-X','utf8','-c',launch,writer,config.bundled ? 'bundled' : 'checkout','--catre',checkout];
    if (source.kind==='surface') args.push('--shape-kind',source.sheetPaths ? 'spline-set' : 'surface');
    else if (source.parameters.length) {
      args.push('--link-parameters');
      if (source.legacyCapture) args.push('--legacy-capture');
    }
    if (config.skeleton) args.push('--reference-skeleton');
    const {stdout} = await run(config.python,[...args,'source.step','manifest.json','result.CATPart',root],options);
    const report = JSON.parse(stdout.trim().split('\n').at(-1)!);
    const linkage:'none'|'partial'|'complete' = report.parameter_linkage;
    const links = report.parameter_links;
    const unavailable:Record<string,string> = source.kind==='surface'
      ? Object.fromEntries(source.parameters.map(name=>[name,'surface-rebuild-required'])) : links?.unavailable ?? {};
    const verificationStages={generated:true,opened:false,parameterUpdated:false,reopened:false,geometryCompared:false};
    if (report.format_release!=='R21' || report.cross_version_verified!==false || report.catia_verified!==false
      || Object.entries(verificationStages).some(([key,value])=>report.verification_stages?.[key]!==value)
      || report.source_sha256 !== createHash('sha256').update(input.bytes).digest('hex')
      || report.input_verification?.method !== 'occt') throw runtimeError;
    let referenceLinks:ReferenceLink[]|undefined;
    let referenceGrid:ReferenceGrid|undefined;
    let referenceWeightUses:ReferenceWeightUse[]|undefined;
    let referenceUnlinked:string[]|undefined;
    let referenceIssue:'unverified'|'unsupported'|undefined;
    const offlineOnly=(source.sheetPaths?.length ?? 0)>3;
    const mesh:{shell_faces:number;points:number;index_bytes:1|2}|undefined=report.plate_display ?? report.round_display;
    if (mesh !== undefined && (source.kind!=='solid' ||
      (report.plate_display ? report.backend!=='CircularPockets' : !['RoundPockets','PlacedCylinder','SteppedPads'].includes(report.backend)) ||
      !Number.isSafeInteger(mesh?.shell_faces) || mesh.shell_faces!==(report.backend==='PlacedCylinder' ? 4 : report.topology?.at(-1)?.faces) ||
      !Number.isSafeInteger(mesh.points) || mesh.points<1 || mesh.points>65534 || [255,256].includes(mesh.points) ||
      mesh.index_bytes!==(mesh.points>256 ? 2 : 1))) throw runtimeError;
    const display=mesh && {shellFaces:mesh.shell_faces,points:mesh.points,indexBytes:mesh.index_bytes};
    const historicalEvidence=report.sheet_kind==='experimental_spline' && !offlineOnly
      ? {scope:'offline-spline-samples',installation:'B33',version:'V5-6R2023 SP4',referenceEditsDriveSurface:false} : undefined;
    if (historicalEvidence && (typeof report.geometry_release!=='string' ||
      Object.entries(historicalEvidence).some(([key,value])=>report.historical_evidence?.[key]!==value))) throw runtimeError;
    if (source.kind==='surface') {
      const count=source.sheetPaths?.length ?? 1;
      const scope = !config.skeleton ? 'geometry-only' : report.sheet_kind==='experimental_spline'
        ? 'reference-poles-only' : 'reference-corners-only';
      if (report.shape_kind!=='surface' || !['plane','experimental_spline'].includes(report.sheet_kind)
        || report.input_verification.faces!==count || report.solids!==0 || report.sheets!==count
        || report.sheet_parametric!==false || report.sheet_follows_datums!==false || report.live_geometry!==false
        || report.reference_skeleton!==config.skeleton || report.edit_scope!==scope
        || linkage!=='none' || links!==undefined) throw runtimeError;
      if (source.sheetPaths) {
        const paths=new Set(source.sheetPaths.map(path=>JSON.stringify(path)));
        if (report.sheet_kind!=='experimental_spline' || report.input_verification.design_checked!==true ||
            typeof report.geometry_release!=='string' ||
            (offlineOnly && (report.offline_only!==true || report.historical_evidence!==undefined)) ||
            !Number.isInteger(report.geometry_records) || report.geometry_records<33*(count+3) || report.geometry_records>=65536 ||
            report.sheet_topology!=='independent-explicit-sheets' || report.sewn!==false || report.shared_topology!==false ||
            !Array.isArray(report.surfaces) || report.surfaces.length!==count ||
            report.surfaces.some((row:{source_path:string[]})=>!paths.delete(JSON.stringify(row.source_path))) ||
            report.reference_links!==undefined || report.reference_points!==undefined || report.reference_issue!==undefined ||
            (config.skeleton ? !Number.isInteger(report.reference_features) || report.reference_features<=0
              : report.reference_features!==0)) throw runtimeError;
      } else if (scope==='reference-poles-only') {
        if (report.reference_links===undefined) {
          if (report.reference_issue!=='unsupported') throw runtimeError;
          referenceIssue=source.parameters.length && !source.referenceInputs.size ? 'unverified' : 'unsupported';
        }
        if (report.reference_links!==undefined || report.reference_points!==undefined) {
          const surface=source.referenceSurface;
          // U/V lengths are physical spans. Pole indices address the finished
          // carrier's grid, which can be refined or transposed from the source.
          const points:string[][]=report.reference_points;
          const pathIds=report.surfaces?.[0]?.source_path;
          if (!surface || !Array.isArray(pathIds) || pathIds.length!==surface.path.length ||
              surface.path.some((id,i)=>pathIds[i]!==id) ||
              !Array.isArray(points) || !Array.isArray(points[0]) || !points[0].length ||
              points.some(row=>!Array.isArray(row) || row.length!==points[0].length ||
                row.some(name=>typeof name!=='string' || !name.trim())) ||
              new Set(points.flat()).size!==points.length*points[0].length) throw runtimeError;
          if (report.reference_links!==undefined) {
            referenceLinks=poleLinks(report,source);
            if (!referenceLinks || report.reference_issue!==undefined) throw runtimeError;
            referenceGrid={...surface,points};
          } else referenceGrid={...surface,points,inventoryOnly:true};
          const drivers=new Set(referenceLinks?.map(row=>row.name));
          const missing=source.parameters.filter(name=>!drivers.has(name));
          if (missing.length) referenceUnlinked=missing;
        }
      } else if (report.reference_links!==undefined || report.reference_issue!==undefined || report.reference_points!==undefined)
        throw runtimeError;
    } else if (!report.operations?.length
      || (config.skeleton && (report.reference_skeleton !== true || report.skeleton_drives_solid !== false))
      || !['none','partial','complete'].includes(linkage)
      || (source.parameters.length ? links?.native_constraints !== (linkage !== 'none')
        : linkage !== 'none' || links !== undefined)) throw runtimeError;
    if (referenceGrid) {
      const uses=checkedWeightUses(report,source);
      if (!uses) throw runtimeError;
      if (uses.length) {
        if (report.input_verification.design_checked!==true || !Array.isArray(report.surfaces) ||
            report.surfaces.length!==1) throw runtimeError;
        referenceWeightUses=uses;
      }
    } else if (report.reference_weight_uses!==undefined) throw runtimeError;
    const missing = Object.keys(unavailable);
    if (missing.some(name=>!source.parameters.includes(name) || typeof unavailable[name] !== 'string')
      || (linkage === 'none' ? missing.length !== source.parameters.length : missing.length === source.parameters.length)
      || (linkage === 'complete' && missing.length)) throw runtimeError;
    // The isolated writer reports the features and formulas it read back from the finished part.
    // Older writer reports only locate roots. Do not reconstruct their consumers from source names.
    const historyFeatures:NativeHistoryFeature[]|undefined = linkage==='none' ? report.history_features : links?.history_features;
    let parameterLinks:NativeParameterLinks|undefined;
    if (historyFeatures!==undefined) {
      const names=source.parameters.filter(name=>!Object.hasOwn(unavailable,name));
      const linked=names.map(name=>({name,root:links?.source_parameters?.[name],label:source.labels.get(name)}));
      parameterLinks={linked,unbound:missing};
      const validIds=(ids:string[])=>Array.isArray(ids) && ids.every(id=>source.featureIds.has(id));
      if (source.kind!=='solid' || (source.legacyCapture && linked.length)
        || linked.some(({root})=>typeof root!=='string' || !root.trim())
        || new Set(linked.map(({root})=>root.toLowerCase())).size!==linked.length
        || !Array.isArray(historyFeatures) || historyFeatures.length!==report.operations.length
        || historyFeatures.some((row,i)=>!row || row.step!==i+1 || row.kind!==report.operations[i]?.toLowerCase()
          || typeof row.treeName!=='string' || !row.treeName.trim() || !source.featureIds.has(row.sourceId)
          || (row.primitiveId!==undefined && !source.featureIds.has(row.primitiveId))
          || (row.profileSources!==undefined && (!Array.isArray(row.profileSources) || !row.profileSources.length ||
            row.profileSources.some(group=>!group?.sourceIds?.length || !validIds(group.sourceIds) || !validIds(group.placements))))
          || (row.groupIds!==undefined && !validIds(row.groupIds)) || !validIds(row.placements))
        || (linked.length ? !indexHistoryDrivers(parameterLinks,historyFeatures)
          : historyFeatures.some(row=>!Array.isArray(row.driverInputs) || row.driverInputs.length))) throw runtimeError;
    }
    const output = path.join(cwd,'result.CATPart'), stat = await fs.lstat(output);
    if (!stat.isFile() || !stat.size || stat.size > limit) throw new HttpError(422,config.bundled
      ? tr('CATPart 文件无效或过大。','Invalid or oversized CATPart file.') : tr('实验输出无效或过大。','Invalid or oversized lab output.'));
    const current=await read();
    if (current.revision!==input.revision || (await catpartSource(current))?.token !== token) throw stale;
    const semanticLimits: {conditional_reach_parameters?:string[]}[] = links?.semantic_limits ?? [];
    const conditionalReachParameters = [...new Set(semanticLimits.flatMap(limit=>limit.conditional_reach_parameters ?? []))];
    return {bytes:await fs.readFile(output),linkage,unavailable,sourceSha256:report.source_sha256 as string,
      formatRelease:'R21',crossVersionVerified:false,catiaVerified:false,verificationStages,
      ...(historicalEvidence && {historicalEvidence,geometryRelease:report.geometry_release as string}),
      ...(offlineOnly && {offlineOnly:true as const,geometryRelease:report.geometry_release as string}),
      ...(display && (report.plate_display ? {plateDisplay:display} : {roundDisplay:display})),
      ...(report.normalized_extrusion_direction===true && {normalizedExtrusionDirection:true as const}),
      ...(source.kind==='solid' && report.offline_only===true && {offlineOnly:true as const}),
      ...(historyFeatures && {historyFeatures,parameterLinks}),
      ...(semanticLimits.length ? {semanticLimits,limitsEnforcedInCatia:false,conditionalReachParameters} : {}),
      catpartKind:source.kind,referenceLinks,referenceIssue,referenceUnlinked,referenceGrid,
      ...(referenceWeightUses && {referenceWeightUses}),
      ...(source.kind==='surface' ? {sheetKind:report.sheet_kind,
        ...(source.sheetPaths && {sheetCount:source.sheetPaths.length,sheetTopology:'independent-explicit-sheets' as const,sewn:false as const}),
        editScope:report.edit_scope,liveGeometry:false,sheetFollowsDatums:false} : {operations:report.operations,
          skeletonParameters:links?.skeleton_parameters,sourceParameters:links?.source_parameters}),
      revision:input.revision,referenceSkeleton:config.skeleton};
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const reason = (error as {stderr?:string}).stderr?.match(/CATPart export refused: ([a-z-]+)\s*$/)?.[1];
    const issue=reason && refusal(reason);
    if (issue) throw new HttpError(422,issue.message);
    throw runtimeError;
  } finally {
    await fs.rm(cwd,{recursive:true,force:true});
  }
}
