import { caStudioFetch } from '@deepseek-ai/dsh-castudio-context'
import { xyz } from './candidate-views.ts'

type PickRegion = { sourceHash: string; bounds?: number[] }

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function samples(delta: unknown) {
  // A bounded sample proves at least the changes it contains, never their absence.
  if (!record(delta) || !Array.isArray(delta.samples) || typeof delta.count !== 'number' || delta.samples.length > delta.count) return []
  return delta.samples.filter(record)
}

/** Describe measured neighbor changes separately from inferred instance matching.
 * @param report Connection samples for the candidate.
 * @param english Whether the scope dialog uses English.
 * @returns A compact warning for that dialog, empty when no change was identified.
 */
export function connectionNotice(report: unknown, english: boolean): string {
  if (!record(report) || !Array.isArray(report.samples)) return ''
  const risks = new Map<string, Set<string>>()
  for (const { kind, pair } of report.samples.filter(record)) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isSafeInteger) || pair[0] === pair[1]) continue
    const label = kind === 'lostContact' ? (english ? 'lost contact' : '脱开')
      : kind === 'weakenedContact' ? (english ? 'weakened face contact' : '面接触退化')
      : kind === 'newOverlap' ? (english ? 'new overlap' : '新增相交') : undefined
    if (!label) continue
    if (!risks.has(label)) risks.set(label, new Set())
    risks.get(label)!.add([Math.min(...pair), Math.max(...pair)].join(' / '))
  }
  if (!risks.size) return ''
  const summary = [...risks].map(([label, pairs]) => [...pairs][0] + ' ' + label + (pairs.size > 1 ? ' ×' + pairs.size : ''))
  return (english ? 'Check candidate solids (inferred matches): ' : '按几何匹配推测，需核对候选实体 ') + summary.join(', ') + (english ? '. ' : '。')
}

function crosses(bounds: number[], center: number[], size: number[]) {
  // STEP coordinates are in mm; the displayed tessellation is rounded.
  return center.every((v, i) => v + size[i]! / 2 + 0.01 >= bounds[i]! && v - size[i]! / 2 - 0.01 <= bounds[i + 3]!)
}

/** Locate a selection only in this comparison's sample. IDs do not carry across revisions.
 * @param report Candidate geometry with the comparison baseline.
 * @param pick Selected area on that baseline.
 * @returns One-based solid IDs whose boxes cross the area, not proof of identity.
 */
export function regionCandidates(report: Record<string, unknown>, pick?: PickRegion): number[] {
  const box = pick?.bounds
  if (!box || !record(report.baseline) || report.baseline.sha256 !== pick?.sourceHash || !Array.isArray(report.bodies)) return []
  return report.bodies.flatMap(b => record(b) && xyz(b.center) && xyz(b.size) && crosses(box, b.center, b.size)
    && typeof b.index === 'number' && Number.isSafeInteger(b.index) && b.index > 0
    && typeof report.body_count === 'number' && b.index <= report.body_count ? [b.index] : [])
}

/** Flag repeated changes past a single picked instance, without mapping mesh indices to STEP solids. */
export function repeatedChange(report: Record<string, unknown>, pick: PickRegion) {
  const delta = report.changes, box = pick.bounds
  if (!box || !record(report.baseline) || report.baseline.sha256 !== pick.sourceHash
    || !record(delta) || delta.status !== 'measured') return
  const solids = samples(delta.before_only)
  // A rail touching the end of a selected post also crosses its box. Prefer the
  // matching body envelope when available before considering face-only picks.
  const matching = solids.filter(({ center, size }) => xyz(center) && xyz(size)
    && center.every((v, i) => Math.abs(v - size[i]! / 2 - box[i]!) <= 0.01
      && Math.abs(v + size[i]! / 2 - box[i + 3]!) <= 0.01))
  for (const item of matching.length ? matching : solids) {
    if (!xyz(item.center) || !xyz(item.size) || !crosses(box, item.center, item.size)) continue
    const size = item.size
    const outside = solids.filter(other => xyz(other.center) && xyz(other.size)
      && other.size.every((v, i) => v === size[i]) && !crosses(box, other.center, other.size))
    if (outside.length) return { kind: 'solids', outside: outside.length }
  }
  // A fused bracket or casing may be a single solid. Compare the finite extents
  // of repeated internal cylindrical faces, without treating a face as a hole ID.
  if (delta.before_count !== 1 || report.body_count !== 1) return
  const holes = samples(delta.cylinders_removed).flatMap(c => {
    if (!c.inward || !xyz(c.center) || !xyz(c.axis) || typeof c.span_mm !== 'number' || typeof c.radius_mm !== 'number') return []
    const { span_mm: length, radius_mm: radius } = c
    const extent = c.axis.map(v => Math.abs(v) * length + 2 * radius * Math.sqrt(Math.max(0, 1 - v * v)))
    return [{ local: crosses(box, c.center, extent), family: JSON.stringify([c.axis, length, radius]) }]
  })
  const local = new Set(holes.filter(h => h.local).map(h => h.family))
  const outside = holes.filter(h => !h.local && local.has(h.family))
  if (outside.length) return { kind: 'cylinders', outside: outside.length }
}

/** Use a single unambiguous candidate only, never a sibling file chosen by order. */
export function candidateStep(job: unknown, revision: string | null, requested?: string) {
  if (!record(job) || job.state !== 'succeeded' || job.baseRevision !== revision || job.publishedRevision
    || typeof job.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(job.id) || !Array.isArray(job.artifacts)) return
  const steps = job.artifacts.filter(record).filter(a => typeof a.path === 'string' && /\.ste?p$/i.test(a.path)
    && (!requested || requested === a.path))
  const file = steps[0]
  if (steps.length !== 1 || !file || typeof file.path !== 'string' || /[\\:\x00-\x1f]|(^|\/)\.{0,2}(\/|$)/.test(file.path)
    || typeof file.hash !== 'string' || !/^[a-f0-9]{64}$/.test(file.hash)) return
  return { run: job.id, stepPath: file.path, hash: file.hash }
}

/** Suggest checks on this STEP only. Sample membership and names cannot establish instance identity.
 * @param report Digest-verified automatic measurements.
 * @param pick Active selection on the base revision, if any.
 * @param rows Adopted rows, including observations that may cover only one side.
 * @returns Short review cues for the build or status result.
 */
export function candidateChecks(report: Record<string, unknown>, pick?: PickRegion, rows?: string[]): string[] {
  const checks: string[] = []
  const bodies = Array.isArray(report.bodies) ? report.bodies.filter(record) : []
  const groups = record(report.components) ? report.components : undefined
  const items = Array.isArray(groups?.items) ? groups.items.filter(record) : []
  const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id)
    && id > 0 && typeof report.body_count === 'number' && id <= report.body_count
  const nameOf = (id: number) => bodies.find(b => b.index === id)?.component
    ?? items.find(g => Array.isArray(g.ids) && g.ids.includes(id))?.name
  const describe = (id: number) => {
    const name = nameOf(id)
    return typeof name === 'string' ? id + '(' + name.slice(0, 32) + ')' : String(id)
  }
  const changes = record(report.changes) ? report.changes : undefined
  const reductions = changes?.status === 'measured' && record(changes.majorReductions) ? changes.majorReductions : undefined
  const cut = reductions?.example
  if (record(cut) && validId(cut.after) && typeof cut.beforeMm3 === 'number' && typeof cut.afterMm3 === 'number'
    && cut.afterMm3 > 0 && cut.afterMm3 < cut.beforeMm3 / 2)
    checks.push(`有 ${reductions?.count} 处相同包围盒内的实体体积减少过半。${describe(cut.after)} 比原版 ${cut.before} 少 ${Math.round(100 * (1 - cut.afterMm3 / cut.beforeMm3))}%，核对删料范围与原始要求。`)
  const split = changes?.status === 'measured' && record(changes.splitClearance) ? changes.splitClearance : undefined
  if (split && validId(split.example) && Array.isArray(split.pieces) && split.pieces.length >= 2
    && split.pieces.every(validId) && typeof split.boxGapMm === 'number' && split.boxGapMm > 0)
    checks.push(`疑似分段后，原包围盒附近 ${split.count} 件与这 ${split.pieces.length} 段均分离。${describe(split.example)} 距各段包围盒至少 ${split.boxGapMm} mm，核对连接对象或预期间隙。`)
  const changed = changes?.status === 'measured' ? samples(changes.after_only).map(b => b.index).filter(validId) : []
  const local = regionCandidates(report, pick)
  if (pick) checks.push(local.length ? '原选区相交候选 ' + local.slice(0, 3).map(describe).join('、') + '，核实实例。'
    : '选区未定位到本版实体，勿用邻件代替。')
  if (changed.length) checks.push('本版新增或变化样本 ' + changed.slice(0, 4).map(describe).join('、') + '，对照用户原话核对修改范围。')
  else if (changes?.status === 'unknown') checks.push('跨版变化未知，不能推断保护项未变。')
  if (groups?.status === 'partial' && typeof groups.total === 'number') checks.push('组件列表仅显示 ' + items.length + '/' + groups.total + ' 组。')
  else if (groups && groups.status !== 'matched') checks.push('组件对应不全，用 candidate_views 的 labelBodies 核实实例。')
  if (report.body_count === 1) return checks
  const links = record(report.connections) ? report.connections : undefined
  const candidates = [...(Array.isArray(links?.samples) ? links.samples : []),
    ...(Array.isArray(report.contacts) ? report.contacts : []),
    ...(Array.isArray(report.interfaceSamples) ? report.interfaceSamples : [])].filter(record)
  const labels = { lost: '旧接口疑似脱开', weak: '面接触疑似退化', new: '疑似新增相交，按设计意图核实' }
  const pairs = candidates.flatMap(item => {
    const pair: unknown = item.pair
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(validId) || pair[0] === pair[1]) return []
    const axial = item.status === 'overlap' && record(item.coaxialOverlap) ? item.coaxialOverlap : undefined
    const span = axial?.axialOverlapMm
    const radii = axial?.radiiMm
    const family = typeof span === 'number' && span > 0 && Array.isArray(radii) && radii.length === 2 && radii.every(Number.isFinite)
      ? [Math.min(...radii), Math.max(...radii), span].join('/') : undefined
    const before = record(item.beforeContactPatch) ? item.beforeContactPatch : undefined
    const patch = record(item.contactPatch) ? item.contactPatch : undefined
    const weakened = item.status === 'touching' && before?.kind === 'face' && typeof before.areaMm2 === 'number'
      && before.areaMm2 > 0 && (patch?.kind === 'edge' || patch?.kind === 'point')
    const risk: keyof typeof labels | undefined = item.kind === 'weakenedContact' || (item.kind !== 'unknown' && weakened)
      ? 'weak' : item.kind === 'lostContact' ? 'lost' : item.kind === 'newOverlap' ? 'new' : undefined
    const volume = item.status === 'overlap' && typeof item.intersection_mm3 === 'number' ? item.intersection_mm3 : 0
    const relevant = pick ? pair.some(id => local.includes(id)) : !changed.length || pair.some(id => changed.includes(id))
    const key = [Math.min(...pair), Math.max(...pair)].join('/')
    return [{ item, pair, family, span, risk, volume, before, patch, relevant, key }]
  })
  const relevant = pairs.filter(p => p.relevant)
  const display = (value: number) => Number(value.toPrecision(6))
  const detail = ({ item, patch }: typeof pairs[number]) => item.status === 'touching' ? patch?.kind === 'face' && typeof patch.areaMm2 === 'number' && patch.areaMm2 > 0
    ? '面接触 ' + display(patch.areaMm2) + ' mm²' : (patch?.kind === 'edge' ? '线接触' : patch?.kind === 'point' ? '点接触' : '零距') + '，未证实面贴合'
    : item.status === 'overlap' && typeof item.intersection_mm3 === 'number' ? '相交 ' + display(item.intersection_mm3) + ' mm³'
      : item.status === 'separated' && typeof item.distance_mm === 'number' ? '间距 ' + display(item.distance_mm) + ' mm' : '接触未知'
  // A changed connection may fall outside the bounded body sample. Keep it distinct from the picked target.
  const risks = pairs.filter(p => p.risk).sort((a, b) => Number(b.relevant) - Number(a.relevant)
    || Number(a.risk === 'new') - Number(b.risk === 'new') || Number(!!a.family) - Number(!!b.family) || b.volume - a.volume)
  const warnings: string[] = []
  for (const [risk, group] of Map.groupBy(risks, p => p.risk)) {
    const first = group[0]!
    const count = new Set(group.map(p => p.key)).size
    const area = first.before?.areaMm2
    const prior = typeof area === 'number' && area > 0 ? '原面接触 ' + display(area) + ' mm²，' : ''
    warnings.push((pick && !first.relevant ? '未关联选区，' : '') + first.pair.map(describe).join(' / ') + ' '
      + prior + detail(first) + '，' + (count > 1 ? '样本 ' + count + ' 对' : '') + labels[risk!] + '，核对本版 pairs=' + JSON.stringify([first.pair]) + '。')
  }
  checks.unshift(...warnings)
  // Retain a repeated fit as a secondary check, without repeating a reported change.
  const reported = new Set(risks.map(p => p.key))
  const other = relevant.filter(p => !reported.has(p.key))
  const nested = other.filter(p => p.family)
  const twin = (a: typeof pairs[number]) => nested.find(b => b.family === a.family && b.pair.every(id => !a.pair.includes(id)))
  const material = other.filter(p => !p.family && p.volume > 0).sort((a, b) => b.volume - a.volume)[0]
  const top = material ?? other.find(p => p.patch?.kind === 'edge' || p.patch?.kind === 'point')
    ?? nested.find(twin) ?? (risks.length ? undefined : nested[0] ?? other.find(p => p.item.status !== 'unknown') ?? other[0])
  if (top) {
    const { pair } = top
    const second = top.family && twin(top)
    const axial = typeof top.span === 'number' ? '，同轴重合 ' + display(top.span) + ' mm，按连接意图核实' : ''
    const suggested = second ? [pair, second.pair] : [pair]
    checks.push(pair.map(describe).join(' / ') + ' ' + detail(top) + axial + '。核对保护接口和设计间隙，可用 change_evidence pairs=' + JSON.stringify(suggested) + '。')
  }
  // Equal envelopes are location cues. A visible count can omit occluded instances.
  if (rows?.length && Array.isArray(report.alignedBoxes)) {
    for (const [index, row] of rows.entries()) {
      if (!row.startsWith('【参考】')) continue
      const visible = row.match(/可见\s*([1-9]\d*)\s*(?:件|个|处|枚|颗|片|条|根|组)|\b([1-9]\d*)\s+visible\b/i)
      if (!visible || !row.includes('·')) continue
      const subject = row.slice('【参考】'.length, row.indexOf('·')).trim()
      const matched = report.alignedBoxes.filter(record).find(group => Array.isArray(group.ids)
        && group.ids.length === group.count && group.ids.length > 1 && group.ids.every(id => {
          const name = validId(id) && nameOf(id)
          return typeof name === 'string' && name.replace(/[ _-]*\d+$/, '').trim() === subject
        }))
      if (!matched || matched.count === Number(visible[1] ?? visible[2])) continue
      checks.push(`参考第 ${index + 1} 行记为“${visible[0]}”，同名等距排列样本有 ${matched.count} 件。对照 alignedBoxes 的编号和另一视角核对分组与遮挡，未确认对应关系。`)
      break
    }
  }
  const coverage = record(report.coverage) ? report.coverage : undefined
  // A complete assembly count covers every crossing pair that the bounded interface sample left out.
  const counted = record(report.structure) && record(report.structure.overlaps) && report.structure.overlaps.complete === true
  const count = !counted && typeof coverage?.checkedPairs === 'number' && typeof coverage.candidatePairs === 'number'
    ? '候选已查 ' + coverage.checkedPairs + '/' + coverage.candidatePairs
      + (typeof coverage.unknown === 'number' ? '，未定 ' + coverage.unknown : '') : ''
  const unmatched = links?.mapping === 'unknown' || links?.mapping === 'partial'
  if (!counted && coverage?.complete !== true || links?.timedOut || unmatched || !relevant.length
    || pairs.some(p => p.item.status === 'unknown' || p.item.kind === 'unknown')
    || (!counted && typeof coverage?.unknown === 'number' && coverage.unknown > 0)
    || changed.some(id => !pairs.some(p => p.pair.includes(id)))) {
    const reasons = [count, links?.timedOut && '量测超时', unmatched && '跨版对应未定'].filter(Boolean)
    checks.push(reasons.length ? '接口覆盖不足（' + reasons.join('，') + '），用 pairs 复核未定邻件。'
      : '接口覆盖不足。发布前按本版编号用 pairs 查未测邻件，沿已知方向用 projection 比跨度，投影不能证明接触。')
  } else if (count) checks.push('包围盒相交' + count + '，不含仅贴合的接口。')
  return checks
}

/** Measure an exact candidate or current publication. Reject responses for other revisions, exports or solid groups. */
export async function changeEvidence(origin: string, target: { id: string; revision: string | null },
  run: string, stepPath: string, pairs: number[][], signal: AbortSignal, projection?: unknown, focusBounds?: number[],
  readings?: readonly object[]) {
  const response = await caStudioFetch(origin, '/api/projects/' + encodeURIComponent(target.id) + '/change-evidence', {
    method: 'POST', body: { run, stepPath, revision: target.revision, pairs, projection, focusBounds, readings }, signal, timeoutMs: 50_000,
  })
  if (!response.ok) {
    await response.body?.cancel()
    const hint = response.status === 409 ? 'Recheck the current revision, build, exact STEP path and digest.'
      : response.status === 422 ? 'Check the CAD runtime, STEP and solid numbers.' : 'Check the build and exact STEP path.'
    throw new Error('STEP comparison unavailable (HTTP ' + response.status + '). ' + hint + ' Do not infer a match.')
  }
  const report: unknown = await response.json()
  if (!record(report) || report.run !== run || report.revision !== target.revision || report.stepPath !== stepPath
    || typeof report.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(report.sha256)
    || (projection !== undefined && (!record(projection) || report.sha256 !== projection.sha256
      || JSON.stringify(report.projection) !== JSON.stringify(projection)))
    || !Number.isSafeInteger(report.body_count) || !Array.isArray(report.contacts) || report.contacts.length !== pairs.length
    || report.contacts.some((c, i) => !record(c) || JSON.stringify(c.pair) !== JSON.stringify(pairs[i])))
    throw new Error('Discard comparison for a different build, part revision or STEP.')
  return report
}
