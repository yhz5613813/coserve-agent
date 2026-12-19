import { useContext, useEffect, useRef, useState } from 'react';
import { StageContext } from './Stage';
import type { Artifact, AssemblyComponent, AssemblyView, Part } from '../../shared/types';
import { api } from '../api';
import { Numeric } from './Numeric';
import { fileLabel } from './FilePanel';
import { Box, ChevronRight, Plus, Pencil, Check, Play, SkipForward } from 'lucide-react';

const axes = ['X', 'Y', 'Z'] as const;
const componentFile = (f: Artifact) => f.category === 'cad' && /\.(step|stp|glb|stl)$/i.test(f.name);

/** Component list of the current part's assembly.json. Every edit is saved at once (PUT with the last etag); `revision` reloads the list after the file changed. */
export function AssemblyPanel({ projectId, parts, revision, ready, active, treeRequest }: { projectId: string; parts: Part[]; revision: number; ready: boolean; active: boolean; treeRequest: number }) {
  const { view: viewport, meshes, selection } = useContext(StageContext);
  const selected = meshes?.find(m => m.id === selection?.meshId)?.componentId;
  const [query, setQuery] = useState(''), [fileQuery, setFileQuery] = useState('');
  const [opened, setOpened] = useState('');
  const [editing, setEditing] = useState('');
  const [expanded, setExpanded] = useState(true);
  const [adding, setAdding] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 2400);
    return () => clearTimeout(timer);
  }, [saved]);
  const [playing, setPlaying] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (treeRequest && selected && !editing && !adding) { setQuery(''); setExpanded(true); }
  }, [treeRequest]);
  useEffect(() => { if (opened !== editing) setEditing(''); }, [opened]);
  useEffect(() => {
    if (!playing && (!treeRequest || editing || adding)) return;
    const item = list.current?.querySelector<HTMLElement>(playing ? '[data-playing]' : '[data-selected]');
    const card = list.current?.closest<HTMLElement>('.studio-card-body');
    if (item && card && card.scrollHeight > card.clientHeight) {
      const bounds = card.getBoundingClientRect(), row = item.getBoundingClientRect();
      if (row.top < bounds.top || row.bottom > bounds.bottom) card.scrollTop += row.top - bounds.top;
    }
  }, [treeRequest, playing, expanded, query]);
  const stop = useRef<(() => void) | undefined>(undefined);
  const play = () => { stop.current = viewport.current?.engine()?.playAssembly(setPlaying); };
  const [view, setView] = useState<AssemblyView | null>(null), [error, setError] = useState(''), [working, setWorking] = useState(false);
  const seen = useRef('');
  const order = view?.components.filter(c => c.visible !== false && !c.missing).map(c => c.id).join('/') ?? '';
  useEffect(() => {
    if (active && ready && order && seen.current !== order) { seen.current = order; play(); }
    return () => stop.current?.();
  }, [active, ready, order]);
  const [addPart, setAddPart] = useState('default'), [candidates, setCandidates] = useState<Artifact[]>([]), [addPath, setAddPath] = useState('');
  useEffect(() => { let live = true; void api.assembly(projectId).then(v => { if (live) setView(v); }, e => { if (live) setError((e as Error).message); }); return () => { live = false; }; }, [projectId, revision]);
  const target = parts.find(p => p.slug === addPart);
  useEffect(() => {
    if (!target) return;
    setCandidates([]); setAddPath(''); setFileQuery('');
    let live = true;
    void api.files(target.id).then(list => { if (!live) return; const models = list.filter(componentFile); setCandidates(models); setAddPath(models[0]?.path ?? ''); }, e => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [target?.id]);
  const save = async (components: AssemblyComponent[]) => {
    if (!view) return;
    setWorking(true); setSaved(false); setError('');
    try { setView(await api.saveAssembly(projectId, view.etag, { version: 1, components: components.map(({ id, part, partId, revision, path, name, position, rotation, visible }) => ({ id, part, partId, revision, path, name, position, rotation, visible })) })); setSaved(true); if (components.length > view.components.length) setAdding(false); }
    catch (e) { setError((e as Error).message); setView(await api.assembly(projectId).catch(() => view)); }
    finally { setWorking(false); }
  };
  const components = view?.components ?? [];
  const shown = components.filter(c => [c.name, c.path, c.part, c.id].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const matches = candidates.filter(f => f.path.toLowerCase().includes(fileQuery.trim().toLowerCase()));
  const chosen = matches.find(f => f.path === addPath)?.path ?? matches[0]?.path;
  const change = (id: string, patch: Partial<AssemblyComponent>) => void save(components.map(c => c.id === id ? { ...c, ...patch } : c));
  const add = () => {
    if (!chosen || !target) return;
    let n = components.length + 1; while (components.some(c => c.id === `c${n}`)) n++;
    const same = components.filter(c => c.part === addPart).length;
    const pin = target.partId && target.currentRevision && target.formats?.includes(chosen)
      ? { partId: target.partId, revision: target.currentRevision } : {};
    void save([...components, { id: `c${n}`, part: addPart, ...pin, path: chosen, name: same ? `${target.name} ${same + 1}` : target.name, position: [0, 0, 0], rotation: [0, 0, 0] }]);
  };
  return <div className="assembly-root">
    <div className="assembly-tools">
      {working ? <small role="status">保存中</small> : saved && <small role="status" data-tone="pass"><Check/>已保存</small>}
      {components.filter(c => c.visible !== false && !c.missing).length > 1 && !matchMedia('(prefers-reduced-motion: reduce)').matches &&
        <button className="text-button" aria-label={playing ? '跳过' : '回放装配'} disabled={!ready} onClick={playing ? () => stop.current?.() : play}>{playing ? <><SkipForward/>跳过</> : <><Play/>回放</>}</button>}
      <button className="text-button" aria-label="添加组件" aria-expanded={adding || !components.length} onClick={() => { setExpanded(true); setAdding(!adding); }}><Plus/>添加</button>
    </div>
    <details className="pi-section" open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
      <summary><ChevronRight className="pi-chevron"/><Box/><strong>装配树</strong><small>{components.length}</small></summary>
      <div className="assembly-panel ui-stack">
    {error && <p role="alert" className="form-error">{error}</p>}
    {(components.length > 6 || query) && <input type="search" aria-label="搜索组件" placeholder="组件名、零件或路径" value={query} onChange={e => setQuery(e.target.value)}/>}
    <div className="component-tree" ref={list}>
    {shown.map(c => <details key={c.id} className="pi-item" data-selected={c.id === selected || undefined} data-playing={playing === c.id || undefined} open={opened === c.id}>
      <summary className="pi-row" onClick={e => {
        e.preventDefault();
        setOpened(opened === c.id ? '' : c.id);
      }}><ChevronRight className="pi-chevron"/><span title={c.path}>{c.name || c.path.split('/').pop()}</span><small data-tone={c.missing ? 'fail' : undefined}>{c.missing ? '缺失' : c.visible === false ? '隐藏' : !c.revision ? '工作区' : ''}</small></summary>
      {opened === c.id && <div className="ui-stack component-fields">
        {meshes?.filter(m => m.componentId === c.id && m.visible && m.faceCount).map(m =>
          <details key={m.id}><summary>{m.name} · {m.faceCount} 面</summary>
            <div className="feature-faces">{Array.from({ length: m.faceCount! }, (_, face) =>
              <button key={face} aria-pressed={selection?.meshId === m.id && selection.cadFace?.index === face}
                onClick={() => viewport.current?.selectFace(m.id, face)}>面 {face}</button>)}</div>
          </details>)}
        <div className="placement-summary">
          {editing === c.id ? <span>位置与旋转 · 自动保存</span> :
            <span title={'X / Y / Z · 旋转 ' + c.rotation.join(', ') + '°'}>位置 {c.position.join(' / ')} mm{c.rotation.some(Boolean) ? ' · 已旋转' : ''}</span>}
          <button className="text-button" aria-expanded={editing === c.id} onClick={() => setEditing(editing === c.id ? '' : c.id)}>
            {editing === c.id ? <><Check/>完成</> : <><Pencil/>编辑位置</>}
          </button>
        </div>
        {editing === c.id && <div className="ui-stack transform-inputs">
        {c.revision && parts.find(p => p.partId === c.partId)?.currentRevision && parts.find(p => p.partId === c.partId)?.currentRevision !== c.revision && <span className="ui-chip">有新版本，仍使用原版本</span>}
        <div className="assembly-vector">{axes.map((axis, i) => <Numeric key={axis} required label={`${axis}（mm）`} disabled={working} value={c.position[i]} onCommit={v => { if (v !== undefined && v !== c.position[i]) change(c.id, { position: c.position.map((old, j) => j === i ? v : old) as AssemblyComponent['position'] }); }}/>)}</div>
        <div className="assembly-vector">{axes.map((axis, i) => <Numeric key={axis} required label={`绕 ${axis}（°）`} disabled={working} value={c.rotation[i]} onCommit={v => { if (v !== undefined && v !== c.rotation[i]) change(c.id, { rotation: c.rotation.map((old, j) => j === i ? v : old) as AssemblyComponent['rotation'] }); }}/>)}</div>
        </div>}
        {c.missing && <p className="ui-hint warn">{c.missing}</p>}
        <details className="pi-item component-info"><summary className="pi-row"><ChevronRight className="pi-chevron"/>来源与管理</summary>
          <p>{c.path} · {c.revision ? '固定版本 ' + c.revision.slice(0, 8) : '工作区文件'}</p>
          <div className="ui-actions"><label className="ui-check"><input type="checkbox" checked={c.visible !== false} disabled={working} onChange={e => change(c.id, { visible: e.target.checked ? undefined : false })}/>显示</label><span className="ui-spacer"/><button className="text-button" disabled={working} onClick={() => void save(components.filter(item => item.id !== c.id))}>移除</button></div>
        </details>
      </div>}
    </details>)}
    {query && !shown.length && <p>没有匹配的组件</p>}
    </div>
    {(adding || !components.length) && <div className="add-component">
      <div className="ui-stack component-fields">
      <label className="ui-field">零件<select value={addPart} onChange={e => setAddPart(e.target.value)}>{parts.map(p => <option key={p.slug} value={p.slug}>{p.name}</option>)}</select></label>
      {candidates.length > 6 && <input type="search" aria-label="搜索 CAD 文件" placeholder="文件名或路径" value={fileQuery} onChange={e => setFileQuery(e.target.value)}/>}
      <label className="ui-field">CAD 文件<select value={chosen ?? ''} disabled={!matches.length} onChange={e => setAddPath(e.target.value)}>{matches.length ? matches.map(f => <option key={f.path} value={f.path} title={f.path}>{fileLabel(f)}</option>) : <option value="">{fileQuery ? '没有匹配的文件' : '该零件没有 STEP、GLB 或 STL'}</option>}</select></label>
      <div className="ui-actions"><button className="button" disabled={!view || !chosen || working} onClick={add}>添加到总成</button></div>
      </div>
    </div>}
    </div>
    </details>
  </div>;
}
