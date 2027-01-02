import { useEffect, useMemo, useState } from 'react';
import { tr } from '../../shared/i18n';
import { inspectionTarget, projectedGap } from '../scene/selection-inspection';
import type { MeshInfo, Selection } from '../scene/renderer';

const mm = (n: number) => Number(n.toFixed(4));

/** Key by the load's first mesh UUID. A is a model-frame snapshot independent of subsequent visibility changes.
 * @param props Current viewport rows, pick and temporary visibility actions.
 * @returns Selection tools, retained while a reference or visibility override is active.
 */
export function SelectionInspection({ meshes, pick, apply, clear }: {
  meshes: MeshInfo[]; pick: Selection | null; apply(flags: Map<string, boolean>, keepSelection?: boolean): void; clear(): void;
}) {
  const [baseline, setBaseline] = useState<Map<string, boolean>>();
  useEffect(() => {
    if (baseline) return () => apply(baseline);
  }, [baseline, apply]);
  function change(flags: Map<string, boolean>, keepSelection = false) {
    if (!baseline) setBaseline(new Map(meshes.map(m => [m.id, m.visible])));
    apply(flags, keepSelection);
  }
  const [axis, setAxis] = useState(2);
  const [reference, setReference] = useState<{ bounds: number[]; name: string }>();
  const target = useMemo(() => pick && inspectionTarget(meshes, pick), [meshes, pick]);
  const bounds = target?.bounds;
  const gap = reference && bounds && projectedGap(reference.bounds, bounds, axis);
  const outside = target && meshes.some(m => m.visible && !target.ids.has(m.id));
  const label = target && (target.components
    ? tr(`${target.components} 个组件`, `${target.components} ${target.components === 1 ? 'component' : 'components'}`)
    : tr(`${target.ids.size} 个网格`, `${target.ids.size} ${target.ids.size === 1 ? 'mesh' : 'meshes'}`));
  if (!reference && !baseline && (!target || meshes.length < 2 && !pick?.scope)) return null;
  return <div className="stage-pill selection-actions inspection-tools" role="group" aria-label={tr('临时显示与投影测量', 'Temporary visibility and projection measurements')}>
    {target && meshes.length > 1 && <>
      <small>{label}</small>
      <button className="text-button" disabled={!outside} onClick={() => change(new Map(meshes.filter(m => !target.ids.has(m.id)).map(m => [m.id, false])), true)}>{tr('仅显示', 'Show only')}</button>
      <button className="text-button" onClick={() => change(new Map(Array.from(target.ids, id => [id, false])))}>{tr('隐藏', 'Hide')}</button>
    </>}
    {baseline && <button className="text-button" onClick={() => setBaseline(undefined)}>{tr('恢复显示', 'Restore visibility')}</button>}
    {(bounds || reference) && <>
      <select aria-label={tr('模型投影轴', 'Model projection axis')} value={axis} onChange={e => setAxis(Number(e.target.value))}>
        {['X', 'Y', 'Z'].map((name, i) => <option key={name} value={i}>{name}</option>)}
      </select>
      {bounds && <small>{reference ? 'B ' : ''}{pick?.scope ? tr('选面跨度', 'Face span') : tr('整体跨度', 'Overall span')} ≈ {mm(bounds[axis + 3] - bounds[axis])} mm [{mm(bounds[axis])}, {mm(bounds[axis + 3])}]</small>}
      {!reference && bounds && pick && <button className="text-button" onClick={() => { setReference({ bounds, name: pick.name }); clear(); }}>{tr('设为 A', 'Set A')}</button>}
      {reference && <>
        <small title={reference.name}>A [{mm(reference.bounds[axis])}, {mm(reference.bounds[axis + 3])}] mm</small>
        <button className="text-button" onClick={() => setReference(undefined)}>{tr('清除 A', 'Clear A')}</button>
        <small role="status">{!bounds ? tr('请另选 B', 'Pick B separately') : gap
          ? tr(`投影间隔 ≈ ${mm(gap.to - gap.from)} mm（${gap.upper} 最小 − ${gap.lower} 最大）`, `Projected gap ≈ ${mm(gap.to - gap.from)} mm (${gap.upper} min − ${gap.lower} max)`)
          : tr('投影重叠或相接，无法判定净距', 'Projections overlap or touch. Clearance unknown.')}</small>
      </>}
    </>}
  </div>;
}
