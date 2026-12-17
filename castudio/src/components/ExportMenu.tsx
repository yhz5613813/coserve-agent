import { useEffect, useState, type RefObject } from 'react';
import { Download, LoaderCircle } from 'lucide-react';
import { Popover } from './Popover';
import type { Artifact } from '../../shared/types';
import { api } from '../api';
import type { ViewportHandle } from './Viewport';
import { exportOptions, type ExportId, type ExportOption } from './export-state';
import './ExportMenu.css';

type Mode = 'download' | 'save';
type Props = { projectId: string; asset: Artifact | null; files: Artifact[]; url?: string; viewport: RefObject<ViewportHandle | null>; visibleMeshes: number };
const stemOf = (name: string) => name.replace(/\.[^.]+$/, '');
function download(href: string, name: string) {
  const link = document.createElement('a'); link.href = href; link.download = name; document.body.append(link); link.click(); link.remove();
}
function downloadBlob(blob: Blob, name: string) {
  const href = URL.createObjectURL(blob); download(href, name); setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

export function ExportMenu({ projectId, asset, files, url, viewport, visibleMeshes }: Props) {
  const [native, setNative] = useState<{key:string; freecad:boolean; catia:boolean} | 'failed' | null>(null);
  const [busy, setBusy] = useState(''), [message, setMessage] = useState<{ text: string; error?: boolean; href?: string; name?: string } | null>(null);
  const { step, options } = exportOptions({ asset, files, converter:null, visibleMeshes });
  const key = JSON.stringify([projectId,asset?.path,step?.path,step?.modified]);
  const linked = step && asset && (asset.path===step.path || asset.path.replace(/\.(scadpkg|stl|glb)$/i,'')===step.path.replace(/\.st(?:e)?p$/i,''));
  function probe() {
    setNative(null);
    if (step && linked) void api.nativeStatus(projectId,step.path).then(status=>setNative({key,...status}),()=>setNative('failed'));
  }
  useEffect(() => setMessage(null), [key]);

  async function run(id: ExportId | 'FCStd', mode: Mode) {
    if (!asset) return;
    setBusy(`${id}:${mode}`); setMessage(null);
    try {
      if (id === 'original') { download(url ?? api.fileUrl(projectId, asset.path), asset.name); setMessage({ text: `已下载 ${asset.name}` }); }
      else if (id === 'CATProduct') return;
      else if (id === 'CATPart' || id === 'FCStd') {
        const result = await api.nativeExport(projectId,step!.path,id), href = api.fileUrl(projectId,result.path);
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
      if (id === 'CATPart') setNative(previous => previous && previous !== 'failed' ? {...previous,catia:false} : previous);
      setMessage({ text: (e as Error).message, error: true });
    }
    finally { setBusy(''); }
  }

  const ready = native && native !== 'failed' && native.key === key ? native : null;
  /** Why FreeCAD export cannot start; the reason a given model cannot be converted comes from the export itself. */
  const freecad = !step || !linked ? '当前模型没有同一版本的 STEP' : native === 'failed' ? '导出服务不可用' : !ready ? '检测中…' : ready.freecad ? '' : '本机未检测到 FreeCAD';
  const row = (o: Omit<ExportOption,'id'> & {id:ExportId|'FCStd'}) => {
    const off = !o.enabled || !!busy;
    const act = (mode: Mode, text: string) => <button className="text-button" disabled={off} onClick={() => void run(o.id, mode)}>{busy === `${o.id}:${mode}` ? <LoaderCircle className="spin" size={12}/> : text}</button>;
    return <div className="export-row" key={o.id}>
      <span><strong>{o.label}</strong>{o.reason && <small>{o.reason}</small>}</span>
      {o.id === 'FCStd' && native === 'failed' ? <button className="text-button" onClick={probe}>重试</button> : <>{act('download', '下载')}{o.save && act('save', '保存到项目')}</>}
    </div>;
  };
  return <Popover label={asset ? `导出 ${asset.name}` : '导出'} icon={<Download size={14}/>} text="导出" kind="dialog" width={380} className="tool-button export-trigger" onOpen={probe}>
    <div className="export-body">
      {options.slice(0, 5).map(row)}
      <p className="export-note">网格导出使用 mm，仅包含当前可见的零件（GLB 为 Y 轴向上）。</p>
      {row({id:'FCStd',label:'FreeCAD · 可编辑工作树（.FCStd）',enabled:!freecad,reason:freecad||'支持矩形通孔板与三圆截面放样曲面',save:true})}
      {ready?.catia && row({id:'CATPart',label:'CATIA · 参数化平板',enabled:true,save:true})}
      {message && <div className={`export-message ${message.error ? 'error' : ''}`} role="status"><span>{message.text}</span>{message.href && <a href={message.href} download={message.name}>下载</a>}</div>}
    </div>
  </Popover>;
}
