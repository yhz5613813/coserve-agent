import { useEffect, useState, type RefObject } from 'react';
import { Download, LoaderCircle } from 'lucide-react';
import { Popover } from './Popover';
import type { Artifact } from '../../shared/types';
import { api } from '../api';
import { featureTree } from '../scene/feature-regions';
import { readFaces, type Face } from '../scene/changes';
import type { MeshInfo } from '../scene/renderer';
import type { ViewportHandle } from './Viewport';
import { exportOptions, type ExportId, type ExportOption } from './export-state';
import './ExportMenu.css';

type Mode = 'download' | 'save';
type Props = { projectId: string; asset: Artifact | null; files: Artifact[]; url?: string; viewport: RefObject<ViewportHandle | null>; meshes: MeshInfo[] };
const stemOf = (name: string) => name.replace(/\.[^.]+$/, '');
function download(href: string, name: string) {
  const link = document.createElement('a'); link.href = href; link.download = name; document.body.append(link); link.click(); link.remove();
}
export function downloadBlob(blob: Blob, name: string) {
  const href = URL.createObjectURL(blob); download(href, name); setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

export function ExportMenu({ projectId, asset, files, url, viewport, meshes }: Props) {
  const visibleMeshes = meshes.filter(m => m.visible).length;
  function exportAssemblyTree() {
    const groups = new Map<string, { mesh: number; face: number; surface: Face['surface'] | undefined }[]>();
    const model = viewport.current?.engine()?.faceMeshes();
    const surfaces = new Map(model && readFaces(model).map(f => [f.mesh + ':' + f.face, f.surface]));
    meshes.forEach((m, mesh) => {
      const name = (m.group ?? m.name) + ' · ' + (m.componentId ?? mesh);
      if (!groups.has(name)) groups.set(name, []);
      for (let face = 0; face < (m.faceCount ?? 0); face++) groups.get(name)!.push({ mesh, face, surface: surfaces.get(mesh + ':' + face) });
    });
    const data = { version: 1, path: asset?.path, revision: null, meshes: meshes.map(({ name, componentId, group, stepHash }) => ({ name, componentId, group, stepHash })), rows: featureTree([], groups) };
    downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'assembly.json.features.json');
  }
  const [native, setNative] = useState<{key:string; freecad:boolean; catia:boolean; catiaKind?:string} | 'failed' | null>(null);
  const [busy, setBusy] = useState(''), [message, setMessage] = useState<{ text: string; error?: boolean; href?: string; name?: string } | null>(null);
  const { step, options } = exportOptions({ asset, files, converter:null, visibleMeshes });
  const key = JSON.stringify([projectId,asset?.path,step?.path,step?.modified]);
  const linked = step && asset && (asset.path===step.path || asset.path.replace(/\.(scadpkg|stl|glb)$/i,'')===step.path.replace(/\.st(?:e)?p$/i,''));
  function probe() {
    setNative(null);
    if (step && linked) void api.nativeStatus(projectId,step.path).then(status=>setNative({key,...status}),()=>setNative('failed'));
  }
  useEffect(() => setMessage(null), [key]);

  async function run(id: ExportId | 'FCStd', mode: Mode, geometry=false) {
    if (!asset) return;
    setBusy(`${id}:${mode}`); setMessage(null);
    try {
      if (id === 'original') { download(url ?? api.fileUrl(projectId, asset.path), asset.name); setMessage({ text: `已下载 ${asset.name}` }); }
      else if (id === 'CATProduct') return;
      else if (id === 'CATPart' || id === 'FCStd') {
        const result = await api.nativeExport(projectId,step!.path,id,geometry?'geometry':ready?.catiaKind), href = api.fileUrl(projectId,result.path);
        if (mode === 'download') download(href, result.name);
        setMessage({ text: `已保存到项目：${result.path}`, href, name: result.name });
      } else {
        const name = `${stemOf(id === 'step' && step ? step.name : asset.name)}.${id}`;
        const blob = id === 'step' ? await fetch(`api/projects/${projectId}/export-step?path=${encodeURIComponent(step?.path ?? asset.path)}`).then(async r => {
          if (!r.ok) throw new Error((await r.json()).error || 'STEP 导出失败');
          return r.blob();
        }) : await viewport.current!.exportModel(id);
        if (mode === 'download') { downloadBlob(blob, name); setMessage({ text: `已下载 ${name}` }); }
        else { const saved = await api.saveExport(projectId, id, stemOf(name), blob); setMessage({ text: `已保存到项目：${saved.path}` }); }
      }
    } catch (e) {
      setMessage({ text: (e as Error).message, error: true });
    }
    finally { setBusy(''); }
  }

  const ready = native && native !== 'failed' && native.key === key ? native : null;
  const row = (o: Omit<ExportOption,'id'> & {id:ExportId|'FCStd'}) => {
    const off = !o.enabled || !!busy;
    const act = (mode: Mode, text: string) => <button className="text-button" disabled={off} onClick={() => void run(o.id, mode)}>{busy === `${o.id}:${mode}` ? <LoaderCircle className="spin" size={12}/> : text}</button>;
    return <div className="export-row" key={o.id}>
      <span><strong>{o.label}</strong>{o.reason && <small>{o.reason}</small>}</span>
      {act('download', '下载')}{o.save && act('save', '保存到项目')}
    </div>;
  };
  return <Popover label={asset ? `导出 ${asset.name}` : '导出'} icon={<Download size={14}/>} text="导出" kind="dialog" width={380} className="tool-button export-trigger" onOpen={probe}>
    <div className="export-body">
      {options.slice(0, 5).map(row)}
      {asset?.path === 'assembly.json' && <div className="export-row"><span><strong>组件与面清单 · JSON</strong><small>当前载入的组件及面编号</small></span><button className="text-button" disabled={!meshes.length} onClick={exportAssemblyTree}>导出清单</button></div>}
      {ready?.freecad && row({id:'FCStd',label:'FreeCAD · 可编辑工作树（.FCStd）',enabled:true,save:true})}
      {ready?.catia && row({id:'CATPart',label:ready.catiaKind==='geometry' ? 'CATIA · 几何模型（.CATPart）' : 'CATIA · 可编辑特征（.CATPart）',
        reason:ready.catiaKind==='geometry' ? '实体或曲面，不含原始建模历史' : ready.catiaKind==='surface' ? '尝试重建放样或扫掠截面，需 CATIA 曲面设计能力' : ready.catiaKind==='history' ? '按构建记录生成可编辑的草图、拉伸和布尔运算' : '从板件或圆盘重建轮廓、拉伸与通孔，不含原始建模历史',enabled:true,save:true})}
      {ready?.catia && ready.catiaKind!=='geometry' && <div className="export-row">
        <span><strong>CATIA · 仅几何（.CATPart）</strong><small>不含建模历史，可用于原生特征重建失败时</small></span>
        <button className="text-button" disabled={!!busy} onClick={() => void run('CATPart','download',true)}>下载</button>
      </div>}
      {message && <div className={`export-message ${message.error ? 'error' : ''}`} role="status"><span>{message.text}</span>{message.href && <a href={message.href} download={message.name}>下载</a>}</div>}
    </div>
  </Popover>;
}
