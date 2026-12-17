import { useEffect, useState } from 'react';
import { MousePointer2 } from 'lucide-react';
import type { Selection } from '../scene/renderer';
export function SelectionProperties({ selection, selectFace }: { selection: Selection; selectFace: (id: string, face: number) => boolean }) {
  const [face, setFace] = useState(0);
  const [message, setMessage] = useState('');
  useEffect(() => { setFace(selection.cadFace?.index ?? 0); setMessage(''); }, [selection.meshId, selection.cadFace?.index]);
  const kind = selection.cadFace ? `STEP 面 #${selection.cadFace.index}` : selection.triangle !== undefined ? `三角面 #${selection.triangle}` : selection.packageMesh ? '场景包部件' : selection.units ? 'STEP 部件' : '网格部件';
  return <section className="pi-selection" aria-label="当前选择">
    <header><MousePointer2/><strong title={selection.name}>{selection.name}</strong><span className="pi-badge" data-tone="info">{kind}</span></header>
    <dl>
      <dt title="根据预览网格计算；曲面精度受预览设置影响">包围盒 · {selection.units || '模型单位'}</dt><dd>{selection.bounds.map(n => Number(n.toPrecision(6)).toString()).join(' × ')}</dd>
      <dt>三角面</dt><dd>{Math.round(selection.triangles).toLocaleString()}</dd>
      {selection.cadFace && <><dt>本面三角面</dt><dd>{selection.cadFace.lastTriangle - selection.cadFace.firstTriangle + 1}</dd>
        <dt title="OCCT 导入器提供的面映射；不是 CadFlow 原生拓扑编号">面来源</dt><dd title={selection.cadFace.id}>{selection.cadFace.id}</dd></>}
    </dl>
    {selection.faceCount !== undefined && <div className="pi-face">
      <label>STEP 面编号<input type="number" min="0" max={selection.faceCount - 1} value={face} onChange={e => setFace(Number(e.target.value))}/></label>
      <button className="button" disabled={!Number.isSafeInteger(face) || face < 0 || face >= selection.faceCount} onClick={() => setMessage(selectFace(selection.meshId, face) ? '' : '此面没有可显示的三角网格')}>定位此面</button>
      <small>{message || `共 ${selection.faceCount} 个，从 0 开始；仅对应本文件此次导入的面`}</small>
    </div>}
  </section>;
}
