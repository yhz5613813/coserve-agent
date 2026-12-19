import { expect, it } from 'vitest'
import { constraintDraft, anchorRow, regionRow, reviewedPrompt, splitRequirements } from '../src/client/ModelReview.tsx'

it('continues without inventing requirements when neither kind applies', () => {
  expect(reviewedPrompt('', [])).toContain('本轮不添加约束')
  expect(reviewedPrompt('', [])).not.toContain('已确认的建模要求')
})

it('normalizes reverse drags and replaces the old image region', () => {
  const row = regionRow('【参考】外形',2,.8,.75,.1,.25)
  expect(row).toBe('【参考】外形【附图2 左上起 X10.0% Y25.0% W70.0% H50.0%】')
  expect(regionRow(row,1,.3,.4,.3,.4)).toBe('【参考】外形【附图1 左上起 X30.0% Y40.0%】')
})

it('keeps reference intent and excludes empty pinned rows', () => {
  const text = reviewedPrompt('', [anchorRow('【参考】外形随图',1,.2,.3), '【参考】', anchorRow('',2,.1,.4)])
  expect(text).toContain('• 【参考】外形随图【附图1')
  expect(text.match(/• /g)).toHaveLength(1)
})

it('moves the drawing reference with its row without duplicating a stale position', () => {
  const marked = anchorRow(anchorRow('直径', 1, .4, .5), 2, .1, .725)
  expect(marked).toBe('直径【附图2 左上起 X10.0% Y72.5%】')
  expect(reviewedPrompt('', [marked])).toContain(marked)
})

it('keeps reference offsets and sends only reviewed requirements', () => {
  const parts = splitRequirements('@tank 筒径 160；壁厚 3\n壁厚 3', [{ offset: 0, length: 5 }])
  expect(parts).toEqual({ prefix: '@tank', rows: ['筒径 160', '壁厚 3'] })
  const text = reviewedPrompt(parts.prefix, ['筒径 180', '筒径 180', ''])
  expect(text.startsWith('@tank\n')).toBe(true)
  expect(text.match(/筒径 180/g)).toHaveLength(1)
  expect(text).not.toMatch(/160|壁厚/)
})

it('drafts an edit as a full list for review and keeps other rows and the reference kind', () => {
  const part = { name: '底座', partId: 'part-1' }
  const rows = ['孔径 8 mm【附图1 左上起 X10.0% Y20.0%】', '【参考】孔沿 X 轴排列']
  expect(constraintDraft(part, rows, 0)).toBe('@约束「孔径 8 mm」（零件「底座」）')
  const numeric = constraintDraft(part, rows, 0, '孔径 9 mm')!
  expect(numeric).toContain('原：孔径 8 mm\n改为：孔径 9 mm')
  expect(numeric.endsWith('\n- 孔径 9 mm\n- 【参考】孔沿 X 轴排列')).toBe(true)
  expect(constraintDraft(part, rows, 1, '孔沿 Y 轴排列')!.endsWith('\n- 孔径 8 mm\n- 【参考】孔沿 Y 轴排列')).toBe(true)
  expect(constraintDraft(part, rows, 0, ' 孔径 8 mm ')).toBeUndefined()
  expect(constraintDraft(part, rows, 5)).toBeUndefined()
})
