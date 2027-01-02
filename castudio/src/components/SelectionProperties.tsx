import { useEffect, useState } from 'react';
import { ListTree, MessageSquarePlus, MoreHorizontal, X } from 'lucide-react';
import type { Selection } from '../scene/renderer';
import { regionLabel } from '../scene/feature-regions';
import { StageRows } from './Stage';
import { Popover } from './Popover';
import { tr } from '../../shared/i18n';

/** The picked part or face beside the model. `quote` adds it to the conversation draft. */
export function SelectionProperties({ selection, selectFace, pinSlot, reveal, quote, close, refineMesh }: { selection: Selection; selectFace: (id: string, face: number) => boolean; pinSlot(el: HTMLDivElement | null): void; reveal(): void; quote?: () => void; close: () => void; refineMesh?: (mesh: number, action: 'remove' | 'keep-only') => void }) {
  const [face, setFace] = useState(0);
  const [message, setMessage] = useState('');
  useEffect(() => { setFace(selection.cadFace?.index ?? 0); setMessage(''); }, [selection.meshId, selection.cadFace?.index]);
  const hint = selection.cadFace?.hint;
  const scope = selection.scope;
  const refine = scope?.mixed && scope.boxDepth && refineMesh ? tr('调整选区', 'Refine selection') : undefined;
  const context = selection.regionContext, group = !scope?.mixed && context?.groupCount === 1 ? context.groups[0] : undefined;
  const extent = scope ? scope.boundsMm.slice(3).map((max, i) => max - scope.boundsMm[i]) : selection.bounds;
  const sources = context?.groups.filter(g => g.source && g.line) ?? [];
  const excerpt = sources.find(g => 'excerpt' in g && typeof g.excerpt === 'string' && g.excerpt.trim());
  const location = excerpt ?? sources[0];
  const quoteTitle = location
    ? tr(`引用几何信息和源码位置 ${location.source}:${location.line}${excerpt ? '，附源码片段' : ''}`,
      `Quote geometry and source location ${location.source}:${location.line}${excerpt ? ' with a short source excerpt' : ''}`)
    : tr('仅引用几何信息，未匹配到源码位置', 'Quote geometry only. No matching source location.');
  const radius = hint?.radiusMm ?? (group?.selected === 1 ? group.faces[0]?.radiusMm : undefined);
  const kind = selection.cadFace ? tr(`面 ${selection.cadFace.index}`, `Face ${selection.cadFace.index}`) : selection.triangle !== undefined ? tr(`三角面 ${selection.triangle}`, `Triangle ${selection.triangle}`) : tr('部件', 'Part');
  return <div className="stage-pill selection-actions" role="group" aria-label={tr('当前选择', 'Current selection')}>
      <button className="text-button locate-tree" title={hint?.source ? tr(`${hint.source}:${hint.line} · 核对源码尺寸`, `${hint.source}:${hint.line} · check the dimension in source`) : tr('在工作树中定位 ', 'Locate in the feature tree: ') + selection.name} onClick={reveal}>
        <ListTree/><span>{group && !selection.body ? regionLabel(group.region) : selection.name}</span>{selection.triangle !== undefined ? <b>{kind}</b> : group && !selection.body && <b>{tr(`${group.selected} 面`, `${group.selected} ${group.selected === 1 ? 'face' : 'faces'}`)}</b>}{radius != null && <b title={tr('根据预览网格估算', 'Estimated from the preview mesh')}>R ≈ {radius} mm</b>}
      </button>
      {selection.cadFace && <div ref={pinSlot}/>}
      {quote && <button className="text-button quote-pick" title={quoteTitle} aria-label={tr('引用到对话', 'Quote in chat')} aria-description={quoteTitle} onClick={quote}><MessageSquarePlus/><span>{tr('引用到对话', 'Quote in chat')}</span></button>}
    <Popover label={refine ?? (scope?.mixed ? tr('查看选区详情，移除误选网格', 'Inspect selection and deselect meshes') : tr('选择详情与面号定位', 'Selection details and face lookup'))}
      text={refine} className={refine ? 'text-button' : 'icon-button'} icon={refine ? null : <MoreHorizontal/>} kind="dialog" width={292}>
    <div className="pick-detail">
    {scope?.boxDepth && <p>{tr('框选只追加框内露出的整面，不穿透遮挡。单击增减面，点空白清空。', 'Box selection adds whole faces visible inside the box. Occluded faces are excluded. Click to toggle or click empty space to clear.')}</p>}
    {scope?.mixed && <strong>{tr(`涉及 ${scope.meshCount} 个网格 · ${scope.faceCount} 面`, `${scope.meshCount} meshes · ${scope.faceCount} faces`)}</strong>}
    {scope?.meshes.map(m => (scope.mixed || m.componentId || m.group && m.group !== selection.name) && <p key={m.mesh}>
      {[m.group, m.componentId, m.name !== m.group && m.name].filter(Boolean).join(' / ')} · #{m.mesh} · {tr(`${m.faceCount} 面`, `${m.faceCount} faces`)}
      {scope.mixed && refineMesh && <span className="mesh-actions">
        {refine && <button className="text-button" type="button" aria-label={tr(`只保留网格 ${m.mesh} 的已选面`, `Keep only selected faces of mesh ${m.mesh}`)} onClick={() => refineMesh(m.mesh, 'keep-only')}>{tr('只留此网格', 'Keep only this mesh')}</button>}
        <button className="text-button" type="button" aria-label={tr(`从选区移除网格 ${m.mesh}`, `Remove mesh ${m.mesh} from selection`)} onClick={() => refineMesh(m.mesh, 'remove')}>{tr('移出选区', 'Deselect')}</button>
      </span>}
    </p>)}
    {scope?.truncated && <p>{tr(`引用保留完整范围，网格摘要列出 ${scope.meshes.length}/${scope.meshCount} 个网格，面号列表保留前 96 个。`, `The reference keeps the full extent, summarizing ${scope.meshes.length} of ${scope.meshCount} meshes and listing up to 96 face IDs.`)}</p>}
    {selection.body && <p>{tr(`从 STEP 网格 ${selection.body.meshIndex} 的面 ${selection.body.seedFace} 沿共边选取 ${selection.body.faceCount} 个面。以预览网格为准，可能不含独立内壳。`,
      `Selected ${selection.body.faceCount} edge-connected faces from face ${selection.body.seedFace} in STEP mesh ${selection.body.meshIndex}. Separate inner shells may be excluded.`)}</p>}
    {quote && <p>{quoteTitle}</p>}
    {context?.groups.map((g,i) => <div key={i}>
      <strong>{regionLabel(g.region)} · {g.selected} / {g.total}{tr(' 面', ' faces')}</strong>
      {g.source && <p>{g.source}:{g.line}</p>}
      {g.parameters.length > 0 && <StageRows rows={g.parameters.map(p => [p.label, `${p.value} ${p.unit ?? ''}${p.otherUses ? tr(' · 共享', ' · shared') : ''}`])}/>}
      {g.parameters.length > 0 && g.selected < g.total && <p>{tr('仅选中部分面，修改特征参数可能影响其余面。', 'Only some faces are selected; changing feature parameters may affect the others.')}</p>}
    </div>)}
    <StageRows rows={[
      [`${scope ? tr('选区尺寸', 'Selection size') : tr('包围盒', 'Bounding box')}${selection.units ? ` · ${selection.units}` : ''}`, extent.map(n => Number(n.toPrecision(4)).toString()).join(' × ')],
      ...(selection.faceCount === undefined ? [[tr('三角面', 'Triangles'), Math.round(selection.triangles).toLocaleString()] as const] : []),
    ]}/>
    {selection.faceCount !== undefined && <label className="stage-face" title={tr(`共 ${selection.faceCount} 个面，从 0 开始；仅对应本文件此次导入的面`, `${selection.faceCount} faces, numbered from 0; valid only for this import of this file`)}>{tr('按编号选面', 'Select face by number')}
      <input type="number" aria-label={tr('STEP 面编号', 'STEP face number')} min="0" max={selection.faceCount - 1} value={face} onChange={e => {
        const next = Number(e.target.value); setFace(next);
        setMessage(Number.isSafeInteger(next) && next >= 0 && next < selection.faceCount! && selectFace(selection.meshId, next) ? '' : tr('此编号没有可显示的面', 'No displayable face has this number'));
      }}/><small>0–{selection.faceCount - 1}</small></label>}
    {message && <p role="alert">{message}</p>}
    </div></Popover>
    <button className="icon-button" aria-label={tr('取消选择', 'Clear selection')} title={tr('取消选择，保留标记', 'Clear selection and keep marks')} onClick={close}><X/></button>
  </div>;
}
