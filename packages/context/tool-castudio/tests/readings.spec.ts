import { describe, expect, it, vi } from 'vitest'
import {
  buildLog, differences, locateTarget, measurableReadings, mergeReadings, photoConflicts, saidByUser, structureChecks,
  unanswered, unseenChanges, usableReadings, userNotes,
  type PartNotes, type ReadingRow, type StructureReport,
} from '../src/readings.ts'

const posts: ReadingRow = { kind: 'count', part: '长吊柱', count: 3, side: '-y', image: 1 }
const flush: ReadingRow = { kind: 'flush', part: '长吊柱', other: '大梁', toward: '+z' }
const skin: ReadingRow = { kind: 'beyond', part: '蒙皮', other: '底架管', toward: '+z' }
const pipe: ReadingRow = { kind: 'count', part: '接管', count: 1, facing: '风扇', at: 'top-left', image: 3 }
const wording: ReadingRow = { kind: 'wording', part: '长吊柱', quote: '管顶与大梁顶面齐平', meaning: '三根长吊柱齐平，两端短角柱除外' }
const notes = (rows: ReadingRow[] = []): PartNotes => ({ rows, replies: new Map() })
const facts = (overlaps: object = {}, groups: object = {}) => ({
  overlaps: { pairs: 0, checkedPairs: 9, candidatePairs: 9, unknown: 0, complete: true, top: [], ...overlaps },
  groups: { count: 1, complete: true, items: [], ...groups },
})
const draft = { editing: false, photos: true, picked: false }
const edit = { editing: true, photos: false, picked: false }

describe('recorded rows', () => {
  it('attributes only words the user sent', () => {
    const words = ['托架挂在大梁下方。管顶与大梁顶面齐平，用螺栓固定。']
    expect(saidByUser(words, '管顶与大梁顶面 齐平')).toBe(true)
    expect(saidByUser(words, '斜撑朝向一致')).toBe(false)
    expect(saidByUser(words, '，。')).toBe(false)
    // Clauses may be left out between two quoted ones, but each quoted clause must be there.
    expect(saidByUser(words, '托架挂在大梁下方，用螺栓固定')).toBe(true)
    expect(saidByUser(words, '托架挂在大梁下方，用铆钉固定')).toBe(false)
    const rows = [wording, flush, { ...posts, size: [60, 60, 700] }]
    expect(usableReadings(rows, words)).toEqual({ rows, rejected: [] })
    const wrong = { ...wording, quote: '斜撑朝向一致' }
    expect(usableReadings([posts, wrong], words)).toEqual({ rows: [posts], rejected: [expect.stringContaining('readings[1] 用户没有说过')] })
    expect(usableReadings([wrong]).rejected).toEqual([])
  })

  it.each([
    [[{ ...posts, part: ' ' }], 'part'], [[{ ...wording, meaning: '' }], 'meaning'], [[{ ...posts, count: 1.5 }], '非负整数'],
    [[{ ...flush, other: undefined }], 'other'], [[{ ...flush, other: '大'.repeat(81) }], 'other'], [[{ ...flush, toward: undefined }], 'toward'],
    [[{ ...pipe, facing: undefined }], '一起写'], [[{ ...pipe, at: undefined }], '一起写'], [[{ ...pipe, facing: '扇'.repeat(81) }], '一起写'],
    [Array(13).fill(posts), '超过 12 条'],
  ] as [ReadingRow[], string][])('leaves out an unusable row and says why (%#)', (rows, hint) => {
    const { rows: kept, rejected } = usableReadings(rows)
    expect(kept).toHaveLength(rows.length - 1)
    expect(rejected.join()).toContain(hint)
  })

  it('sends measurable fields without prose', () => {
    expect(measurableReadings([wording, { ...posts, along: 'z', size: [60, 60, 700] }, flush])).toEqual([
      { kind: 'count', part: '长吊柱', count: 3, size: [60, 60, 700], side: '-y', along: 'z' },
      { kind: 'flush', part: '长吊柱', other: '大梁', toward: '+z' },
    ])
    for (const size of [[1, 2], [1, 0, 2]]) {
      const [row] = usableReadings([{ ...posts, size }]).rows
      expect(measurableReadings([row!])).toEqual([{ kind: 'count', part: '长吊柱', count: 3, side: '-y' }])
    }
    // A ±X typed beside a photo position is the model's own conversion, so the position decides.
    expect(measurableReadings([{ ...pipe, side: '-x' }])).toEqual([{ kind: 'count', part: '接管', count: 1, facing: '风扇', at: 'top-left' }])
  })

  it('keeps counts from different photos and points out where they differ', () => {
    const second = { ...posts, image: 2, count: 4 }, right = { ...pipe, at: 'bottom-right' }
    const all = mergeReadings([posts, pipe], [second, right])
    expect(all).toEqual([posts, pipe, second, right])
    expect(photoConflicts(all)).toEqual(['图 1 长吊柱（-y 侧） 3 件，图 2 长吊柱（-y 侧） 4 件'])
    // The same photo counted again replaces its earlier row, and so does a row that names no photo.
    expect(mergeReadings(all, [{ ...second, count: 3 }])).toEqual([posts, pipe, right, { ...second, count: 3 }])
    expect(photoConflicts([posts, { ...second, count: 3 }])).toEqual([])
    const { image: _image, ...anywhere } = posts
    expect(mergeReadings(all, [anywhere])).toEqual([pipe, right, anywhere])
    expect(photoConflicts([posts, { ...second, side: '+y' }])).toEqual([])
  })
})

describe('differences', () => {
  it('lists mismatches, overlaps and gaps before lookups that failed', () => {
    const record = notes([wording, posts, flush, skin])
    const report: StructureReport = { readings: [{ status: 'differs', actual: 4, ids: [3, 8, 13, 18] }, { status: 'differs', deltaMm: -400 }, { status: 'unchecked', note: 'no component has this name' }],
      structure: facts({ pairs: 764, checkedPairs: 1200, candidatePairs: 1200, top: [{ pair: [3, 170], mm3: 12600, same: 40 }] },
        { count: 2, items: [{ nearest: { pair: [4, 9], gapMm: 3 } }, { nearest: { pair: [9, 4], gapMm: 3 } }] }) }
    const found = differences(report, record, draft)
    expect(found.map(item => item.id)).toEqual(['reading-1', 'reading-2', 'overlap', 'groups'])
    expect(found[0]!.text).toBe('记录为图 1 长吊柱（-y 侧） 3 件，模型里是 4 件（实体 3、8、13、18）')
    expect(found[1]!.text).toContain('差 -400 mm')
    expect(found[2]!.text).toBe('穿插 764 对（已查 1200/1200），最大 3 / 170 相交 12600 mm³，同类 40 对')
    expect(found[3]!.text).toContain('2 块，4 / 9 间隙 3 mm。说明是有意留隙还是漏接')
    const lines = structureChecks(report, record, found)
    expect(lines[0]).toContain('[reading-1]')
    expect(lines.join('')).toContain('照片和记录一致就改模型')
    expect(lines.at(-1)).toContain('无法核对，不算不符')
    expect(lines.at(-1)).toContain('model.group({零件名: 实体})')
    expect(structureChecks({ ...report, names: ['hanger ×4', 'skin'] }, record, found).at(-1)).toContain('模型里的零件名是 hanger ×4、skin。用 status 的 readings')
    expect(structureChecks(report, { ...record, rejected: ['readings[2] x'] }, found).at(-1)).toBe('没有登记：readings[2] x。')
  })

  it('tells the user about records bent to the model without another look at the photo', () => {
    const report: StructureReport = { readings: [{ status: 'differs', actual: 5 }, { status: 'differs', deltaMm: -400 }], structure: facts() }
    const record = notes([posts, { ...flush, image: 2 }]), five = { ...posts, count: 5 }
    const changed = unseenChanges(report, record, [five], new Set([2]))
    expect(changed).toEqual([{ part: '长吊柱', image: 1, text: '图 1 长吊柱（-y 侧） 3 件，对不上后改成 5 件' }])
    expect(unseenChanges(report, record, [{ ...posts, side: '+y' }, { ...flush, image: 2 }], new Set())).toEqual([])
    expect(unseenChanges(report, record, [five], new Set())[1]).toMatchObject({ image: 2, text: expect.stringContaining('对不上后删掉了') })
    const { image: _image, ...anywhere } = posts
    expect(unseenChanges(report, notes([anywhere]), [five], new Set([3]))).toEqual([])
    // Keeping another photo's number does not cover dropping this one, and moving a part to the other side is a change too.
    const wrong: StructureReport = { readings: [{ status: 'differs', actual: 0 }], structure: facts() }
    expect(unseenChanges(wrong, notes([posts]), [{ ...posts, image: 2 }], new Set())[0]!.text).toContain('对不上后删掉了')
    expect(unseenChanges(wrong, notes([pipe]), [{ ...pipe, at: 'top-right' }], new Set())[0]!.text)
      .toBe('图 3 接管（从风扇这面看，画面左上） 1 件，对不上后位置改成画面右上')
    expect(unseenChanges(wrong, notes([pipe]), [{ kind: 'count', part: '接管', count: 1, image: 3 }], new Set())[0]!.text).toContain('位置改成不写')
    expect(unseenChanges(wrong, notes([pipe]), [pipe], new Set())).toEqual([])
    const bent = { ...notes([five]), unseen: changed }, matched: StructureReport = { readings: [{ status: 'match', actual: 5 }], structure: facts() }
    const found = differences(matched, bent, draft)
    expect(found[0]).toMatchObject({ id: 'recount', text: expect.stringContaining('没有重看照片') })
    expect(userNotes(matched, bent, found)).toEqual(['还没处理：读图记录改过，没有重看照片：图 1 长吊柱（-y 侧） 3 件，对不上后改成 5 件'])
    expect(userNotes(matched, { ...notes([wording, five]), told: [] }, [])).toHaveLength(2)
    const told = notes([wording, five])
    expect(userNotes(matched, { ...told, told: told.rows }, [])).toEqual([])
    // Opening that photo settles it, whatever number is recorded then.
    expect(unseenChanges(matched, bent, [five], new Set([1]))).toEqual([])
  })

  it('reports families found by direction and a partial count as a lower bound', () => {
    const report: StructureReport = { readings: [{ status: 'differs', actual: [3, 2], note: '3 of 60×60×700, 2 of 60×60×300' }],
      structure: facts({ pairs: 5, checkedPairs: 7, candidatePairs: 9, complete: false }, { count: 3, complete: false }) }
    const found = differences(report, notes([posts]), draft)
    expect(found.map(item => item.id)).toEqual(['reading-1', 'overlap'])
    expect(found[0]!.text).toContain('是 3、2 件，按走向归组')
    expect(found[1]!.text).toContain('至少 5 对（已查 7/9）')
  })

  it('says which name was compared and when left and right look swapped', () => {
    const report: StructureReport = { structure: facts(), readings: [
      { status: 'differs', actual: 0, ids: [52, 53], mirrored: true }, { status: 'differs', actual: 10, ids: [1, 2], label: '竖撑' }, { status: 'match', label: '底部横向管' }, { status: 'match' }] }
    const record = notes([pipe, { kind: 'count', part: '侧面竖撑', count: 4 }, { kind: 'count', part: '底部横向矩形管', count: 5 }, flush])
    const found = differences(report, record, draft)
    expect(found.map(item => item.text)).toEqual([
      '记录为图 3 接管（从风扇这面看，画面左上） 1 件，模型里这个位置是 0 件（实体 52、53），左右相反的位置正好 1 件，先查模型左右是不是做反了',
      '记录为侧面竖撑 4 件，模型里是 10 件（按相近的名字“竖撑”查，实体 1、2）'])
    expect(structureChecks(report, record, [])).toEqual(['读图记录已有 2 条对上，其中名字相近的：底部横向矩形管按“底部横向管”查，不是同一种就改记录里的名字。'])
    // A named model whose record is unclear is not told to name its components.
    const half: StructureReport = { structure: facts(), readings: [{ status: 'unchecked', note: '6 in total, 3 on each side. Record side to compare' }] }
    expect(structureChecks(half, notes([posts]), [])).toEqual(['无法核对，不算不符：图 1 长吊柱（-y 侧） 3 件（6 in total, 3 on each side. Record side to compare）。'])
  })

  it('asks for photo readings once a photo draft has none', () => {
    expect(differences({ structure: facts() }, notes([wording]), draft).map(item => item.id)).toEqual(['readings'])
    expect(differences({ structure: facts() }, notes(), { ...draft, photos: false })).toEqual([])
  })

  it('checks that an edit landed on the component the user named', () => {
    const changed = (samples: number[], count = samples.length) => ({ structure: facts(), changes: { status: 'measured', before_only: { count, samples: samples.map(index => ({ index })) } } })
    const named = (status: string, ids: number[], note?: string): PartNotes => ({ ...notes(), target: { quote: '左上那根', part: '接管', status, ids, ...(note && { note }) } })
    const texts = (report: StructureReport, record: PartNotes) => differences(report, record, edit).map(item => item.text)
    expect(texts(changed([43]), named('unique', [43]))).toEqual([])
    expect(texts(changed([45]), named('unique', [43]))[0]).toContain('没有落在上面，实际改了 45')
    expect(texts(changed([]), named('unique', [43]))[0]).toContain('实际改了 无')
    expect(texts(changed([45], 30), named('unique', [43]))).toEqual([])
    expect(texts({ structure: facts(), changes: { status: 'unavailable' } }, named('unique', [43]))).toEqual([])
    expect(texts(changed([1]), named('whole', []))).toEqual([])
    expect(texts(changed([1]), named('missing', [], 'nothing at that position'))[0]).toContain('和已发布的模型对不上（nothing at that position）')
    // A lookup that failed says nothing about the model, so it asks for no reply.
    expect(texts(changed([1]), named('unchecked', [], '查找超时'))).toEqual([])
    expect(structureChecks({ structure: facts() }, named('unchecked', [], '查找超时'), [])).toEqual(['没能自动核对“左上那根”是哪一件（查找超时）。自己看图确认。'])
    expect(userNotes({ structure: facts() }, named('unchecked', []), [])).toEqual(['没能自动核对：“左上那根”指的是哪一件'])
    expect(texts(changed([43]), named('unique', [43], 'the only instance is not at that position'))[0]).toContain('对不上（the only instance')
    // Four lugs added beside an untouched plate are an edit of that plate.
    const added = { structure: facts(), changes: { status: 'measured', before_only: { count: 0, samples: [] }, after_only: { count: 4 } } }
    expect(texts(added, named('unique', [1]))).toEqual([])
    expect(texts(changed([1]), notes())[0]).toContain('没有说明用户要改的是哪一件')
    expect(differences(changed([1]), notes(), { ...edit, picked: true })).toEqual([])
  })

  it('stays silent without usable measurements', () => {
    expect(differences({}, notes([posts]), draft)).toEqual([])
    expect(structureChecks({}, notes(), [])).toEqual([])
    expect(structureChecks({ structure: { unavailable: 'failed' } }, notes(), [])).toEqual(['整体穿插和分块没有量到，不能说没有穿插。'])
    expect(structureChecks({ structure: facts({ checkedPairs: 7, unknown: 2, complete: false }) }, notes(), [])).toEqual(['穿插只查了 7/9 对，2 对量不出，不能说没有穿插。'])
    // An open overlap already states how many pairs were checked.
    const partial = { structure: facts({ pairs: 1, checkedPairs: 7, complete: false }) }
    expect(structureChecks(partial, notes(), differences(partial, notes(), { ...draft, photos: false })).at(-1)).toContain('不能说没有更多穿插')
    // Verdicts for other rows are not applied. The rows stay unchecked instead of vanishing.
    const stale: StructureReport = { readings: [{ status: 'differs', actual: 4 }], structure: facts() }
    expect(differences(stale, notes([posts, flush]), draft)).toEqual([])
    expect(structureChecks(stale, notes([posts, flush]), [])[0]).toMatch(/^无法核对，不算不符：图 1 长吊柱.*本版没有量到.*大梁/)
    const single = { structure: facts({ pairs: 1, top: [{ pair: [1, 2], mm3: 9, same: 1 }] }, { count: 2, items: [{}] }) }
    expect(differences(single, notes(), { ...draft, photos: false }).map(item => item.text)).toEqual([
      '穿插 1 对（已查 9/9），最大 1 / 2 相交 9 mm³', '模型分成互不接触的 2 块。说明是有意留隙还是漏接'])
  })
})

describe('replies', () => {
  it('reopens an explained overlap only after it grows, and a reading after it changes', () => {
    const record = notes([posts])
    const at = (pairs: number, actual: number) => differences({ readings: [{ status: 'differs', actual }], structure: facts({ pairs }) }, record, draft)
    for (const item of at(6, 4)) record.replies.set(item.id, { ...item, reply: { id: item.id, cause: 'intended', note: '焊缝示意' } })
    expect(unanswered(at(6, 4), record)).toEqual([])
    expect(unanswered(at(5, 4), record)).toEqual([])
    expect(unanswered(at(7, 5), record).map(item => item.id)).toEqual(['reading-1', 'overlap'])
    // The same number of pairs can hide a new, far larger one. The same holds for gaps.
    const welds = (mm3: number, gapMm: number) => differences({ structure: facts({ pairs: 2, top: [{ pair: [1, 9], mm3, same: 1 }] },
      { count: 2, items: [{ nearest: { pair: [4, 9], gapMm } }] }) }, notes(), { ...draft, photos: false })
    const explained = notes()
    for (const item of welds(5, 3)) explained.replies.set(item.id, { ...item, reply: { id: item.id, cause: 'intended', note: '焊缝示意' } })
    expect(unanswered(welds(5.1, 3), explained)).toEqual([])
    expect(unanswered(welds(5_200_000, 3), explained).map(item => item.id)).toEqual(['overlap'])
    expect(unanswered(welds(5, 110), explained).map(item => item.id)).toEqual(['groups'])
  })

  it('tells the user what was interpreted, matched, explained, left open and not checked', () => {
    const record = notes([wording, { ...wording, quote: '电池不用画', meaning: '电池不用画' }, posts, flush, skin])
    const report: StructureReport = { readings: [{ status: 'match' }, { status: 'differs', deltaMm: 2 }, { status: 'unchecked' }], structure: facts({ pairs: 2 }) }
    const found = differences(report, record, draft)
    record.replies.set('overlap', { id: 'overlap', size: 2, peak: 0, text: '', reply: { id: 'overlap', cause: 'intended', note: '焊缝示意压入管壁' } })
    expect(userNotes(report, record, found)).toEqual([
      '对原话的理解：你说的是“管顶与大梁顶面齐平”，我按“三根长吊柱齐平，两端短角柱除外”做',
      '我看照片数的，模型照此做，和照片不符请指出：图 1 长吊柱（-y 侧） 3 件',
      '不同之处和理由：穿插 2 对（已查 9/9）。有意如此，焊缝示意压入管壁',
      '还没处理：记录为长吊柱 与大梁在 +z 齐平，模型里差 2 mm',
      '没能自动核对：蒙皮 在底架管的 +z 外侧',
    ])
    const unmeasured = '这一版没有量到穿插和分块，不能说没有问题。'
    expect(userNotes(undefined, notes([posts]), [])).toEqual(['没能自动核对：图 1 长吊柱（-y 侧） 3 件', unmeasured])
    expect(userNotes({ structure: { unavailable: 'failed' } }, notes(), [])).toEqual([unmeasured])
    expect(userNotes({ structure: facts({ pairs: 1, checkedPairs: 1, candidatePairs: 90, unknown: 3, complete: false }, { complete: false }) }, notes(), []))
      .toEqual([expect.stringContaining('只查了 1/90 对，3 对量不出，不能说没有更多穿插'), '分块没有查完，不能说各处都接上了。'])
    expect(structureChecks(report, record, [])).toEqual([expect.stringContaining('无法核对'), '读图记录已有 1 条对上。'])
  })
})

describe('target lookup', () => {
  const find = (part: string, extra: object = {}) => locateTarget('http://127.0.0.1:4317', { id: 'p--part', revision: 'r1' },
    { quote: '左上那根', part, ...extra }, new AbortController().signal)

  it('passes only component fields and never fails the task', async () => {
    const http = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ status: 'ambiguous', ids: [1, 'x', 2], note: '2 separate instances fit' }))
    try {
      expect(await find('接管', { view: 'back', at: 'top-left', near: '气嘴' })).toEqual({ status: 'ambiguous', ids: [1, 2], note: '2 separate instances fit' })
      expect(JSON.parse(http.mock.calls[0]![1]!.body as string)).toEqual({ revision: 'r1', target: { part: '接管', view: 'back', at: 'top-left', near: '气嘴' } })
      expect(await find('整体')).toEqual({ status: 'whole', ids: [] })
      expect(await find('整体', { view: 'back', at: 'top-right' })).toMatchObject({ status: 'missing', note: expect.stringContaining('不能写整体') })
      expect(http).toHaveBeenCalledTimes(1)
      http.mockImplementation(async () => Response.json({ status: 'unique' }))
      expect(await find('接管')).toEqual({ status: 'unique', ids: [] })
      http.mockImplementation(async () => Response.json([]))
      expect(await find('接管')).toMatchObject({ status: 'unchecked' })
      http.mockImplementation(async () => new Response('', { status: 409 }))
      expect(await find('接管')).toEqual({ status: 'unchecked', ids: [], note: '查找没有成功' })
      http.mockImplementation(async () => Response.json({ status: 'unique', ids: [1, 2] }))
      await find('接管', { at: 'left', all: true })
      expect(JSON.parse(http.mock.calls.at(-1)![1]!.body as string)).toEqual({ revision: 'r1', target: { part: '接管', all: true } })
      http.mockRejectedValue(new DOMException('slow', 'TimeoutError'))
      expect(await find('接管')).toEqual({ status: 'unchecked', ids: [], note: '查找超时' })
      http.mockRejectedValue(new Error('refused'))
      expect(await find('接管')).toMatchObject({ note: '查找没有成功' })
      await expect(locateTarget('http://127.0.0.1:4317', { id: 'p--part', revision: 'r1' }, { quote: 'a', part: 'b' }, AbortSignal.abort())).rejects.toThrow()
    } finally { http.mockRestore() }
  })
})

it('drops STEP writer banners from a build log', () => {
  const banner = '\u001b[32;1m\n*****\n******        Statistics on Transfer (Write)                 ******\u001b[0m\n** WorkSession : Sending all data\n Step File Name : a.step(9 ents)  Write  Done\n'
  expect(buildLog(banner + 'built: 46 solids\n')).toBe('built: 46 solids')
  expect(buildLog('x'.repeat(2000))).toBe('…' + 'x'.repeat(1200))
})
