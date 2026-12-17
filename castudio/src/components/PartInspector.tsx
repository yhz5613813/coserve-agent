import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Box, ChevronRight, Eye, EyeOff, FlaskConical, History, Link2, ListTree, Lock, MoveHorizontal, ScanLine, Shapes, SlidersHorizontal, Thermometer, X } from 'lucide-react';
import type { MeshInfo } from '../scene/renderer';
import type { Artifact, Part, Project } from '../../shared/types';
import type { CadInspectionJob } from '../../shared/cad-inspections';
import { ruleLimit, sourceParameters, type ParameterEdit } from '../../shared/source-parameters';
import { api, request } from '../api';
import { ParameterControls, type Rebuild } from './ParameterControls';
import { StageCard, StageContext, StageRows, StageValues, type Tone } from './Stage';
import { faceInBox, readFaces } from '../scene/changes';

const labels: Record<string, string> = { diameter: '直径', profile: '母线截面', tangent: '接缝切平面夹角', gap: '接缝间隙', alignment: '对齐偏差', axis_angle: '轴线夹角', axis_distance: '轴线距离' };
const verdicts = { pass: '通过', fail: '未通过', unknown: '待确认' } as const;
const shorten = (value: number) => String(Number(value.toPrecision(6)));
const runs = { succeeded: ['已完成', 'pass'], failed: ['失败', 'fail'], running: ['计算中', 'busy'] } as const;
const visibleMeshes = 8;
type Release = { id: string; createdAt: string; formats: string[]; primarySource: string; restoredFrom?: string;
  measurements?: { offsets: { a: string; b: string; axis: string; mm: number; tolerance: number; evidence: string; toleranceSource: string; actual: number }[] } };
type Feature = { name: string; kind: string; line: number; source: string; inputs: string[]; parameters: string[]; constraints: string[] };
type Props = {
  meshes: MeshInfo[]; selected?: string; select(id: string): void; visibility(ids: string[], visible: boolean): void;
  project: Project; files: Artifact[]; path?: string; hash?: string; blocked: boolean;
  part?: Part; partName: string; assembly(): void; hasAssembly: boolean;
  /** Whether the inspector is the page shown in the studio card. */
  active: boolean;
  /** The model is being read: without `meshes` for the first time, with them to replace the one shown. */
  loading: boolean;
  /** Which sections are open; kept by the caller so it carries over to another part. */
  sections: Sections; setSections(next: (old: Sections) => Sections): void;
  openSource(path: string): void;
  /** Values a running build applies; undefined when nothing is being rebuilt. */
  edits?: ParameterEdit[]; agent: boolean; source?: string;
  rebuild(request: Rebuild): Promise<boolean>; onEdit(state: { dirty: boolean; working: boolean }): void;
  inspect(): void; tree(): void; analyze(mode: 'structural' | 'thermal' | 'parametric'): void;
  compare(revision: string, path: string, label: string): void; restored(): void;
};
export type Sections = Record<'tree' | 'parameters' | 'features' | 'analysis' | 'history', boolean>;
const verdictColor = { pass: '#4f9d69', fail: '#e4764a' };
/** One line of the constraint list and the card that explains it; `definedIn` is the source that declares it. */
type Constraint = { definedIn?: string; key: string; title: string; state: string; tone?: Tone; rows?: Parameters<typeof StageRows>[0]['rows']; evidence?: string; detail?: string;
  /** Bounding boxes in mm of the measured faces, when the result belongs to the model on screen. */
  faces?: { min: number[]; max: number[]; size: number[] }[] };

/** Splits a published `name = value  # note` line for display; the whole line stays available as the title. */
function assignment(line: string) {
  const match = /^(\w+)\s*=\s*(.+?)(?:\s+#\s*(.+))?$/.exec(line);
  return match ? { name: match[1], value: match[2], note: match[3] } : { name: line, value: '', note: undefined };
}

function Section({ icon, title, count, tone, open, onToggle, children }: { icon: ReactNode; title: string; count: ReactNode; tone?: Tone; open: boolean; onToggle(open: boolean): void; children: ReactNode }) {
  return <details className="pi-section" open={open} onToggle={event => onToggle(event.currentTarget.open)}>
    <summary><ChevronRight className="pi-chevron"/>{icon}<strong>{title}</strong><span className="pi-count" data-tone={tone}>{count}</span></summary>
    <div className="pi-body">{children}</div>
  </details>;
}

function Excerpt({ project, revision, node }: { project: string; revision: string; node: Feature }) {
  const [excerpt, setExcerpt] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    fetch(api.revisionFileUrl(project, revision, node.source), { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('原修订源码不可用');
      const start = Math.max(0, node.line - 2);
      setExcerpt((await response.text()).split('\n').slice(start, node.line + 10).map((line, i) => `${start + i + 1}  ${line}`).join('\n'));
    }).catch(error => { if (!controller.signal.aborted) setExcerpt((error as Error).message); });
    return () => controller.abort();
  }, [project, revision, node.source, node.line]);
  return <><small>{node.source}:{node.line}</small><pre>{excerpt || '读取中…'}</pre></>;
}

function Snapshot({ project, revision, node, icon, title }: { project: string; revision: string; node: Feature; icon: ReactNode; title: string }) {
  const [opened, setOpened] = useState(false);
  return <details className="pi-item" onToggle={event => { if (event.currentTarget.open) setOpened(true); }}>
    <summary className="pi-row">{icon}<span>{title}</span><small>第 {node.line} 行</small><ChevronRight className="pi-chevron"/></summary>
    <div className="pi-detail">
      {node.inputs.length > 0 && <p>输入 · {node.inputs.join('、')}</p>}
      {node.kind === 'feature' && node.constraints.map((c, i) => <p key={i}>约束 · {c}</p>)}
      {opened && <Excerpt project={project} revision={revision} node={node}/>}
    </div>
  </details>;
}

/** The studio card's sections for the current part: assembly and constraints, features, live parameters, analysis and published versions. */
export function PartInspector({ project, files, path, hash, blocked, inspect, tree, analyze, compare, restored, meshes, selected, select, visibility, part, assembly, hasAssembly, edits, agent, source, rebuild, onEdit, partName, active, loading, sections, setSections, openSource }: Props) {
  const base = 'api/projects/' + encodeURIComponent(project.id);
  const [releases, setReleases] = useState<Release[]>([]);
  const [graph, setGraph] = useState<{ revision: string; nodes: Feature[] }>();
  const [jobs, setJobs] = useState<CadInspectionJob[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<{ id: string; base: string }>();
  const current = releases[0];
  const features = graph && graph.revision === current?.id ? graph.nodes : [];
  useEffect(() => {
    const controller = new AbortController(), signal = controller.signal;
    setError('');
    const fail = (e: Error) => { if (!signal.aborted) setError(e.message); };
    request<Release[]>(base + '/publications', { signal }).then(list => {
      if (!signal.aborted) setReleases(list);
    }).catch(fail);
    request<CadInspectionJob[]>(base + '/cad-inspections', { signal }).then(rows => {
      if (!signal.aborted) setJobs(rows);
    }).catch(fail);
    return () => controller.abort();
  }, [base, files]);

  useEffect(() => {
    if (!current) return;
    const controller = new AbortController(), signal = controller.signal;
    request<{ revision: string; nodes: Feature[] }>(base + '/publications/' + current.id + '/features', { signal })
      .then(data => { if (!signal.aborted) setGraph(data); })
      .catch(e => { if (!signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [base, current?.id]);

  async function restore(id: string) {
    setSaving(true);
    try {
      await request(base + '/publications/' + id + '/restore', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partId: project.partId, baseRevision: current.id, requestId: crypto.getRandomValues(new Uint32Array(4)).join('-') }),
      });
      restored();
    } catch (e) { setError((e as Error).message); }
    finally { setSaving(false); setConfirm(undefined); }
  }

  const [focus, setFocus] = useState(''), [parameterCount, setParameterCount] = useState<number>();
  const section = (key: keyof Sections) => ({ open: sections[key], onToggle: (open: boolean) => setSections(old => old[key] === open ? old : { ...old, [key]: open }) });
  // While values are being rebuilt their rows are on top; afterwards the card returns to where it was, unless the user scrolled meanwhile.
  const root = useRef<HTMLDivElement>(null), changing = !!edits?.length;
  useLayoutEffect(() => {
    const scroller = root.current?.closest<HTMLElement>('.studio-card-body'), target = root.current?.querySelector<HTMLElement>('[data-section=parameters]');
    if (!changing || !active || !scroller || !target) return;
    const before = { top: scroller.scrollTop, open: sections.parameters }, gestures = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    let following = true;
    const release = () => { following = false; };
    setSections(old => ({ ...old, parameters: true }));
    const follow = () => { if (following) scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top; };
    const resized = new ResizeObserver(follow); resized.observe(target); follow();
    gestures.forEach(type => scroller.addEventListener(type, release, { passive: true }));
    return () => {
      resized.disconnect(); gestures.forEach(type => scroller.removeEventListener(type, release));
      if (!following) return;
      setSections(old => ({ ...old, parameters: before.open }));
      requestAnimationFrame(() => { scroller.scrollTop = before.top; });
    };
  }, [changing, active]);
  const operations = features.filter(n => n.kind === 'feature');
  const values = features.filter(n => n.kind === 'params').flatMap(n => n.parameters);
  const current3d = !!path && !!current?.formats.includes(path), building = edits !== undefined;
  // A rebuild without a relation check keeps the last measured relations visible, marked as not yet checked for this version.
  const checkedIn = releases.find(r => r.measurements?.offsets.length), outdated = checkedIn !== current;
  const measured: Constraint[] = (checkedIn?.measurements?.offsets ?? []).map((o, i) => ({
    key: `offset-${i}`, title: `${o.a} ↔ ${o.b}`, ...(building ? { state: '重建中', tone: 'busy' as const } : outdated ? { state: '待复核' } : { state: '满足', tone: 'pass' as const }),
    rows: [['方向', o.axis.toUpperCase()], [outdated ? '旧版实测' : '实测', `${shorten(o.actual)} mm`], ['要求', `${shorten(o.mm)} ± ${shorten(o.tolerance)} mm`], ['偏差', `${shorten(o.actual - o.mm)} mm`]],
    evidence: o.evidence, detail: `公差来源 · ${o.toleranceSource}${outdated ? '。当前版本尚未复核，可在对话中要求检查' : ''}`,
  }));
  const checked: Constraint[] = jobs.flatMap(job => {
    const same = !job.stale && path === job.source.path && hash?.replace(/^sha256:/, '') === job.source.sha256;
    return (job.result?.features?.checks ?? []).map((check, i): Constraint => ({
      key: job.id + i, title: labels[String(check.request.kind)] ?? '测量', state: same ? verdicts[check.status] : '旧版结果', tone: same && check.status !== 'unknown' ? check.status : undefined,
      rows: [['实测', check.actual == null ? null : `${shorten(check.actual)} ${check.unit}`, same && check.status === 'fail' ? 'fail' : undefined],
        ['目标', typeof check.request.target === 'number' ? `${shorten(check.request.target)} ${check.unit}` : null],
        ['允许公差', typeof check.request.tolerance === 'number' ? `± ${shorten(check.request.tolerance)} ${check.unit}` : '待确认'],
        ['偏差', check.deviation == null ? null : `${shorten(check.deviation)} ${check.unit}`, same && check.status === 'fail' ? 'fail' : undefined]],
      faces: same ? [check.request.a, check.request.b].flatMap(index => typeof index === 'number' ? job.result!.features!.faces[index]?.bbox_mm ?? [] : []) : undefined,
      evidence: check.request.evidence == null ? undefined : String(check.request.evidence),
      detail: [check.reason && '请核对实体、单位、测量基准和公差来源', `${job.source.path} · ${job.source.sha256.slice(0, 10)}`].filter(Boolean).join(' · '),
    }));
  });
  const declaredValues = sourceParameters(['# ---- params', ...values].join('\n'));
  const declared: Constraint[] = features.flatMap(n => n.constraints.map(text => ({ text, source: n.source }))).map(({ text, source: definedIn }, i) => {
    const rule = ruleLimit(text, declaredValues);
    const affected = edits?.some(edit => text.includes(edit.label) || text.includes(edit.name));
    return { key: `declared-${i}`, title: text, ...(affected ? { state: '重建中', tone: 'busy' as const } : { state: '未测量' }), definedIn, rows: [['对象', rule ? `${partName} · ${rule.subject}` : partName], ['要求', rule?.limit ?? text], ['实测', undefined]] };
  });
  const constraints = [...measured, ...checked, ...declared], focused = constraints.find(c => c.key === focus);
  // The faces a check measured are marked on the model while its card is open.
  const { view } = useContext(StageContext), measuredFaces = active && !building && (focused?.tone === 'pass' || focused?.tone === 'fail') && focused.faces?.length ? focused : undefined;
  useEffect(() => {
    const engine = view.current?.engine(), model = measuredFaces && engine?.faceMeshes();
    if (!engine || !measuredFaces || !model) return;
    const all = readFaces(model), color = verdictColor[measuredFaces.tone as 'pass' | 'fail'];
    engine.mark(measuredFaces.faces!.flatMap(box => faceInBox(all, box) ?? []).map(({ mesh, face }) => ({ mesh, face, color })));
    return () => engine.mark([]);
  }, [measuredFaces?.key, measuredFaces?.tone, meshes]);
  const locked = building ? '重建中，暂不可改' : agent ? 'AI 修改中，暂不可改' : blocked ? '源码未保存，暂不可改' : '';
  const missing = <p>{current ? '源码没有特征标注' : '还没有发布版本'}</p>;
  const toggles = (['structural', 'thermal'] as const).flatMap(mode => part?.[mode] ? [{ name: mode === 'thermal' ? '热' : '结构', mode, text: runs[part[mode]][0], tone: runs[part[mode]][1] }] : []);
  const ran = toggles.find(run => run.tone === 'fail') ?? toggles.find(run => run.tone === 'busy') ?? toggles[0];
  return <div className="part-inspector" ref={root}>
    {error && <p className="pi-note" role="alert">{error}</p>}
    {active && focused && <StageCard icon={<Link2/>} title={focused.title} badge={focused.state} tone={focused.tone} aside={<button className="icon-button" aria-label="关闭约束详情" onClick={() => setFocus('')}><X/></button>}>
      {focused.rows && <StageRows rows={focused.rows}/>}
      {focused.evidence && <p>依据 · {focused.evidence}</p>}
      {focused.detail && <p>{focused.detail}</p>}
      {focused.definedIn && <button className="text-button" onClick={() => openSource(focused.definedIn!)}>查看约束定义</button>}
    </StageCard>}

    <Section {...section('tree')} icon={<Box/>} title="装配树与约束" count={!meshes.length ? loading ? '读取中…' : '暂无部件' : `${meshes.length} 个部件${loading ? ' · 更新中' : ''}`}>
      {meshes.slice(0, visibleMeshes).map(mesh => <div className="pi-row" key={mesh.id} data-selected={selected === mesh.id || undefined} data-hidden={!mesh.visible || undefined}>
        <button aria-pressed={selected === mesh.id} onClick={() => select(mesh.id)}><Box/><span title={mesh.name}>{mesh.name}</span></button>
        <button className="pi-eye" aria-label={`${mesh.visible ? '隐藏' : '显示'} ${mesh.name}`} onClick={() => visibility([mesh.id], !mesh.visible)}>{mesh.visible ? <Eye/> : <EyeOff/>}</button>
      </div>)}
      {meshes.length > visibleMeshes && <button className="pi-row" onClick={tree}><ListTree/><span>全部 {meshes.length} 个部件</span><ChevronRight className="pi-go"/></button>}
      {hasAssembly && <button className="pi-row" onClick={assembly}><MoveHorizontal/><span>组件位置</span><ChevronRight className="pi-go"/></button>}
      {constraints.length > 0 && <div className="pi-row pi-subhead"><Link2/><strong>约束</strong><small>{constraints.length}</small></div>}
      {constraints.map(c => <button className="pi-row" key={c.key} data-tone={c.tone} data-state={c.tone} aria-pressed={focus === c.key} onClick={() => setFocus(focus === c.key ? '' : c.key)}>
        <Link2/><span title={c.title}>{c.title}</span><small>{c.state}</small></button>)}
    </Section>

    <div data-section="parameters"><Section {...section('parameters')} icon={<SlidersHorizontal/>} title="参数" count={locked || (source && !source.startsWith('parametric/') ? parameterCount ?? '' : values.length || '')} tone={building || agent ? 'busy' : undefined}>
      {!source ? <p>{path ? '当前模型没有关联的源码，不能调参。' : '还没有模型。在对话中描述零件，或从模板开始。'}</p>
        : source.startsWith('parametric/') ? <>
          <StageValues rows={values.map(assignment).filter(v => /^-?[\d.]+$/.test(v.value)).map(v => ({ label: v.note && !v.note.startsWith('ui:') ? v.note : v.name, value: v.value }))}/>
          <dl>{values.map((line, i) => { const { name, value, note } = assignment(line); return [<dt key={'t' + i} title={line}>{name}{note && !note.startsWith('ui:') && <small>{note}</small>}</dt>, <dd key={'d' + i}>{value}</dd>]; })}</dl>
        </> : <ParameterControls key={source} projectId={project.id} source={source} version={`${current?.id}/${files.find(f => f.path === source)?.modified}/${files.find(f => f.path === source.replace(/\.py$/i, '.parameters.json'))?.modified}`}
          locked={!!locked} onCount={setParameterCount} edits={edits ?? []} rebuild={rebuild} onEdit={onEdit}/>}
      {(!source || source.startsWith('parametric/')) && <nav><button className={source ? 'pi-primary' : undefined} onClick={() => analyze('parametric')}>{source ? '打开参数程序' : '参数化建模'}</button></nav>}
    </Section></div>

    <Section {...section('features')} icon={<ListTree/>} title="特征树" count={operations.length || ''}>
      {operations.length ? operations.map(node => <Snapshot key={current.id + node.source + node.line} project={project.id} revision={current.id} node={node} icon={<Shapes/>} title={node.name}/>) : missing}
    </Section>

    <Section {...section('analysis')} icon={<FlaskConical/>} title="分析" count={ran ? `${ran.name}${ran.text}` : ''} tone={ran?.tone}>
      {(['structural', 'thermal'] as const).map(mode => {
        const [text, tone] = part?.[mode] ? runs[part[mode]] : ['未运行', undefined];
        return <button key={mode} className="pi-row" data-tone={tone} data-state={tone === 'busy' ? tone : undefined} onClick={() => analyze(mode)}>
          {mode === 'thermal' ? <Thermometer/> : <FlaskConical/>}<span>{mode === 'thermal' ? '热分析' : '结构仿真'}</span>
          <small>{text}</small><ChevronRight className="pi-go"/>
        </button>;
      })}
      <button className="pi-row" onClick={inspect}><ScanLine/><span>几何检查</span><small>{checked.length ? `${checked.length} 项` : '未运行'}</small><ChevronRight className="pi-go"/></button>
    </Section>

    <Section {...section('history')} icon={<History/>} title="发布历史" count={`${releases.length} 版`}>
      {!releases.length && <p>还没有发布版本</p>}
      {blocked && releases.length > 1 && <p className="pi-note"><Lock/>正在处理或有未保存的修改，暂时不能恢复历史版本。</p>}
      <ol className="pi-timeline">{releases.map((r, i) => {
        const label = '第 ' + (releases.length - i) + ' 版';
        const model = r.formats.find(f => f === path) ?? r.formats.find(f => /\.(step|stp|glb|stl|obj)$/i.test(f));
        return <li key={r.id} data-current={i === 0 || undefined}>
          <header><strong title={r.id}>{label}</strong>{i === 0 && <span className="pi-badge" data-tone={building ? 'busy' : 'pass'}>{building ? '重建中' : '当前'}</span>}{r.restoredFrom && <span className="pi-badge">恢复</span>}
            <time dateTime={r.createdAt} title={new Date(r.createdAt).toLocaleString()}>{new Date(r.createdAt).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time></header>
          <a href={api.revisionFileUrl(project.id, r.id, r.primarySource)} download>{r.primarySource}</a>
          {i > 0 && (confirm?.id === r.id && confirm.base === current.id ? <>
            <p>将{label}的源码和模型恢复为新版，当前版保留在历史中。</p>
            <nav><button className="pi-primary" disabled={saving || blocked} onClick={() => restore(r.id)}>确认恢复</button>
              <button disabled={saving} onClick={() => setConfirm(undefined)}>取消</button></nav>
          </> : <nav>{model && <button onClick={() => compare(r.id, model, label)}>对比</button>}
            <button disabled={saving || blocked || !project.partId} onClick={() => setConfirm({ id: r.id, base: current.id })}>恢复为新版</button></nav>)}
        </li>;
      })}</ol>
    </Section>
    {current && !current3d && path && <p className="pi-note">视口显示的 {path.split('/').pop()} 不属于当前发布版本。</p>}
  </div>;
}
