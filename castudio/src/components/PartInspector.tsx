import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Box, ChevronRight, CircleDot, FlaskConical, History, Link2, ListTree, Lock, ScanLine, Shapes, SlidersHorizontal, Thermometer } from 'lucide-react';
import type { MeshInfo } from '../scene/renderer';
import type { Artifact, Part, Project } from '../../shared/types';
import type { CadInspectionJob } from '../../shared/cad-inspections';
import { api, request } from '../api';
import '../inspector.css';

const labels: Record<string, string> = { diameter: '直径', profile: '母线截面', tangent: '接缝切平面夹角', gap: '接缝间隙', alignment: '对齐偏差', axis_angle: '轴线夹角', axis_distance: '轴线距离' };
const verdicts = { pass: '通过', fail: '未通过', unknown: '待确认' } as const;
const runs = { succeeded: ['历史结果', 'pass'], failed: ['上次失败', 'fail'], running: ['计算中', 'busy'] } as const;
const visibleMeshes = 6;
type Release = { id: string; createdAt: string; formats: string[]; primarySource: string; restoredFrom?: string };
type Feature = { name: string; kind: string; line: number; source: string; inputs: string[]; parameters: string[]; constraints: string[] };
type Props = {
  meshes: MeshInfo[]; selected?: string; select(id: string): void; overlay: HTMLElement | null;
  project: Project; files: Artifact[]; path?: string; hash?: string; blocked: boolean;
  part?: Part; assembly(): void; hasAssembly: boolean;
  inspect(): void; tree(): void; analyze(mode: 'structural' | 'thermal' | 'parametric'): void;
  compare(revision: string, path: string, label: string): void; restored(): void;
};

/** Splits a published `name = value  # note` line for display; the whole line stays available as the title. */
function assignment(line: string) {
  const match = /^(\w+)\s*=\s*(.+?)(?:\s+#\s*(.+))?$/.exec(line);
  return match ? { name: match[1], value: match[2], note: match[3] } : { name: line, value: '', note: undefined };
}

function Section({ icon, title, count, open, children }: { icon: ReactNode; title: string; count: string; open?: boolean; children: ReactNode }) {
  return <details className="pi-section" open={open}>
    <summary><ChevronRight className="pi-chevron"/>{icon}<strong>{title}</strong><span className="pi-count">{count}</span></summary>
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

export function PartInspector({ project, files, path, hash, blocked, inspect, tree, analyze, compare, restored, meshes, selected, select, overlay, part, assembly, hasAssembly }: Props) {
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
        body: JSON.stringify({ partId: project.partId, baseRevision: current.id, requestId: crypto.randomUUID() }),
      });
      restored();
    } catch (e) { setError((e as Error).message); }
    finally { setSaving(false); setConfirm(undefined); }
  }

  const parameters = features.filter(n => n.kind === 'params');
  const operations = features.filter(n => n.kind === 'feature');
  const constraints = features.flatMap(n => n.constraints);
  const values = parameters.flatMap(n => n.parameters);
  const checks = jobs.flatMap(j => j.result?.features?.checks ?? []);
  const shown = !!path && !!current?.formats.includes(path);
  const missing = <p>{current ? '发布源码中没有对应标注' : '还没有发布版本'}</p>;
  const offscreen = current && !shown && <p className="pi-note">以下内容来自第 {releases.length} 版 {current.primarySource}，视口当前显示的不是这一版的文件。</p>;
  return <div className="part-inspector">
    {error && <p className="pi-note" role="alert">{error}</p>}
    {overlay && shown && values.length > 0 && createPortal(
      <div className="published-values" title={values.join('\n')}><span>第 {releases.length} 版</span>
        {values.slice(0, 2).map((v, i) => { const { name, value } = assignment(v); return <span key={i}>{name} <code>{value}</code></span>; })}
      </div>, overlay)}

    <Section open icon={<Box/>} title="装配与部件" count={`${meshes.length} 个网格`}>
      {meshes.slice(0, visibleMeshes).map(mesh => <button className="pi-row" key={mesh.id} aria-pressed={selected === mesh.id} onClick={() => select(mesh.id)}>
        <Box/><span title={mesh.name}>{mesh.name}</span><small data-tone={mesh.visible ? 'pass' : undefined}>{mesh.visible ? '可见' : '已隐藏'}</small>
      </button>)}
      {meshes.length > visibleMeshes && <button className="pi-row" onClick={tree}><ListTree/><span>其余 {meshes.length - visibleMeshes} 个部件</span><ChevronRight className="pi-go"/></button>}
      {constraints.length > 0 && <>
        <div className="pi-row pi-subhead"><Link2/><strong>设计约束</strong><small>{constraints.length}</small></div>
        {constraints.map((c, i) => <div className="pi-row pi-text" key={i}><CircleDot/><span>{c}</span></div>)}
      </>}
      <nav><button onClick={tree}>模型树与可见性</button><button onClick={assembly}>{hasAssembly ? '编辑装配' : '新建装配'}</button></nav>
    </Section>

    <Section icon={<ListTree/>} title="特征树" count={`${operations.length} 个特征`}>
      {operations.length ? <>{offscreen}{operations.map(node => <Snapshot key={current.id + node.source + node.line} project={project.id} revision={current.id} node={node} icon={<Shapes/>} title={node.name}/>)}</> : missing}
    </Section>

    <Section open icon={<SlidersHorizontal/>} title="参数" count={`${values.length} 项`}>
      {parameters.length ? <>{offscreen}{parameters.map(node => <div key={current.id + node.source + node.line}>
        <dl>{node.parameters.map((line, i) => { const { name, value, note } = assignment(line); return [<dt key={'t' + i} title={line}>{name}{note && <small>{note}</small>}</dt>, <dd key={'d' + i}>{value}</dd>]; })}</dl>
        <Snapshot project={project.id} revision={current.id} node={node} icon={<SlidersHorizontal/>} title={node.name}/>
      </div>)}</> : missing}
      <nav><button onClick={() => analyze('parametric')}>打开参数编辑器</button></nav>
    </Section>

    <Section icon={<History/>} title="发布历史" count={`${releases.length} 版`}>
      {!releases.length && <p>还没有发布版本</p>}
      {blocked && releases.length > 1 && <p className="pi-note"><Lock/>正在处理或有未保存的修改，暂时不能恢复历史版本。</p>}
      <ol className="pi-timeline">{releases.map((r, i) => {
        const label = '第 ' + (releases.length - i) + ' 版';
        const model = r.formats.find(f => f === path) ?? r.formats.find(f => /\.(step|stp|glb|stl|obj)$/i.test(f));
        return <li key={r.id} data-current={i === 0 || undefined}>
          <header><strong title={r.id}>{label}</strong>{i === 0 && <span className="pi-badge" data-tone="pass">当前</span>}{r.restoredFrom && <span className="pi-badge">恢复</span>}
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

    <Section open={checks.length > 0} icon={<ScanLine/>} title="检查与分析" count={`${checks.length} 项`}>
      {(['structural', 'thermal'] as const).map(mode => {
        const [text, tone] = part?.[mode] ? runs[part[mode]] : ['设置工况', undefined];
        return <button key={mode} className="pi-row" onClick={() => analyze(mode)}>
          {mode === 'thermal' ? <Thermometer/> : <FlaskConical/>}<span>{mode === 'thermal' ? '热分析 · 温度场' : '结构仿真 · 应力与位移'}</span>
          <small data-tone={tone}>{text}</small><ChevronRight className="pi-go"/>
        </button>;
      })}
      <button className="pi-row" onClick={inspect}><ScanLine/><span>几何检查与对比</span>{!checks.length && <small>暂无测量</small>}<ChevronRight className="pi-go"/></button>
      {jobs.map(job => {
        const same = !job.stale && path === job.source.path && hash?.replace(/^sha256:/, '') === job.source.sha256;
        return job.result?.features?.checks.map((check, i) => <details className="pi-check" key={job.id + i} data-state={same ? check.status : 'old'}>
          <summary className="pi-row"><ScanLine/><span>{labels[String(check.request.kind)] ?? '测量'}</span>
            <span className="pi-badge" data-tone={same ? check.status : undefined}>{same ? verdicts[check.status] : `历史或未核对 · ${verdicts[check.status]}`}</span></summary>
          <div className="pi-detail">
            <dl>
              {check.actual != null && <><dt>实测值</dt><dd>{check.actual} {check.unit}</dd></>}
              {check.request.target != null && <><dt>目标值</dt><dd>{String(check.request.target)} {check.unit}</dd></>}
              <dt>允许公差</dt><dd>{check.request.tolerance == null ? '待确认' : '±' + String(check.request.tolerance) + ' ' + check.unit}</dd>
              {check.deviation != null && <><dt>偏差</dt><dd data-tone={same ? check.status : undefined}>{check.deviation} {check.unit}</dd></>}
            </dl>
            {check.request.evidence != null && <p>依据 · {String(check.request.evidence)}</p>}
            {check.reason && <p title={check.reason}>请核对实体、单位、测量基准和公差来源</p>}
            <small>{job.source.path} · {job.source.sha256.slice(0, 10)} · 检查面号独立于视口编号</small>
            <details><summary>检查输入</summary><pre>{JSON.stringify(check.request, null, 2)}</pre></details>
          </div>
        </details>);
      })}
    </Section>
  </div>;
}
