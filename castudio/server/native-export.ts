import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { safePath, HttpError } from './storage.js';
import { tr } from '../shared/i18n.js';

const run = promisify(execFile);
const resources = fileURLToPath(new URL('../resources/parametric/', import.meta.url));
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const ps = ['-NoProfile', '-NonInteractive', '-NoLogo'];
const catia = [...ps, '-File', path.join(resources, 'catia.ps1')];
const probeOptions = { windowsHide: true, timeout: 8000 };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function freecad() {
  if (process.platform !== 'win32') return;
  // Resolve the registered installer, never a project-supplied PATH or command.
  const script = [
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
    "Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\FreeCAD*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\FreeCAD*' -ErrorAction SilentlyContinue",
    "| Where-Object { $_.Publisher -eq 'FreeCAD Team' -and $_.DisplayIcon -match 'FreeCAD\\.exe$' }",
    '| Sort-Object DisplayVersion -Descending | ForEach-Object { $_.DisplayIcon }',
  ];
  const {stdout} = await run(powershell, [...ps, '-Command', script[0]+'; '+script.slice(1).join(' ')], probeOptions);
  for (const icon of stdout.trim().split(/\r?\n/)) {
    if (!/^[a-z]:\\/i.test(icon)) continue;
    const exe = path.join(path.dirname(icon),'FreeCADCmd.exe');
    if ((await fs.stat(exe).catch(() => null))?.isFile()) return exe;
  }
}

async function activeCatia() {
  if (process.platform !== 'win32') return false;
  const {stdout} = await run(powershell,catia,probeOptions);
  return stdout.trim() === 'ready';
}

// Fast path for the unchanged bundled template, including older installations.
export async function plateSpec(root: string, source: string, bytes: Buffer, archive?: string) {
  // The export menu shows the published STEP under its part name. The template
  // record stays in the publication archive. Always verify the selected bytes.
  if (archive && /^parametric\/exports\/[^/]+$/.test(archive)) source = archive + '/plate.step';
  if (!/^parametric\/exports\/[^/]+\/plate\.step$/i.test(source)) return;
  const file = await safePath(root,source.replace(/\.step$/i,'.build.json'),false);
  const record = await fs.readFile(file,'utf8').then(text => JSON.parse(text), e => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (!record) return;
  if (record.source_sha256 !== digest(bytes) || record.notebook_sha256 !== digest(await fs.readFile(path.join(resources,'templates/plate.py')))) return;
  const {LENGTH,WIDTH,THICKNESS,HOLE_ROWS,HOLE_COLUMNS,HOLE_MARGIN,HOLE_DIAMETER} = record.parameters;
  if (![LENGTH,WIDTH,THICKNESS,HOLE_MARGIN,HOLE_DIAMETER].every(n => Number.isFinite(n) && n>0 && n<=10000)
      || ![HOLE_ROWS,HOLE_COLUMNS].every(n => Number.isInteger(n) && n>=0 && n<=8)) return;
  if (record.template !== 'plate' || record.schema_version !== 1) return;
  if (HOLE_ROWS && HOLE_COLUMNS && (HOLE_MARGIN <= HOLE_DIAMETER/2 || HOLE_MARGIN >= Math.min(LENGTH, WIDTH)/2
      || LENGTH-2*HOLE_MARGIN <= HOLE_DIAMETER*(HOLE_COLUMNS-1)
      || WIDTH-2*HOLE_MARGIN <= HOLE_DIAMETER*(HOLE_ROWS-1))) return;
  const volume = (LENGTH*WIDTH - HOLE_ROWS*HOLE_COLUMNS*Math.PI*(HOLE_DIAMETER/2)**2)*THICKNESS;
  if (!Number.isFinite(record.volume_mm3) || Math.abs(volume - record.volume_mm3) > volume*1e-5) return;
  const points = [];
  const coord = (size:number,count:number,i:number) => count===1 ? 0 : (size-2*HOLE_MARGIN)*(i/(count-1)-0.5);
  for (let j=0;j<HOLE_ROWS;j++) for (let i=0;i<HOLE_COLUMNS;i++) {
    points.push({row:j+1,column:i+1,x:coord(LENGTH,HOLE_COLUMNS,i),y:coord(WIDTH,HOLE_ROWS,j)});
  }
  return {LENGTH,WIDTH,THICKNESS,HOLE_DIAMETER,points};
}

type Primitive = {op:'box'|'cylinder', dims:number[], axis:number[], base:number[], label:string};
type Operation = {op:'cut'|'union', inputs:number[], label:string};
type Node = Primitive | Operation;

// Project records are untrusted. Only copy bounded numeric data and plain labels.
export function validateTree(tree:any): Node[] | undefined {
  const list = tree?.nodes;
  if (tree?.version!==1 || !Array.isArray(list) || !list.length || list.length>256) return;
  const vector = (v:any,n:number) => Array.isArray(v) && v.length===n && v.every((x:number)=>Number.isFinite(x) && Math.abs(x)<=1e6);
  const nodes:Node[] = [], used = new Set<number>();
  let edges = 0;
  for (const node of list) {
    const {op,dims,axis,base,inputs} = node ?? {};
    const label = typeof node?.label==='string' && /^[\p{L}\p{N}_]{1,48}$/u.test(node.label) ? node.label : '';
    if (op==='box' || op==='cylinder') {
      if (!vector(dims,op==='box'?3:2) || dims.some((x:number)=>x<1e-6) ||
          !vector(base,3) || !vector(axis,3) || Math.hypot(...axis)<1e-8) return;
      nodes.push({op,dims,base,axis,label});
    } else if (op==='cut' || op==='union') {
      if (!Array.isArray(inputs) || inputs.length<2 || (edges+=inputs.length)>512) return;
      for (const i of inputs) {
        if (!Number.isInteger(i) || i<0 || i>=nodes.length) return;
        used.add(i);
      }
      nodes.push({op,inputs,label});
    } else return;
  }
  if (used.size===nodes.length-1) return nodes;
}

async function historyRecord(root:string,source:string,bytes:Buffer,archive?:string) {
  const folder = archive ?? path.posix.dirname(source);
  const files = /^builds\/[a-f0-9-]{36}$/.test(folder) ? ['studio-build-manifest.json']
    : /^parametric\/exports\/[a-zA-Z0-9_-]+$/.test(folder) ? ['blank.build.json','plate.build.json','cylinder.build.json'] : [];
  for (const name of files) {
    try {
      const file = await safePath(root,folder+'/'+name);
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size>1024*1024) continue;
      const record = JSON.parse(await fs.readFile(file,'utf8'));
      if (record.source_sha256===digest(bytes) && record.native_tree?.version===1) return record.native_tree;
    } catch { /* Legacy publications may have no matching build record. */ }
  }
}

export function surfaceSpec(surface:any) {
  const point = (v:any)=>Array.isArray(v) && v.length===3 && v.every(x=>Number.isFinite(x) && Math.abs(x)<=1e6);
  const {op,curves}=surface ?? {};
  if (!Array.isArray(curves) || curves.length<2 || curves.length>32 ||
    !(op==='loft' || (op==='sweep' && curves.length===2))) return;
  const profiles=[];
  for (const curve of curves) {
    const {kind,center,radius,points}=curve ?? {};
    if (kind==='circle' && point(center) && Number.isFinite(radius) && radius>1e-6 && radius<=1e6)
      profiles.push({kind,center,radius});
    else if (Array.isArray(points) && points.every(point) && ((kind==='line' && points.length===2)
      || (kind==='spline' && points.length>=3 && points.length<=64))) profiles.push({kind,points});
    else return;
  }
  return {kind:'surface',op,profiles};
}

// V5 Boolean tools are consumed. Shared operands and oblique axes stay geometry-only.
export function catiaHistory(nodes:Node[]) {
  const features = [], consumed = new Set<number>();
  for (const node of nodes) {
    if ('inputs' in node) {
      for (const index of node.inputs) {
        if (consumed.has(index)) return;
        consumed.add(index);
      }
      features.push(node);
      continue;
    }
    const round = node.op==='cylinder';
    const axis = round ? node.axis : [0,0,1];
    const normal = axis.findIndex(x=>x!==0);
    if (normal<0 || axis.filter(x=>x!==0).length!==1) return;
    const [a,b,c] = node.dims;
    const height = round ? b : c;
    features.push({kind:round?'round':'plate',label:node.label, normal,
      offset:node.base[normal]-(axis[normal]<0?height:0),
      cx:node.base[(normal+1)%3],cy:node.base[(normal+2)%3],
      LENGTH:round?2*a:a,WIDTH:round?2*a:b,THICKNESS:height});
  }
  return {kind:'history',features};
}

async function catiaSpec(root:string, source:string, bytes:Buffer, archive:string|undefined, python:string|undefined, cwd:string, geometry=false) {
  const plate = !geometry && await plateSpec(root,source,bytes,archive);
  if (plate) return {...plate,kind:'plate'};
  if (!python || !path.isAbsolute(python)) return;
  await fs.writeFile(path.join(cwd,'input.step'),bytes);
  await run(python,['-I',path.join(resources,'catia_spec.py'),...(geometry?['--geometry']:[])],{cwd,windowsHide:true,timeout:60000});
  const spec = JSON.parse(await fs.readFile(path.join(cwd,'spec.json'),'utf8'));
  if (!geometry && spec?.kind==='geometry') {
    const tree = await historyRecord(root,source,bytes,archive);
    const nodes = validateTree(tree);
    return nodes ? catiaHistory(nodes) ?? spec : surfaceSpec(tree?.surface) ?? spec;
  }
  return spec;
}

export async function nativeStatus(root:string, source:string, archive?:string, python?:string) {
  const [cmd,active] = await Promise.all([freecad().catch(()=>undefined),activeCatia().catch(()=>false)]);
  const status = {freecad:!!cmd,catia:false};
  if (!active) return status;
  const file = await safePath(root,source);
  if ((await fs.stat(file)).size > 128*1024*1024) return status;
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'coserve-probe-'));
  try {
    const spec = await catiaSpec(root,source,await fs.readFile(file),archive,python,cwd).catch(error => {
      console.warn('CATIA availability check failed:', error.message);
      return undefined;
    });
    return spec ? {...status,catia:true,catiaKind:spec.kind} : status;
  } finally { await fs.rm(cwd,{recursive:true,force:true}); }
}

export async function nativeExport(root:string, source:string, format:'FCStd'|'CATPart', archive?:string, python?:string, expectedKind?:string) {
  const file = await safePath(root,source);
  if ((await fs.stat(file)).size > 128*1024*1024) throw new HttpError(413,tr('STEP 文件超过 128 MB', 'STEP file exceeds 128 MB'));
  const bytes = await fs.readFile(file);
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'coserve-native-'));
  const options = {cwd, windowsHide:true, timeout:120000, maxBuffer:4*1024*1024};
  try {
    if (format==='FCStd') {
      const exe = await freecad().catch(()=>undefined);
      if (!exe) throw new HttpError(409,tr('未找到本机 FreeCADCmd', 'FreeCADCmd was not found on this computer'));
      await fs.writeFile(path.join(cwd,'input.step'),bytes);
      const nodes = validateTree(await historyRecord(root,source,bytes,archive));
      if (nodes) await fs.writeFile(path.join(cwd,'tree.json'),JSON.stringify(nodes));
      await run(exe,[path.join(resources,'freecad_tree.py')],options);
      if (await fs.stat(path.join(cwd,'unsupported')).catch(()=>null)) throw new HttpError(422,tr('无法等效重建此模型。支持带构建记录的长方体、圆柱和布尔运算，以及板件、圆盘、轴向通孔和三圆截面放样，请改用 STEP。', 'This model cannot be rebuilt equivalently. Supported: boxes, cylinders and Boolean operations with a build record, plus plates, discs, axial through holes and three-section lofts. Use STEP instead.'));
    } else {
      if (!await activeCatia().catch(()=>false)) throw new HttpError(409,tr('CATIA 不可用', 'CATIA is not available'));
      const plate = await catiaSpec(root,source,bytes,archive,python,cwd,expectedKind==='geometry');
      if (!plate) throw new HttpError(422,tr('请选择包含有效实体或曲面的 STEP 模型', 'Choose a STEP model that contains a valid solid or surface'));
      if ((expectedKind || plate.kind==='geometry') && expectedKind!==plate.kind)
        throw new HttpError(409,tr('可用的 CATIA 导出类型已变化，请重新打开导出菜单', 'The available CATIA export type has changed; reopen the export menu'));
      const partName = path.parse(source).name.replace(/[^\p{L}\p{N}_ -]/gu, '_').slice(0,80);
      await fs.writeFile(path.join(cwd,'plate.json'),JSON.stringify({...plate,partName}));
      await run(powershell,[...catia,'-ExportPlate'],options);
      if (['geometry','history','surface'].includes(plate.kind)) {
        await run(python!,['-I',path.join(resources,'catia_spec.py'),'--verify',...(plate.kind==='history'?['--history']:[])],options)
          .catch(()=>{ throw new HttpError(422,tr('CATIA 回读未通过几何校验，请导出原始 STEP', 'CATIA readback failed the geometry check; export the original STEP')); });
      }
    }
    const output = await fs.readFile(path.join(cwd,'model.'+format));
    if (!output.length) throw Error('empty output');
    return output;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502,tr(format+' 工作树生成失败，请检查本机 CAD 能力和源几何', format+' feature tree generation failed; check the local CAD tools and the source geometry'));
  } finally {
    await fs.rm(cwd,{recursive:true,force:true});
  }
}
