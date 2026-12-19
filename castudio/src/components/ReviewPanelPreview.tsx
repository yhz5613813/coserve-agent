import { useRef, useState } from 'react';
import type { ReviewAnchor, ReviewNote } from '../../shared/types';
import { api } from '../api';
import type { PreviewIdentity } from '../scene/review-selection';
import { faceOptions } from './CadInspectionPanelPreview';
import { sameTarget } from './face-feedback';
import { Viewport, type ViewportHandle } from './Viewport';

const priority = { important: '#da5141', normal: '#e89a23', resolved: '#15956c' };
const category = (n: ReviewNote) => n.status === 'resolved' ? 'resolved' : n.priority;

/** Preview only annotations authored against this exact STEP import. */
export function ReviewPreview({ project, file, notes, target, choose }: {
  project: string; file: string; notes: ReviewNote[]; target?: ReviewAnchor | null; choose: (anchor: ReviewAnchor | null) => void;
}) {
  const view = useRef<ViewportHandle>(null), [identity, setIdentity] = useState<PreviewIdentity>();
  const profile = target?.profile ?? notes.find(n => n.anchor.file === file)?.anchor.profile;
  const quality = profile?.endsWith('/fine') ? 'fine' : profile?.endsWith('/draft') ? 'draft' : 'standard';
  const matching = notes.filter(({ anchor: a }) => a.file === file && a.kind === 'step-face' && a.profile === identity?.profile && a.sourceHash === identity.sourceHash);
  return <>
    <div className="face-preview"><Viewport ref={view} name={file} url={api.fileUrl(project, file)} quality={quality} options={faceOptions}
      onPreview={s => setIdentity(s.status === 'ready' ? s.identity : undefined)}
      onSelection={s => { if (s?.review) choose({ ...s.review, file }); }}/></div>
    <div className="face-legend">{(['important', 'normal', 'resolved'] as const).map(kind => {
      const rows = matching.filter(n => category(n) === kind);
      const targets = [...new Map(rows.map(n => [n.anchor.meshKey + '/' + n.anchor.faceIndex, n.anchor])).values()];
      const index = targets.findIndex(a => sameTarget(a, target));
      return <button key={kind} disabled={!rows.length} aria-pressed={index >= 0} onClick={() => {
        const next = targets[(index + 1) % targets.length];
        if (view.current?.locateReview(next).meshId) view.current.engine()?.focusFaces([{ mesh: Number(next.meshKey.slice(5)), face: next.faceIndex! }]);
      }}><i style={{ background: priority[kind] }}/>{{ important: '重要', normal: '待处理', resolved: '已解决' }[kind]} {rows.length}</button>;
    })}<button onClick={() => { view.current?.select(null); choose(null); }}>清除选择</button></div>
    <small>点击状态可定位匹配当前版本的批注，点击模型可切换批注目标。</small>
  </>;
}
