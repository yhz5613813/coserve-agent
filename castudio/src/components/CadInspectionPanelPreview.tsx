import { useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { readFaces, type Face } from '../scene/changes';
import type { MeshInfo, Selection, ViewOptions } from '../scene/renderer';
import { Viewport, type ViewportHandle } from './Viewport';
import { pickedColor, pickedFace, sameFace, surfaceLegend } from './face-feedback';

export const faceOptions: ViewOptions = { edges: true, grid: false, ortho: false, section: 100, explode: 0, mode: 'face' };
type Kind = Face['surface']['kind'];
const kinds = Object.keys(surfaceLegend) as Kind[];

/** The frozen inspection input owns its own face numbering and camera. */
export function InspectionPreview({ project, path, hash }: { project: string; path: string; hash: string }) {
  const view = useRef<ViewportHandle>(null), meshes = useRef<MeshInfo[]>([]);
  const [faces, setFaces] = useState<Face[]>(), [filter, setFilter] = useState<Kind>();
  const [picked, setPicked] = useState<Face>(), [error, setError] = useState('');
  const groups = useMemo(() => kinds.map(kind => ({ kind, rows: faces?.filter(f => f.surface.kind === kind) ?? [] })), [faces]);
  const select = (selection: Selection | null) => {
    const target = pickedFace(meshes.current, selection), face = faces?.find(f => sameFace(f, target));
    setPicked(face);
    if (filter) setFilter(face?.surface.kind);
  };
  return <section>
    <h4>曲面分类 · STEP 显示网格</h4>
    <div className="face-legend">
      <button aria-pressed={!filter} onClick={() => { setFilter(undefined); view.current?.select(null); view.current?.fit(); }}>全部 {faces?.length}</button>
      {groups.map(({ kind, rows }) => <button key={kind} aria-pressed={filter === kind} disabled={!rows.length} onClick={() => {
        const i = rows.findIndex(row => sameFace(row, picked)), next = rows[(i + 1) % rows.length];
        setFilter(kind); view.current?.selectFace(meshes.current[next.mesh].id, next.face);
      }}>{surfaceLegend[kind].label} {rows.length}</button>)}
    </div>
    <div className="face-preview"><Viewport ref={view} options={faceOptions} name="source.step" url={api.fileUrl(project, path)}
      onMeshes={rows => { meshes.current = rows; }} onSelection={select} onPreview={state => {
        if (state.status !== 'ready') return;
        if (state.identity?.sourceHash !== 'sha256:' + hash) { setError('模型摘要与检查记录不符，未标记曲面'); return; }
        const model = view.current?.engine()?.faceMeshes();
        if (model) setFaces(readFaces(model)); else setError('没有可分类的 STEP 面');
      }}/></div>
    {picked ? <output className="face-key"><i style={{ background: pickedColor }}/>{meshes.current[picked.mesh].name} · 面 #{picked.face} · {surfaceLegend[picked.surface.kind].label}
      {picked.surface.kind === 'cylinder' && ' · 拟合直径 ' + (picked.surface.radius * 2).toFixed(3) + ' mm'}</output>
      : <small>{error || '点选模型查看曲面，重复点击分类可逐面查看。分类和拟合值来自显示网格。'}</small>}
  </section>;
}
