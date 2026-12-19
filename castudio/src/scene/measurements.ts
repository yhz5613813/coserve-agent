import type { ParameterLink } from '../../shared/parameter-links';
import type { CadInspectionJob } from '../../shared/cad-inspections';

/** A published run is the only inspection allowed to supply a verdict for its revision. */
export type InspectionPin = { run: string; sha256: string; count: number };

/** Preserve the exact authorized row including its drawing region. Never join on a measured value. */
export function publishedReadings(pin?: InspectionPin, job?: CadInspectionJob) {
  const readings = new Map<string, string[]>();
  if (!pin || !job || job.id !== pin.run || job.state !== 'succeeded' || job.stale || job.staleInputs?.length ||
    job.source.sha256 !== pin.sha256 || job.result?.source.sha256 !== pin.sha256) return readings;
  const checks = job.result.features?.checks;
  if (!checks || checks.length !== pin.count || checks.some(c => c.status !== 'pass')) return readings;
  for (const {request, actual, unit, target} of checks) {
    const row = request.evidence;
    if (typeof row !== 'string' || row.startsWith('【参考】') || request.toleranceSource !== row ||
      actual == null || !Number.isFinite(actual) || !Number.isFinite(target) || target !== request.target ||
      typeof request.tolerance !== 'number' || !unit) continue;
    const values = readings.get(row) ?? [];
    values.push(Number(actual.toFixed(5)) + (unit === 'deg' ? '°' : ' mm'));
    readings.set(row, values);
  }
  return readings;
}

/** Bind an edited scalar independently of any candidate geometry. Compound or ambiguous rows stay open. */
export function dimension(title: string) {
  const text = title.replace(/\s/g, '').replace(/。$/, '').replace(/(数量(?:为|=|:|：)?\d+)[处条]$/, '$1个');
  const match = /^([^\d±<>≤≥≈~]+?)(轴向长度|外圆直径|厚度|长度|宽度|直径|轴径|外径|孔径|半径|数量|长|宽|厚)(?:[（(]每[侧端段个件处孔][）)])?(?:均为|各为|为|=|:|：)?[ØΦφ⌀]?(\d+(?:\.\d+)?)(毫米|厘米|mm|cm|个)?(?:[，,]?(?:公差)?±(\d+(?:\.\d+)?)(毫米|厘米|mm|cm)?)?$/i.exec(text);
  if (!match || /约|至少|至多|大于|小于|不超过|以上|以下/.test(match[1])) return;
  const subject = match[1].replace(/·$/, '').replace(/的$/, '');
  const property = /径$/.test(match[2]) ? match[2] === '半径' ? 'radius' : 'diameter'
    : match[2] === '数量' ? 'count' : match[2].includes('宽') ? 'width' : match[2].includes('厚') ? 'thickness' : 'length';
  const unit = (match[4] ?? match[6])?.toLowerCase();
  if (property === 'count') {
    if ((unit && unit !== '个') || match[5] || !Number.isInteger(+match[3])) return;
  } else if (!unit || unit === '个') return;
  const scale = (u?: string) => /^(cm|厘米)$/i.test(u ?? '') ? 10 : 1;
  return {label: match[1] + match[2], subject, property, target: +match[3] * scale(unit), tolerance: match[5] ? +match[5] * scale(match[6] ?? unit) : undefined};
}

/** Resolve only a single fully named quantity. Never use the target as a lookup key. */
export function linkDimension(title: string, links: ParameterLink[]) {
  const spec = dimension(title);
  if (!spec || !Number.isFinite(spec.target)) return;
  const key = (s: string) => s.replace(/[\s·]/g, '');
  const label = key(spec.label);
  const matches = links.filter(p => key(p.label) === label || p.name === label);
  if (matches.length !== 1) return;
  const [parameter] = matches;
  const unit = parameter.unit?.toLowerCase();
  if (spec.property === 'count' ? !['个','unitless'].includes(unit ?? '')
    : !['mm','毫米','cm','厘米'].includes(unit ?? '')) return;
  return { parameter, property: spec.property, target: spec.target, tolerance: spec.tolerance,
    unit: spec.property === 'count' ? '个' : 'mm' };
}
