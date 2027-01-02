import { expect, it } from 'vitest'
import { confirmedCheck, measurableRow, requirementReferences, unverifiedRows } from '../src/confirmed.ts'

it('bounds references and rejects reuse across CAD scopes, targets and revisions', () => {
  const lookup = requirementReferences()
  const scope = {}
  const target = { id: 'project--part', partId: 'part', revision: 'r1' }
  const rows = Array.from({ length: 129 }, (_, i) => '孔径 ' + (i + 1) + ' mm')
  const { refs } = lookup(scope, target, rows)
  expect(refs).toHaveLength(128)
  const check = { target: 1, requirementRef: refs[0]!.requirementRef }
  expect(lookup(scope, target, rows).resolve(check)).toEqual({ target: 1, requirement: rows[0] })
  expect(() => lookup({}, target, rows).resolve(check)).toThrow('requirementRef')
  target.revision = 'r2'
  expect(() => lookup(scope, target, rows).resolve(check)).toThrow('requirementRef')
  const current = lookup(scope, target, rows).refs[0]!
  expect(() => lookup(scope, { ...target }, rows).resolve({ target: 1, requirementRef: current.requirementRef })).toThrow('requirementRef')
})

it('binds each confirmed subject independently and ignores model-supplied binding', () => {
  const rows = ['安装孔 · 直径 6 mm【轴过点 15,20,0】', '定位孔 · 直径 6 mm【轴过点 60,20,0】']
  const checks = rows.map((row, a) => ({
    status: 'pass', target: 6, actual: 6, binding: 'located',
    request: confirmedCheck({ kind: 'diameter', a, requirement: row, target: 6, binding: 'located' }, rows),
  }))
  expect(rows.map(measurableRow)).toEqual([true, true])
  expect(unverifiedRows(checks, rows)).toEqual([])
  expect(unverifiedRows(checks.map(({ binding: _binding, ...rest }) => rest), rows)).toEqual(rows)
  for (const patch of [{ binding: 'unique' }, { actual: 9 }, { target: 9 }])
    expect(unverifiedRows(checks.map(c => ({ ...c, ...patch })), rows)).toEqual(rows)
})

it('separates actual axis spacing from directed projection and exploratory ray length', () => {
  for (const row of ['水平孔距 40 mm', '左右孔距 40 mm', '纵向中心距 40 mm', 'horizontal hole spacing 40 mm']) {
    const input = { requirement: row, target: 40, a: 0, b: 1, kind: 'alignment', axis: 'x' }
    expect(confirmedCheck(input, [row])).toMatchObject({ confirmed: true, evidence: row })
    expect(() => confirmedCheck({ ...input, kind: 'axis_distance' }, [row])).toThrow()
  }
  for (const row of ['X向间距 40 mm', '水平间距 40 mm', '左右孔距 40 mm', 'hole spacing in X direction 40 mm'])
    expect(() => confirmedCheck({ requirement: row, target: 40, kind: 'axis_distance' }, [row])).toThrow()
  for (const row of ['孔距 · 45 mm', 'Hole spacing · 45 mm', '轴距 45 mm']) {
    const input = { requirement: row, target: 45, a: 0, b: 1 }
    for (const kind of ['profile', 'gap', 'plane_distance', 'alignment'])
      expect(() => confirmedCheck({ ...input, kind }, [row])).toThrow()
    expect(confirmedCheck({ ...input, kind: 'axis_distance' }, [row])).toMatchObject({ evidence: row })
  }
  const row = '沿 X 轴孔距 · 45 mm'
  expect(confirmedCheck({ requirement: row, target: 45, kind: 'alignment', axis: 'x' }, [row])).toMatchObject({ evidence: row })
  expect(() => confirmedCheck({ requirement: row, target: 45, kind: 'axis_distance' }, [row])).toThrow()
  expect(confirmedCheck({ kind: 'profile', a: 1 }, [row])).toEqual({ kind: 'profile', a: 1 })
})

it.each([
  '两根梁中心距（Y 轴） · 以中心线为基准 40 mm',
  '两根梁中心距（Y轴） · 以中心线为基准 40 mm',
  'X 轴支座 · Y　方向孔距 40 mm',
  'X-axis mount · hole spacing along Y 40 mm',
  'hole spacing 40 mm (y - axis)',
  '孔距 40 mm（Y 轴）',
])('uses the specified projection and retains the exact row for %s', row => {
  const input = { requirement: row, target: 40, kind: 'alignment', axis: 'y' }
  expect(confirmedCheck(input, [row])).toMatchObject({ confirmed: true, evidence: row, toleranceSource: row })
  expect(() => confirmedCheck({ ...input, axis: 'x' }, [row])).toThrow()
  for (const kind of ['axis_distance', 'plane_distance', 'gap'])
    expect(() => confirmedCheck({ ...input, kind }, [row])).toThrow()
})

it('keeps explicit plane spacing separate from axis and centre measurements', () => {
  for (const row of ['X 轴支座 · Z 轴两平面间距 8 mm', '两平面间距 · 沿 Z 轴 8 mm', 'plate · plane spacing along Z 8 mm']) {
    const input = { requirement: row, target: 8, axis: 'z' }
    expect(confirmedCheck({ ...input, kind: 'plane_distance' }, [row])).toMatchObject({ evidence: row })
    for (const kind of ['alignment', 'axis_distance', 'gap'])
      expect(() => confirmedCheck({ ...input, kind }, [row])).toThrow(/plane_distance/)
  }
})

it('keeps an in-range unbound measurement separate from approval', () => {
  const row = '安装孔 · 直径 6 mm'
  const request = confirmedCheck({ kind: 'diameter', a: 3, requirement: row, target: 6 }, [row])
  const check = { status: 'unknown', reviewOnly: true, request, target: 6, actual: 6 }
  expect(unverifiedRows([check], [row])).toEqual([row])
  expect(unverifiedRows([check], [row], true)).toEqual([])
  for (const patch of [{ status: 'fail' }, { actual: 9 }, { reviewOnly: false }])
    expect(unverifiedRows([{...check, ...patch}], [row], true)).toEqual([row])
})

const requirement = '侧壁孔直径 16 mm，公差 ±0.1 mm。'
const check = { kind: 'diameter', a: 7, target: 16, requirement, toleranceSource: '用户确认' }

it('parses a leading image index without changing evidence or discarding callout numbers', () => {
  for (const row of ['附图1 左孔 · 直径 8 mm', '附图1 孔2 · 直径 8 mm', '附图12 左孔 · 直径 8 mm ±0.1 mm【附图12 左上起 X20% Y30%】']) {
    expect(measurableRow(row)).toBe(true)
    expect(confirmedCheck({ ...check, target: 8, requirement: row }, [row])).toMatchObject({ evidence: row, toleranceSource: row })
    expect(() => confirmedCheck({ ...check, target: 1, requirement: row }, [row])).toThrow()
  }
  for (const row of ['附图1 左孔 · 直径 8 mm、深度 4 mm',
    '附图1 mm · 直径 8 mm', '附图1 毫米 · 直径 8 mm', '附图1 号孔 · 直径 8 mm']) {
    expect(measurableRow(row)).toBe(false)
    expect(() => confirmedCheck({ ...check, target: 8, requirement: row }, [row])).toThrow()
  }
})

it.each([
  ['S3 支座 · 高度 12 mm', 'plane_distance', 12, 3, 0.0001],
  ['筋板 4 · 厚度 8 mm', 'plane_distance', 8, 4, 0.0001],
  ['销轴 P7 · 直径 16 mm', 'diameter', 16, 7, 0.0001],
  ['M6 螺柱 · 高度 20 mm ±0.2 mm', 'plane_distance', 20, 6, 0.2],
  ['M8 螺纹孔 · 深度 12 mm', 'plane_distance', 12, 8, 0.0001],
  ['孔 2 · 直径 8 mm', 'diameter', 8, 2, 0.0001],
  ['基准 A1 到凸台 · 距离 24 mm ±0.1 mm', 'plane_distance', 24, 1, 0.1],
  ['孔2 · 夹角 30°', 'axis_angle', 30, 2, 0.0001],
] as const)('judges only the attribute of %s', (row, kind, target, identifier, tolerance) => {
  const input = { kind, target, requirement: row }
  expect(measurableRow(row)).toBe(true)
  expect(confirmedCheck(input, [row])).toMatchObject({ target, evidence: row, toleranceSource: row, tolerance })
  expect(() => confirmedCheck({ ...input, target: identifier }, [row])).toThrow()
  expect(() => confirmedCheck({ ...input, kind: kind === 'axis_angle' ? 'plane_distance' : 'axis_angle' }, [row])).toThrow()
  expect(() => confirmedCheck({ ...input, tolerance: 0.3 }, [row])).toThrow()
})

it('keeps the subject axis and the exact row when identifiers distinguish similar checks', () => {
  const row = '基准 A1 到凸台沿 X 轴 · 距离 24 mm ±0.1 mm'
  const other = row.replace('A1', 'A2')
  const input = { kind: 'alignment', axis: 'x', target: 24, requirement: row }
  expect(confirmedCheck(input, [row, other])).toMatchObject({ evidence: row, toleranceSource: row })
  expect(() => confirmedCheck(input, [other])).toThrow()
  expect(() => confirmedCheck({ ...input, axis: 'y' }, [row])).toThrow()
  expect(() => confirmedCheck({ mm: 24, axis: 'y', requirement: row }, [row], true)).toThrow()
  const datum = '基准 X1 到凸台沿 Y 轴 · 距离 24 mm ±0.1 mm'
  expect(confirmedCheck({ ...input, requirement: datum, axis: 'y' }, [datum])).toMatchObject({ evidence: datum })
  expect(() => confirmedCheck({ ...input, requirement: datum }, [datum])).toThrow()
  const directed = '筋板 4 沿 Z 轴 · 距离 24 mm ±0.1 mm'
  expect(confirmedCheck({ ...input, requirement: directed, axis: 'z' }, [directed])).toMatchObject({ evidence: directed })
  expect(() => confirmedCheck({ ...input, requirement: directed }, [directed])).toThrow()
})

it.each([
  '支座 R3', 'R3 圆角', '支座 Ø3', '销轴 Φ7', '筋板 厚度 4', '长度 4', '筋板 4 mm',
  '筋板 4 毫米', '筋板 4°', '筋板 4.5', '筋板 数量 4', '孔数 4', '支座共 4', '4 个支座', '支座 3 件',
  '板厚为 4', '支座 数量为 4', '支座共有 4', '间距等于 4', '高度取 4',
  '支座 3–5', '支座 3 至 5', 'S3/S4 支座', '销轴 P7、P8', 'M6×1 螺柱', 'S3 mm 支座',
])('does not treat %s as a single identifier', subject => {
  const row = subject + ' · 高度 12 mm'
  expect(measurableRow(row)).toBe(false)
  expect(() => confirmedCheck({ kind: 'plane_distance', target: 12, requirement: row }, [row])).toThrow()
})

it('uses the explicit attribute to distinguish hole depth from diameter', () => {
  const row = 'M8 螺纹孔 · 深度 12 mm'
  const input = { target: 12, requirement: row }
  expect(() => confirmedCheck({ ...input, kind: 'diameter' }, [row])).toThrow()
  expect(confirmedCheck({ ...input, kind: 'plane_distance' }, [row])).toMatchObject({ evidence: row, toleranceSource: row })
})

it('requires compatible nominal and tolerance units for coverage and judgment', () => {
  for (const row of ['筋板 4 · 高度 12 mm ±0.1°', '孔2 · 夹角 12° ±0.1 毫米']) {
    expect(measurableRow(row)).toBe(false)
    for (const kind of ['plane_distance', 'axis_angle'])
      expect(() => confirmedCheck({ kind, target: 12, requirement: row }, [row])).toThrow()
  }
  const row = '筋板 4 · 高度 12 mm ±0.1 毫米'
  expect(measurableRow(row)).toBe(true)
  expect(confirmedCheck({ kind: 'plane_distance', target: 12, requirement: row }, [row]))
    .toMatchObject({ tolerance: 0.1, evidence: row, toleranceSource: row })
})

it('does not hide dimensions, quantities, ranges or mixed callouts behind a subject label', () => {
  for (const row of [
    '孔 2 mm · 直径 8 mm', '孔 2 个 · 直径 8 mm', '孔2 至孔4 · 直径 8 mm',
    '孔2、孔3 · 直径 8 mm', '孔2 至少 · 直径 8 mm', 'M8×1.25 螺纹孔 · 深度 8 mm',
    'M8 螺纹孔 深度 8 mm', '基准 A1 到凸台 24 mm · 直径 8 mm',
    '孔2 · 直径 8 mm、深度 12 mm', '孔2 · 直径 8 mm · 深度 12 mm', '孔2 · 直径 8 cm',
    '孔2 · 直径 8 mm\n孔3 · 直径 8 mm', '【参考】孔2 · 直径 8 mm',
  ]) {
    expect(measurableRow(row), row).toBe(false)
    expect(() => confirmedCheck({ kind: 'plane_distance', target: 8, requirement: row }, [row]), row).toThrow()
  }
})

it('distinguishes a diameter from a limit and checks directed offsets', () => {
  const row = 'diameter 16 mm'
  expect(confirmedCheck({...check, requirement:row},[row])).toMatchObject({target:16})
  const pinned = row + '【附图1 左上起 X20.0% Y30.0%】'
  expect(confirmedCheck({...check, requirement:pinned},[pinned])).toMatchObject({target:16,evidence:pinned})
  const limit = '孔径不大于 16 mm'
  expect(()=>confirmedCheck({...check,requirement:limit},[limit])).toThrow()
  const offset = '沿 X 距左边 20 mm ±0.1'
  expect(()=>confirmedCheck({mm:20,axis:'z',requirement:offset},[offset],true)).toThrow()
})

it('accepts only retained numeric requirements and derives provenance from the row', () => {
  expect(confirmedCheck(check, [requirement])).toMatchObject({ tolerance: 0.1, toleranceSource: requirement })
  for (const input of [{ target: 20 }, { tolerance: 0.2 }, { kind: 'radius' }, { requirement: '【参考】孔径 16 mm' }])
    expect(() => confirmedCheck({ ...check, ...input }, [requirement, '【参考】孔径 16 mm'])).toThrow()
  expect(() => confirmedCheck(check, [])).toThrow()
  const embedded = '通孔【参考】直径 16 mm'
  expect(() => confirmedCheck({...check, requirement:embedded}, [embedded])).toThrow()
  expect(() => confirmedCheck({ annotation: 'Ø16 ±0.1' }, [])).toThrow()
})

it('checks a row without ± against its nominal value and keeps bare measurements unjudged', () => {
  expect(confirmedCheck({ kind: 'diameter', a: 3, toleranceSource: '用户确认' }, [])).toEqual({ kind: 'diameter', a: 3 })
  const row = '孔径 16 mm'
  expect(confirmedCheck({ ...check, requirement: row }, [row])).toMatchObject({ target: 16, tolerance: 0.0001, toleranceSource: row, evidence: row })
  const datum = '立板 · 高度 80 mm（自底板底面量起）'
  expect(confirmedCheck({ kind: 'plane_distance', a: 0, b: 9, target: 80, requirement: datum }, [datum])).toMatchObject({ target: 80, evidence: datum })
  const compound = '底板通孔 · 数量 2 个、直径 8 mm'
  expect(() => confirmedCheck({ kind: 'diameter', a: 5, target: 8, requirement: compound }, [compound])).toThrow(/多个数值/)
  expect(() => confirmedCheck({ ...check, requirement: row, tolerance: 0.1 }, [row])).toThrow()
  expect(() => confirmedCheck({ mm: 16, requirement }, [requirement], true)).toThrow()
})

it.each(['估算高度 8 mm', '高度初值 8 mm', 'estimated depth 8 mm', '【参考】高度 8 mm'])('keeps adopted %s separate from verified dimensions', row => {
  expect(measurableRow(row)).toBe(false)
  expect(() => confirmedCheck({ requirement: row, kind: 'plane_distance', target: 8 }, [row])).toThrow()
  const request = { kind: 'plane_distance', a: 0, b: 1, target: 8, tolerance: 0.0001, toleranceSource: row, evidence: row, confirmed: true }
  expect(unverifiedRows([{ request, actual: 8, target: 8, status: 'pass', binding: 'unique' }], [row])).toEqual([row])
})
