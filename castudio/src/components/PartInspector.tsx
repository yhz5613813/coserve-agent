import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Box, ChevronRight, History, Link2, ListTree, ScanLine, SlidersHorizontal } from 'lucide-react';
import type { MeshInfo } from '../scene/renderer';
import type { Artifact, Part, Project } from '../../shared/types';
import type { CadInspectionJob } from '../../shared/cad-inspections';
import { api, request } from '../api';

const labels: Record<string, string> = { diameter: '直径', profile: '母线截面', tangent: '接缝切平面夹角', gap: '接缝间隙', alignment: '对齐偏差', axis_angle: '轴线夹角', axis_distance: '轴线距离' };
type Release = { id: string; createdAt: string; formats: string[]; primarySource: string; restoredFrom?: string };
type Feature = { name: string; kind: string; line: number; source: string; inputs: string[]; parameters: string[]; constraints: string[] };
type Props = {
  meshes: MeshInfo[]; select(id: string): void; overlay: HTMLElement | null;
  project: Project; files: Artifact[]; path?: string; hash?: string; blocked: boolean;
  part?: Part; assembly(): void; hasAssembly: boolean;
  inspect(): void; tree(): void; analyze(mode: 'structural' | 'thermal' | 'parametric'): void;
  compare(revision: string, path: string, label: string): void; restored(): void;
};

function Snapshot({ project, revision, node }: { project: string; revision: string; node: Feature }) {
  const [excerpt, setExcerpt] = useState('');
  return <details onToggle={async event => {
    if (!event.currentTarget.open || excerpt) return;
    try {
      const response = await fetch(api.revisionFileUrl(project, revision, node.source));
      if (!response.ok) throw new Error('原修订源码不可用');
      const start = Math.max(0, node.line - 2);
      setExcerpt((await response.text()).split('\n').slice(start, node.line + 10).map((line, i) => `${start + i + 1}  ${line}`).join('\n'));
    } catch (error) { setExcerpt((error as Error).message); }
  }}>
    <summary>{node.kind === 'params' ? '参数' : '特征'} · {node.name}</summary>
    {node.inputs.length > 0 && <p>输入 · {node.inputs.join('、')}</p>}
    {node.parameters.map((p, i) => <code key={i}>{p}</code>)}
    {node.constraints.map((c, i) => <p key={i}>约束 · {c}</p>)}
    <small>发布源码 · {node.source}:{node.line}</small>
    <pre>{excerpt || '读取中…'}</pre>
  </details>;
}

export function PartInspector({ project, files, path, hash, blocked, inspect, tree, analyze, compare, restored, meshes, select, overlay, part, assembly, hasAssembly }: Props) {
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
  return <div className="part-inspector">
    {error && <p role="alert">{error}</p>}
    {overlay && path && current?.formats.includes(path) && values.length > 0 && createPortal(
      <div className="published-values" title={values.join('\n')}><span>第 {releases.length} 版</span>
        {values.slice(0, 2).map((v, i) => <code key={i}>{v}</code>)}
      </div>, overlay)}
    <details open>
      <summary><ChevronRight/><Box/>装配与部件<small>{meshes.length} 个网格</small></summary>
      {meshes.slice(0, 5).map(mesh => <button className="mesh-link" key={mesh.id} onClick={() => select(mesh.id)}>
        <Box size={14}/><span>{mesh.name}</span><small>{mesh.visible ? '可见' : '已隐藏'}</small>
      </button>)}
      <nav><button onClick={tree}>模型树与可见性</button><button onClick={assembly}>{hasAssembly ? '编辑装配' : '新建装配'}</button></nav>
      {constraints.length > 0 && <div className="studio-constraints"><Link2 size={14}/>设计约束
        {constraints.map((c, i) => <p key={i}>{c}</p>)}
      </div>}
    </details>
    {([['特征树', operations, <ListTree/>], ['参数', parameters, <SlidersHorizontal/>]] as const).map(([name, nodes, icon]) =>
      <details key={name}>
        <summary><ChevronRight/>{icon}{name}<small>{nodes.length} 组</small></summary>
        {current && <small>{current.primarySource} · 第 {releases.length} 版</small>}
        {current && (!path || !current.formats.includes(path)) && <p>视口未显示本次发布文件</p>}
        {!nodes.length && <p>{current ? '未找到对应标注' : '暂无发布源码'}</p>}
        {nodes.map(node => <Snapshot key={current.id + node.source + node.line} project={project.id} revision={current.id} node={node}/>)}
        {name === '参数' && <button onClick={() => analyze('parametric')}>打开参数编辑器</button>}
      </details>)}
    <details>
      <summary><ChevronRight/><History/>发布历史<small>{releases.length} 版</small></summary>
      {releases.map((r, i) => {
        const label = '第 ' + (releases.length - i) + ' 版';
        const model = r.formats.find(f => f === path) ?? r.formats.find(f => /\.(step|stp|glb|stl|obj)$/i.test(f));
        return <article key={r.id}>
          <strong title={r.id}>{label}{i === 0 && ' · 当前'}{r.restoredFrom && ' · 恢复'}</strong>
          <small>{new Date(r.createdAt).toLocaleString()}</small>
          <a href={api.revisionFileUrl(project.id, r.id, r.primarySource)} download>{r.primarySource}</a>
          {i > 0 && model && <button onClick={() => compare(r.id, model, label)}>对比</button>}
          {i > 0 && (confirm?.id === r.id && confirm.base === current.id ? <>
            <p>将{label}的源码和模型恢复为新版，当前版保留在历史中。</p>
            <button disabled={saving || blocked} onClick={() => restore(r.id)}>确认恢复</button>
            <button disabled={saving} onClick={() => setConfirm(undefined)}>取消</button>
          </> : <button disabled={saving || blocked || !project.partId} onClick={() => setConfirm({ id: r.id, base: current.id })}>恢复为新版</button>)}
        </article>;
      })}
    </details>
    <details open={checks.length > 0}>
      <summary><ChevronRight/><ScanLine/>检查与分析<small>{checks.length} 项</small></summary>
      {(['structural', 'thermal'] as const).map(mode => {
        const status = part?.[mode];
        return <button key={mode} className="mesh-link" onClick={() => analyze(mode)}>
          <span>{mode === 'thermal' ? '热分析 · 温度场' : '结构仿真 · 应力与位移'}</span>
          <small>{status ? { succeeded: '历史结果', failed: '上次失败', running: '计算中' }[status] : '设置工况'}</small><ChevronRight size={13}/>
        </button>;
      })}
      <button onClick={inspect}>几何检查与对比</button>
      {!checks.length && <p>暂无局部测量结果</p>}
      {jobs.map(job => {
        const same = !job.stale && path === job.source.path && hash?.replace(/^sha256:/, '') === job.source.sha256;
        return job.result?.features?.checks.map((check, i) => <details key={job.id + i} data-state={same ? check.status : 'old'}>
          <summary>{same ? '当前模型' : '历史或未核对'} · {{ pass: '通过', fail: '未通过', unknown: '待确认' }[check.status]} · {labels[String(check.request.kind)] ?? '测量'}</summary>
          <small>{job.source.path} · {job.source.sha256.slice(0, 10)}</small>
          <dl>
            {check.actual != null && <><dt>实测值</dt><dd>{check.actual} {check.unit}</dd></>}
            {check.request.target != null && <><dt>目标值</dt><dd>{String(check.request.target)} {check.unit}</dd></>}
            <dt>允许公差</dt><dd>{check.request.tolerance == null ? '待确认' : '±' + String(check.request.tolerance) + ' ' + check.unit}</dd>
            {check.deviation != null && <><dt>偏差</dt><dd>{check.deviation} {check.unit}</dd></>}
          </dl>
          {check.request.evidence != null && <p>依据 · {String(check.request.evidence)}</p>}
          {check.reason && <p title={check.reason}>请核对实体、单位、测量基准和公差来源</p>}
          <small>检查面号独立于视口编号</small>
          <details><summary>检查输入</summary><pre>{JSON.stringify(check.request, null, 2)}</pre></details>
        </details>);
      })}
    </details>
  </div>;
}
