/** Deviation allowed for a confirmed row without an explicit ±; it compares nominal STEP geometry, not a manufacturing tolerance. */
export const NOMINAL_TOLERANCE = 0.0001

// A single explicit metric dimension, optionally with ±. Do not guess between multiple callouts or unit systems.
const ROW_VALUE = /^([^0-9±+]*?)(-?\d+(?:\.\d+)?)\s*(mm|毫米|°)?(?:[\s,，]*(?:公差[为：:]?)?\s*±\s*(\d+(?:\.\d+)?)\s*(mm|毫米|°)?)?[。.]?$/i
const RANGE = /不大于|不小于|至少|至多|大于|小于|超过|最多|最少|约|不等于|以上|以下|[<>≤≥≈≠~]|at least|at most|approx/i

/** The row without its drawing region or a trailing note without numbers, such as a datum in brackets. */
function dimensionOf(row: string) {
  return row.replace(/【附图[1-9]\d* 左上起 X\d+(?:\.\d+)?% Y\d+(?:\.\d+)?%(?: W\d+(?:\.\d+)?% H\d+(?:\.\d+)?%)?】$/, '').trim()
    .replace(/\s*[（(][^0-9（）()]*[）)]$/, '')
}

/** Whether a confirmed row is one length or angle that a face check can judge; counts, ranges and text rows are not. */
export function measurableRow(row: string) {
  if (row.includes('【参考】') || RANGE.test(row)) return false
  const match = dimensionOf(row).match(ROW_VALUE)
  return !!match && !!(match[3] || match[5])
}

/** Keep measurement available even when no dimension was authorized. */
export function confirmedCheck(input: Record<string, unknown>, rows: string[], offset = false) {
  const { requirement, annotation, ...check } = input
  delete check.toleranceSource
  const value = offset ? check.mm : check.target
  if (!offset && value == null && check.depths == null && !annotation && check.tolerance == null) {
    delete check.tolerance
    delete check.target
    return check
  }
  if (typeof requirement !== 'string' || !rows.includes(requirement) || requirement.includes('【参考】'))
    throw new Error('请用 requirement 逐字引用已确认数值行，或仅测量。')
  const dimension = dimensionOf(requirement)
  const match = dimension.match(ROW_VALUE)
  const angle = ['axis_angle','normal_angle','tangent'].includes(String(check.kind))
  const axis = dimension.match(/(?:沿|方向|轴向|^|\s)([xyz])(?:轴|方向|\s|$)/i)?.[1]?.toLowerCase()
  if (check.depths != null) throw new Error('确认模式下剖面仅测量实际深度，请省略 depths。')
  if (RANGE.test(requirement)
    || (axis && (offset || check.kind === 'alignment') && check.axis !== axis))
    throw new Error('范围、近似值或轴向不符，不能作为等值检查。')
  if (!match && (dimension.match(/\d+(?:\.\d+)?/g) ?? []).length > 1)
    throw new Error('该确认行含多个数值，不能整行作为等值检查：省略 target 只测量，并在回复中说明。')
  if (!match || !(match[3] || match[5]) || [match[3],match[5]].some(u => u && (u === '°') !== angle)
      || Number(match[2]) !== value
      || (check.tolerance != null && Number(match[4]) !== check.tolerance)
      || (/直径|孔径|[Ø⌀Φφ]|diameter/i.test(match[1]!) && check.kind !== 'diameter')
      || ((/半径|radius/i.test(match[1]!) || /(?:^|[^a-zA-Z])R\s*$/.test(match[1]!)) && check.kind !== 'radius')
      || (check.kind === 'diameter' && !/孔|直径|外径|内径|[Ø⌀Φφ]|diameter|bore|hole/i.test(match[1]!))
      || (check.kind === 'radius' && !/圆角|半径|R\s*$|radius|fillet/i.test(match[1]!)))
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
  if (!offset) check.evidence = requirement
  return check
}
