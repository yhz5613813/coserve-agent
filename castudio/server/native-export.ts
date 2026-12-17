import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { safePath, HttpError } from './storage.js';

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

// Only the unchanged bundled plate template has a known CATIA mapping.
async function plateSpec(root: string, source: string, bytes: Buffer) {
  if (!/^parametric\/exports\/[^/]+\/plate\.step$/i.test(source)) return;
  const record = JSON.parse(await fs.readFile(await safePath(root,source.replace(/\.step$/i,'.build.json')),'utf8'));
  if (record.source_sha256 !== digest(bytes) || record.notebook_sha256 !== digest(await fs.readFile(path.join(resources,'templates/plate.py')))) return;
  const {LENGTH,WIDTH,THICKNESS,HOLE_ROWS,HOLE_COLUMNS,HOLE_MARGIN,HOLE_DIAMETER} = record.parameters;
  if (![LENGTH,WIDTH,THICKNESS,HOLE_MARGIN,HOLE_DIAMETER].every(n => Number.isFinite(n) && n>0 && n<=10000)
      || ![HOLE_ROWS,HOLE_COLUMNS].every(n => Number.isInteger(n) && n>=0 && n<=8)) return;
  const points = [];
  const coord = (size:number,count:number,i:number) => count===1 ? 0 : (size-2*HOLE_MARGIN)*(i/(count-1)-0.5);
  for (let i=0;i<HOLE_COLUMNS;i++) for (let j=0;j<HOLE_ROWS;j++) {
    points.push({x:coord(LENGTH,HOLE_COLUMNS,i),y:coord(WIDTH,HOLE_ROWS,j)});
  }
  return {LENGTH,WIDTH,THICKNESS,HOLE_DIAMETER,points};
}

export async function nativeStatus(root:string, source:string) {
  const [cmd,active] = await Promise.all([freecad().catch(()=>undefined),activeCatia().catch(()=>false)]);
  const mapped = active && /^parametric\/exports\/[^/]+\/plate\.step$/i.test(source)
    && await plateSpec(root,source,await fs.readFile(await safePath(root,source))).catch(()=>undefined);
  return { freecad:!!cmd, catia:!!mapped };
}

export async function nativeExport(root:string, source:string, format:'FCStd'|'CATPart') {
  const file = await safePath(root,source);
  if ((await fs.stat(file)).size > 128*1024*1024) throw new HttpError(413,'STEP 文件超过 128 MB');
  const bytes = await fs.readFile(file);
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'coserve-native-'));
  const options = {cwd, windowsHide:true, timeout:120000, maxBuffer:4*1024*1024};
  try {
    if (format==='FCStd') {
      const exe = await freecad().catch(()=>undefined);
      if (!exe) throw new HttpError(409,'未找到本机 FreeCADCmd');
      await fs.writeFile(path.join(cwd,'input.step'),bytes);
      await run(exe,[path.join(resources,'freecad_tree.py')],options);
      if (await fs.stat(path.join(cwd,'unsupported')).catch(()=>null)) throw new HttpError(422,'无法等效重建此模型。支持水平矩形通孔板和三圆截面放样曲面，请改用 STEP。');
    } else {
      if (!await activeCatia().catch(()=>false)) throw new HttpError(409,'CATIA 不可用');
      const plate = await plateSpec(root,source,bytes);
      if (!plate) throw new HttpError(422,'当前修订不支持 CATIA 原生特征');
      await fs.writeFile(path.join(cwd,'plate.json'),JSON.stringify(plate));
      await run(powershell,[...catia,'-ExportPlate'],options);
    }
    const output = await fs.readFile(path.join(cwd,'model.'+format));
    if (!output.length) throw Error('empty output');
    return output;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502,format+' 工作树生成失败，请检查本机 CAD 能力和源几何');
  } finally {
    await fs.rm(cwd,{recursive:true,force:true});
  }
}
