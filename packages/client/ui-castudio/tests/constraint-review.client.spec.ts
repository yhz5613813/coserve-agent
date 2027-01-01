import { expect, it } from 'vitest'
import { analysisRequest, confirmedEnd, confirmedHeader, constraintHistory, proposalRows } from '../src/client/constraint-review.ts'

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
