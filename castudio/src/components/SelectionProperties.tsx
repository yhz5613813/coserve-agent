import { useEffect, useState } from 'react';
import { ListTree, MessageSquarePlus, MoreHorizontal, X } from 'lucide-react';
import type { Selection } from '../scene/renderer';
import { StageRows } from './Stage';
import { Popover } from './Popover';

/** The picked part or face beside the model. `quote` adds it to the conversation draft. */
export function SelectionProperties({ selection, selectFace, pinSlot, reveal, quote, close }: { selection: Selection; selectFace: (id: string, face: number) => boolean; pinSlot(el: HTMLDivElement | null): void; reveal(): void; quote?: () => void; close: () => void }) {
  const [face, setFace] = useState(0);
  const [message, setMessage] = useState('');
  useEffect(() => { setFace(selection.cadFace?.index ?? 0); setMessage(''); }, [selection.meshId, selection.cadFace?.index]);
  const hint = selection.cadFace?.hint;
  const context = selection.regionContext, group = context?.groupCount === 1 ? context.groups[0] : undefined;
  const radius = hint?.radiusMm ?? (group?.selected === 1 ? group.faces[0]?.radiusMm : undefined);
  const kind = selection.cadFace ? `面 ${selection.cadFace.index}` : selection.triangle !== undefined ? `三角面 ${selection.triangle}` : '部件';
  return <div className="stage-pill selection-actions" role="group" aria-label="当前选择">
      <button className="text-button locate-tree" title={hint?.source ? `${hint.source}:${hint.line} · 核对源码尺寸` : '在工作树中定位 ' + selection.name} onClick={reveal}>
        <ListTree/><span>{group?.region ?? selection.name}</span>{selection.triangle !== undefined ? <b>{kind}</b> : group && <b>{group.selected} 面</b>}{radius != null && <b title="根据预览网格估算">R ≈ {radius} mm</b>}
      </button>
      {selection.cadFace && <div ref={pinSlot}/>}
      {quote && <button className="text-button quote-pick" title="引用到对话" aria-label="引用到对话" onClick={quote}><MessageSquarePlus/><span>引用到对话</span></button>}
    <Popover label="选择详情与面号定位" icon={<MoreHorizontal/>} kind="dialog" width={292}>
    <div className="pick-detail">
    {context?.groups.map((g,i) => <div key={i}>
      <strong>{g.region} · {g.selected} / {g.total} 面</strong>
      {g.source && <p>{g.source}:{g.line}</p>}
      {g.parameters.length > 0 && <StageRows rows={g.parameters.map(p => [p.label, `${p.value} ${p.unit ?? ''}${p.otherUses ? ' · 共享' : ''}`])}/>}
      {g.parameters.length > 0 && g.selected < g.total && <p>仅选中部分面，修改特征参数可能影响其余面。</p>}
    </div>)}
    <StageRows rows={[
      [`包围盒${selection.units ? ` · ${selection.units}` : ''}`, selection.bounds.map(n => Number(n.toPrecision(4)).toString()).join(' × ')],
      ...(selection.faceCount === undefined ? [['三角面', Math.round(selection.triangles).toLocaleString()] as const] : []),
    ]}/>
    {selection.faceCount !== undefined && <label className="stage-face" title={`共 ${selection.faceCount} 个面，从 0 开始；仅对应本文件此次导入的面`}>按编号选面
      <input type="number" aria-label="STEP 面编号" min="0" max={selection.faceCount - 1} value={face} onChange={e => {
        const next = Number(e.target.value); setFace(next);
        setMessage(Number.isSafeInteger(next) && next >= 0 && next < selection.faceCount! && selectFace(selection.meshId, next) ? '' : '此编号没有可显示的面');
      }}/><small>0–{selection.faceCount - 1}</small></label>}
    {message && <p role="alert">{message}</p>}
    </div></Popover>
    <button className="icon-button" aria-label="取消选择" title="取消选择，保留标记" onClick={close}><X/></button>
  </div>;
}
