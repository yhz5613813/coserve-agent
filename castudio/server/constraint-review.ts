import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { History } from './history.js';
import { HttpError } from './storage.js';
import type { CadInspectionJob, CadInspectionSummary } from '../shared/cad-inspections.js';
import { canonicalRow, referenceConstraint } from '../shared/constraint-rows.js';
import { tr } from '../shared/i18n.js';

type Check = { title: string; actual: string; status: 'pass' | 'fail' | 'unknown' };

const solidCount = /^(?:(?:整体|模型|零件|STEP|model)\s*·?\s*)?(?:(?:封闭)?实体|solid(?: bodies|s)?)\s*·?\s*(?:总数量|数量|总数|count|quantity)\s*(?:为|=|：|:)?\s*(\d+)\s*个?[。.]?$/i;

// Only whole-model requests can use the input B-rep count or world bounding box.
// Assembly instances, material-union solids and local feature groups have different identities.
function wholeModel(title: string, summary?: CadInspectionSummary): Check | undefined {
  const count = solidCount.exec(title.trim());
  if (count) {
    if (!summary || !Number.isSafeInteger(summary.solid_count) || summary.solid_count !== summary.bodies.length)
      return { title, status: 'unknown', actual: tr('缺少本版 STEP 实体统计', 'No STEP solid count for this revision') };
    const value = summary.solid_count;
    return { title, actual: tr(`STEP 实体 ${value} 个`, `STEP solids · ${value}`), status: value === Number(count[1]) ? 'pass' : 'fail' };
  }
  if (!summary?.bbox_mm) return;
  const text = canonicalRow(title).replace(/\s/g, '').replace(/[。.]$/, '');
  const span = /^(?:(?:整体|模型|零件|整件|外形)·?)?沿([XYZ])轴?(?:方向)?总[长宽高]度?(?:为|=|：|:)?(\d+(?:\.\d+)?)(?:mm|毫米)(?:±(\d+(?:\.\d+)?)(?:mm|毫米)?)?$/i.exec(text);
  if (!span) return;
  const axis = span[1].toUpperCase();
  const value = summary.bbox_mm.size['XYZ'.indexOf(axis)];
  if (!Number.isFinite(value)) return;
  const target = Number(span[2]), tolerance = span[3] === undefined ? 0.0001 : Number(span[3]);
  if (!Number.isFinite(target) || !Number.isFinite(tolerance)) return;
  return { title, actual: `STEP · ${axis} · ${Number(value.toFixed(6))} mm`,
    status: value >= target - tolerance && value <= target + tolerance ? 'pass' : 'fail' };
}

function measure(workerData: object): Promise<Check[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./constraint-review.mjs', import.meta.url), { workerData, execArgv: [] });
    const timer = setTimeout(() => { void worker.terminate(); reject(Error('复核超时')); }, 60000);
    worker.once('message', result => { resolve(result); void worker.terminate(); });
    worker.once('error', reject);
    worker.once('exit', () => { clearTimeout(timer); reject(Error('复核中断')); });
  });
}

export async function reviewPublication(history: History, project: string, requestId: string, rows: string[],
  inspect: (run: string) => Promise<CadInspectionJob>) {
  if (!requestId || typeof requestId !== 'string' || !Array.isArray(rows) || !rows.length ||
    rows.length > 512 || rows.some(row => typeof row !== 'string' || !row.trim() || row.length > 4096))
    throw new HttpError(400, '确认清单无效');
  const [current, prior] = await history.publications(project);
  if (!current || current.requestId !== requestId || (current.restoredFrom && !current.reviewRows))
    throw new HttpError(409, '发布版本已变化');
  const numeric: string[] = [], references: string[] = [];
  for (const row of rows) {
    (referenceConstraint(row) && !solidCount.test(row.trim()) ? references : numeric).push(row);
  }
  const steps = current.formats.filter(path => /\.st(?:ep|p)$/i.test(path));
  let sha256: string | undefined;
  let checks: Check[] = [];
  if (numeric.length) {
    try {
      if (steps.length !== 1) throw Error('缺少唯一 STEP');
      const bytes = await history.file(project, current.id, steps[0]);
      sha256 = createHash('sha256').update(bytes).digest('hex');
      const pin = current.inspection?.sha256 === sha256 ? current.inspection : undefined;
      const inspection = pin && await inspect(pin.run).catch(() => undefined);
      const result = inspection?.result;
      const summary = pin && inspection?.id === pin.run && inspection.state === 'succeeded' &&
        !inspection.stale && !inspection.staleInputs?.length && inspection.source.sha256 === sha256 &&
        result?.source.sha256 === sha256 && result.features?.checks.length === pin.count &&
        result.summary.material_valid ? result.summary : undefined;
      // A local pass cannot override a contradictory overall extent. Preserve inconclusive local bindings.
      const unresolved = new Set(result?.features?.checks.filter(c => c.request.confirmed === true &&
        (c.status !== 'pass' || !c.binding)).map(c => c.request.evidence));
      const direct = numeric.map(row => unresolved.has(row) ? undefined : wholeModel(row, summary));
      const remaining = numeric.filter((_, i) => !direct[i]);
      let measured: Check[] = [];
      if (remaining.length) {
        const old = prior?.formats.filter(path => /\.st(?:ep|p)$/i.test(path));
        const previous = old?.length === 1 && remaining.some(row => canonicalRow(row).includes('不变'))
          ? await history.file(project, prior.id, old[0]).catch(() => undefined) : undefined;
        measured = await measure({ bytes, rows: remaining, pin, inspection, previous });
      }
      let index = 0;
      checks = direct.map((check, i) => check ?? measured[index++] ??
        { title: numeric[i], status: 'unknown', actual: tr('无实测结果', 'No measurement') });
    } catch (error) {
      console.warn('约束复核未完成', (error as Error).message);
      checks = numeric.map(title => ({ title, status: 'unknown', actual: '未取得 STEP 实测数据' }));
    }
  }
  if ((await history.publications(project))[0]?.id !== current.id) throw new HttpError(409, '复核期间版本已变化');
  const failed = checks.filter(c => c.status === 'fail').length;
  const unknown = checks.filter(c => c.status === 'unknown').length;
  const accepted = checks.length > 0 && !failed && !unknown && !references.length;
  return { revision: current.id, sha256, accepted, passed: checks.length - failed - unknown, failed, unknown,
    checks, references, conclusion: failed ? '存在不满足项，需修正后复核' : unknown ? '仍有未验证项，不能宣称验收通过'
      : !checks.length ? '无可执行实测项，需人工核对' : references.length ? '参考项待核对' : '数值约束全部标称吻合' };
}
