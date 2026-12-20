import { expect, it } from 'vitest'
import { confirmedCheck } from '../src/confirmed.ts'

const requirement = '侧壁孔直径 16 mm，公差 ±0.1 mm。'
const check = { kind: 'diameter', a: 7, target: 16, requirement, toleranceSource: '用户确认' }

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

it('keeps measurement and nominal values separate from acceptance', () => {
  expect(confirmedCheck({ kind: 'diameter', a: 3, toleranceSource: '用户确认' }, [])).toEqual({ kind: 'diameter', a: 3 })
  const row = '孔径 16 mm'
  expect(confirmedCheck({ ...check, requirement: row }, [row])).not.toHaveProperty('toleranceSource')
  expect(() => confirmedCheck({ ...check, requirement: row, tolerance: 0.1 }, [row])).toThrow()
  expect(() => confirmedCheck({ mm: 16, requirement }, [requirement], true)).toThrow()
})
