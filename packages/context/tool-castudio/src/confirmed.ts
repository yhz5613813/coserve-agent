import { randomBytes } from 'node:crypto'

/** Deviation allowed for a confirmed row without an explicit ±; it compares nominal STEP geometry, not a manufacturing tolerance. */
export const NOMINAL_TOLERANCE = 0.0001

// A single explicit metric dimension, optionally with ±. Do not guess between multiple callouts or unit systems.
const ROW_VALUE = /^([^0-9±+]*?)(-?\d+(?:\.\d+)?)\s*(mm|毫米|°)?(?:[\s,，]*(?:公差[为：:]?)?\s*±\s*(\d+(?:\.\d+)?)\s*(mm|毫米|°)?)?[。.]?$/i
const RANGE = /不大于|不小于|至少|至多|大于|小于|超过|最多|最少|约|不等于|以上|以下|估算|估计|估值|暂估|初值|目测|推测|推断|建议值|[<>≤≥≈≠~]|at least|at most|approx|\b(?:estimat(?:e[ds]?|ion)|initial guess|guessed|inferred|assumed|suggested value)\b/i
const LOCATOR = /【(?:轴过点|面内点|axis point|face point)\s+[^】]+】/gi
const PITCH = /孔距|孔间距|轴距|轴间距|孔心距|中心距|(?:hole|bore|axis|centre|center)[ -](?:to[ -](?:centre|center)[ -])?(?:distance|pitch|spacing)/i
const AXIS = /(?:沿\s*|轴向\s*|方向\s*|\b(?:along|in)\s+)([xyz])(?![a-z\d])|(?<![a-z\d])([xyz])(?:\s*(?:轴|方向|向)|(?:\s+|\s*-\s*)(?:axis|direction)\b|\s+孔距)/i
const PLANE_SPACING = /平面(?:间距|(?:间的?)?距离)|plane[ -](?:distance|spacing)|distance between (?:two )?(?:parallel )?planes/i

function measurementLabel(row: string) {
  return row.replace(LOCATOR, '').replace(/【附图[1-9]\d* 左上起 X\d+(?:\.\d+)?% Y\d+(?:\.\d+)?%(?: W\d+(?:\.\d+)?% H\d+(?:\.\d+)?%)?】$/, '').trim()
}

/** Normalize only recognizable subject identifiers in a single object · attribute row. */
function dimensionOf(labelText: string) {
  const dimension = labelText.replace(/\s*[（(][^0-9（）()]*[）)]$/, '')
  const parts = dimension.split('·')
  if (parts.length !== 2 || /[\r\n]/.test(dimension)) return dimension
  const subject = parts[0]!.trim()
  const attribute = parts[1]!.trim()
  if (!/^[\p{L}Ø⌀]/u.test(attribute) || !/\d/.test(attribute)) return dimension
  const label = subject.replace(/^附图[1-9]\d*\s+(?!号|毫米|厘米|个|处|枚|件|颗|片|条|根|组)(?=\p{Script=Han}|[A-Z]\d)/u, '')
  // One integer in an otherwise textual name: a letter code or a trailing object index.
  // Leave dimensions, quantities, compound callouts and ranges intact for ROW_VALUE to reject.
  const id = label.match(/^([\p{Script=Han}A-Za-z\s]*?)([A-Z]+)?[1-9]\d*([\p{Script=Han}A-Za-z\s]*)$/u)
  if (!id) return label + ' · ' + attribute
  const [, before = '', code = '', after = ''] = id
  if (!/\p{Script=Han}/u.test(before + after)
    || /(?:为|是|有|等于|取|达|附图|数量|数|共|合计|总计|尺寸|径|距|距离|角度|[深厚高长宽]度?|沿)\s*$/.test(before))
    return dimension
  if (code) {
    if (/^(?:R|D|MM|CM)$/.test(code) || /^\s*(?:[A-Za-z]|毫米|厘米|个|处|枚|件|颗|片|条|根|组|号|至)/.test(after)) return dimension
  } else if (!/\p{Script=Han}\s*$/u.test(before) || (after && !/^\s*沿\s*[XYZ]/i.test(after))) return dimension
  // Keep axis words, and never turn a datum such as X1 into an X direction.
  return before + code + '号' + after + ' · ' + attribute
}

/** Identify individual dimensions suitable for a face check.
 * @param row Confirmed row with optional image or datum annotations.
 * @returns Whether the row specifies one length or angle.
 */
export function measurableRow(row: string): boolean {
  if (row.includes('【参考】') || RANGE.test(row)) return false
  const match = dimensionOf(measurementLabel(row)).match(ROW_VALUE)
  return !!match && !!(match[3] || match[5])
    && (!match[3] || !match[5] || (match[3] === '°') === (match[5] === '°'))
}

function issueReferences(rows: string[]) {
  const refs = []
  const originals = new Map<string, string>()
  for (const [index, row] of rows.entries()) {
    if (!measurableRow(row)) continue
    const requirementRef = randomBytes(12).toString('base64url')
    originals.set(requirementRef, row)
    refs.push({ rowNumber: index + 1, requirementRef })
    if (refs.length === 128) break
  }
  function resolve(input: Record<string, unknown>) {
    if (input?.requirementRef === undefined) return input
    const { requirementRef, ...check } = input
    const row = typeof requirementRef === 'string' && originals.get(requirementRef)
    if (!row || check.requirement !== undefined || check.target == null)
      throw new Error('请传 target，并单独使用当前检查返回的 requirementRef 或逐字引用确认行的 requirement。')
    check.requirement = row
    return check
  }
  return { refs, resolve }
}

/** Own the short references for one plugin instance. Replacing a target, revision
 * or confirmed list invalidates the entire set, including unchanged rows.
 * @returns A lookup for the active CAD scope. Row numbers only locate the original text for display.
 */
export function requirementReferences() {
  const issued = new WeakMap<object, { target: object; key: string; list: ReturnType<typeof issueReferences> }>()
  return (scope: object, target: { id: string; partId: string; revision: string | null }, rows: string[]) => {
    const key = JSON.stringify([target.id, target.partId, target.revision, rows])
    const previous = issued.get(scope)
    if (previous?.target === target && previous.key === key) return previous.list
    const list = issueReferences(rows)
    issued.set(scope, { target, key, list })
    return list
  }
}

/** Keep measurement available even when no dimension was authorized.
 * @param input Requested check or assembly offset.
 * @param rows Confirmed rows on this part.
 * @param offset Whether to check an assembly offset instead of two faces.
 * @returns Measurement inputs with acceptance fields derived from the confirmed row.
 */
export function confirmedCheck(input: Record<string, unknown>, rows: string[], offset = false): Record<string, unknown> {
  const { requirement, annotation, ...check } = input
  delete check.toleranceSource
  delete check.confirmed
  delete check.binding
  const value = offset ? check.mm : check.target
  if (!offset && value == null && check.depths == null && !annotation && check.tolerance == null) {
    delete check.tolerance
    delete check.target
    return check
  }
  if (typeof requirement !== 'string' || !rows.includes(requirement) || requirement.includes('【参考】'))
    throw new Error('请用 requirement 逐字引用已确认数值行，或仅测量。')
  const label = measurementLabel(requirement)
  const dimension = dimensionOf(label)
  const match = dimension.match(ROW_VALUE)
  // In a structured row the attribute names the measurement, not the object.
  const attribute = match?.[1]?.split('·').at(-1) ?? ''
  const angle = ['axis_angle','normal_angle','tangent'].includes(String(check.kind))
  const measurement = label.split('·').at(-1)!
  const planes = PLANE_SPACING.test(measurement) || (!PITCH.test(measurement) && PLANE_SPACING.test(label))
  const axis = measurement.match(AXIS) ?? label.match(AXIS)
  const direction = (axis?.[1] ?? axis?.[2])?.toLowerCase()
  const projected = !!direction || /水平|垂直|横向|纵向|横排|竖向|左右|上下|前后|horizontal|vertical|transverse|longitudinal|left.to.right|top.to.bottom/i.test(label)
  if (!offset && planes && check.kind !== 'plane_distance')
    throw new Error('两平面间距请用 plane_distance，基准面不明确时仅测量。')
  if (!offset && check.kind === 'axis_distance' && projected)
    throw new Error('有方向的间距不能用两轴最短距离验证。投影中心距请用 alignment 和已确认的模型轴，基准不明时仅测量。')
  if (!offset && ['profile', 'normal_angle', 'tangent'].includes(String(check.kind)))
    throw new Error('自由射线和自定义法向仅供测量。省略 target，按确认的基准与测量对象复核。')
  if (!offset && !planes && PITCH.test(label) && check.kind !== (projected ? 'alignment' : 'axis_distance'))
    throw new Error('孔距或轴距应测量两轴间距 axis_distance。仅在指定方向时使用 alignment。')
  if (check.depths != null) throw new Error('确认模式下剖面仅测量实际深度，请省略 depths。')
  if (RANGE.test(requirement)
    || (direction && (offset || check.kind === 'alignment') && check.axis !== direction))
    throw new Error('范围、近似值或轴向不符，不能作为等值检查。')
  if (!match && (dimension.match(/\d+(?:\.\d+)?/g) ?? []).length > 1)
    throw new Error('该确认行含多个数值，不能整行作为等值检查：省略 target 只测量，并在回复中说明。')
  if (!match || !(match[3] || match[5]) || [match[3],match[5]].some(u => u && (u === '°') !== angle)
      || Number(match[2]) !== value
      || (check.tolerance != null && Number(match[4]) !== check.tolerance)
      || (/直径|孔径|[Ø⌀Φφ]|diameter/i.test(attribute) && check.kind !== 'diameter')
      || ((/半径|radius/i.test(attribute) || /(?:^|[^a-zA-Z])R\s*$/.test(attribute)) && check.kind !== 'radius')
      || (check.kind === 'diameter' && !/孔径|直径|外径|内径|[Ø⌀Φφ]|diameter/i.test(attribute)
        && (dimension.includes('·') || !/孔|bore|hole/i.test(attribute)))
      || (check.kind === 'radius' && !/圆角|半径|R\s*$|radius|fillet/i.test(attribute)))
    throw new Error('检查与确认行不符或标注有歧义：检查类型、target 和单位须与该行一致；仍不符时省略 target 只测量，并在回复中说明。')
  delete check.tolerance
  if (match[4]) {
    check.tolerance = Number(match[4])
    check.toleranceSource = requirement
  } else if (offset) throw new Error('登记偏移需要确认公差。')
  else {
    // A row without ± is a nominal value: STEP geometry must equal it, the same 0.0001 rule the publish gate applies.
    check.tolerance = NOMINAL_TOLERANCE
    check.toleranceSource = requirement
  }
  if (!offset) {
    check.evidence = requirement
    check.confirmed = true
  }
  return check
}

/** Only the inspection result can attest to a unique or located subject. Never trust a request flag.
 * @param checks Results from the candidate's inspection.
 * @param rows Confirmed numeric rows for this part.
 * @param forReview Include in-range measurements awaiting an engineer's identification in a project revision.
 * @returns Rows lacking evidence for the requested operation.
 */
export function unverifiedRows(checks: readonly {
  status?: string; binding?: string; target?: number; actual?: number; reviewOnly?: boolean; request: Record<string, unknown>
}[], rows: string[], forReview = false): string[] {
  const covered = new Set<string>()
  for (const { status, binding, target, actual, request, reviewOnly } of checks) {
    const row = request.evidence
    const verified = status === 'pass' && (binding === 'unique' || binding === 'located' || binding === 'uniform')
    const pending = forReview && status === 'unknown' && reviewOnly === true
    if ((!verified && !pending) || request.confirmed !== true
      || typeof row !== 'string' || !rows.includes(row) || request.toleranceSource !== row
      || typeof target !== 'number' || target !== request.target || typeof actual !== 'number' || !Number.isFinite(actual)
      || !Number.isSafeInteger(request.a) || request.annotation != null || request.depths != null) continue
    const nominal = dimensionOf(measurementLabel(row)).match(ROW_VALUE)
    if (!nominal || !measurableRow(row) || Number(nominal[2]) !== target || (nominal[4] ? Number(nominal[4]) : NOMINAL_TOLERANCE) !== request.tolerance) continue
    if (row.match(LOCATOR) && binding !== 'located') continue
    if (!['diameter', 'radius', 'plane_distance', 'axis_distance', 'axis_angle', 'gap', 'alignment'].includes(String(request.kind))) continue
    if (actual < target - Number(request.tolerance) || actual > target + Number(request.tolerance)) continue
    covered.add(row)
  }
  return rows.filter(row => !covered.has(row))
}
