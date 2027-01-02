/**
 * Photo readings, interpretations of the user's wording, and replies to measured differences.
 * None of these sources is authoritative alone. A difference asks the model which one is wrong
 * and is then reported to the user. It never blocks publication for good.
 */

import { caStudioFetch } from '@deepseek-ai/dsh-castudio-context'

/** One recorded reading. `wording` pairs the user's words with the model's interpretation. */
export type ReadingRow = {
  kind: 'wording' | 'count' | 'flush' | 'beyond'
  part: string
  count?: number
  other?: string
  toward?: string
  side?: string
  along?: string
  size?: number[]
  /** Component the camera faces. Together with `at` it replaces a model axis, which the model could mirror. */
  facing?: string
  /** Position in the photo. */
  at?: string
  image?: number
  quote?: string
  meaning?: string
}
/** Where the user's words point on the published model. */
export type EditTarget = { quote: string; part: string; view?: string; facing?: string; at?: string; near?: string; all?: boolean }
/** The model's reply to one measured difference. */
export type DifferenceReply = { id: string; cause: 'intended' | 'reading' | 'wording' | 'measure' | 'open'; note: string }
/** A measured disagreement. `size` and `peak`, the worst single value, let a later build reopen it only after it grows.
 * `internal` marks a missing record, which concerns the model and not the user. */
export type Difference = { id: string; text: string; size: number; peak?: number; internal?: boolean }
/** Records kept for one part across the turns of a live session. */
export type PartNotes = {
  rows: ReadingRow[]
  replies: Map<string, Difference & { reply: DifferenceReply }>
  target?: EditTarget & { status: string; ids: number[]; note?: string }
  /** A build was submitted in this turn. */
  built?: boolean
  /** The first rows arrived after a build, so they can repeat the model instead of the photos. */
  late?: boolean
  /** The rows already reported to the user with a publication. */
  told?: ReadingRow[]
  /** Why submitted rows were left out. */
  rejected?: string[]
  /** Rows changed or removed after they disagreed with the model, without another look at the photo. */
  unseen?: { part: string; image?: number | undefined; text: string }[]
}

type ReadingResult = {
  status: 'match' | 'differs' | 'unchecked'
  actual?: number | number[]
  ids?: number[]
  deltaMm?: number
  /** The closest component name, when none equals the recorded one. */
  label?: string
  /** The recorded number sits at the opposite left or right position. */
  mirrored?: boolean
  note?: string
}
/** Whole-model facts CAStudio returns with a candidate. An unmeasured candidate has `unavailable` instead of counts. */
export type StructureReport = {
  structure?: { unavailable: string } | {
    overlaps: {
      pairs: number
      checkedPairs: number
      candidatePairs: number
      unknown: number
      complete: boolean
      top: { pair: number[]; mm3: number; same: number }[]
    }
    groups: { count: number; complete: boolean; items: { nearest?: { pair: number[]; gapMm: number } }[] }
  }
  readings?: ReadingResult[]
  /** Component names with instance counts, present when a record names no component. */
  names?: string[]
  changes?: { status: string; before_only?: { count: number; samples: { index: number }[] }; after_only?: { count: number } }
}

const causes = { intended: '有意如此', reading: '读图记录有误', wording: '原话理解有误', measure: '计数口径不同', open: '未解决' }

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const compact = (text: string) => text.normalize('NFKC').replace(/[\s，。、；：！？“”‘’（）,.;:!?"'()]/g, '').toLowerCase()

/**
 * Check that words attributed to the user were sent by the user.
 * @param words - user messages of this session, without workbench markup.
 * @param quote - words the model attributes to the user.
 * @returns whether one message contains every clause, ignoring spacing and punctuation. Clauses left out between them are allowed.
 */
export function saidByUser(words: readonly string[], quote: string): boolean {
  const whole = compact(quote), clauses = quote.split(/[，。；：！？…,;:!?\n]+|\.{2,}/).map(compact).filter(Boolean)
  return !!whole && words.some((text) => {
    const said = compact(text)
    return said.includes(whole) || clauses.every(clause => said.includes(clause))
  })
}

function problem(row: ReadingRow, words?: readonly string[]): string | undefined {
  if (!row.part.trim() || row.part.length > 80) return 'part 写模型里的零件名，不超过 80 字'
  if (row.kind === 'wording') {
    if (!row.quote?.trim() || !row.meaning?.trim()) return 'wording 需要 quote（用户原话）和 meaning（你的理解）'
    if (words && !saidByUser(words, row.quote)) return '用户没有说过这句话。看图所得用 count、flush 或 beyond'
  } else if (row.kind === 'count') {
    if (row.count === undefined || !Number.isSafeInteger(row.count) || row.count < 0 || row.count > 1000) return 'count 要写看到的件数，非负整数'
    if (!row.facing?.trim() !== !row.at || (row.facing?.length ?? 0) > 80) return 'facing（镜头正对的零件名）和 at（画面上的位置）要一起写'
  } else if (!row.other?.trim() || row.other.length > 80 || !row.toward) return row.kind + ' 需要 other（对照零件）和 toward（方向）'
}

/**
 * Keep usable rows and say why others were left out. A bad row never costs the model a whole build.
 * @param submitted - rows from a tool call.
 * @param words - user messages, or undefined when the context cannot supply them.
 * @returns at most 12 rows and one reason per omitted row.
 */
export function usableReadings(submitted: readonly ReadingRow[], words?: readonly string[]): { rows: ReadingRow[]; rejected: string[] } {
  const rejected = submitted.flatMap((row, i) => {
    const reason = problem(row, words)
    return reason ? [`readings[${i}] ${reason}`] : []
  })
  const rows = submitted.filter(row => !problem(row, words))
  return { rows: rows.slice(0, 12), rejected: rows.length > 12 ? [...rejected, '超过 12 条的部分'] : rejected }
}

const samePhoto = (a: ReadingRow, b: ReadingRow) => a.image === undefined || b.image === undefined || a.image === b.image
const sameSpot = (a: ReadingRow, b: ReadingRow) => a.kind === b.kind && a.part === b.part
  && (a.at || b.at ? a.at === b.at && a.facing === b.facing : a.side === b.side)

/**
 * Add rows to earlier ones. A row replaces an earlier row about the same thing in the same photo only.
 * @param earlier - rows recorded before.
 * @param rows - new usable rows.
 * @returns all rows, with counts from different photos side by side.
 */
export function mergeReadings(earlier: readonly ReadingRow[], rows: readonly ReadingRow[]): ReadingRow[] {
  return [...earlier.filter(old => !rows.some(row => sameSpot(row, old) && samePhoto(row, old))), ...rows]
}

/**
 * Find counts of one component that differ between photos.
 * @param rows - recorded rows.
 * @returns one line per component, such as “图 1 立柱 3 件，图 2 立柱 4 件”.
 */
export function photoConflicts(rows: readonly ReadingRow[]): string[] {
  const counts = rows.filter(row => row.kind === 'count' && row.image !== undefined)
  return counts.flatMap((row, i) => {
    const same = counts.filter(other => sameSpot(row, other))
    return counts.findIndex(other => sameSpot(row, other)) === i && new Set(same.map(({ count }) => count)).size > 1 ? [same.map(describe).join('，')] : []
  })
}

/**
 * Select the rows a measurement can judge.
 * @param rows - recorded rows.
 * @returns measurable fields only. Image numbers and prose stay with the record.
 */
export function measurableReadings(rows: readonly ReadingRow[]): object[] {
  // The size only helps to find unnamed instances, so an incomplete one is left out and the row stays.
  return rows.filter(row => row.kind !== 'wording').map(({ kind, part, count, other, toward, side, along, size, facing, at }) => {
    const placed = kind === 'count' && facing && at
    return { kind, part, ...(kind === 'count' ? { count, ...(size?.length === 3 && size.every(v => v > 0) && { size }) } : { other, toward }),
      ...(placed ? { facing, at } : side && { side }), ...(along && { along }) }
  })
}

const spots: Record<string, string> = { 'top-left': '左上', 'top': '上方', 'top-right': '右上', 'left': '左侧', 'right': '右侧',
  'bottom-left': '左下', 'bottom': '下方', 'bottom-right': '右下' }

function describe(row: ReadingRow) {
  const from = row.image ? `图 ${row.image} ` : ''
  const where = row.kind === 'count' && row.at ? `（从${row.facing}这面看，画面${spots[row.at] ?? row.at}）` : row.side ? `（${row.side} 侧）` : ''
  return from + row.part + where + (row.kind === 'count' ? ` ${row.count} 件` : row.kind === 'flush' ? ` 与${row.other}在 ${row.toward} 齐平` : ` 在${row.other}的 ${row.toward} 外侧`)
}

/** Match readings to server verdicts by position. Rows without a verdict of their own stay unchecked. */
function verdicts(report: StructureReport, rows: readonly ReadingRow[]) {
  const measured = rows.filter(row => row.kind !== 'wording'), results = report.readings ?? []
  const none: ReadingResult = { status: 'unchecked', note: '本版没有量到' }
  return measured.map((row, i) => ({ row, ...results.length === measured.length && results[i] || none }))
}

/**
 * Find records that were bent to the model. A count that changes after a mismatch needs another look at its photo.
 * @param report - the last measurement of the current rows, if any.
 * @param notes - records before the change.
 * @param next - rows that replace them.
 * @param looked - photo numbers opened since the last submission.
 * @returns changes still made without looking, including earlier ones.
 */
export function unseenChanges(
  report: StructureReport | undefined, notes: PartNotes, next: readonly ReadingRow[], looked: ReadonlySet<number>,
) {
  const seen = (image?: number) => image ? looked.has(image) : looked.size > 0
  const changed = verdicts(report ?? {}, notes.rows).flatMap(({ row, status }) => {
    const same = next.filter(item => item.kind === row.kind && item.part === row.part && samePhoto(item, row))
    if (status !== 'differs' || same.some(item => row.kind === 'count' ? item.count === row.count && (!row.at || item.at === row.at)
      : item.other === row.other && item.toward === row.toward)) return []
    const now = same.find(({ count }) => count === row.count) ?? same[0]
    return [{ part: row.part, image: row.image, text: describe(row) + (now?.count === undefined ? '，对不上后删掉了'
      : now.count === row.count ? `，对不上后位置改成${now.at ? '画面' + (spots[now.at] ?? now.at) : '不写'}` : `，对不上后改成 ${now.count} 件`) }]
  })
  return [...notes.unseen ?? [], ...changed].filter(({ image }) => !seen(image))
}

/**
 * List measured facts that need an explanation before delivery.
 * @param report - verified measurements of one candidate.
 * @param notes - records of this part.
 * @param context - whether this turn edits an existing publication, was given photos or a picked region.
 * @returns differences in display order.
 */
export function differences(
  report: StructureReport, notes: PartNotes, context: { editing: boolean; photos: boolean; picked: boolean },
): Difference[] {
  const found: Difference[] = []
  const { structure, changes } = report
  if (!structure || 'unavailable' in structure) return found
  for (const [i, { row, status, actual, ids, deltaMm, label, mirrored, note }] of verdicts(report, notes.rows).entries()) {
    if (status !== 'differs') continue
    found.push({ id: `reading-${i + 1}`, size: 1, text: `记录为${describe(row)}，模型里`
      + (row.kind === 'count' ? `${row.at ? '这个位置' : ''}是 ${[actual].flat().join('、')} 件` : `差 ${deltaMm} mm`)
      + (ids?.length ? `（${label ? `按相近的名字“${label}”查，` : ''}实体 ${ids.join('、')}）` : '') + (note ? `，按走向归组：${note}` : '')
      + (mirrored ? `，左右相反的位置正好 ${row.count} 件，先查模型左右是不是做反了` : '') })
  }
  if (notes.unseen?.length)
    found.push({ id: 'recount', size: 1, text: '读图记录改过，没有重看照片：' + notes.unseen.map(({ text }) => text).join('；') })
  const target = notes.target
  if (context.editing && target?.ids.length && changes?.before_only) {
    const { count, samples } = changes.before_only, changed = samples.map(sample => sample.index)
    // Parts added beside an untouched component are a valid edit of it.
    const added = !count && !!changes.after_only?.count
    if (!added && count === changed.length && !target.ids.some(id => changed.includes(id))) {
      found.push({ id: 'target', size: 1, text: `“${target.quote}”对应原版实体 ${target.ids.join('、')}，`
        + `本次改动没有落在上面，实际改了 ${changed.join('、') || '无'}` })
    }
  }
  if (context.editing && target && (target.status === 'ambiguous' || target.status === 'missing' || target.status === 'unique' && target.note))
    found.push({ id: 'target', size: 1, text: `“${target.quote}”和已发布的模型对不上${target.note ? '（' + target.note + '）' : ''}` })
  if (context.editing && !target && !context.picked)
    found.push({ id: 'target', size: 1, internal: true, text: '没有说明用户要改的是哪一件。用 status 或 build 的 editTarget 核对，不用为此重建。用户要求通查时 part 写“整体”，对象不唯一先问用户' })
  if (!context.editing && context.photos && !notes.rows.some(row => row.kind !== 'wording'))
    found.push({ id: 'readings', size: 1, internal: true, text: '有参考图，但没有登记读图记录，无法自动对照。回到照片上数清，再用 status 的 readings 补 5 至 8 条，不照模型填，不用为此重建' })
  const { overlaps, groups } = structure, [top] = overlaps.top
  if (overlaps.pairs > 0) {
    found.push({ id: 'overlap', size: overlaps.pairs, peak: top?.mm3 ?? 0, text: `穿插${overlaps.complete ? '' : '至少'} ${overlaps.pairs} 对`
      + `（已查 ${overlaps.checkedPairs}/${overlaps.candidatePairs}）`
      + (top ? `，最大 ${top.pair.join(' / ')} 相交 ${top.mm3} mm³${top.same > 1 ? `，同类 ${top.same} 对` : ''}` : '') })
  }
  if (groups.complete && groups.count > 1) {
    const gaps = groups.items.flatMap(({ nearest }) => nearest ? [`${nearest.pair.toSorted((a, b) => a - b).join(' / ')} 间隙 ${nearest.gapMm} mm`] : [])
    found.push({ id: 'groups', size: groups.count, peak: Math.max(0, ...groups.items.map(({ nearest }) => nearest?.gapMm ?? 0)), text: [`模型分成互不接触的 ${groups.count} 块`, ...[...new Set(gaps)].slice(0, 3)].join('，')
      + '。说明是有意留隙还是漏接' })
  }
  return found
}

/**
 * Drop differences already explained for this part, unless they grew or changed.
 * @param found - differences of the current candidate.
 * @param notes - records of this part.
 * @returns differences that still need a reply.
 */
export function unanswered(found: readonly Difference[], notes: PartNotes): Difference[] {
  return found.filter((item) => {
    const prior = notes.replies.get(item.id)
    if (!prior || item.peak === undefined) return item.text !== prior?.text
    return item.size > prior.size || item.peak > (prior.peak ?? 0) * 1.05
  })
}

/**
 * Short facts for the top of a build result.
 * @param report - verified measurements of one candidate.
 * @param notes - records of this part.
 * @param open - differences that still need a reply.
 * @returns lines ordered by what the model must act on.
 */
export function structureChecks(report: StructureReport, notes: PartNotes, open: readonly Difference[]): string[] {
  const { structure } = report
  if (!structure) return []
  if ('unavailable' in structure) return ['整体穿插和分块没有量到，不能说没有穿插。']
  const lines = open.map(item => `[${item.id}] ${item.text}。`)
  if (open.length) lines.push('以上先判断是原话理解、读图记录、计数还是模型错了，再改对应的那一处。'
    + '读图记录对不上时，先用 reference_image 重看那张图再数：照片和记录一致就改模型，照片和模型一致才用 readings 更正记录。有意如此或改不了的，发布时在 responses 写理由。')
  const results = verdicts(report, notes.rows)
  const unchecked = results.filter(result => result.status === 'unchecked')
  if (notes.target?.status === 'unchecked') lines.push(`没能自动核对“${notes.target.quote}”是哪一件（${notes.target.note}）。自己看图确认。`)
  if (unchecked.length) lines.push('无法核对，不算不符：' + unchecked.map(({ row, note }) => describe(row) + (note ? `（${note}）` : '')).join('；')
    + '。' + (report.names?.length ? `模型里的零件名是 ${report.names.join('、')}。用 status 的 readings 把 part、other 和 facing 换成对应的名字就能核对，不用重建。`
    : unchecked.some(({ note }) => /^(?:no component has this name|components are unnamed)/.test(note ?? '')) ? '模型里的零件没有可用的名字。下次构建用 model.group({零件名: 实体}) 起名才能核对。' : ''))
  const matched = results.filter(result => result.status === 'match')
  const near = matched.flatMap(({ row, label }) => label ? [`${row.part}按“${label}”查`] : [])
  if (matched.length) lines.push(`读图记录已有 ${matched.length} 条对上${near.length ? `，其中名字相近的：${near.join('、')}，不是同一种就改记录里的名字` : ''}。`)
  if (notes.late && results.length) lines.push('读图记录是建好后才补的，对上不说明和照片一致。用 reference_image 对着照片重数，和记录不同就用 status 更正。')
  if (notes.rejected?.length) lines.push('没有登记：' + notes.rejected.join('；') + '。')
  return [...lines, ...gaps(structure)]
}

/** What the whole-model counts could not cover. */
function gaps({ overlaps, groups }: Extract<NonNullable<StructureReport['structure']>, { overlaps: object }>): string[] {
  return [
    ...overlaps.complete ? [] : [`穿插只查了 ${overlaps.checkedPairs}/${overlaps.candidatePairs} 对，${overlaps.unknown} 对量不出，不能说没有${overlaps.pairs ? '更多' : ''}穿插。`],
    ...groups.complete ? [] : ['分块没有查完，不能说各处都接上了。'],
  ]
}

/**
 * Facts the final answer should tell the user.
 * @param report - verified measurements, or undefined when measuring this candidate failed.
 * @param notes - records of this part.
 * @param found - all differences of the delivered candidate.
 * @returns lines without empty kinds.
 */
export function userNotes(report: StructureReport | undefined, notes: PartNotes, found: readonly Difference[]): string[] {
  const told = found.filter(item => !item.internal), open = unanswered(told, notes)
  const results = verdicts(report ?? {}, notes.rows), structure = report?.structure
  // Records of an earlier publication were already told, unless they now disagree with the model.
  const fresh = notes.told !== notes.rows
  const described = (status: string) => results.flatMap(({ status: own, row }) => fresh && own === status
    && !(own === 'match' && notes.unseen?.some(({ part }) => part === row.part)) ? [describe(row)] : [])
  const lines = (title: string, items: string[]) => items.length ? [title + items.join('；')] : []
  return [
    ...lines('对原话的理解：', notes.rows.flatMap(({ kind, quote = '', meaning = '' }) =>
      fresh && kind === 'wording' && compact(quote) !== compact(meaning) ? [`你说的是“${quote}”，我按“${meaning}”做`] : [])),
    ...lines(notes.late ? '和建好后补记的读图结果一致，不算独立核对：' : '我看照片数的，模型照此做，和照片不符请指出：', described('match')),
    ...lines('不同之处和理由：', told.flatMap((item) => {
      const reply = open.includes(item) ? undefined : notes.replies.get(item.id)?.reply
      return reply ? [`${item.text}。${causes[reply.cause]}，${reply.note}`] : []
    })),
    ...lines('还没处理：', open.map(item => item.text)),
    ...found.some(item => item.id === 'readings') ? ['没有对着照片逐项核对数量和位置。'] : [],
    ...lines('没能自动核对：', [...notes.target?.status === 'unchecked' ? [`“${notes.target.quote}”指的是哪一件`] : [], ...described('unchecked')]),
    ...!structure || 'unavailable' in structure ? ['这一版没有量到穿插和分块，不能说没有问题。'] : gaps(structure),
  ]
}

/**
 * Find the component the user's words point to on the published model.
 * @param origin - CAStudio origin.
 * @param target - part and its current publication.
 * @param query - component name and optional view position or neighbor.
 * @param signal - cancels the request.
 * @returns the lookup result. Service failures count as unchecked because they say nothing about the model.
 */
export async function locateTarget(origin: string, target: { id: string; revision: string }, query: EditTarget, signal: AbortSignal):
Promise<{ status: string; ids: number[]; note?: string }> {
  const { part, view, facing, at, near, all } = query
  if (/^(?:整体|全部|整件|whole)$/i.test(part.trim())) {
    // A position names one component, so "the whole part" would skip the lookup the user's words need.
    return at || near ? { status: 'missing', ids: [], note: '用户说了位置，part 要写那个零件的名字，不能写整体' } : { status: 'whole', ids: [] }
  }
  const route = '/api/projects/' + encodeURIComponent(target.id) + '/locate-component'
  try {
    const response = await caStudioFetch(origin, route, { method: 'POST', signal, timeoutMs: 50_000, body: { revision: target.revision,
      target: { part, ...(view && { view }), ...(facing && { facing }), ...((view || facing) && at && { at }), ...(near && { near }), ...(all && { all }) } } })
    if (!response.ok) {
      await response.body?.cancel()
      return { status: 'unchecked', ids: [], note: '查找没有成功' }
    }
    const found: unknown = await response.json()
    if (!record(found) || typeof found.status !== 'string') return { status: 'unchecked', ids: [], note: '查找没有成功' }
    return { status: found.status, ids: Array.isArray(found.ids) ? found.ids.filter((id): id is number => Number.isSafeInteger(id)) : [],
      ...(typeof found.note === 'string' && { note: found.note }) }
  } catch (error) {
    signal.throwIfAborted()
    return { status: 'unchecked', ids: [], note: error instanceof Error && error.name === 'TimeoutError' ? '查找超时' : '查找没有成功' }
  }
}

/** Asks for photo records while the model has not yet decided the counts itself. */
export const readFirst = '写代码前先用 reference_image 放大每张图逐件数，再用 cad_part task 的 readings 登记 5 至 8 条决定布局的事实：每侧几件，长件和短件分开数，哪些端面齐平（flush），至少一条谁整个在谁的上方或外侧（beyond）。'
  + '左右不对称的件（接管、安装耳）至少登记一条：count 加 facing（镜头正对的零件名）和 at（画面上的位置），不要自己换成 ±X。'
  + '每条写 image，杆件再写 along（长度方向）。同一种件在几张图上数出不同的数，每张图各写一条。看不清的不写，写完代码再补就成了照着模型抄。代码里用 model.group({零件名: 实体}) 给每件起名，名字和 part 一致，构建后才能自动比对。'

/** Sits beside the source the model is about to edit, before it writes the change. */
export const targetFirst = '修改前先对清楚改哪一件。build 带 editTarget：quote 写用户原话，part 写零件名。用户说了从哪面看、左右或上下，就加 at。那一面用零件说的（如“从风扇这面看”）写 facing=那个零件名，不要自己猜是 front 还是 back，没用零件说的才写 view。说了哪一头，就加 near。要求通查时 part 写“整体”。'

/**
 * Keep a build log readable. STEP writer banners push measured facts out of a shortened result.
 * @param log - raw process output of a successful build.
 * @returns the author's own output, without terminal codes and transfer statistics.
 */
export function buildLog(log: string): string {
  const lines = log.replace(/\x1b\[[\d;]*m/g, '').split('\n').filter(line => line.trim()
    && !/^\**$/.test(line.trim()) && !/^\*{2,}\s|Statistics on Transfer|Step File Name|Transferring Shape/.test(line.trim()))
  const text = lines.join('\n')
  return text.length > 1200 ? '…' + text.slice(-1200) : text
}
