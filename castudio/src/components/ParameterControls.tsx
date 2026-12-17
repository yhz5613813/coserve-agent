import { useEffect, useState } from 'react';
import { LoaderCircle, Lock, RotateCcw } from 'lucide-react';
import { withParameterValues, type ParameterState } from '../../shared/parameters';
import { sourceParameters, withSourceValues, type ParameterEdit } from '../../shared/source-parameters';
import { api } from '../api';
import { StageValues } from './Stage';
import { editValue } from './ChangePill';
import { useMorph } from '../scene/morph';

type Control = { name: string; label: string; value: number; min?: number; max?: number; step?: number; unit?: string };
/** A parameter change to build: a candidate source, or parameter-file values written before the build. */
export type Rebuild = { source: string; text: string; candidate?: string; parameters?: { hash: string; values: Record<string, number> }; hash: string | null };

const controlsOf = (text: string, state: ParameterState | null): Control[] => state?.document
  ? state.document.parameters.map(p => ({ ...p, step: p.step ?? (p.type === 'integer' ? 1 : undefined), unit: p.unit === 'unitless' ? undefined : p.unit }))
  : sourceParameters(text);
const shorten = (value: number) => String(Number(value.toPrecision(8)));

/**
 * Parameters of the part's current source as sliders. Changes stay local until 重建, so one rebuild makes one version.
 * `edits` are the values a running build is applying: the control marks the target and moves there together with the model.
 */
export function ParameterControls({ projectId, source, version, locked, edits, rebuild, onEdit }: {
  projectId: string; source: string; version: string; locked: string; edits: ParameterEdit[];
  rebuild: (request: Rebuild) => Promise<boolean>; onEdit: (state: { dirty: boolean; working: boolean }) => void;
}) {
  const morph = useMorph();
  const [text, setText] = useState<string>(), [state, setState] = useState<ParameterState | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({}), [error, setError] = useState(''), [working, setWorking] = useState(false);
  useEffect(() => {
    let live = true; setError('');
    void Promise.all([api.source(projectId, source), /\.py$/i.test(source) ? api.parameters(projectId, source) : null])
      .then(([next, parameters]) => { if (live) { setText(next); setState(parameters); } }, e => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [projectId, source, version]);
  const controls = text === undefined ? [] : controlsOf(text, state);
  const changed = controls.filter(p => draft[p.name] !== undefined && Number(draft[p.name]) !== p.value), dirty = changed.length > 0;
  useEffect(() => { onEdit({ dirty, working }); return () => onEdit({ dirty: false, working: false }); }, [dirty, working, onEdit]);

  let problem = '', request: Rebuild | undefined;
  if (dirty) try {
    for (const p of changed) if (!draft[p.name].trim() || !Number.isFinite(Number(draft[p.name]))) throw new Error(`${p.label}：请输入数值`);
    const values = Object.fromEntries(controls.map(p => [p.name, draft[p.name] === undefined ? p.value : Number(draft[p.name])]));
    if (state?.document && state.hash) { withParameterValues(state.document, values); request = { source, text: text!, parameters: { hash: state.hash, values }, hash: state.hash }; }
    else {
      for (const p of changed) if ((p.min !== undefined && values[p.name] < p.min) || (p.max !== undefined && values[p.name] > p.max)) throw new Error(`${p.label}：取值范围 ${p.min ?? '–'} 到 ${p.max ?? '–'}`);
      request = { source, text: text!, candidate: withSourceValues(text!, values), hash: state?.hash ?? null };
    }
  } catch (e) { problem = (e as Error).message; }
  const apply = async () => {
    if (!request) return;
    setWorking(true);
    try { if (await rebuild(request)) setDraft({}); } finally { setWorking(false); }
  };
  if (error) return <p className="pi-note" role="alert">{error}</p>;
  if (text === undefined) return <p>正在读取参数…</p>;
  if (!controls.length) return <p>源码没有声明可调参数。可以在对话中让 AI 把主要尺寸设为命名参数。</p>;
  return <div className="pc">
    <StageValues rows={controls.map(p => { const edit = edits.find(e => e.name === p.name); return { label: p.label, value: [edit ? editValue(edit, morph).text : shorten(p.value), p.unit].filter(Boolean).join(' '), busy: !!edit }; })}/>
    {locked && <p className="pi-note"><Lock/>{locked}</p>}
    {controls.map(p => {
      const edit = edits.find(e => e.name === p.name), moving = edit && editValue(edit, morph), shown = moving?.text ?? draft[p.name] ?? shorten(p.value), number = moving?.value ?? Number(shown);
      const at = (value: number) => `${Math.max(0, Math.min(1, (value - p.min!) / (p.max! - p.min!))) * 100}%`;
      const ranged = p.min !== undefined && p.max !== undefined && p.max > p.min;
      const set = (value: string) => setDraft(old => ({ ...old, [p.name]: value }));
      return <div className="pc-row" key={p.name} data-state={edit ? 'busy' : changed.includes(p) ? 'edited' : undefined}>
        {ranged && <input type="range" aria-label={`${p.label} 滑块`} min={p.min} max={p.max} step={p.step ?? 'any'} value={number} disabled={!!locked || working}
          style={{ ['--fill' as string]: at(number), ...(edit && { ['--target' as string]: at(edit.to) }) }} onChange={e => set(shorten(Number(e.target.value)))}/>}
        <label title={ranged ? `${p.name} · ${p.min} 到 ${p.max}` : p.name}><span>{p.label}</span>
          {edit ? morph === null && <em>→ {shorten(edit.to)}</em> : changed.includes(p) && <s>{shorten(p.value)}</s>}
          <input type="number" aria-label={p.label} value={shown} min={p.min} max={p.max} step={p.step ?? 'any'} disabled={!!locked || working}
            onChange={e => set(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void apply(); }}/>
          {p.unit && <small>{p.unit}</small>}</label>
      </div>;
    })}
    {problem && <p className="pi-note" role="alert">{problem}</p>}
    {dirty && <nav><button className="pi-primary" disabled={!request || !!locked || working} onClick={() => void apply()}>{working ? <><LoaderCircle className="spin"/>正在重建</> : `重建 · ${changed.length} 项修改`}</button>
      <button disabled={working} onClick={() => setDraft({})}><RotateCcw/>还原</button></nav>}
  </div>;
}
