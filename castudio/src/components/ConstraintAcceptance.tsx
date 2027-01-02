import { useEffect, useState, type ReactNode } from 'react';
import { request } from '../api';
import { tr } from '../../shared/i18n';
import './ConstraintAcceptance.css';

type Vote = 'resolved' | 'revise' | null;
type Report = {
  revision: string; etag: string; accepted: boolean; votes: Vote[]; references: string[];
  checks: Array<{title:string; actual:string; status:'pass'|'fail'|'unknown'}>;
};

/** An image match alone cannot resolve a reference. Only an explicit response to this revision counts. */
export function ConstraintAcceptance({project,revision,children}:{project:string;revision:string;children?:ReactNode}) {
  const url = 'api/projects/' + encodeURIComponent(project);
  const [report,setReport] = useState<Report>();
  const [error,setError] = useState('');
  const [retry,refresh] = useState(0);
  const [saving,setSaving] = useState(false);
  const [editing,setEditing] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    setError('');
    const changed = (event:Event) => {
      if ((event as CustomEvent).detail === revision) refresh(n => n+1);
    };
    window.addEventListener('castudio:review-updated',changed);
    void request<Report>(url+'/constraint-review/'+encodeURIComponent(revision),{signal})
      .then(data => { if (!signal.aborted) setReport(data); })
      .catch(e => { if (!signal.aborted) setError(e.message); });
    return () => { controller.abort(); window.removeEventListener('castudio:review-updated',changed); };
  },[url,revision,retry]);

  async function save(votes:Vote[]) {
    if (!report || saving) return;
    setSaving(true);
    try {
      const updated = await request<Report>(url+'/constraint-feedback',{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({revision,etag:report.etag,votes})});
      setReport(updated);
      setEditing(false);
      window.dispatchEvent(new CustomEvent('castudio:review-updated',{detail:revision}));
    } catch (e) { setError((e as Error).message); }
    finally { setSaving(false); }
  }
  if (error) return <div className="acceptance" role="alert">{error}
    <button type="button" onClick={()=>{setReport(undefined);refresh(n=>n+1);}}>{tr('重新读取','Reload')}</button></div>;
  if (!report || report.revision !== revision) return <p role="status">{tr('正在读取本版核对结果…','Loading this revision…')}</p>;
  const pending = report.votes.filter(v => v !== 'resolved').length;
  const failed = report.checks.filter(c => c.status === 'fail').length;
  const unknown = report.checks.filter(c => c.status === 'unknown').length;
  const passed = report.checks.length - failed - unknown;
  const measurements = report.checks.length
    ? tr(`实测通过 ${passed} · 不符 ${failed} · 未验证 ${unknown}`, `Measured passes ${passed} · Mismatches ${failed} · Unverified ${unknown}`)
    : tr('无可执行实测项', 'No executable measurements');
  const summary = report.references.length
    ? measurements + ' · ' + (pending ? tr(`待人工核对 ${pending}`, `Pending review ${pending}`) : tr('参考项已人工确认', 'References confirmed manually'))
    : measurements;
  if (report.accepted && !editing) return <>
    <div className="acceptance"><strong>{summary}</strong>
      <button type="button" onClick={()=>setEditing(true)}>{tr('查看明细','View details')}</button>
    </div>{children}</>;
  return <section className="acceptance">
    <strong>{summary}</strong>
    {report.references.length > 0 && <p>{tr('请对照本版模型核对参考项。人工确认不计入实测。','Check references against this revision. Manual confirmation does not count as measurement.')}</p>}
    <div className="acceptance-list">
      {report.checks.map((c,i)=><p key={i}>
        {c.status === 'unknown' ? tr('未验证','Unverified') : c.status === 'fail' ? tr('实测不符','Mismatch') : tr('实测通过','Measured pass')}
        {' · '}{c.title}{c.actual && ' · ' + c.actual}
      </p>)}
      {report.references.map((text,i)=><div className="acceptance-item" key={i}>
        <span>{text.replace(/【附图([1-9]\d*) 左上起 [^】]+】/g, (_, image) => tr(`【附图${image}】`, `[Image ${image}]`))}</span>
        <div>{(['resolved','revise'] as const).map(v=><button key={v} type="button" disabled={saving}
          aria-pressed={report.votes[i]===v} data-vote={v}
          onClick={()=>void save(report.votes.map((old,k)=>i===k?v:old))}>{v==='resolved'?tr('已解决','Resolved'):tr('需修改','Needs changes')}</button>)}</div>
      </div>)}
    </div>
    {report.votes.includes('revise') ? <p role="status">{tr('请在对话中说明需修改的部分，更新后重新核对。','Describe the required changes in chat and review the updated model.')}</p> :
      pending>0 && <button type="button" disabled={saving} onClick={()=>void save(report.votes.map(()=>'resolved'))}>{tr('我已核对，所有参考项均已解决','I checked all references and they are resolved')}</button>}
    {editing && <button type="button" onClick={()=>setEditing(false)}>{tr('返回','Back')}</button>}
  </section>;
}
