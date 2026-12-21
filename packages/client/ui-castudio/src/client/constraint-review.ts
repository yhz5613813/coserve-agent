import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import { findPartMarker } from '../part-marker.ts'

const legacyAnalysisRequest = '【约束建模 · 先分析】本轮只读分析，禁止修改、建模或发布。先检查现有零件、图片和尺寸关系。若有关键缺项或冲突，只追问。条件齐备后在回复末尾以“### 待确认约束”为标题，每行用“- ”列出一项可执行要求，保留单位和不变项。等待用户明确确认。'
export const analysisRequest = '【约束建模 · 先分析】本轮只读，禁止建模、修改或发布。用户可只发图或一段话。只发图且意图不清时先问要建模、看图还是核对，不猜用途。仅浏览或明确无新增时只输出“### 待确认约束”和下一行“无新增约束”。缺影响建模的关键条件先问。其余情况末尾用“### 待确认约束”，每行用“- ”列一项，数值和参考均可省略，合并同一特征的重复描述。数值只取用户提出或明确要求提取的值，格式“对象 · 属性 值 单位”，保留原单位和显式公差。整体沿指定轴的外形总长统一写作“整体 · 沿指定轴总长 值 单位”，用实际轴名替换指定轴，局部尺寸不得套用。采用可定位的特征名及位置基准，重复实例写清每处或总计。方向、排列和位置关系以【参考】开头，只列影响设计且有依据的关系。参考每项一句，所有视图合计最多两项自主建议，同一关系只选一张最清晰的图，不能按每张图重复列出，用户明确要求的关系不得删减。参考行不写数量（含中文数词）、尺寸和解释。用户明确给出的数量作为数值独立保留，公差与尺寸同一行。能定位时在行末附上真实图框。数值行禁止添加【参考】，双单位标注只取主单位，禁止括注换算值。参考图忽略所有读数、数量和标注线，不推算尺寸，模糊细节不作事实。图框坐标仅用于定位。没有条目时写“无新增约束”。修改时列出更新后的完整有效清单，保留同一零件明确要求不变的已确认项和原图框，不恢复已删除项。正文不要重复清单或列工作区文件、内部规则。不加结束语。等待用户明确确认。'
/** The analysis request of a Session without an edit target: the new part is created first, after the user approves it. */
export const newPartAnalysisRequest = analysisRequest.replace('】', '】本轮还没有修改目标：先调用 cad_part action=create 并提供简短零件 name，请用户确认新建空零件；新建空零件不属于下述禁止的建模、修改或发布，获准后再按以下要求分析。')
export const noNewConstraints = '无新增约束'
export const clearReviewedRows = '确认清空当前零件的已确认约束。保留模型，取消此前清单的要求。'
export const continueWithoutRows = '本轮不添加约束，按此前明确的要求继续。不得采用未确认的数值或参考关系。'
export const confirmedHeader = '已确认的建模要求（仅以下条目，附图作为参考）：'
export const confirmedEnd = '缺失、冲突或无法辨读的关键尺寸先询问，不自行增加约束或公差。'
export const location = /【附图(\d+) 左上起 X([\d.]+)% Y([\d.]+)%(?: W([\d.]+)% H([\d.]+)%)?】$/

// Normalize decimal lengths exactly, keeping datum, tolerance and drawing provenance.
export function requirementKey(item: string) {
  return item.trim().replace(/。\s*(?=【附图|$)/g, '').replace(/[ \t]*·[ \t]*/g, '·')
    .replace(/(\d+)(?:\.(\d+))?[ \t]*(mm\b|cm\b|毫米|厘米)/gi, (_, a:string, b:string='', unit:string) => {
      const digits = a + b + '0'
      const split = a.length + (/^(cm|厘米)$/i.test(unit) ? 1 : 0)
      const tail = digits.slice(split).replace(/0+$/, '')
      return digits.slice(0,split).replace(/^0+(?=\d)/,'') + (tail ? '.' + tail : '') + 'mm'
    }).replace(/(\d)[ \t]+°/g,'$1°').replace(/[ \t]+/g,' ')
}

export function conflictingDimensions(rows:string[]) {
  const seen = new Map<string,string>()
  for (const row of rows) {
    if (row.startsWith('【参考】')) continue
    const match = requirementKey(row.replace(location,'')).match(/^(.+·.+?)\s*([+-]?\d+(?:\.\d+)?)(mm|°)$/)
    if (!match) continue
    const [, subject, value, unit] = match as [string, string, string, string]
    const key = subject.trim()+unit
    if (seen.has(key) && seen.get(key)!==value) return true
    seen.set(key,value)
  }
  return false
}

/**
 * Parse the confirmable rows an analysis reply proposes.
 * @param text - Full assistant reply.
 * @returns Distinct rows, an empty list for an explicit "no new constraints", or undefined when nothing can be confirmed.
 */
export function proposalRows(text: string) {
  const section = text.split(/^#{1,4}\s*待确认约束[：:]?\s*$/m)
  if (section.length !== 2) return
  const lines = (section[1] as string).trim().split(/\r?\n/).filter(line => line.trim())
  // A courtesy request to confirm the list is not another requirement. Keep
  // rejecting open questions, missing tolerances and other trailing prose.
  const closing = lines.at(-1)?.trim() ?? ''
  if ((/^请确认(?:以上|上述)(?:建模)?(?:约束|条目|清单|各项)(?:[；，,。]\s*确认后我?(?:再|将)?[^。！？?!]*)?[。！!]?$/.test(closing)
    && !/[0-9]|是否|还需|补充|缺少|公差|待定|不确定|冲突|另请|如果|除非|尚未/.test(closing))
    || /^please confirm (?:the )?(?:above|these|this|listed) (?:modeling )?(?:constraints|items|list)(?: above)?[.!]?$/i.test(closing))
    lines.pop()
  if (lines.at(-1)?.trim() === '等待用户明确确认。') lines.pop()
  if (lines.length === 1 && (lines[0] as string).replace(/^\s*[-*•]?\s*/, '').trim() === noNewConstraints) return []
  // A detached drawing rectangle has no unambiguous owner.
  const detached = lines.at(-1)?.trim()
  if (detached?.startsWith('【附图') && location.test(detached)) lines.pop()
  if (!lines.length || !lines.every(line => /^\s*(?:[-*•]|\d+[.、])\s*\S/.test(line))) return
  const rows = lines.map(line => line.replace(/^\s*(?:[-*•]|\d+[.、])\s*/, '').replaceAll('**', '').trim())
    .filter(row => !/^【参考】附图\d+\s+左上起/.test(row) && row.replace(/^【参考】/, '').replace(location, '').trim())
  // A directional statement without a scalar is a relation, even if the
  // proposal omitted its prefix. Ignore coordinates in the evidence pin.
  const distinct = new Map<string, string>()
  for (const raw of rows) {
    // An unanswered clarification must stay in the conversation, never in a confirmable row.
    if (/[?？]|请(?:先)?(?:说明|补充|提供|明确|确认)|^(?:附图仅作|未明确要求|缺少建模目标)/.test(raw)) return
    // A multi-view annotation has no single editable region.
    const row = raw.replace(/【附图\d+ 左上起 [^】]*[;；]附图[^】]*】$/, '').trim()
    if (!row.replace(/^【参考】/, '').trim()) continue
    const title = row.replace(location, '').trim()
    // The provider sometimes emits the reference tag between subject and
    // predicate. It must never authorize a measurement wherever it occurs.
    const relational = title.includes('【参考】') || (!/\d/.test(title) && (/沿|平行|垂直|朝向|同轴|对称|排列/.test(title)
      || /\b(?:along|parallel|perpendicular|facing|faces|coaxial|concentric|symmetric(?:al(?:ly)?)?|arranged)\b/i.test(title)))
    const item = relational ? '【参考】' + row.replaceAll('【参考】', '').trim() : row
    const key = requirementKey(item)
    if (!distinct.has(key)) distinct.set(key, item)
  }
  return distinct.size ? [...distinct.values()] : undefined
}

type Entries = ReturnType<SessionBinding['eventSource']['getSnapshot']>['entries']
type Event = Extract<Entries[number], { type: 'event' }>['event']
type Content = Extract<Event, { type: 'user/message' }>['data']['content'][number]
export type DrawingAttachment = Extract<Content, { type: 'image' }>['attachment']
export interface ConfirmedRows { projectId: string; partId: string; rows: string[]; images?: DrawingAttachment[]; reviewId?: string }

/** Read only committed messages. Never share proposals or confirmations across part identities. */
export function constraintHistory(entries: Entries, sessionId?: string) {
  type Binding = { projectId:string; partId:string; sessionId:string; revision:string|null; analysisId:string }
  const bindings = new Map<string,Binding>()
  // Creation is approved after the analysis request, so resolve its identity before replay.
  for (const entry of entries) {
    if (entry.type !== 'event' || entry.event.type !== 'cad/created-target') continue
    const { projectId, partId, review } = entry.event.data
    if (review && review.sessionId === sessionId)
      bindings.set(review.analysisId, { ...review, projectId, partId, revision: null })
  }
  let analysis: Binding | undefined
  const confirmed = new Map<string, ConfirmedRows>()
  let part: Omit<ConfirmedRows, 'rows'> | undefined
  let analyzing = false
  let images: DrawingAttachment[] = []
  let owner: string | undefined
  let inherited: string[] = []
  let proposal: { revision: number; rows: string[] } | undefined
  for (const entry of entries) {
    if (entry.type !== 'event') continue
    const event = entry.event
    // The host registers additional message sources outside the client type graph.
    const sourceKind: string | undefined = event.type === 'user/message' ? event.data.source.kind : undefined
    if (event.type === 'user/message' && sourceKind === 'castudio-context') {
      const text = event.data.content.map(b=>b.type==='text'?b.text:'').join('\n')
      const match = text.match(/^CAD review binding (\S+) (.+)$/m)
      if (match) {
        try { bindings.set(match[1] as string, JSON.parse(match[2] as string)) } catch { continue }
      }
    }
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      const text = event.data.content.map(block => block.type === 'text' ? block.text : '').join('\n')
      const marker = findPartMarker(text, 0)
      if (marker) {
        const { partId } = JSON.parse(text.slice(marker.start + '<cad-part>'.length, marker.end - '</cad-part>'.length))
        part = typeof partId === 'string' ? { projectId: marker.reference.projectId, partId } : undefined
      }
      const binding = bindings.get(event.data.id)
      // A newly created target may be bound by the host before the composer has a part chip.
      if (!marker && sessionId && binding?.sessionId === sessionId && binding.analysisId === event.data.id
        && typeof binding.partId === 'string' && typeof binding.projectId === 'string') {
        part = { projectId: binding.projectId, partId: binding.partId }
      }
      const key = part && JSON.stringify([part.projectId, part.partId])
      proposal = undefined
      analyzing = text.trimEnd().endsWith(legacyAnalysisRequest) || /【约束建模 · 先分析】[^\n]+等待用户明确确认。\s*$/.test(text)
      if (analyzing) {
        analysis = binding
        if (sessionId && (!analysis || analysis.sessionId !== sessionId || analysis.analysisId !== event.data.id
          || analysis.projectId !== part?.projectId || analysis.partId !== part?.partId)) {
          analyzing = false; images = []; owner = undefined; inherited = []
          continue
        }
        images = event.data.content.flatMap(block => block.type === 'image' ? [block.attachment] : [])
        owner = key
        const previous = owner ? confirmed.get(owner) : undefined
        inherited = []
        if (!images.length && previous?.images?.length && previous.projectId === part?.projectId) {
          images = previous.images
          inherited = previous.rows
          const edit = text.match(/(?:^|\n)原：([^\n]+)\n改为：([^\n]+)\n其余约束不变。/)
          if (edit) {
            const same = inherited.filter(r=>r.replace(location,'').replace(/^【参考】/,'').trim()===edit[1])
            const original = same[0]
            if (same.length===1 && original && location.test(original)) {
              inherited = inherited.map(r=>r!==original ? r :
                (r.startsWith('【参考】')?'【参考】':'')+edit[2]+(r.match(location) as RegExpMatchArray)[0])
            }
          }
        }
      }
      const valid = !sessionId || (analysis && binding && binding.sessionId === sessionId && binding.analysisId === analysis.analysisId
        && binding.revision === analysis.revision && binding.projectId === analysis.projectId && binding.partId === analysis.partId)
      if (part && key && owner === key && valid
        && (text.trim() === clearReviewedRows || (text.trim() === continueWithoutRows && !confirmed.has(key)))) {
        confirmed.set(key, { ...part, rows: [] })
      }
      if (!part || !key || owner !== key || !valid || !text.trimStart().startsWith(confirmedHeader+'\n') || !text.endsWith(confirmedEnd)) {
        if (!analyzing) { owner = undefined; images = []; inherited = [] }
        continue
      }
      const rows = text.split('\n').filter(line => line.startsWith('• ')).map(line => line.slice(2))
      if (rows.length) confirmed.set(key, { ...part, rows, ...(images.length && { images, reviewId: event.data.id }) })
      owner = undefined
      images = []
    }
    if (analyzing && part && event.type === 'assistant/message') {
      const text = event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('\n')
      const rows = proposalRows(text)?.map((row) => {
        // Inherit only an unambiguous, unchanged requirement on the same original drawing.
        const matches = inherited.filter(old => old.replace(location,'') === row)
        return matches.length === 1 ? matches[0] as string : row
      })
      proposal = rows ? { revision: event.seq, rows } : undefined
    }
    if (event.type === 'turn/end' && event.data.reason.kind !== 'completed') {
      proposal = undefined; analyzing = false; owner = undefined; images = []
    }
  }
  return { confirmed: [...confirmed.values()], proposal, analyzing, images: owner ? images : [] }
}
