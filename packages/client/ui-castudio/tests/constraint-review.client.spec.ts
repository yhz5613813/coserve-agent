import { expect, it } from 'vitest'
import { reviewedPrompt } from '../src/client/ModelReview.tsx'
import { analysisRequest, confirmedEnd, confirmedHeader, constraintHistory, newPartAnalysisRequest, proposalRows } from '../src/client/constraint-review.ts'

const proposedRows = (text: string) => proposalRows(text) ?? []

const request = (partId: string) => `<cad-part>${JSON.stringify({ projectId: 'project', partId, part: 'default', name: '法兰', folder: '' })}</cad-part>分析法兰\n${analysisRequest}`
const proposal = '先检查安装孔。\n### 待确认约束\n- 中心孔 80 mm\n- 均布 8 孔'
const confirmed = [confirmedHeader, '• 中心孔 78 mm', '• 均布 8 孔', confirmedEnd].join('\n')

it('merges typographic repeats without dropping distinct datums, tolerances or pins', () => {
  const rows=['左孔 · 直径 8 mm','左孔·直径 8mm。','右孔 · 直径 8 mm','左孔 · 直径 8 mm ±0.1 mm','【参考】开口朝外【附图1 左上起 X10% Y20%】','【参考】开口朝外【附图2 左上起 X10% Y20%】']
  expect(proposedRows('### 待确认约束\n- '+rows.join('\n- '))).toEqual(rows.filter((_,i)=>i!==1))
})

it('keeps questions out of the approval sheet, even when formatted as bullets', () => {
  expect(proposedRows('### 待确认约束\n- 底板厚 8 mm\n- 请先说明孔轴朝向。')).toEqual([])
})

it('tracks newly bound parts without a chip and replaces only the edited part after publication', () => {
  const entries:unknown[]=[]
  function send(id:string,partId:string,revision:string|null,text:string,analysisId=id) {
    for(const [kind,content] of [['castudio-context','CAD review binding '+id+' '+JSON.stringify({ projectId:'p',sessionId:'s',partId,revision,analysisId })],['user',text]] as const)
      entries.push({ type:'event',event:{ type:'user/message',data:{ id,source:{ kind },content:[{ type:'text',text:content }] } } })
  }
  const read=()=>constraintHistory(entries as unknown as Parameters<typeof constraintHistory>[0],'s').confirmed.map(c=>[c.partId,c.rows])
  send('a','one',null,analysisRequest)
  send('b','one',null,confirmed,'a')
  send('c','two',null,analysisRequest)
  send('d','two',null,confirmed.replace('78','48'),'c')
  send('e','one','r2',analysisRequest)
  expect(read()[0]).toEqual(['one',['中心孔 78 mm','均布 8 孔']])
  send('f','one','r2',confirmed.replace('78','82'),'e')
  expect(read()).toEqual([['one',['中心孔 82 mm','均布 8 孔']],['two',['中心孔 48 mm','均布 8 孔']]])
})

it('archives attachments only for the same analysis, session, part and revision', () => {
  const message = (kind:string,id:string,text:string) => ({ type:'event',event:{ type:'user/message',data:{ id,source:{ kind },content:[{ type:'text',text }] } } })
  const pin = (id:string,revision:string,analysisId='a') => message('castudio-context','ctx'+id,
    'CAD review binding '+id+' '+JSON.stringify({ projectId:'project',sessionId:'s',partId:'a',revision,analysisId }))
  const read = (rev:string,analysisId='a',session='s') => constraintHistory([
    pin('a','r1'), message('user','a',request('a')), pin('b',rev,analysisId), message('user','b',confirmed),
  ] as unknown as Parameters<typeof constraintHistory>[0],session).confirmed
  const created = [
    message('user', 'a', analysisRequest),
    { type: 'event', event: { type: 'cad/created-target', data: {
      projectId: 'project', partId: 'new', slug: 'plate', name: '板', review: { sessionId: 's', analysisId: 'a' },
    } } },
  ] as unknown as Parameters<typeof constraintHistory>[0]
  expect(constraintHistory(created, 's').analyzing).toBe(true)
  expect(constraintHistory(created, 'other').analyzing).toBe(false)
  expect(read('r1')).toHaveLength(1)
  expect(read('r2')).toEqual([])
  expect(read('r1','x')).toEqual([])
  expect(read('r1','a','other')).toEqual([])
})
const history = (...messages: string[]) => constraintHistory(messages.map((text, seq) => {
  const content = [{ type: 'text', text }]
  const event = text.includes('### 待确认约束\n') ? { type: 'assistant/message', seq, data: { message: { content } } }
    : { type: 'user/message', seq, data: { source: { kind: 'user' }, content } }
  return { type: 'event', event }
}) as unknown as Parameters<typeof constraintHistory>[0])

it('shows only a successful bound tool proposal and keeps its region through chat and explicit approval', () => {
  const entries: unknown[] = []
  const add = (type: string, data: object) => entries.push({ type: 'event', event: { type, seq: entries.length, data } })
  const read = () => constraintHistory(entries as Parameters<typeof constraintHistory>[0], 's')
  const binding = { projectId: 'project', partId: 'a', revision: 'r1', analysisId: 'a' }
  const send = (id: string, text: string) => {
    add('user/message', { source: { kind: 'castudio-context' }, content: [{ type: 'text',
      text: 'CAD review binding ' + id + ' ' + JSON.stringify({ ...binding, sessionId: 's' }) }] })
    add('user/message', { id, source: { kind: 'user' }, content: [{ type: 'text', text },
      ...(id === 'a' ? [{ type: 'image', attachment: { attachmentId: 'photo' } }] : [])] })
  }
  const rows = ['底板 · 厚度 8 mm', '【参考】支架 · 斜接底板【附图1 左上起 X5% Y10% W30% H40%】']
  const propose = (callId: string, revision: string, isError = false) => {
    add('tool/call', { turn: 1, step: 1, callId, name: 'cad_part', arguments: JSON.stringify({ action: 'propose_constraints',
      constraints: [{ kind: 'numeric', subject: '底板', attribute: '厚度', value: 8, unit: 'mm' },
        { kind: 'reference', subject: '支架', attribute: '斜接底板', imageIndex: 1, region: [5, 10, 30, 40] }] }) })
    add('tool/result', { turn: 1, step: 1, message: { role: 'tool', source: { callId }, isError, content: [{ type: 'text',
      text: JSON.stringify({ ...binding, revision, proposedConstraints: rows }) }] } })
  }
  send('a', request('a'))
  propose('stale', 'r0')
  expect(read().proposal).toBeUndefined()
  propose('bad', 'r1', true)
  add('assistant/message', { message: { content: [{ type: 'text', text: proposal }] } })
  expect(read().proposal).toBeUndefined()
  propose('ok', 'r1')
  add('assistant/message', { message: { content: [{ type: 'text', text: '请核对。' }] } })
  expect(read().proposal?.rows).toEqual(rows)
  expect(read().confirmed).toEqual([])
  rows.push('支架 · 模型估算高度 35 mm', '支架 · 用户要求其余尺寸允许估算', '卡扣 · 可见数量 3')
  propose('estimated', 'r1')
  expect(read().proposal?.rows.slice(-3)).toEqual(['【参考】支架 · 模型估算高度 35 mm', '支架 · 用户要求其余尺寸允许估算', '【参考】卡扣 · 可见数量 3'])
  rows.splice(-3)
  send('b', reviewedPrompt('', rows))
  expect(read().confirmed[0]).toMatchObject({ rows, images: [{ attachmentId: 'photo' }] })
})

it('preserves the approved scope of estimates without treating guesses as measured dimensions', () => {
  const authorization = '外壳 · 用户要求未注壁厚允许估算'
  const reply = '### 待确认约束\n- ' + authorization + '\n- 外壳 · 估算壁厚 3 mm\n- Lip · inferred height 4 mm\n- 外壳 · 高度 30 mm'
  const rows = proposalRows(reply)!
  expect(rows).toEqual([authorization, '【参考】外壳 · 估算壁厚 3 mm', '【参考】Lip · inferred height 4 mm', '外壳 · 高度 30 mm'])
  expect(history(request('a'), reply, reviewedPrompt('', rows)).confirmed[0]?.rows).toEqual(rows)
  expect(analysisRequest).toContain('用户允许估算须列明范围')
  expect(analysisRequest).toContain('quote 照抄用户原话')
  expect(proposalRows('### 待确认约束\n- 外壳 · 用户允许估算，壁厚 3 mm\n- 盖板 · 初估厚度 2 mm'))
    .toEqual(['【参考】外壳 · 用户允许估算，壁厚 3 mm', '【参考】盖板 · 初估厚度 2 mm'])
})

it('keeps a constraint checklist pending when the closing line only requests confirmation', () => {
  const rows = [
    '台面 · 长度 1320 mm',
    '台面 · 宽度 860 mm',
    '剪叉台 · 用户要求完整建模，台面与底座之间的机构尽量照附图，并包含底部油缸；其余尺寸估定',
    '【参考】附图1、2侧视：台面与底座之间可见两层交叉剪叉臂，关节由圆轴连接',
    '【参考】附图2侧视：油缸斜置在底部剪叉机构内，一端连底座区域，另一端连剪叉臂',
  ]
  const list = '### 待确认约束\n- ' + rows.join('\n- ')
  const closing = '\n\n请确认以上约束清单；确认后我会按图中结构和估定尺寸建模。'
  const state = history(request('a'), list + closing)
  expect(state.proposal?.rows).toEqual(rows)
  expect(state.confirmed).toEqual([])
  expect(proposalRows(list + '\n请确认以上约束清单，是否还有遗漏？')).toBeUndefined()
  expect(proposalRows(list + '\n- 高度待定' + closing)).toBeUndefined()
})

it('allows a reference alone or no new requirements without auto-confirming a proposal', () => {
  const relation = '【参考】开口朝向底座外侧'
  const state = history(request('a'), '### 待确认约束\n- ' + relation)
  expect(state.proposal?.rows).toEqual([relation])
  const pin = '【附图1 左上起 X10.0% Y15.0% W70.0% H70.0%】'
  expect(proposedRows('### 待确认约束\n- '+relation+pin+'\n- '+pin)).toEqual([relation+pin])
  expect(history(request('a'), '### 待确认约束\n- '+pin).proposal).toBeUndefined()
  expect(proposedRows('### 待确认约束\n- '+relation+'\n\n等待用户明确确认。')).toEqual([relation])
  expect(history(request('a'), '### 待确认约束\n').proposal).toBeUndefined()
  expect(state.confirmed).toEqual([])
  expect(history(request('a'), [confirmedHeader, '• '+relation, confirmedEnd].join('\n')).confirmed[0]?.rows).toEqual([relation])
  expect(history(request('a'), '### 待确认约束\n无新增约束').proposal?.rows).toEqual([])
  expect(history(request('a'), '### 待确认约束\n- 无新增约束').proposal?.rows).toEqual([])
  expect(proposedRows('### 待确认约束\n- '+relation+'\n'+pin)).toEqual([relation])
})

it('binds a confirmed region to its original attachment even after a later analysis', () => {
  const image = (attachmentId:string) => ({ type:'image',attachment:{ attachmentId } })
  const event = (text:string, ...images:unknown[]) => ({ type:'event', event:{ type:'user/message', data:{ source:{ kind:'user' },content:[{ type:'text',text },...images] } } })
  const entries = [event(request('a'),image('first')),event(confirmed),event(request('a'),image('next'))]
  const state = constraintHistory(entries as unknown as Parameters<typeof constraintHistory>[0])
  expect(state.confirmed[0]?.images?.[0]?.attachmentId).toBe('first')
  expect(state.images[0]?.attachmentId).toBe('next')
  const pinned = '【参考】轮廓【附图1 左上起 X10.0% Y15.0% W70.0% H50.0%】'
  const reply = { type:'event',event:{ seq:7,type:'assistant/message',data:{ message:{ content:[{ type:'text',text:'### 待确认约束\n- 【参考】轮廓' }] } } } }
  const subsequent = (part:string,...images:unknown[])=>constraintHistory([entries[0],event([confirmedHeader,'• '+pinned,confirmedEnd].join('\n')),event(request(part),...images),reply] as unknown as Parameters<typeof constraintHistory>[0])
  expect(subsequent('a').proposal?.rows).toEqual([pinned])
  expect(subsequent('a',image('new')).proposal?.rows).toEqual(['【参考】轮廓'])
  const copied = pinned.replace('轮廓', '新轮廓')
  const replacement = { type:'event',event:{ seq:8,type:'assistant/message',data:{ message:{ content:[{ type:'text',text:'### 待确认约束\n- ' + copied }] } } } }
  const changed = constraintHistory([entries[0],event(reviewedPrompt('', [pinned])),event(request('a'),image('new')),replacement] as unknown as Parameters<typeof constraintHistory>[0])
  expect(changed.proposal?.rows).toEqual(['【参考】新轮廓'])
  expect(subsequent('b').proposal?.rows).toEqual(['【参考】轮廓'])
})

it('requires an analysis request and a complete proposal, not raw user lines or questions', () => {
  expect(history(request('a')).proposal).toBeUndefined()
  expect(history('普通模式', proposal).proposal).toBeUndefined()
  expect(proposedRows(proposal + '\n请补充公差。')).toEqual([])
  expect(proposedRows(proposal + '\n\n请确认以上约束；确认后我再按该约束建模并发布。')).toEqual(['中心孔 80 mm', '均布 8 孔'])
  expect(proposedRows(proposal + '\n请确认以上约束，是否还要加倒角？')).toEqual([])
  expect(proposedRows(proposal + '\n请确认上述条目；确认后我再进行只读分析。')).toEqual(['中心孔 80 mm', '均布 8 孔'])
  expect(proposedRows(proposal + '\n请确认以上清单；确认后请补充材料。')).toEqual([])
  expect(history(request('a'), proposal).proposal?.rows).toEqual(['中心孔 80 mm', '均布 8 孔'])
})

it('replays only confirmed edits and separates parts even if their names are identical', () => {
  const other = request('a').replace('"projectId":"project"', '"projectId":"other"')
  expect(history(request('a'), proposal, confirmed, other, proposal, confirmed).confirmed.map(x=>x.projectId)).toEqual(['project','other'])
  expect(history(request('a'), proposal, '普通消息', confirmed).confirmed).toEqual([])
  expect(history(request('a'), proposal, other.split('</cad-part>')[0]+'</cad-part>', confirmed).confirmed).toEqual([])
  const state = history(request('a'), proposal, confirmed, request('b'), proposal)
  expect(state.proposal).not.toHaveProperty('previousRows')
  expect(history(request('a'), proposal, confirmed, request('a'), proposal).proposal)
    .toMatchObject({ previousRows: ['中心孔 78 mm', '均布 8 孔'], rows: ['中心孔 80 mm', '均布 8 孔'] })
  expect(state.confirmed).toEqual([{ projectId: 'project', partId: 'a', rows: ['中心孔 78 mm', '均布 8 孔'] }])
  expect(history(request('a'), proposal, confirmed).proposal).toBeUndefined()
})
it('classifies direction independently of image coordinates and preserves distinct evidence', () => {
  expect(proposedRows('### 待确认约束\n- 支座 · 位置【参考】位于底板下部\n- 孔径 8 mm【参考】'))
    .toEqual(['【参考】支座 · 位置位于底板下部','【参考】孔径 8 mm'])
  const pin = '【附图1 左上起 X10% Y20%】'
  expect(proposedRows('### 待确认约束\n- 沿 Y 轴排列' + pin + '\n- 【参考】沿 Y 轴排列' + pin + '\n- 底座 · 长度  20 mm\n- 底座 · 长度 20 mm'))
    .toEqual(['【参考】沿 Y 轴排列' + pin, '底座 · 长度  20 mm'])
})


function evidenceHistory() {
  const user = (text: string, ...ids: string[]) => ({ type: 'event', event: { type: 'user/message', data: {
    source: { kind: 'user' }, content: [{ type: 'text', text }, ...ids.map(attachmentId => ({ type: 'image', attachment: { attachmentId } }))],
  } } })
  const approve = (...rows: string[]) => user(reviewedPrompt('', rows))
  const reply = (...rows: string[]) => ({ type: 'event', event: { type: 'assistant/message', seq: 7, data: {
    message: { content: [{ type: 'text', text: '### 待确认约束\n- ' + rows.join('\n- ') }] },
  } } })
  const read = (...events: unknown[]) => constraintHistory(events as Parameters<typeof constraintHistory>[0])
  return { user, approve, reply, read }
}

it('leaves drawing callouts, counts and unmatched text intact when uploads change', () => {
  const { user, approve, reply, read } = evidenceHistory()
  const rows = [
    '剖面图1-1 · 壁厚 8 mm', '剖视图2-2 · 壁厚 8 mm', '局部 4-M6 螺纹孔 · 深度 12 mm',
    '【参考】视图2 · 键槽位于左侧', '特写 3 颗螺钉凸起', '局部 2 · 厚度 3 mm',
    '【参考】View 1 detail 2 crop 3 · raised lip', '特写 1 枚销钉', '照片1-2 · 厚度 3 mm',
    '附图2–3 · 高度 7 mm', 'Image 1/2 · width 12 mm', 'Photo 2:1 · width 3 mm', '【参考】照片8 · 边缘凸起',
    '【参考】Photo 2 visible clips', '照片1：2',
  ]
  const state = read(user(request('a'), 'A', 'B', 'C', 'D'), approve(...rows), user(request('a'), 'E'), reply(...rows))
  expect(state.images.map(image => image.attachmentId)).toEqual(['E'])
  expect(state.proposal?.rows).toEqual(rows)
  for (const label of ['照片1：顶部凸耳', 'Photo 1: raised lip']) {
    const old = '【参考】' + label
    const next = read(user(request('a'), 'A'), approve(old), user(request('a'), 'B'), reply(old))
    expect(next.images.map(image => image.attachmentId)).toEqual(['B', 'A'])
    expect(next.proposal?.rows).toEqual([old.replace('1', '2')])
  }
  const stale = '【参考】照片8 · 边缘凸起【附图8 左上起 X10% Y20%】'
  const changed = read(user(request('a'), 'A'), approve(stale), user(request('a'), 'B'), reply(stale, stale.replace('凸起', '凹陷')))
  expect(changed.proposal?.rows).toEqual(['【参考】照片8 · 边缘凸起', '【参考】照片8 · 边缘凹陷'])
})

it('keeps coincident boxes for distinct, explicitly identified new features', () => {
  const { user, approve, reply, read } = evidenceHistory()
  const pin = '【附图1 左上起 X10% Y20% W30% H40%】'
  const old = '【参考】照片1 · 肩部曲线渐变' + pin
  const next = [user(request('a'), 'A'), approve(old), user(request('a'), 'B')]
  for (const label of ['照片1', '附图1', '特写1', 'Photo #1', 'Image # 1']) {
    const fresh = '【参考】' + label + ' · 边框凸起' + pin
    expect(read(...next, reply(fresh, old)).proposal?.rows).toEqual([fresh, '【参考】照片2 · 肩部曲线渐变' + pin.replace('附图1', '附图2')])
  }
  for (const text of ['【参考】图1 · 边框凸起', '【参考】照片2 · 边框凸起', '【参考】Photo 1 · 肩部曲线渐变']) {
    expect(read(...next, reply(text + pin)).proposal?.rows).toEqual([text])
  }
})

it('rebases cited evidence by attachment identity and keeps sparse approvals across edits', () => {
  const { user, approve, reply, read } = evidenceHistory()
  const shoulder = (i: number) => '【参考】照片' + i + ' · 左侧肩部曲线渐变【附图' + i + ' 左上起 X10% Y20%】'
  const detail = (i: number) => '【参考】Photo ' + i + ' · B2 visible count 3'
  const start = [user(request('a'), 'A', 'unused'), approve(shoulder(1), '长度 120 mm')]
  const next = [...start, user(request('a'), 'B')]
  const sheet = read(...next, reply(shoulder(1).split('【附图')[0]!, detail(1)))
  expect(sheet.images.map(image => image.attachmentId)).toEqual(['B', 'A'])
  expect(sheet.proposal?.rows).toEqual([shoulder(2), detail(1)])
  expect(sheet.confirmed[0]?.rows).toEqual([shoulder(1), '长度 120 mm'])
  expect(read(...next, approve(detail(1))).confirmed[0]?.images?.map(image => image.attachmentId)).toEqual(['B'])
  expect(read(...start, user(request('b'), 'B')).images.map(image => image.attachmentId)).toEqual(['B'])
  const both = [...next, approve(shoulder(2), detail(1))]
  const reorder = read(...both, user(request('a'), 'A', 'B'), reply(shoulder(2), detail(1)))
  expect(reorder.images.map(image => image.attachmentId)).toEqual(['A', 'B'])
  expect(reorder.proposal?.rows).toEqual([shoulder(1), detail(2)])
  const third = [...both, user(request('a'), 'C')]
  const crop = '【参考】特写1 · 可见 2 个凸起'
  expect(read(...third, reply(crop, detail(2), shoulder(3))).images.map(image => image.attachmentId)).toEqual(['C', 'B', 'A'])
  const kept = [...third, approve(crop, shoulder(3)), user(request('a'))]
  const sparse = read(...kept, reply(shoulder(3).split('【附图')[0]!))
  expect(1 in sparse.images).toBe(false)
  expect(sparse.images[2]?.attachmentId).toBe('A')
  expect(sparse.proposal?.rows).toEqual([shoulder(3)])
  expect(read(...kept, approve(crop)).confirmed[0]?.images?.map(image => image.attachmentId)).toEqual(['C'])
})

it('keeps position and shape independently reviewable through confirmation and historical replay', () => {
  const pin = '【附图2 左上起 X14% Y35% W22% H18%】'
  const position = '图2 中的 A1孔位于基准槽左侧' + pin
  const shape = '图2 中的 A1孔外轮廓为椭圆形' + pin
  const reply = '### 待确认约束\n- ' + position + '\n- ' + shape
  const rows = history(request('a'), reply).proposal!.rows
  expect(rows).toEqual(['【参考】' + position, '【参考】' + shape])
  const kept = reviewedPrompt('', rows.slice(1))
  expect(kept).toBe('已确认的建模要求（仅以下条目，附图作为参考）：\n• 【参考】' + shape + '\n缺失、冲突或无法辨读的关键尺寸先询问，不自行增加约束或公差。')
  const old = request('a').split('【约束建模')[0] + '【约束建模 · 先分析】本轮只读。等待用户明确确认。'
  expect(history(old, reply, reviewedPrompt('', rows), request('a'), reply, kept).confirmed[0]?.rows).toEqual(rows.slice(1))
})

it('retains all geometry-critical anchors beyond the suggestion cap and sends only the selected ones', () => {
  expect(analysisRequest).toContain('影响几何且有证据的侧别和形态逐项保留，与用户明确要求的关系一样不受两项上限限制')
  const anchors = ['图2 孔 H1 在中心线左侧', '图2 凸台 B3 位于槽右侧', 'View 2 lug A4 has a D-shaped profile', '正视图开口轮廓呈弧形', 'Front view slot lies left of the rib']
  const reply = '### 待确认约束\n- ' + anchors.join('\n- ')
  const rows = history(request('a'), reply).proposal!.rows
  expect(rows).toEqual(anchors.map(row => '【参考】' + row))
  const kept = rows.slice(1, 4)
  const sent = reviewedPrompt('', kept)
  expect(sent).not.toContain('H1')
  expect(sent).not.toContain('Front view slot')
  expect(history(request('a'), reply, sent).confirmed[0]?.rows).toEqual(kept)
})

it('keeps critical visual details and their sources separate from approved measurements', () => {
  expect(analysisRequest).toContain('区分结构依据与仅供风格参考的图，后者只保留明确要求的风格，不移植结构')
  expect(analysisRequest).toContain('能数清才写“可见 N 个”，仅作参考，不推断总数')
  expect(analysisRequest).toContain('关键过渡和小件也逐项保留')
  const pin = '【附图2 左上起 X18% Y42% W10% H12%】'
  const visual = [
    '照片1 壳体上缘逐渐收窄', 'Render 2 rim sweeps into the neck', '透视图3 颈部平滑过渡到主体',
    '特写2 可见 3 个扣片' + pin, 'Crop 2 shows 3 visible clips', 'Detail 4 tabs stand proud of the surface',
    '扣片贴合边框', 'Tabs mounted under the lip', '【参考】仅风格：保留哑光质感',
  ]
  const numeric = ['扣片 · 数量 4', 'Photo 1 housing · width 12 mm ±0.1 mm' + pin, '特写2 卡扣 · 厚度 2.5 毫米']
  const reply = '### 待确认约束\n- ' + [...visual, ...numeric].join('\n- ')
  const state = history(request('a'), reply)
  expect(state.confirmed).toEqual([])
  const rows = state.proposal!.rows
  expect(rows).toEqual([...visual.map(row => row.startsWith('【参考】') ? row : '【参考】' + row), ...numeric])
  const kept = rows.filter(row => !row.includes('Render'))
  expect(history(request('a'), reply, reviewedPrompt('', kept)).confirmed[0]?.rows).toEqual(kept)
})

it('does not read a drawing value as an image index or a visible quantity', () => {
  const rows = ['Photo 2 · visible width 4 mm', '图2 可见凸起高度 3', 'Detail 3.5 mm', '照片 2 厘米', 'Crop 3 · R2', '特写1 · 连接孔 D8']
  expect(proposalRows('### 待确认约束\n- ' + rows.join('\n- '))).toEqual(rows)
})

it('omits uncertain observations without authorizing an empty review or losing sound rows', () => {
  const sound = ['整体 · 沿 X 轴总长 120 mm', '【参考】正面可见 1 个按钮']
  const uncertain = ['【参考】底部卡扣形状看不清', '【参考】特写2 看不清连接方式', '【参考】Photo 1 attachment unclear',
    '【参考】特写2 · 凹槽深度看不清', '【参考】照片1 · 背面卡扣数量无法辨认', '【参考】照片1 · 可能是 2 个卡扣', '【参考】照片1 · 侧孔是否贯通未见']
  const reply = (rows: string[]) => '### 待确认约束\n- ' + rows.join('\n- ')
  expect(proposalRows(reply([...sound, ...uncertain]))).toEqual(sound)
  expect(proposalRows(reply(uncertain))).toBeUndefined()
  expect(proposalRows(reply(['无新增约束', ...uncertain]))).toBeUndefined()
  expect(proposalRows('### 待确认约束\n')).toBeUndefined()
})

it('keeps sound rows through confirmation when tagged observations contain unknown details', () => {
  const sound = ['左孔 · 直径 8 mm', '【参考】附图1 卡扣贴合边框']
  const uncertain = ['附图1 背面不可见', '附图1 背面未知', '附图1 可见 2 个扣片，连接不确定',
    'Photo 1 shows 2 visible tabs, attachment unknown', '照片2 无法判断是否贯通', 'Crop 2 shape unverified']
  const reply = '### 待确认约束\n- ' + [...sound, ...uncertain.map(row => '【参考】' + row)].join('\n- ')
  const rows = history(request('a'), reply).proposal!.rows
  expect(rows).toEqual(sound)
  expect(history(request('a'), reply, reviewedPrompt('', rows)).confirmed[0]?.rows).toEqual(sound)
  for (const row of uncertain) expect(proposalRows(proposal + '\n- ' + row)).toBeUndefined()
})

it('omits a standalone visibility note without guessing a requirement or approving an empty list', () => {
  const note = '背面结构 · 未见'
  const reply = proposal + '\n- ' + note
  const rows = history(request('a'), reply).proposal!.rows
  expect(rows).toEqual(['中心孔 80 mm', '均布 8 孔'])
  expect(history(request('a'), reply, reviewedPrompt('', rows)).confirmed[0]?.rows).toEqual(rows)
  expect(proposalRows('### 待确认约束\n- ' + note)).toBeUndefined()
  for (const row of ['背面孔径 · 未见', '背面结构 · 宽度 8 mm 未见', '背面结构 · 未见？', '是否保留背面结构 · 未见']) {
    expect(proposalRows(reply + '\n- ' + row)).toBeUndefined()
  }
})

it('blocks unresolved measurements and explicit questions even alongside sound rows', () => {
  for (const row of ['【参考】图1 是否有凸起', 'Please confirm the visible count', '【参考】Photo 2 shape unclear?',
    '长度待定', '图1 直径看不清', '【参考】宽度 8 mm 不确定', 'Photo 1 tolerance unknown', '【参考】请确认底部形状', 'Photo 1 attachment unclear', '照片1 · 可能是 2 个卡扣',
    '【参考】Crop 2', '可见 2 或 3 个扣片', 'Photo 1 shows 2 or 3 tabs', '【参考】附图1 可见 2 个孔，直径 8 mm 未知',
    '【参考】左孔 D8 未验证', '【参考】Photo 1 visible count 2.5 mm unknown']) {
    expect(proposalRows(proposal + '\n- ' + row)).toBeUndefined()
  }
})

it('keeps measurable predicates and specified counts independent of image pins', () => {
  for (const pin of ['', '【附图1 左上起 X10% Y20% W30% H40%】']) {
    const numeric = ['安装孔 · 贯通', '外径保持不变', '左侧孔 · 贯通', 'Left holes · through', 'Outer diameter unchanged', '右端孔 · 数量 3', 'Tabs · count 4'].map(row => row + pin)
    const observed = ['可见 3 个卡扣', '可见 2 个孔贯通', 'Photo 2 shows 3 visible tabs', '3 visible through holes'].map(row => row + pin)
    expect(proposalRows('### 待确认约束\n- ' + [...numeric, ...observed].join('\n- ')))
      .toEqual([...numeric, ...observed.map(row => '【参考】' + row)])
  }
})

it('preserves explicit positioning in both analysis suffixes and through confirmation', () => {
  const formal = ['左端按钮 · 必须在主轴左侧', 'S1 左端按钮 · 必须在主轴左侧', '左端按钮必须在主轴左侧',
    '按钮 · 用户要求在主轴左侧', '左端按钮 · 用户要求位于主轴左侧【附图1 左上起 X10% Y20%】',
    '按钮 · 用户要求必须在主轴右侧', 'Left button · must be to the left of the shaft']
  const reply = '### 待确认约束\n- ' + formal.join('\n- ')
  for (const suffix of [analysisRequest, newPartAnalysisRequest]) {
    expect(suffix).toMatch(/^【约束建模 · 先分析】[^\n]+等待用户明确确认。$/)
    expect(suffix).toContain('按钮 · 用户要求在主轴左侧')
    expect(suffix).toContain('仅从图中观察到的位置和形状分项登记为 reference')
    const prompt = request('a').replace(analysisRequest, suffix)
    expect(history(prompt, reply).proposal?.rows).toEqual(formal)
    expect(history(prompt, reply, reviewedPrompt('', formal)).confirmed[0]?.rows).toEqual(formal)
  }
  expect(history('普通模式', reply).proposal).toBeUndefined()
})

it('retains explicit qualitative requirements independently of shape or attachment words', () => {
  const requirements = ['盖板 · 用户要求椭圆形', '接头 · 用户要求贴合连接', 'Cover · User requested a rectangular profile']
  const visual = ['图2 盖板 · 用户要求椭圆形', 'Photo 1 · User requested a curved profile', '接头 · 贴合连接']
  const marked = '【参考】盖板 · 用户要求椭圆形'
  const reply = '### 待确认约束\n- ' + [...requirements, ...visual, marked].join('\n- ')
  expect(proposalRows(reply)).toEqual([...requirements, ...visual.map(x => '【参考】' + x), marked])
})

it('does not turn observed positions into requirements based on a separator or imperative alone', () => {
  const observed = ['左端按钮 · 在主轴左侧', '【参考】按钮 · 用户要求在主轴左侧', '图1 左端按钮 · 必须在主轴左侧',
    '从图中看，按钮必须在主轴左侧', '正视图按钮位于主轴左侧', 'Front view button must be on the left',
    '从图中看，按钮必须在主轴上方', 'Front view button must be above the shaft', '根据图示，按钮必须在主轴左侧']
  expect(proposalRows('### 待确认约束\n- ' + observed.join('\n- ')))
    .toEqual(observed.map(row => row.startsWith('【参考】') ? row : '【参考】' + row))
})

it('keeps required relations intact through confirmation without treating observations as proof', () => {
  const required = ['左侧孔 · 与右孔同轴', '左孔与右孔同轴', '左侧连接孔与右孔同轴', 'Left bore coaxial with right bore',
    '左槽 · 与右槽平行', 'Left face must be perpendicular to the base', '两孔同心【附图1 左上起 X10% Y20%】']
  const observed = ['【参考】左孔与右孔同轴', '图2 左孔与右孔同轴', 'Photo 1 left and right holes appear concentric']
  const reply = '### 待确认约束\n- ' + [...required, ...observed].join('\n- ')
  const rows = history(request('a'), reply).proposal!.rows
  expect(rows).toEqual([...required, observed[0], '【参考】' + observed[1], '【参考】' + observed[2]])
  expect(history(request('a'), reply, reviewedPrompt('', rows)).confirmed[0]?.rows).toEqual(rows)
})

it('distinguishes numbered visual features from measured offsets and counts', () => {
  const visual = ['Lug B2 in view 3 lies to the right of the slot', 'View 3 shows lug B2 with a recessed oval profile', '图3 凸台 B2 偏右']
  const numeric = ['B2 · offset to the left 4.5 mm', '右侧孔 · 偏移 -2', 'Left holes · count 4', '沿 X 轴向左偏移 3 毫米', '右孔 · 直径 8', '左侧均布 8 孔']
  expect(proposedRows('### 待确认约束\n- ' + [...visual, ...numeric].join('\n- ')))
    .toEqual([...visual.map(row => '【参考】' + row), ...numeric])
})

it('keeps fit, material and continuity values after the separator even beside directional feature IDs', () => {
  const formal = ['左侧轴承孔 · 配合 H7', '右侧板 · 材料 Q235', '左侧板 · 45 号钢', '左侧肩部 · G1 连续', '左侧孔 B2 · 配合 H7']
  const rows = [...formal, '【参考】左侧轴承孔 · 配合 H7', '【参考】图2 左侧凸台 B2 · 轮廓为椭圆']
  const reply = '### 待确认约束\n- ' + rows.join('\n- ')
  expect(proposalRows(reply)).toEqual(rows)
  expect(history(request('a'), reply, reviewedPrompt('', rows)).confirmed[0]?.rows).toEqual(rows)
  for (const row of formal) expect(proposalRows(proposal + '\n- 【参考】' + row + ' 不确定')).toBeUndefined()
})

it('classifies the attribute independently of directional object names across separators', () => {
  for (const separator of [' · ', '：', ': ']) {
    const formal = ['左侧孔 · 通孔', '左侧孔 · 盲孔', '左侧板 · 材料不锈钢', '左侧孔 · 贯通板厚',
      'Left hole · blind', '左侧轴承孔 · 配合 H7', '右侧连接板 · 材料铝合金'].map(row => row.replace(' · ', separator))
    const observed = ['图1 左侧孔 · 盲孔', '右侧板 · 外形为椭圆', 'Photo 1 left hole · blind'].map(row => row.replace(' · ', separator))
    expect(proposalRows('### 待确认约束\n- ' + [...formal, ...observed].join('\n- ')))
      .toEqual([...formal, ...observed.map(row => '【参考】' + row)])
  }
})

it('keeps concealment requirements distinct from missing visibility and unresolved measurements', () => {
  const formal = ['卡扣结构 · 不可见', '卡扣结构 · 外观不可见', '左侧紧固件：装配后不可见']
  const notes = ['背面结构 · 未见', '右侧紧固件：看不清']
  const observed = ['图1 卡扣结构 · 不可见', '照片中紧固件：外观不可见']
  const reply = '### 待确认约束\n- ' + [...formal, ...notes, ...observed].join('\n- ')
  expect(proposalRows(reply)).toEqual([...formal, ...observed.map(row => '【参考】' + row)])
  for (const row of ['左孔直径：看不清', '左孔 · 深度不可见', '板厚：8 mm 不可见', '背面结构 · 是否不可见']) {
    expect(proposalRows(reply + '\n- ' + row)).toBeUndefined()
  }
})

it('keeps the requested preservation separate from the shape seen in a view', () => {
  const keep = '前面板小件 · 用户要求保留位置和形状'
  const shape = '【参考】正视图前面板小件 · 外轮廓为椭圆形'
  const reply = '### 待确认约束\n- ' + keep + '\n- ' + shape
  const rows = history(request('a'), reply).proposal!.rows
  expect(rows).toEqual([keep, shape])
  expect(history(request('a'), reply, reviewedPrompt('', rows)).confirmed[0]?.rows).toEqual(rows)
  expect(proposalRows('### 待确认约束\n- ' + shape.replace('【参考】', ''))).toEqual([shape])
})

it('keeps C and D dimensions distinct from feature IDs in directional proposals', () => {
  const rows = ['左侧倒角 C2', '右端孔 D8', 'Left chamfer C2.5', 'Right bore D8.25', '【参考】左侧倒角 C2']
  expect(proposalRows('### 待确认约束\n- ' + rows.join('\n- ') + '\n- 左侧凸台 B2'))
    .toEqual([...rows, '【参考】左侧凸台 B2'])
})

it('keeps unitless dimensions next to side words unless explicitly marked as references', () => {
  const rows = ['左侧板厚 8', '右端壁厚 3.5', 'left edge 20', 'left offset −4', '左端口 · Ø8', '左端 · R2', '【参考】左端 · R2']
  expect(proposalRows('### 待确认约束\n- ' + rows.join('\n- '))).toEqual(rows)
})

it('compares decimal lengths without dropping evidence or mixing separate features', async () => {
  const { conflictingDimensions } = await import('../src/client/constraint-review.ts')
  const values = proposedRows('### 待确认约束\n- 左孔 · 直径 0.8 cm\n- 左孔·直径 8.00 mm\n- 右孔 · 直径 8 mm')
  expect(values).toHaveLength(2)
  expect(conflictingDimensions(values)).toBe(false)
  expect(conflictingDimensions([...values,'左孔 · 直径 9 mm'])).toBe(true)
})

it('distinguishes keeping the prior list from explicitly clearing it', async () => {
  const { clearReviewedRows,continueWithoutRows }=await import('../src/client/constraint-review.ts')
  expect(history(request('a'),proposal,confirmed,request('a'),continueWithoutRows).confirmed[0]?.rows).toHaveLength(2)
  expect(history(request('a'),proposal,confirmed,request('a'),clearReviewedRows).confirmed[0]?.rows).toEqual([])
})

it('reads English rows: relations become references and an English closing request is not a row', () => {
  expect(proposedRows('### 待确认约束\n- Center through hole · diameter 76 mm ±0.1 mm\n- Mounting holes · count 8\n'
    + '- Slot axis parallel to the base edge\n- 【参考】Mounting holes · through\n- Mounting holes evenly spaced on the bolt circle\nPlease confirm the above constraints.'))
    .toEqual(['Center through hole · diameter 76 mm ±0.1 mm', 'Mounting holes · count 8', '【参考】Slot axis parallel to the base edge',
      '【参考】Mounting holes · through', 'Mounting holes evenly spaced on the bolt circle'])
  expect(proposalRows('### 待确认约束\n- Center hole · diameter 76 mm\nPlease confirm the tolerance of the center hole.')).toBeUndefined()
})
