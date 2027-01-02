import { declarations } from './design-diff.js';
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuildRun, CaptureField, DesignFeedback, GeometryObservations } from '../shared/types.js';
import { Store, HttpError, jsonRead, jsonWrite, foreignTopLevel, safePath, supportedModels } from './storage.js';
import { History } from './history.js';
import { DESIGN_ARCHIVE_FILE, DESIGN_INLINE_BYTES, DESIGN_MAX_BYTES, storePublication } from './design-storage.js';
import { captureFeedback, captureFields, capturedExactSlopes, capturedHeadingIds, capturedPatterns, capturedPrismStock, capturedWorkplanes, currentCapture, manualStockCapture, oversizedStock, sidecarHeadingCapture, stockBoundary, type ObservedPattern } from './design-context.js';
import { Runtime } from './runtime.js';
import { withParameterValues } from '../shared/parameters.js';
import { Parameters, parameterPath } from './parameters.js';
import { parameterEdits, sourceParameters, withSourceValues } from '../shared/source-parameters.js';
import { parameterCaptions } from '../shared/parameter-label.js';
import { hasParameterMapping, parseDesignRecord, withholdDerivedGridRules, type DesignRecord } from '../shared/design-record.js';
import { runProcess } from './process.js';
import type { Events } from './events.js';
import { tr } from '../shared/i18n.js';
import { outsideRequest } from './locale.js';
import { canSaveForReview, checksPassed, type CadInspectionJob } from '../shared/cad-inspections.js';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const parameterChecker = fileURLToPath(new URL('./parameter_edit.py', import.meta.url));

async function receiptMatches(receipt:string, model:string, payload:Buffer) {
  const observed = await jsonRead<Record<string,string> | null>(receipt,null).catch(error=>{
    if (error instanceof SyntaxError) return null;
    throw error;
  });
  return observed?.[model] === digest(payload);
}

function bridgeOmissions(trim:unknown, claim:unknown) {
  if (typeof trim!=='string') return [];
  const fields = trim.split(',');
  return (['prism_stock','patterns','exact_slopes','heading_ids','stock'] as const)
    .filter(key=>fields.includes(key) && !(claim && typeof claim==='object' && key in claim));
}

/** Match the launcher's receipt to the exact exported payload. The optional
 * sidecar values can qualify headings when declared is empty. They never enter
 * coverage.parameters or authorize stock. A process controlling both the
 * payload and receipt remains outside this replacement check. */
export async function verifiedCapture(receipt: string, model: string, payload: Buffer, claim: unknown,
  design: ReturnType<typeof parseDesignRecord>, declared: {name:string; value:number}[], sidecar?:DesignRecord['parameters'],
  scriptModelHash?:string, omitted?:CaptureField[]) {
  if (!design || payload.length > DESIGN_MAX_BYTES || !await receiptMatches(receipt,model,payload)) return;
  const original = JSON.parse(payload.toString('utf8'));
  if (JSON.stringify(original.design_capture) !== JSON.stringify(claim)
    || JSON.stringify(original.design_record) !== JSON.stringify(design)) return;
  omitted?.push(...bridgeOmissions(original.trim,claim));
  const manual = scriptModelHash !== undefined && sidecar === undefined && !declared.length && manualStockCapture(claim,design);
  if (!manual && !currentCapture(claim,design) && !sidecarHeadingCapture(claim,design,sidecar)) return;
  const names = new Set(claim.parameters), values = new Map(design.parameters.map(p => [p.name,p.value]));
  if (names.size !== claim.parameters.length || names.size !== declared.length
    || new Set(declared.map(p=>p.name)).size !== names.size
    || declared.some(p=>!names.has(p.name) || values.get(p.name) !== p.value)) return;
  const workplanes = capturedWorkplanes(claim,design);
  const heading_ids = capturedHeadingIds(claim,design);
  const patterns = capturedPatterns(claim,design,names);
  const metadata = workplanes || heading_ids || patterns;
  if (!names.size && !metadata && !manual) return;
  const exact_slopes = capturedExactSlopes(claim,design,names);
  const coverage = {version:claim.version,analysis:claim.analysis,parameters:declared.map(p=>p.name).sort(),
    ...(patterns && {patterns}),
    ...(exact_slopes && {exact_slopes}),
    ...(names.size>0 && 'control_analysis' in claim && claim.control_analysis===2 && {control_analysis:2 as const}),
    ...(names.size>0 && 'control_analysis' in claim && claim.control_analysis===2
      && 'surface_grid_analysis' in claim && claim.surface_grid_analysis===1 && {surface_grid_analysis:1 as const}),
    ...(workplanes && {workplanes}), ...(heading_ids && {heading_ids})};
  const fallback = names.size || metadata ? coverage : undefined;
  if (manual && (original.source_sha256!==scriptModelHash || original.design_status!==undefined
    || !/^[a-f0-9]{64}$/.test(scriptModelHash) || !/\.(step|stp)$/i.test(model)
    || Object.keys(original).some(k=>!['source_sha256','design_record','design_capture','native_tree','trim'].includes(k)))) return fallback;
  const proofs:Partial<Record<'stock'|'prism_stock',unknown>> = original.design_capture;
  for (const key of ['stock','prism_stock'] as const) {
    const proof = proofs[key];
    if (proof && typeof proof==='object' && 'step' in proof && typeof proof.step==='string' && oversizedStock(proof.step))
      omitted?.push(key);
  }
  if ('prism_stock' in claim && !sidecar && /\.(step|stp)$/i.test(model)
      && original.design_status===undefined && (scriptModelHash!==undefined
        ? original.source_sha256===scriptModelHash : typeof original.notebook_sha256==='string')) {
    const prism_stock=capturedPrismStock(claim,design,manual);
    if (prism_stock && digest(Buffer.from(prism_stock.step,'base64'))!==original.source_sha256) return {...coverage,prism_stock};
  }
  if ((!names.size && !manual) || !('stock' in claim)) return fallback;
  const stock = claim.stock;
  if (!stock || typeof stock !== 'object' || Object.keys(stock).length !== 2
    || !('node' in stock) || typeof stock.node !== 'string' || !('step' in stock) || typeof stock.step !== 'string'
    || oversizedStock(stock.step)) return fallback;
  const bytes = Buffer.from(stock.step,'base64');
  if (bytes.toString('base64') !== stock.step
    || !bytes.subarray(0,13).equals(Buffer.from('ISO-10303-21;'))
    || !bytes.subarray(-32).toString('latin1').trimEnd().endsWith('END-ISO-10303-21;')) return fallback;
  if (manual) {
    const text = bytes.toString('latin1').trimEnd();
    if (digest(bytes)===scriptModelHash || !/^ISO-10303-21;\s*HEADER;/.test(text)
      || !/ENDSEC;\s*DATA;\s*#\d+\s*=/.test(text) || !/ENDSEC;\s*END-ISO-10303-21;$/.test(text)
      || text.indexOf('END-ISO-10303-21;')!==text.lastIndexOf('END-ISO-10303-21;')) return fallback;
  }
  if (!stockBoundary(design,stock.node)) return fallback;
  return {...coverage,stock:{node:stock.node,step:stock.step}};
}

// A compact notebook pointer includes the entire compact archive, so it bounds both.
export function encodePublication(record:object, capture?:{parameters?:string[];heading_ids?:string[];workplanes?:unknown;stock?:unknown;prism_stock?:unknown;control_analysis?:2;surface_grid_analysis?:1;exact_slopes?:unknown;patterns?:ObservedPattern[]}, bridgeTrim:CaptureField[] = [], limit = DESIGN_MAX_BYTES) {
  const notebook = 'manifest' in record;
  const manifest = (notebook ? record.manifest : record) as {design_capture?: typeof capture; trim?: string};
  if (bridgeTrim.length) manifest.trim = bridgeTrim.join(',');
  else if (notebook) delete manifest.trim;
  let encoded = JSON.stringify(record);
  if (!capture) return encoded;
  const omitted = [...bridgeTrim];
  const stockFirst = !notebook && !capture.parameters?.length;
  const order = ['prism_stock','patterns','exact_slopes',stockFirst ? 'stock' : 'heading_ids',stockFirst ? 'heading_ids' : 'stock'] as const;
  for (const field of order) {
    if (!capture[field]) continue;
    if (Buffer.byteLength(encoded)<=limit) break;
    delete capture[field];
    // At +1 byte even a one-element JSON array can cost the entire heading it replaces.
    omitted.push(field);
    manifest.trim = omitted.join(',');
    if (!capture.parameters?.length && !capture.workplanes && !capture.heading_ids && !capture.patterns && !capture.stock)
      delete manifest.design_capture;
    encoded = JSON.stringify(record);
  }
  return encoded;
}

/** A rejected shortcut has not started a build or changed the entry. */
export class ParameterEditError extends HttpError {
  constructor(readonly code: `PARAMETER_EDIT_${string}`, message: string) { super(422, message); }
}

async function checkParameterUses(executable: string, file: string, hash: string, name: string, line: number, featureLines: number[]) {
  const expected = featureLines.join(',');
  let output = '';
  // The checker reads the file separately, so it must verify the exact bytes checked by start().
  const result = await runProcess(executable, ['-I', '-S', '-B', '-X', 'utf8', parameterChecker, file, hash, name, String(line)], {
    cwd: path.dirname(parameterChecker), timeout: 5000, output: text => { output = (output + text).slice(0, expected.length + 128); },
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'EACCES') throw error;
    return null;
  });
  if (!result || result.timedOut || result.code !== 0 || output.trim() === 'encoding')
    throw new ParameterEditError('PARAMETER_EDIT_UNVERIFIED', tr('无法用当前 Python 核对源码语法和参数引用', 'The configured Python could not verify the syntax and parameter references'));
  const actual = output.trim();
  if (actual === 'changed') throw new HttpError(412, tr('检查期间源码已变化，请重新读取', 'The source changed during the check. Read it again'));
  if (actual === 'binding')
    throw new ParameterEditError('PARAMETER_EDIT_BINDING', tr('仅支持有唯一模块级数值声明且未重新绑定的参数', 'Use a single module-level numeric declaration without rebinding the parameter'));
  if (actual === 'import')
    throw new ParameterEditError('PARAMETER_EDIT_IMPORT', tr('无法核对导入模块中的参数引用', 'Parameter references in imported modules cannot be verified'));
  if (actual !== expected)
    throw new ParameterEditError('PARAMETER_EDIT_SCOPE', tr('参数在特征范围外被使用，或实际引用与特征行不一致', 'Parameter uses extend outside the features or differ from the listed feature lines'));
}

// The digest pins the input. Match each requested override to the exact old
// and new literals, and independently check the expressions consuming them.
async function checkManualDimensions(executable:string, saved:string, candidate:string, names:Set<string>,
  sidecar:string[], changes:unknown) {
  if (!names.size && !sidecar.length && changes===undefined) return;
  const old = sourceParameters(saved), next = sourceParameters(candidate);
  const unique = (parameters: typeof old) => {
    const result = new Map<string, typeof old[number] | undefined>();
    for (const p of parameters) result.set(p.name,result.has(p.name) ? undefined : p);
    return result;
  };
  const before = unique(old), after = unique(next);
  const overrides = new Set<string>();
  const invalid = () => new HttpError(409,tr('参数已变化，请核对明确指定的参数名、原值、范围及目标值',
    'Parameters have changed. Check requested names, original values, bounds and targets.'));
  if (changes!==undefined) {
    if (!Array.isArray(changes) || !changes.length || changes.length>old.length) throw invalid();
    for (const change of changes) {
      const {name,from,to}=change ?? {};
      const a=before.get(name), b=after.get(name);
      if (!a || !b || overrides.has(name) || !Number.isFinite(to) || !Number.isFinite(from)
        || a.value!==from || b.value!==to || from===to || a.unit!==b.unit ||
        (a.integer && (!Number.isSafeInteger(from) || !Number.isSafeInteger(to))) ||
        (a.min!==undefined && to<a.min) || (a.max!==undefined && to>a.max)) throw invalid();
      overrides.add(name);
      names.add(name);
    }
  }
  const conflicts = new Set<string>();
  const lines: [string,number,number][] = [];
  for (const name of names) {
    const a=before.get(name), b=after.get(name);
    if (!a || !b || a.unit!==b.unit || a.integer!==b.integer || (!overrides.has(name) && a.value!==b.value)) conflicts.add(name);
    else lines.push([name,a.line+1,b.line+1]);
  }
  if (!conflicts.size) {
    const checker = fileURLToPath(new URL('./manual_dimensions.py',import.meta.url));
    let output='';
    const result=await runProcess(executable,['-I','-S','-B','-X','utf8',checker],{
      cwd:path.dirname(checker),timeout:8000,input:JSON.stringify({saved,candidate,names:[...names],sidecar,lines}),
      output:chunk=>{ output=(output+chunk).slice(0,1024*1024); },
    });
    let bad:unknown;
    if (result.code===0 && !result.timedOut) {
      try { bad=JSON.parse(output).conflicts; } catch { /* Reject malformed output. */ }
    }
    if (!Array.isArray(bad) || !bad.every(name=>typeof name==='string' && (names.has(name)||sidecar.includes(name))))
      throw new HttpError(422,tr('无法验证手动尺寸的引用，请检查建模环境','Could not verify manual dimension references. Check the modeling runtime.'));
    for (const name of bad) conflicts.add(name);
  }
  if (conflicts.size) {
    const summary=[...conflicts].slice(0,10).map(name=>{
      const p=before.get(name);
      return p ? name+'='+p.value+(p.unit ?? '') : name;
    }).join(', ');
    throw new HttpError(409,tr(
      '保留已调尺寸 '+summary+' 和参数文件读取逻辑。用 cad_part source 重读并保留原有引用。仅在用户明确改尺寸时用 parameterEdit 或声明 parameterChanges。',
      'Keep adjusted dimensions '+summary+' and the parameter file reader. Read cad_part source and preserve existing uses. Only for requested changes use parameterEdit or declare parameterChanges.'));
  }
}

// Ranged text reads can drop the BOM, CRs and terminal newlines. Restore them before hashing the replacement.
function savedFormat(saved: string, candidate: string) {
  const bom = saved.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = candidate.replace(/^\uFEFF/, '').replace(/[\r\n]+$/, '');
  const endings = saved.match(/\r?\n/g) ?? [];
  let i = 0;
  const formatted = body.replace(/\r?\n/g, eol => endings[i++] ?? endings.at(-1) ?? eol);
  return bom + formatted + (saved.match(/[\r\n]+$/)?.[0] ?? '');
}

// A retry without inspectionRun must not bypass a failure on the same immutable STEP.
export function requireResolvedChecks(records: CadInspectionJob[], build: string, model: string, hash: string) {
  for (const job of records) {
    if (job.source.build !== build || job.source.path !== model || job.source.sha256 !== hash) continue;
    if (job.state === 'queued' || job.state === 'running') throw new HttpError(409, tr('该模型仍在检查，请等检查结束再发布', 'This model is still being checked; publish after the check finishes'));
    if (job.state !== 'succeeded' || job.result?.source.sha256 !== hash) continue;
    for (const check of job.result.features?.checks ?? []) {
      const { request, actual, target } = check;
      const mismatch = check.status === 'unknown' && request.tolerance == null && typeof request.evidence === 'string'
        && !request.evidence.startsWith('【参考】') && typeof actual === 'number' && typeof target === 'number'
        && target === request.target && Math.abs(actual - target) >= 0.0001;
      if (check.status === 'fail' || mismatch)
        throw new HttpError(409, tr('该候选有未解决的尺寸偏差，请修正后重新构建并检查：', 'This candidate has unresolved dimension deviations; fix them, then rebuild and check again: ') + String(request.evidence ?? request.kind));
    }
  }
}

export function checkedPublication(job: CadInspectionJob, build: string, model: string | undefined, hash: string | undefined) {
  if (job.source.build !== build || !model || job.source.path !== model || job.source.sha256 !== hash ||
      job.stale || job.staleInputs?.length || job.result?.source.sha256 !== hash)
    throw new HttpError(409, tr('检查与待发布 STEP 不一致或已过期，请重新检查', 'The check does not match the STEP to publish or is out of date; run the check again'));
  const checks = job.result?.features?.checks;
  if (job.state !== 'succeeded' || !checks || (!checksPassed(checks) && !canSaveForReview(checks)))
    throw new HttpError(409, tr('检查未完成、缺少局部检查或仍有未通过的项目', 'The check is incomplete, missing local checks, or still has failing items'));
  return { run: job.id, sha256: job.source.sha256, count: checks.length };
}
/** A STEP data section with at least one solid, shell, surface model or curve set; header-only exports have none. */
const stepGeometry = /=\s*\(?\s*(MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS|FACETED_BREP|SHELL_BASED_SURFACE_MODEL|GEOMETRIC_CURVE_SET)\s*\(/i;
const activeState =(run: BuildRun) => ['preparing', 'running'].includes(run.state);
const launcher = fileURLToPath(new URL('../resources/parametric/feature_preview.py', import.meta.url));
type PublishScope = { partId?: string; baseRevision?: string | null; primaryModel?: string; confirmFiles?: string; reviewRows?: string[]; relationPin?: import('./relations.js').RelationPin };
type ManualPublish = { submittingSlider?: string; recordsFor: (project:string, build:string)=>Promise<CadInspectionJob[]>; changed: (project:string)=>void };
/** Entry-only evidence. Up to six examples with one-based lines. Absence says nothing about geometric effect. */
type ParameterFeedback = { unreferencedParameters?: { count: number; examples: { name: string; line: number }[] } };
type BuildReceipt = ParameterFeedback & { path: string; revision?: string; primarySource?: string; designFeedback?: DesignFeedback };
/** Staged counts must survive confirmation retries without appearing in status responses. */
type StoredRun = BuildRun & ParameterFeedback & { archivedDesign?: { manifestHash: string; archiveHash?: string; primaryModel?:string; feedback: Omit<DesignFeedback, 'stage'> } };

function appendBuildLog(run: BuildRun, text: string) {
  run.log += text;
  if (run.log.length > 512000) { run.log = run.log.slice(-512000); run.truncated = true; }
}

/** Check all editable literals in one isolated parse. Optional diagnostics never authorize edits. */
async function parameterFeedback(run: StoredRun, entry: string, declared: ReturnType<typeof sourceParameters>, signal: AbortSignal) {
  let output = '';
  const result = await runProcess(run.executable, ['-I', '-S', '-B', '-X', 'utf8', parameterChecker, entry,
    run.candidateHash ?? run.sourceHash, '--unreferenced'], {
    cwd: path.dirname(parameterChecker), signal, timeout: 5000,
    output: text => { output = (output + text).slice(0, 256000); },
  });
  if (result.timedOut || result.code !== 0 || !output.startsWith('[')) return;
  const lines = new Set<number>(JSON.parse(output));
  const unused = declared.filter(p => lines.has(p.line + 1));
  if (!unused.length) return;
  const examples = unused.slice(0, 6).map(p => ({ name: p.name, line: p.line + 1 }));
  run.unreferencedParameters = { count: unused.length, examples };
  const details = examples.map(p => `${p.name}（第 ${p.line} 行）`).join('、');
  appendBuildLog(run, `\n入口源码中有 ${unused.length} 个可编辑参数未被引用：${details}。请核对驱动关系并测量修改后的几何。\n`);
}
type PreviewDesign = {
  design_status?: DesignFeedback['status'];
  design_record?: DesignRecord | null;
  native_tree?: unknown;
  claim?: unknown;
  trim?: unknown;
  payload?: Buffer;
};

// The preview can change after the build. Each phase reads its own bytes once.
async function previewDesign(workspace: string, hash: string, engine: BuildRun['engine']): Promise<PreviewDesign> {
  const file = await safePath(workspace, '.cadflow-preview/'+hash+'.json', false);
  const stat = await fs.stat(file).catch(error=>{ if (error.code!=='ENOENT') throw error; return null; });
  if (!stat?.isFile()) return {design_status: engine === 'cadflow' ? 'missing' : undefined};
  if (stat.size > DESIGN_MAX_BYTES) return {design_status:'too-large'};
  const payload = await fs.readFile(file);
  if (payload.length > DESIGN_MAX_BYTES) return {design_status:'too-large'};
  let record;
  try { record = JSON.parse(payload.toString('utf8')); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  if (record?.source_sha256 !== hash) return {design_status:'invalid'};
  const design_record = record.design_record === undefined ? undefined : parseDesignRecord(record.design_record) ?? null;
  const design_status = design_record ? 'captured' : design_record === null ? 'invalid'
    : record.design_status === 'failed' ? 'failed' : 'unavailable';
  return {design_status, design_record, native_tree:record.native_tree, claim:record.design_capture, trim:record.trim, payload};
}

function designSummary(status: DesignFeedback['status'], design?: DesignRecord | null, edits: BuildRun['edits'] = []): Omit<DesignFeedback,'stage'> {
  if (status !== 'captured' || !design) return {status};
  const labels = new Map<string, number[]>();
  let parametersWithoutDistinctLabel = 0, sameStockCutHeadings = 0;
  for (const [index, parameter] of design.parameters.entries()) {
    const label = parameter.label?.trim();
    if (!label || label === parameter.name) parametersWithoutDistinctLabel++;
    const captions = new Set(parameterCaptions(parameter));
    if (label) captions.add(label);
    for (const caption of captions) {
      const group = labels.get(caption);
      if (group) group.push(index);
      else labels.set(caption, [index]);
    }
  }
  // A pair of translated captions can identify the same collision in both languages.
  const duplicates = new Set<string>();
  for (const group of labels.values()) if (group.length > 1) duplicates.add(group.join(','));
  const headings = new Map<string,string>();
  type Example = NonNullable<DesignFeedback['parameterGaps']>['examples'][number];
  const gaps = new Map<string, Example[]>();
  function recordGap(parameter: string, featureId: string, path?: string) {
    const uses = gaps.get(parameter) ?? [];
    const kind = path === undefined ? 'untraced' : 'dependencyOnly';
    if (uses.some(use => use.kind === kind)) return;
    uses.push(path === undefined ? {parameter, featureId, kind} : {parameter, featureId, kind, path});
    gaps.set(parameter, uses);
  }
  for (const node of design.nodes) {
    // Keep the first witness of each kind. Untraced uses have no reliable path.
    for (const parameter of node.untraced_parameters ?? []) recordGap(parameter, node.id);
    for (const [path, names] of Object.entries(node.parameter_refs)) {
      if (hasParameterMapping(node, path)) continue;
      for (const parameter of names) recordGap(parameter, node.id, path);
    }
    // Only compare a cut with its explicit first operand. Tool and sibling labels are unrelated.
    const label = node.label?.trim();
    if (!label) continue;
    if ((node.op === 'cut' || node.op === 'make_cut_rsolid') && headings.get(node.inputs[0]) === label)
      sameStockCutHeadings++;
    headings.set(node.id,label);
  }
  // New declarations have no prior value. Only prioritize actual changes by source name.
  const changed = new Set(edits.filter(e => e.from !== undefined).map(e => e.name));
  const examples: Example[] = [];
  // Within each priority group, cover distinct inputs before giving any a second slot.
  for (const priority of [true, false]) {
    for (const index of [0, 1]) {
      for (const [name, uses] of gaps) {
        if (examples.length === 6) break;
        if (changed.has(name) === priority && uses[index]) examples.push(uses[index]);
      }
    }
  }
  return {status, parameterCount:design.parameters.length, parametersWithoutDistinctLabel,
    ...(gaps.size > 0 && {parameterGaps:{parameterCount:gaps.size, examples}}),
    duplicateParameterLabels:duplicates.size, sameStockCutHeadings};
}

// Script output is untrusted. Keep this bounded advisory separate from the design
// capture and its publication budget. It must never serve as inspection evidence.
async function readObservations(workspace: string, artifact: BuildRun['artifacts'][number]): Promise<GeometryObservations | undefined> {
  const file = await safePath(workspace, '.cadflow-preview/'+artifact.hash+'.observations.json');
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 8192) return;
  const bytes = await fs.readFile(file);
  if (bytes.length > 8192) return;
  const data = JSON.parse(bytes.toString('utf8'));
  if (data?.model !== artifact.path || data.source_sha256 !== artifact.hash || data.scope !== 'primary-chain') return;
  const {scope, compared, total, stopped, finalSolids, examples} = data;
  const graph = data.source === 'GraphSession';
  if (data.source !== undefined && !graph) return;
  if (graph && finalSolids !== 1) return;
  const sameOperandCount = graph ? data.sameOperandCount : 0;
  const equalMetricCount = graph ? 0 : data.equalMetricCount;
  const solidCountChangeCount = graph ? 0 : data.solidCountChangeCount;
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (!positive(compared) || compared > 32 || !positive(total) || total < compared
    || (finalSolids !== undefined && (!Number.isSafeInteger(finalSolids) || finalSolids < 0))
    || (stopped !== undefined && !['operationLimit','faceLimit','timeLimit','nonSolid','measurementUnavailable'].includes(stopped))
    || (compared < total && !stopped)
    || ![equalMetricCount, solidCountChangeCount, sameOperandCount].every(n => Number.isSafeInteger(n) && n >= 0)
    || equalMetricCount + solidCountChangeCount + sameOperandCount > compared
    || !Array.isArray(examples) || examples.length > Math.min(4, equalMetricCount + solidCountChangeCount + sameOperandCount)) return;
  const rows: GeometryObservations['examples'] = [];
  for (const row of examples) {
    if (!row || typeof row.label !== 'string' || row.label.length > 192 || [...row.label].length > 96) return;
    const {step, operation, label, kind, solidsBefore, solidsAfter, facesBefore, facesAfter, volume} = row;
    if (!positive(step) || !['cut','union','intersect'].includes(operation)
      || ![solidsBefore, solidsAfter, facesBefore, facesAfter].every(positive)
      || facesBefore > 512 || facesAfter > 512) return;
    if (graph) {
      if (kind !== 'sameOperand' || solidsBefore !== 1 || solidsAfter !== 1 || facesBefore !== facesAfter || volume !== undefined) return;
    } else if (kind === 'equalMetrics') {
      if (solidsBefore !== solidsAfter || facesBefore !== facesAfter || !Number.isFinite(volume)) return;
    } else if (kind !== 'solidCountChanged' || solidsBefore === solidsAfter) return;
    rows.push({step, operation, label, kind, solidsBefore, solidsAfter, facesBefore, facesAfter,
      ...(kind === 'equalMetrics' && {volume})});
  }
  const equalExamples = rows.filter(row => row.kind === 'equalMetrics').length;
  if (!graph && (equalExamples > equalMetricCount || rows.length - equalExamples > solidCountChangeCount)) return;
  const operations = {cut: '切除', intersect: '求交', union: '合并'};
  const summary = rows.map(row => {
    const step = '第'+row.step+'步'+operations[row.operation];
    if (row.kind === 'sameOperand') return step+'返回了第一输入实体本身，可核对工具与主体的位置关系。';
    return row.kind === 'equalMetrics'
      ? step+'前后体积、面数和实体数均相同，可能未改变材料，值得核对。'
      : step+'后实体数从'+row.solidsBefore+'变为'+row.solidsAfter+'。';
  }).join('');
  const counts = graph ? {source:'GraphSession' as const, sameOperandCount} : {equalMetricCount, solidCountChangeCount};
  return {scope, ...counts, ...(summary && {summary: summary
      + (finalSolids === undefined ? '' : '最终实体数为'+finalSolids+'。')
      + (rows.length < total ? '这里只列出部分主链操作。' : '')
      + '指标相同不能证明几何相同，也不能代替具体尺寸或贯通检查。'}),
    compared, total, examples: rows,
    ...(stopped && {stopped}), ...(finalSolids !== undefined && {finalSolids})};
}

async function previewNames(workspace: string, run: BuildRun) {
  const models = run.artifacts.filter(a => /\.stp$|\.step$/i.test(a.path));
  if (models.length !== 1) return;
  try {
    const file = await safePath(workspace, '.cadflow-preview/index.json');
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 256 * 1024) return;
    const { model, names, regions } = JSON.parse(await fs.readFile(file, 'utf8'));
    if (model === models[0].path && Array.isArray(names) && names.length >= 1 && names.length <= 24
      && names.every(n => typeof n === 'string' && n.length <= 120)) {
      if (Array.isArray(regions) && regions.length <= 512 && regions.every(row => Array.isArray(row) && row.length === 7
        && typeof row[0] === 'string' && row[0].length <= 120 && row.slice(1).every(Number.isFinite))) run.featureRegions = regions;
      return names;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') run.log += '\n无法读取特征预览记录';
  }
}
export class Builds {
  private active = new Map<string, { run: BuildRun; controller: AbortController; done: Promise<void> }>();
  readonly runtime: Runtime;
  constructor(private store: Store, private history: History, private events: Events) { this.runtime = new Runtime(store.root); }
  private root(project: string, run?: string) {
    if (run !== undefined && !/^[a-f0-9-]{36}$/.test(run)) throw new HttpError(400, tr('构建编号无效', 'Invalid build ID'));
    return path.join(this.store.projectRoot(project), 'builds', run || '');
  }
  private workspace(project: string, run: string) {
    this.root(project, run);
    // Keep Python working directories short: relative file APIs on Windows can
    // still hit MAX_PATH even when Node accepts a namespaced long path.
    return path.join(this.store.root, 'build-work', run);
  }
  private async persist(project: string, run: BuildRun) { await jsonWrite(path.join(this.root(project, run.id), 'run.json'), run); this.events.emit(project, 'build_changed', { id: run.id }); }
  async list(project: string) {
    await this.store.project(project);
    const dirs = await fs.readdir(this.root(project)).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    const runs = await Promise.all(dirs.filter(id => /^[a-f0-9-]{36}$/.test(id)).map(async id => {
      try { return await this.readInProject(project, id); }
      catch (error) { if (error instanceof HttpError && error.status === 404) return null; throw error; }
    }));
    return runs.filter((run): run is BuildRun => run !== null).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async read(project: string, id: string, waitMs = 0): Promise<BuildRun & ParameterFeedback> {
    if (waitMs > 0 && this.active.get(project)?.run.id === id)
      await this.store.waitForWriter(project, AbortSignal.timeout(Math.min(waitMs, 8000)));
    await this.store.project(project);
    return this.readInProject(project, id);
  }
  private async readInProject(project: string, id: string) {
    const { archivedDesign: _archive, ...run } = await this.readStored(project, id);
    return run;
  }
  private async readStored(project: string, id: string): Promise<StoredRun> {
    const active = this.active.get(project);
    if (active?.run.id === id) {
      // Expose a terminal state only after its record is durable and its lock is released.
      if (!activeState(active.run)) await active.done;
      return structuredClone(active.run);
    }
    const run = await jsonRead<StoredRun | null>(path.join(this.root(project, id), 'run.json'), null);
    if (!run) throw new HttpError(404, tr('构建不存在', 'Build not found')); return run;
  }
  async recover() {
    for (const project of await this.store.records()) for (const run of await this.list(project.id)) if (activeState(run)) {
      run.state = 'interrupted'; run.error = '服务在构建期间中断；原项目未被构建产物覆盖，请重新构建'; run.finishedAt = new Date().toISOString(); await this.persist(project.id, run);
    }
  }
  /** Follow restored versions back to their origins. Older installations may
   * keep immutable snapshots but no run.json. Never mix in abandoned branches. */
  private async adjustedNames(project:string, source:string, releases:Awaited<ReturnType<History['publications']>>) {
    const names=new Set<string>(), sidecar=new Set<string>();
    const byId=new Map(releases.map((r,i)=>[r.id,i]));
    let newer:Map<string,number>|undefined, newerFile:Map<string,number>|undefined;
    for (let i=0;i<releases.length;i++) {
      const item=releases[i];
      if (item.primarySource!==source || !item.archive.startsWith('builds/')) break;
      if (item.restoredFrom) {
        const origin=byId.get(item.restoredFrom);
        if (origin===undefined || origin<=i) throw new HttpError(409,tr('恢复历史不完整','Incomplete restore history'));
        i=origin-1;
        continue;
      }
      if (newer || item.protectedParameters===undefined || item.protectedSidecar===undefined) {
        const snapshot=await this.history.revisionFiles(project,item.id);
        const values=async (file:string)=>new Map((snapshot.hash(file) ? declarations(file,await snapshot.file(file)) ?? [] : []).map(p=>[p.name,p.value]));
        const inputs=await values(source), params=await values(parameterPath(source));
        // The first legacy release can already contain slider edits with no earlier snapshot to compare.
        for (const edit of item.manualEdits ?? []) {
          if (!item.protectedParameters && inputs.get(edit.name)===edit.to) names.add(edit.name);
          if (!item.protectedSidecar && params.get(edit.name)===edit.to) sidecar.add(edit.name);
        }
        for (const [name,value] of inputs) if (newer?.has(name) && newer.get(name)!==value) names.add(name);
        for (const [name,value] of params) if (newerFile?.has(name) && newerFile.get(name)!==value) sidecar.add(name);
        newer=inputs; newerFile=params;
      }
      for (const name of item.protectedParameters ?? []) names.add(name);
      for (const name of item.protectedSidecar ?? []) sidecar.add(name);
      if (item.protectedParameters && item.protectedSidecar) break;
    }
    return {names,sidecar};
  }
  /** A failed digest precondition returns 412. Without an explicit engine, reuse the published entry's runtime. */
  async start(project: string, source: unknown, expectedSource: unknown, expectedParameters?: unknown, engine?: unknown, candidate?: string, target?: { partId?: string; baseRevision?: string | null; parameterEdit?: unknown; expectedSourceHash?: unknown; manualParameters?: unknown; parameterChanges?: unknown; manualRebuild?: boolean }, automatic?:ManualPublish) {
    if (engine !== undefined && engine !== 'cadflow' && engine !== 'gmsh') throw new HttpError(400, tr('构建引擎必须为 cadflow 或 gmsh', 'Build engine must be cadflow or gmsh'));
    const release = this.store.acquire(project, '构建');
    let dispatched = false;
    try {
      const record = await this.store.project(project); await this.history.recover(project);
      if (target?.partId !== undefined && target.partId !== record.partId) throw new HttpError(409, tr('零件已更换', 'The part has changed'));
      const expectedHash = target?.expectedSourceHash;
      if (expectedHash !== undefined && (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)
        || expectedSource !== undefined || !target?.partId || target.baseRevision === undefined))
        throw new HttpError(400, tr('请提供目标零件、基线修订和有效的源码摘要，省略源码原文', 'Provide the part, base revision and saved source digest, omitting the original text'));
      const creating = expectedSource === null && typeof candidate === 'string';
      if (typeof source !== 'string' || !/\.py$/i.test(source) || (!creating && expectedHash === undefined && typeof expectedSource !== 'string')) throw new HttpError(400, tr('请选择已保存的 Python 源码', 'Choose a saved Python source file'));
      if (foreignTopLevel(project).has(source.split(/[\\/]/)[0].toLowerCase())) throw new HttpError(409, tr('请在目标零件中构建源码', 'Build the source in its target part'));
      const file = await safePath(this.store.workspace(project), source, !creating);
      if (creating && (/^[.]|[\\/]|[ _-]v\d+\.py$/i.test(source) || (await fs.readdir(this.store.workspace(project))).some(n => /\.py$/i.test(n))))
        throw new HttpError(409, tr('请使用已有主入口或指定唯一的新源码文件名', 'Use the existing main entry or give a unique new source file name'));
      const stat = creating ? null : await fs.stat(file);
      if (stat && (!stat.isFile() || stat.size > 2 * 1024 * 1024)) throw new HttpError(413, tr('源码文件超过 2 MB', 'Source file exceeds 2 MB'));
      const bytes = creating ? null : await fs.readFile(file);
      const sourceHash = bytes ? digest(bytes) : '';
      if (expectedHash !== undefined && sourceHash !== expectedHash)
        throw new HttpError(412, tr('源码已变化，请重新读取并核对已保存的版本', 'The source has changed. Read and review the saved version again'));
      const saved = bytes && isUtf8(bytes) ? bytes.toString('utf8') : null;
      if (bytes && saved === null && (expectedHash === undefined || candidate !== undefined || target?.parameterEdit !== undefined))
        throw new HttpError(422, tr('源码不是 UTF-8，不能安全修改。仅可按摘要原样重建已保存的版本。', 'This entry is not UTF-8. Only a digest-pinned rebuild of the saved bytes is safe.'));
      if (expectedHash === undefined && saved !== expectedSource) {
        if (typeof expectedSource === 'string' && saved?.replace(/\r?\n$/, '') === expectedSource)
          throw new HttpError(409, tr('源码末尾换行符不一致（' + (saved.endsWith('\r\n') ? 'CRLF' : 'LF') + '），请重新读取已保存的版本', 'The final newline differs. Read the saved version again'));
        throw new HttpError(409, tr('源码已变化，请重新读取并核对已保存的版本', 'The source has changed. Read and review the saved version again'));
      }
      const parameters = creating ? { hash: null, document: null } : await new Parameters(this.store, this.history).read(project, source);
      if ((expectedParameters ?? null) !== parameters.hash) throw new HttpError(409, tr('参数已变化，请重新载入参数后构建', 'Parameters have changed; reload them before building'));
      const releases = await this.history.publications(project), current = releases[0];
      const baseRevision = current?.id ?? null;
      if (target?.baseRevision !== undefined && baseRevision !== target.baseRevision) throw new HttpError(409, tr('当前修订已变化', 'The current revision has changed'));
      if (current && current.primarySource !== source && (candidate !== undefined || expectedHash !== undefined))
        throw new HttpError(409, tr('请修改原主入口 ', 'Edit the original main entry ') + current.primarySource);
      // Restoring a publication keeps its archive but assigns a new request ID.
      const publishedRun = current?.primarySource === source && /^builds\/([a-f0-9-]{36})$/.exec(current.archive)?.[1];
      const prior = publishedRun && (engine === undefined || parameters.document)
        ? await this.read(project,publishedRun).catch(error=>{
          if (error instanceof HttpError && error.status===404) return undefined;
          throw error;
        }) : undefined;
      const selectedEngine = engine ?? prior?.engine ?? 'cadflow';
      const runtime = selectedEngine === 'gmsh'
        ? await jsonRead<{executable?: string}>(path.join(this.store.root, 'thermal-runtime.json'), {})
        : await this.runtime.config();
      const executable = runtime.executable;
      if (typeof executable !== 'string' || !executable || /[\0\r\n]/.test(executable) || (selectedEngine === 'gmsh' && !path.isAbsolute(executable))) throw new HttpError(422, tr('请先配置 Gmsh 热几何 Python 解释器的绝对路径', 'Configure the absolute path of the Gmsh thermal geometry Python interpreter first'));
      const run: BuildRun = { id: randomUUID(), source, sourceHash, baseRevision, executable, engine: selectedEngine, createdAt: new Date().toISOString(), state: 'preparing', log: '', truncated: false, artifacts: [] };
      if (target?.parameterEdit !== undefined) {
        const edit = target.parameterEdit;
        if (!edit || typeof edit !== 'object' || candidate !== undefined || saved === null
          || !('revision' in edit) || !('line' in edit) || !('name' in edit) || !('from' in edit) || !('to' in edit)
          || typeof edit.name !== 'string' || typeof edit.to !== 'number' || !Number.isFinite(edit.to))
          throw new HttpError(400, tr('请提供修订、特征行、参数名、原值和目标值', 'Provide the revision, feature line, parameter name, original value and target value'));
        if (!current || edit.revision !== current.id || source !== current.primarySource
          || !(await this.history.file(project, current.id, source)).equals(bytes!))
          throw new HttpError(409, tr('选区对应的源码或版本已变化，请重新定位', 'The source or version behind the selection has changed; locate it again'));
        const name = edit.name;
        if (current.sources.some(path => /\.py$/i.test(path) && path !== source))
          throw new ParameterEditError('PARAMETER_EDIT_MULTIPLE_SOURCES', tr('快捷修改仅支持单个 Python 源文件', 'Parameter shortcuts require a single Python source file'));
        if (parameters.document?.parameters.some(parameter => parameter.name.normalize('NFKC') === name))
          throw new ParameterEditError('PARAMETER_EDIT_SIDECAR', tr('参数文件中有同名参数，请先核对实际驱动来源', 'The parameter file declares the same name. Check which value drives the part'));
        const { nodes, parameterLinks } = await this.history.features(project, current.id);
        const matches = sourceParameters(saved).filter(p => p.name === name);
        if (matches.length !== 1)
          throw new ParameterEditError('PARAMETER_EDIT_BINDING', tr('找不到唯一的参数声明，请核对源码', 'The source must contain one editable declaration of the parameter'));
        if (matches[0].value !== edit.from)
          throw new HttpError(409, tr('参数原值已变化，请核对源码', 'The original parameter value has changed. Check the source'));
        if (matches[0].integer && (!Number.isSafeInteger(edit.to) || !Number.isSafeInteger(edit.from)))
          throw new ParameterEditError('PARAMETER_EDIT_INTEGER', tr('整数参数的原值和目标值都必须是安全整数', 'The original and target values of an integer parameter must be safe integers'));
        const uses = nodes.filter(n => n.source === source && n.kind === 'feature' && n.inputs.includes(name));
        if ('affectedLines' in edit) {
          const link = parameterLinks.find(p => p.source === source && p.name === name);
          const lines = edit.affectedLines;
          if (!Array.isArray(lines) || lines.length < 2 || !lines.every(Number.isSafeInteger))
            throw new HttpError(400, tr('affectedLines 需包含至少两个共享特征的行号', 'Provide at least two shared feature line numbers in affectedLines'));
          const selected = new Set(lines);
          if (!link || link.value !== edit.from)
            throw new ParameterEditError('PARAMETER_EDIT_BINDING', tr('无法确认共享参数的唯一声明', 'Cannot verify a single declaration for the shared parameter'));
          if (selected.size !== lines.length
            || selected.size !== link.features.length || !selected.has(edit.line)
            || !link.features.every(feature => selected.has(feature.line)))
            throw new HttpError(409, tr('请核对 features 中主入口的共享参数。affectedLines 须完整列出所有直接引用的特征行，不能重复，且须包含 line。', 'Review the shared parameter in features for the primary source. affectedLines must list every direct feature line once, including line.'));
        } else {
          if (uses.length !== 1 || uses[0].line !== edit.line)
            throw new HttpError(409, tr('参数共享或特征行不匹配。仅在需要联动全部特征时，核对 features 后提供 affectedLines。局部修改请提交完整 candidate。', 'Check the feature line. For a shared parameter, review features and supply affectedLines only to change all uses together. For a local change submit a complete candidate.'));
        }
        const { min, max } = matches[0];
        if ((min !== undefined && edit.to < min) || (max !== undefined && edit.to > max))
          throw new HttpError(400, tr('目标值超出参数范围', 'Target value is outside the parameter range'));
        await checkParameterUses(executable, file, sourceHash, name, matches[0].line + 1, uses.map(node => node.line));
        candidate = withSourceValues(saved, { [name]: edit.to });
      }
      if (candidate !== undefined) {
        if (typeof candidate === 'string' && expectedHash !== undefined && saved !== null && target?.parameterEdit === undefined)
          candidate = savedFormat(saved, candidate);
        if (typeof candidate !== 'string' || Buffer.byteLength(candidate) > 2_000_000) throw new HttpError(400, tr('候选源码无效', 'Invalid candidate source'));
        run.candidateHash = digest(Buffer.from(candidate));
        run.edits = parameterEdits(saved ?? '', candidate);
      }
      const {names:pinned,sidecar} = await this.adjustedNames(project,source,releases);
      if (target?.parameterChanges!==undefined && (expectedHash===undefined || target.parameterEdit!==undefined || candidate===undefined))
        throw new HttpError(400,tr('请使用已核对的源码摘要和完整候选提交参数变更','Parameter changes require a digest and complete candidate'));
      // Saving in the source drawer (or an older parameter editor) can precede
      // a failed build. Compare with the last committed input even for an AI
      // candidate, otherwise that candidate can erase newly saved dimensions.
      const savedEdits: NonNullable<BuildRun['manualEdits']> = [];
      if (current?.primarySource===source) {
        const files=await this.history.revisionFiles(project,current.id);
        if (saved!==null && current.sources.includes(source) && files.hash(source)!==sourceHash) {
          const previous=(await files.file(source)).toString('utf8');
          for (const edit of parameterEdits(previous,saved)) {
            pinned.add(edit.name);
            if (edit.from!==undefined) savedEdits.push(edit);
          }
        }
        if (parameters.document && files.hash(parameters.path)!==parameters.hash) {
          const previous=files.hash(parameters.path)
            ? declarations(parameters.path,await files.file(parameters.path)) : prior?.parameters?.values;
          const old=new Map(previous?.map(p=>[p.name,p.value]));
          for (const {name,label,value,unit} of parameters.document.parameters) {
            const from=old.get(name);
            if (from===value) continue;
            sidecar.add(name);
            if (from!==undefined) savedEdits.push({name,label,from,to:value,unit});
          }
        }
      }
      if (saved!==null && pinned.size) {
        const declared = new Set(sourceParameters(saved).map(p=>p.name));
        for (const name of pinned) if (!declared.has(name)) pinned.delete(name);
      }
      for (const name of sidecar) if (!parameters.document?.parameters.some(p=>p.name===name)) sidecar.delete(name);
      if (saved!==null && candidate!==undefined && target?.parameterEdit===undefined) {
        const edits=run.edits ?? [];
        let manual=false;
        if (expectedHash===undefined && (target===undefined || target.manualRebuild===true)
          && edits.length && edits.every(e=>e.from!==undefined)) {
          try { manual=withSourceValues(saved,Object.fromEntries(edits.map(e=>[e.name,e.to])))===candidate; }
          catch (error) { throw new HttpError(400,(error as Error).message); }
        }
        if (manual) {
          await checkManualDimensions(executable,saved,candidate,new Set(),[],edits);
          run.manualEdits=edits;
          for (const edit of edits) pinned.add(edit.name);
        } else {
          if (target?.manualRebuild) throw new HttpError(400,tr('手动重建只允许调整参数','Manual rebuild accepts only slider changes'));
          await checkManualDimensions(executable,saved,candidate,pinned,[...sidecar],target?.parameterChanges);
        }
      } else if (target?.parameterEdit!==undefined) {
        for (const edit of run.edits ?? []) pinned.add(edit.name);
      }
      run.protectedParameters=[...pinned];
      let stagedParameters: Buffer | undefined;
      if (target?.manualParameters !== undefined) {
        if (candidate !== undefined || target.parameterEdit !== undefined || expectedHash !== undefined || !parameters.document ||
            !parameters.hash || !target.partId || target.baseRevision === undefined)
          throw new HttpError(400,tr('请用当前零件及修订单独提交参数文件调整','Submit parameter changes separately for the current part and revision'));
        const old = new Map(parameters.document.parameters.map(p => [p.name,p.value]));
        let adjusted;
        try { adjusted = withParameterValues(parameters.document,target.manualParameters); }
        catch (error) { throw new HttpError(422,(error as Error).message); }
        run.manualEdits = adjusted.parameters.flatMap(({name,label,value,unit}) => {
          const from = old.get(name);
          return from === undefined || from === value ? [] : [{name,label,from,to:value,unit}];
        });
        if (!run.manualEdits.length) throw new HttpError(409,tr('参数未变化','The parameters have not changed'));
        stagedParameters = Buffer.from(JSON.stringify(adjusted,null,2));
        if (stagedParameters.length > 256000) throw new HttpError(413,tr('参数文件过大','Parameter file too large'));
        run.baseParameterHash = parameters.hash;
        run.parameters = {path:parameters.path,hash:digest(stagedParameters),values:adjusted.parameters.map(({name,value,unit})=>({name,value,unit}))};
        for (const edit of run.manualEdits) sidecar.add(edit.name);
      }
      run.protectedSidecar=[...sidecar];
      if (!stagedParameters && parameters.document && parameters.hash) run.parameters = { path: parameters.path, hash: parameters.hash, values: parameters.document.parameters.map(({ name, value, unit }) => ({ name, value, unit })) };
      if (target?.manualRebuild && (!target.partId || target.baseRevision===undefined ||
          expectedHash!==undefined || !run.manualEdits?.length || (!stagedParameters && !run.candidateHash)))
        throw new HttpError(400,tr('手动重建需要已选零件、当前修订及参数变更','A manual rebuild needs the selected part, revision and parameter edits'));
      if (savedEdits.length) {
        // Report a saved edit once. For another slider move before the first
        // publication, keep the original baseline and final value together.
        const combined=new Map(savedEdits.map(edit=>[edit.name,edit]));
        for (const edit of run.manualEdits ?? []) {
          const first=combined.get(edit.name);
          combined.set(edit.name,first ? {...edit,from:first.from} : edit);
        }
        run.manualEdits=[...combined.values()].filter(edit=>edit.from!==edit.to);
      }
      await this.persist(project, run);
      const controller = new AbortController();
      const done = outsideRequest(() => Promise.resolve().then(() => this.execute(project, run, controller.signal, candidate, target?.parameterEdit !== undefined, stagedParameters,
        target?.manualRebuild ? automatic : undefined))).finally(() => { this.active.delete(project); release(); this.events.emit(project, 'build_changed', { id: run.id }); });
      this.active.set(project, { run, controller, done }); dispatched = true;
      void done.catch(error => console.error('构建记录保存失败：', (error as Error).message));
      return structuredClone(run);
    } finally { if (!dispatched) release(); }
  }
  private async execute(project: string, run: BuildRun, signal: AbortSignal, candidate: string | undefined, parameterEdit: boolean, stagedParameters?: Buffer, automatic?:ManualPublish) {
    try {
      const before = await this.history.snapshot(project, `构建 ${run.source} 前`); run.revision = before.id;
      const workspace = this.workspace(project, run.id);
      const originals = new Map((await this.history.materialize(project, before.id, workspace, signal)).map(e => [e.path, e.hash]));
      if ((originals.get(run.source) ?? '') !== run.sourceHash) throw new Error('源码在构建准备期间发生变化，请重试');
      if (parameterEdit && [...originals.keys()].some(name => name !== run.source && /\.py$/i.test(name) && !/^(builds|parametric)\//.test(name)))
        throw new Error('PARAMETER_EDIT_MULTIPLE_SOURCES: ' + tr('构建快照中还有其他 Python 源码，请核对后提交完整 candidate', 'The build snapshot includes other Python sources. Review them before submitting a complete candidate'));
      if ((originals.get(parameterPath(run.source)) ?? null) !== (run.baseParameterHash ?? run.parameters?.hash ?? null)) throw new Error('参数在构建准备期间发生变化，请重新载入后重试');
      if (stagedParameters && run.parameters) {
        await fs.writeFile(await safePath(workspace,run.parameters.path),stagedParameters);
        originals.set(run.parameters.path,run.parameters.hash);
      }
      signal.throwIfAborted(); run.state = 'running'; await this.persist(project, run);
      const entry = await safePath(workspace, run.source, !!run.sourceHash);
      if (candidate !== undefined) {
        await fs.writeFile(entry, candidate);
        originals.set(run.source, run.candidateHash!);
      }
      for (const name of (await this.history.publications(project))[0]?.formats ?? []) {
        await fs.rm(await safePath(workspace, name, false), { force: true });
        originals.delete(name);
      }
      const source = candidate ?? await fs.readFile(entry, 'utf8');
      const trace = run.engine === 'cadflow' && /\b(?:import|from)\s+cadflow\b/.test(source);
      const controls = sourceParameters(source);
      if (trace) {
        const declared = controls.map(({ name, value, unit, label, line }) => ({ name, value, unit, label, line }));
        const file = await safePath(workspace, '.cadflow-preview/inputs.json', false);
        await jsonWrite(file, { declared, parameters: run.parameters?.values ?? [] });
      }
      const receipt = path.join(this.root(project,run.id),'capture.json');
      const result = await runProcess(run.executable, trace ? ['-u', '-B', launcher, '--capture-receipt', receipt, entry] : ['-u', entry], {
        cwd: workspace, signal, timeout: 10 * 60 * 1000, output: text => appendBuildLog(run, text),
      });
      run.exitCode = result.code;
      if (signal.aborted) throw new Error('构建已取消');
      if (result.timedOut) throw new Error('构建超过 10 分钟，已终止');
      if (result.code !== 0) throw new Error(`脚本退出码 ${result.code}；请查看日志`);
      let total = 0, files = 0;
      const scan = async (dir: string, depth: number) => {
        signal.throwIfAborted(); if (depth > 32) throw new Error('构建产物目录过深');
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.') || ['node_modules', 'venv', '__pycache__'].includes(entry.name)) continue;
          if (entry.isSymbolicLink()) throw new Error('构建产物包含符号链接，拒绝发布');
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) { await scan(file, depth + 1); continue; }
          if (!entry.isFile()) throw new Error('构建产物包含特殊文件');
          const stat = await fs.stat(file); total += stat.size;
          if (++files > 10000 || stat.size > 128 * 1024 * 1024 || total > 2 * 1024 ** 3) throw new Error('构建目录超过容量限制');
          const bytes = await fs.readFile(file), hash = digest(bytes), relative = path.relative(workspace, file).split(path.sep).join('/');
          if (originals.get(relative) === hash) continue;
          // gmsh writes a header-only STEP without error when the OCC model was not synchronized; CATIA then opens an empty part.
          if (/\.(step|stp)$/i.test(entry.name) && !stepGeometry.test(bytes.toString('latin1'))) throw new Error(`${relative} 不含任何实体、曲面或曲线（gmsh 需在 gmsh.write 之前调用 gmsh.model.occ.synchronize()）`);
          run.artifacts.push({ path: relative, size: stat.size, hash });
        }
      };
      await scan(workspace, 0); signal.throwIfAborted();
      if (digest(await fs.readFile(entry)) !== originals.get(run.source)) throw new Error('构建修改了主入口，拒绝发布');
      if (run.parameters && digest(await fs.readFile(await safePath(workspace,run.parameters.path))) !== run.parameters.hash)
        throw new Error(tr('构建修改了参数文件，拒绝发布','Build changed the parameter file. Publication refused.'));
      // Sidecar values can override source declarations independently.
      if (controls.length && !run.parameters) {
        await parameterFeedback(run, entry, controls, signal).catch(error => {
          if (!signal.aborted) console.warn('Cannot check entry parameter references', run.id, (error as Error).message);
        });
        signal.throwIfAborted();
      }
      run.state = 'succeeded';
      if (trace) run.featurePreview = await previewNames(workspace, run);
      const steps = run.artifacts.filter(a => /\.(step|stp)$/i.test(a.path));
      if (trace && steps.length) {
        // Each optional sidecar is bound to both the path and the file's content.
        // Never treat an individual part's final solid count as an assembly total.
        const items: NonNullable<BuildRun['geometryByStep']>['items'] = [];
        let bytes = 0;
        for (const step of steps.slice(0, 32)) {
          const observations = await readObservations(workspace, step).catch(() => undefined);
          if (!observations) continue;
          if (steps.length === 1) {
            run.geometryObservations = observations;
            break;
          }
          const item = {stepPath: step.path, sha256: step.hash, observations};
          bytes += Buffer.byteLength(JSON.stringify(item));
          if (bytes > 12 * 1024) break;
          items.push(item);
          if (items.length === 4) break;
        }
        if (items.length) run.geometryByStep = {total: steps.length, items};
      }
      if (run.engine === 'cadflow' && steps.length === 1) {
        try {
          const preview = await previewDesign(workspace, steps[0].hash, run.engine);
          run.designFeedback = {stage:'build', ...designSummary(preview.design_status!, preview.design_record, run.edits)};
          const omitted = bridgeOmissions(preview.trim,preview.claim);
          if (omitted.length && preview.design_record && preview.payload && await receiptMatches(receipt,steps[0].path,preview.payload)) {
            const retained = captureFields(preview.claim && typeof preview.claim==='object' ? preview.claim : undefined);
            run.designFeedback.status = 'partial';
            run.designFeedback.capture = captureFeedback(steps[0].path,steps[0].hash,retained,omitted);
          }
        } catch {
          // Optional feedback must not turn a successful geometry build into a failure.
          run.designFeedback = {stage:'build', status:'unavailable'};
        }
      }
      // An inspector rebuild has no separate review step. Keep the part locked
      // through publication, including while the webview waits for the next poll.
      if (automatic) {
        signal.throwIfAborted();
        // Geometry has already succeeded. Publish may need a model choice
        // or overwrite confirmation. The UI resumes the same run via /publish.
        try {
          await this.publishLocked(project,run,false,{baseRevision:run.baseRevision},undefined,automatic.recordsFor,automatic.submittingSlider);
        } catch (error) {
          if (!(error instanceof HttpError && error.status===409))
            console.warn('Manual publication needs a receipt check',run.id,(error as NodeJS.ErrnoException).code);
        }
        if (run.publishedRevision) {
          try { automatic.changed(project); }
          catch { console.warn('Cannot notify clients of manual publication',run.id); }
        }
      }
    } catch (error) { run.state = signal.aborted ? 'cancelled' : 'failed'; run.error = (error as Error).message; run.artifacts = []; }
    finally { run.finishedAt = new Date().toISOString(); await this.persist(project, run); }
  }
  async cancel(project: string, id: string) {
    const run = await this.read(project, id), active = this.active.get(project);
    if (active?.run.id === id) { active.controller.abort(); await active.done; }
    return this.read(project, run.id);
  }
  async preview(project: string, id: string, index: number) {
    const run = await this.read(project, id);
    if (run.state !== 'succeeded' || !Number.isInteger(index) || !run.featurePreview?.[index]) throw new HttpError(404, tr('没有此特征预览', 'No such feature preview'));
    const file = await safePath(this.workspace(project, id), `.cadflow-preview/${index}.stl`);
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new HttpError(413, tr('预览帧无效', 'Invalid preview frame'));
    const bytes = await fs.readFile(file);
    if (bytes.length < 84 || bytes.readUInt32LE(80) * 50 + 84 !== bytes.length) throw new HttpError(422, tr('预览网格无效', 'Invalid preview mesh'));
    return bytes;
  }
  /** Read optional display names for the exact STEP just verified by file().
   * Missing means anonymous, null means the named export could not be resolved. */
  async componentNames(project: string, id: string, stepPath: string, hash: string, count: number): Promise<string[] | null | undefined> {
    try {
      const file = await safePath(this.workspace(project, id), `.cadflow-preview/${hash}.components.json`);
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > 512 * 1024) return null;
      const data = JSON.parse(await fs.readFile(file, 'utf8'));
      if (data?.source_sha256 !== hash || data.stepPath !== stepPath || data.status === 'unresolved'
        || !Array.isArray(data.names) || !count || data.names.length !== count
        || !data.names.every((name: unknown) => typeof name === 'string' && name.length <= 256 && name.trim() && !/[\u0000-\u001f]/.test(name))) return null;
      return data.names;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }
  async file(project: string, id: string, relative: string) {
    return this.artifactFile(project,await this.read(project,id),relative);
  }
  private async artifactFile(project:string, run:BuildRun, relative:string) {
    const id=run.id, artifact = run.artifacts.find(a => a.path === relative);
    if (run.state !== 'succeeded' || !artifact) throw new HttpError(404, tr('没有可下载的成功产物', 'No successful artifact to download'));
    const file = await safePath(this.workspace(project, id), relative), stat = await fs.stat(file);
    if (!stat.isFile() || stat.size !== artifact.size || stat.size > 128 * 1024 * 1024) throw new HttpError(409, tr('构建产物已变化', 'The build artifact has changed'));
    const bytes = await fs.readFile(file); if (digest(bytes) !== artifact.hash) throw new HttpError(409, tr('构建产物已变化', 'The build artifact has changed')); return bytes;
  }
  async publish(project: string, id: string, archiveOnly = false, scope?: PublishScope, inspection?: CadInspectionJob, recordsFor?: ManualPublish['recordsFor']) {
    const release = this.store.acquire(project);
    try {
      await this.history.recover(project);
      await this.store.project(project);
      return await this.publishLocked(project,await this.readStored(project,id),archiveOnly,scope,inspection,recordsFor);
    } finally { release(); }
  }
  private async publishLocked(project:string,run:StoredRun,archiveOnly:boolean,scope?:PublishScope,inspection?:CadInspectionJob,recordsFor?:ManualPublish['recordsFor'],submittingSlider?:string) {
    const id=run.id;
    let staging: string | undefined;
    try {
      if (scope?.partId !== undefined && scope.partId !== (await this.store.project(project)).partId) throw new HttpError(409, tr('零件已更换', 'The part has changed'));
      if (scope?.baseRevision !== undefined && scope.baseRevision !== run.baseRevision) throw new HttpError(409, tr('构建基线与修改目标不符', 'The build baseline does not match the edit target'));
      if (run.state !== 'succeeded' || !run.artifacts.length) throw new HttpError(409, tr('构建没有可保存的成功产物', 'The build has no successful artifacts to save'));
      const steps = run.artifacts.map(a => a.path).filter(name => /\.(step|stp)$/i.test(name));
      if (!archiveOnly && steps.length > 1 && !run.publishedRevision && !steps.includes(scope?.primaryModel ?? ''))
        throw Object.assign(new HttpError(409, tr('请选择主 STEP 模型', 'Choose the main STEP model')), { models: steps });
      const model = steps.length === 1 ? steps[0] : scope?.primaryModel;
      const modelHash = run.artifacts.find(a => a.path === model)?.hash;
      if (!archiveOnly && model && modelHash && recordsFor && !run.publishedRevision)
        requireResolvedChecks(await recordsFor(project, id), id, model, modelHash);
      const checked = inspection && checkedPublication(inspection, id, model, modelHash);
      const prefix = `builds/${id}`, target = await safePath(this.store.workspace(project), prefix, false);
      if (run.artifacts.some(a => a.path === 'studio-build-manifest.json')) throw new HttpError(409, tr('构建产物使用了保留的 studio-build-manifest.json 文件名', 'A build artifact uses the reserved file name studio-build-manifest.json'));
      if (run.artifacts.some(a => a.path.split('/')[0].toLowerCase() === DESIGN_ARCHIVE_FILE))
        throw new HttpError(409, tr('构建产物使用了保留文件名 ' + DESIGN_ARCHIVE_FILE, 'A build artifact uses the reserved file name ' + DESIGN_ARCHIVE_FILE));
      const snapshotOnly = archiveOnly || (!run.candidateHash && !run.baseParameterHash && !run.artifacts.some(a => /\.(step|stp|fcstd|scadpkg|stl|glb|obj)$/i.test(a.path)));
      const feedbackEligible = !snapshotOnly && run.engine === 'cadflow' && steps.length === 1;
      const receipt = (): BuildReceipt => snapshotOnly ? { path: prefix } : {
        path: prefix, revision: run.publishedRevision, primarySource: run.source,
        ...(run.unreferencedParameters && {unreferencedParameters: run.unreferencedParameters}),
        ...(run.archivedDesign && (feedbackEligible || run.archivedDesign.feedback.capture) &&
          {designFeedback: {stage:'published' as const, ...run.archivedDesign.feedback}}),
      };
      const finalize = async () => {
        await this.store.touch(project);
        if (snapshotOnly) {
          delete run.archivedDesign;
          run.publishedRevision = (await this.history.snapshot(project, '归档构建产物 ' + run.source)).id;
          await this.persist(project, run);
          this.events.emit(project, 'artifacts_changed', {});
          return receipt();
        }
        const previous = (await this.history.publications(project))[0];
        if (previous && !previous.archive.startsWith('parametric/') && previous.primarySource !== run.source)
          throw new HttpError(409, tr('请使用原主入口 ' + previous.primarySource + ' 或明确派生零件', 'Use the original main entry ' + previous.primarySource + ' or explicitly derive a new part'));
        if (/^(builds|parametric\/exports)\//i.test(run.source)) throw new HttpError(409, tr('归档源码不能作为主入口', 'Archived source cannot be the main entry'));
        const outputs = new Map<string, Buffer>(), edits = new Map<string, Buffer>();
        const stem = path.posix.basename(run.source, path.posix.extname(run.source));
        for (const artifact of run.artifacts) {
          if (steps.length > 1 && steps.includes(artifact.path) && artifact.path !== scope?.primaryModel) continue;
          if (!/\.(step|stp|fcstd|scadpkg|stl|glb|obj)$/i.test(artifact.path)) continue;
          const ext = path.extname(artifact.path).toLowerCase().replace('.stp', '.step').replace('.fcstd', '.FCStd');
          const name = stem + ext;
          if (outputs.has(name)) throw new HttpError(409, tr('多个同格式模型，请明确主模型后发布', 'Several models share a format; choose the main model before publishing'));
          const bytes = await fs.readFile(await safePath(target, artifact.path));
          if (digest(bytes) !== artifact.hash) throw new HttpError(409, tr('归档产物已变化', 'The archived artifact has changed'));
          outputs.set(name, bytes);
        }
        if (run.candidateHash) {
          const bytes = await fs.readFile(await safePath(this.workspace(project, id), run.source));
          if (digest(bytes) !== run.candidateHash || !outputs.size) throw new HttpError(409, tr('候选源码已变化或缺少模型', 'The candidate source has changed or has no model'));
          edits.set(run.source, bytes);
        }
        if (run.baseParameterHash) {
          if (!run.parameters || run.parameters.path !== parameterPath(run.source) || !outputs.size)
            throw new HttpError(409,tr('参数重建缺少参数文件或模型','Parameter rebuild is missing its file or model'));
          const bytes = await fs.readFile(await safePath(this.workspace(project,id),run.parameters.path));
          if (digest(bytes) !== run.parameters.hash)
            throw new HttpError(409,tr('构建副本中的参数已变化，请重新构建','Staged parameters changed. Rebuild first.'));
          edits.set(run.parameters.path,bytes);
        }
        const sources = await this.history.sourcePaths(project, run.revision!, parameterPath(run.source));
        if (!run.sourceHash) sources.push(run.source);
        const publication = await this.history.publish(project, { requestId: id, primarySource: run.source, sources, archive: prefix, reviewRows: scope?.reviewRows, inspection: checked, manualEdits: run.manualEdits, protectedParameters: run.protectedParameters, protectedSidecar: run.protectedSidecar }, outputs, run.baseRevision ?? null, edits, async () => {
          const { changes } = await this.history.compare(project, run.revision!);
          if (changes.some(c => sources.includes(c.path) || c.path === parameterPath(run.source) || (/\.py$/i.test(c.path) && !/^(builds|parametric)\//.test(c.path))))
            throw new HttpError(409, tr('构建后源码或参数已变化，请重新构建', 'The source or parameters changed after the build; rebuild'));
        }, scope?.confirmFiles, scope?.relationPin, undefined, submittingSlider);
        run.publishedRevision = publication.id;
        // History.publish verifies the STEP but returns no archive hashes. Confirmation
        // retries can freeze a user-edited manifest or archive. Check both against the revision index.
        if (run.archivedDesign) {
          try {
            const files = await this.history.revisionFiles(project, publication.id);
            if (files.hash(prefix+'/studio-build-manifest.json') !== run.archivedDesign.manifestHash ||
                (run.archivedDesign.archiveHash && files.hash(prefix+'/'+DESIGN_ARCHIVE_FILE) !== run.archivedDesign.archiveHash))
              delete run.archivedDesign;
          } catch (error) {
            // Publication is already committed. An unreadable index leaves no evidence
            // for the advisory, so omit it and preserve the successful receipt.
            delete run.archivedDesign;
            console.warn('Cannot verify published design feedback', publication.id, (error as NodeJS.ErrnoException).code);
          }
        }
        await this.persist(project, run);
        // Clients show the published CAD (STEP first) without the user picking it from the file list.
        const model = run.artifacts.find(a => /\.(step|stp)$/i.test(a.path)) ?? run.artifacts.find(a => supportedModels.test(a.path) && !/\.zip$/i.test(a.path));
        this.events.emit(project, 'artifacts_changed', model ? { open: publication.formats.find(f => /\.step$/i.test(f)) ?? publication.formats[0] ?? `${prefix}/${model.path}` } : {});
        return receipt();
      };
      if (run.published) {
        if (run.publishedRevision) return receipt();
        // Confirmation covers output files. Even identical STEP bytes can have different launcher receipts.
        if (!snapshotOnly && run.archivedDesign?.primaryModel && run.archivedDesign.primaryModel!==model)
          throw new HttpError(409,tr('请使用原先选择的主 STEP','Use the originally selected primary STEP'));
        return await finalize();
      }
      try { await fs.access(target); throw new HttpError(409, tr('目标目录已存在，保留已有成果', 'The target folder already exists; existing results are kept')); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      staging = await fs.mkdtemp(path.join(this.root(project,id),'publish-'));
      for (const artifact of run.artifacts) {
        const bytes = await this.artifactFile(project, run, artifact.path), file = await safePath(staging, artifact.path, false);
        await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes);
      }
      const preview: PreviewDesign = modelHash && /^[a-f0-9]{64}$/.test(modelHash)
        ? await previewDesign(this.workspace(project,id), modelHash, run.engine)
        : {design_status:run.engine==='cadflow' ? 'missing' : undefined};
      const {native_tree, design_record, design_status, claim, payload} = preview;
      let design_capture;
      const bridgeTrim:CaptureField[] = [];
      const legacyGrid = design_record && run.engine === 'cadflow' && claim === undefined
        ? withholdDerivedGridRules(design_record) : undefined;
      let declaredInputs = false;
      if (model && design_record && payload && run.engine === 'cadflow' && (claim !== undefined || legacyGrid?.affected.size)) {
        const entry = await safePath(this.workspace(project,id),run.source,false);
        let source:Buffer|undefined = await fs.readFile(entry).catch(error=>{
          if (error.code !== 'ENOENT' || run.candidateHash) throw error;
          return undefined;
        });
        let pinned = source && digest(source) === (run.candidateHash ?? run.sourceHash);
        if (!source || (legacyGrid && !run.candidateHash && !pinned)) {
          source = await this.history.file(project,run.revision!,run.source);
          pinned = digest(source) === run.sourceHash;
        }
        const declared = pinned ? sourceParameters(source.toString('utf8')) : [];
        declaredInputs = declared.length > 0;
        if (pinned && claim !== undefined)
          design_capture = await verifiedCapture(path.join(this.root(project,id),'capture.json'),model,payload,
            claim,design_record,declared,run.parameters?.values,
            !snapshotOnly && !run.parameters && design_status==='captured' && isUtf8(source) ? modelHash : undefined,bridgeTrim);
      }
      // Only script declarations enable automatic dependencies. Sidecar values
      // alone can belong to an explicit graph. A rejected claim still fails closed.
      const publishedDesign = design_record && !design_capture && (claim !== undefined || declaredInputs)
        ? (legacyGrid ?? withholdDerivedGridRules(design_record)).record : design_record;
      const manifest={native_tree,design_record:publishedDesign,design_capture,design_status,source_sha256:modelHash,id,source:run.source,sourceHash:run.candidateHash ?? run.sourceHash,
        parameters:run.parameters,executable:run.executable,engine:run.engine,revision:run.revision,createdAt:run.createdAt,artifacts:run.artifacts};
      // Staging is private until the directory rename. Avoid doubling a valid record with indentation.
      const originalFields = [...bridgeTrim,...captureFields(design_capture)];
      let encoded=encodePublication(manifest,design_capture,bridgeTrim);
      let encodedBytes = Buffer.byteLength(encoded);
      const oversized = encodedBytes > DESIGN_MAX_BYTES;
      const retained = oversized ? [] : captureFields(manifest.design_capture);
      const omitted = originalFields.filter(key=>!retained.includes(key));
      const capture = !snapshotOnly && model && modelHash && omitted.length
        ? captureFeedback(model,modelHash,retained,omitted) : undefined;
      if (oversized && (native_tree || design_record)) {
        encoded=JSON.stringify({...manifest,native_tree:undefined,design_record:undefined,design_capture:undefined,design_status:'too-large',
          trim:capture?.omitted.join(',')});
        encodedBytes = Buffer.byteLength(encoded);
      }
      if (encodedBytes > DESIGN_MAX_BYTES)
        throw new HttpError(413,tr('构建记录超过 64 MiB','Build record exceeds 64 MiB'));
      const manifestBytes = await storePublication(staging,encoded);
      const selectedStock = steps.length>1 && !oversized && design_capture &&
        ('prism_stock' in design_capture || (!design_capture.parameters.length && 'stock' in design_capture));
      const selectedPatterns = steps.length>1 && !oversized && design_capture?.patterns;
      if (design_status && (feedbackEligible || selectedStock || selectedPatterns || capture)) run.archivedDesign = {
        manifestHash:digest(manifestBytes), ...((selectedStock || selectedPatterns || (steps.length>1 && capture)) && {primaryModel:model}),
        archiveHash:encodedBytes > DESIGN_INLINE_BYTES ? JSON.parse(manifestBytes.toString()).design_archive.sha256 : undefined,
        feedback:{...designSummary(oversized ? 'too-large' : design_status, design_record, run.edits),
          ...(capture && {status:oversized ? 'too-large' : 'partial',capture})},
      };
      await fs.writeFile(path.join(staging,'studio-build-manifest.json'),manifestBytes,{mode:0o600});
      await this.history.snapshot(project, '保存构建产物前');
      await fs.mkdir(path.dirname(target), { recursive: true }); await fs.rename(staging, target);
      staging = undefined;
      run.published = prefix; await this.persist(project, run);
      return await finalize();
    } finally {
      if (staging) await fs.rm(staging,{recursive:true,force:true});
    }
  }
  async dispose() { for (const active of this.active.values()) active.controller.abort(); await Promise.allSettled([...this.active.values()].map(a => a.done)); }
}
