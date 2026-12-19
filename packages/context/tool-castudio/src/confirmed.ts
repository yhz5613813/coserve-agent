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
  // A single explicit metric dimension. Do not guess between multiple callouts or unit systems.
  const dimension = requirement.replace(/【附图[1-9]\d* 左上起 X\d+(?:\.\d+)?% Y\d+(?:\.\d+)?%(?: W\d+(?:\.\d+)?% H\d+(?:\.\d+)?%)?】$/, '').trim()
  const match = dimension.match(/^([^0-9±+]*?)(-?\d+(?:\.\d+)?)\s*(mm|毫米|°)?(?:[\s,，]*(?:公差[为：:]?)?\s*±\s*(\d+(?:\.\d+)?)\s*(mm|毫米|°)?)?[。.]?$/i)
  const angle = ['axis_angle','normal_angle','tangent'].includes(String(check.kind))
  const axis = dimension.match(/(?:沿|方向|轴向|^|\s)([xyz])(?:轴|方向|\s|$)/i)?.[1]?.toLowerCase()
  if (check.depths != null) throw new Error('确认模式下剖面仅测量实际深度，请省略 depths。')
  if (/不大于|不小于|至少|至多|大于|小于|超过|最多|最少|约|不等于|以上|以下|[<>≤≥≈≠~]|at least|at most|approx/i.test(requirement)
    || (axis && (offset || check.kind === 'alignment') && check.axis !== axis))
    throw new Error('范围、近似值或轴向不符，不能作为等值检查。')
  if (!match || !(match[3] || match[5]) || [match[3],match[5]].some(u => u && (u === '°') !== angle)
      || Number(match[2]) !== value || check.depths != null
      || (check.tolerance != null && Number(match[4]) !== check.tolerance)
      || (/直径|孔径|[Ø⌀Φφ]|diameter/i.test(match[1]!) && check.kind !== 'diameter')
      || ((/半径|radius/i.test(match[1]!) || /(?:^|[^a-zA-Z])R\s*$/.test(match[1]!)) && check.kind !== 'radius')
      || (check.kind === 'diameter' && !/孔|直径|外径|内径|[Ø⌀Φφ]|diameter|bore|hole/i.test(match[1]!))
      || (check.kind === 'radius' && !/圆角|半径|R\s*$|radius|fillet/i.test(match[1]!)))
    throw new Error('检查与确认行不符或标注有歧义，请分项确认对象、数值、单位和公差。')
  delete check.tolerance
  if (match[4]) {
    check.tolerance = Number(match[4])
    check.toleranceSource = requirement
  } else if (offset) throw new Error('登记偏移需要确认公差。')
  if (!offset) check.evidence = requirement
  return check
}
