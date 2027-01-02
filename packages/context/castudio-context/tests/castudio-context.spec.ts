import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import AgentRegistry, { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createToolResultMessage, createUserMessage, requestImageHandleText, resolveImageAttachmentAccess, ToolCallId, type FileBlock, type ImageBlock } from '@deepseek-ai/dsh-llm'
import * as castudioContext from '@deepseek-ai/dsh-castudio-context'
import type { Config } from '@deepseek-ai/dsh-castudio-context'
import { unsupportedModel, unsupportedInbox } from '@deepseek-ai/dsh-agent-loop-testkit'

const SIGNAL = new AbortController().signal

function photo(digit: string): ImageBlock {
  return { type: 'image', attachment: { attachmentId: ('sha256:' + digit.repeat(64)) as ImageBlock['attachment']['attachmentId'],
    mediaType: 'image/png', width: 1, height: 1, bytes: 68 } }
}

const PROJECTS = [
  {
    id: 'project-b',
    name: 'Bracket',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    workspacePath: 'D:\\studio\\projects\\project-b\\workspace',
  },
  {
    id: 'project-a',
    name: 'Enclosure',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-03T00:00:00.000Z',
    workspacePath: 'D:\\studio\\projects\\project-a\\workspace',
  },
]

/** One connected workbench row as `GET /api/dsh/viewports` serves it. */
const VIEWPORT_STATE = {
  workspace: 'model',
  model: { path: null, demo: true, status: 'ready' },
  meshes: [
    { id: 'mesh-a', name: '底座', visible: true, triangles: 120 },
    { id: 'mesh-b', name: '螺栓 01', visible: false, triangles: 36 },
  ],
  selection: { meshId: 'mesh-a', name: '底座', bounds: [0, 0, 0, 10, 10, 10], triangles: 120 },
  options: { edges: true, grid: true, ortho: true, section: 40, explode: 30, mode: 'face' },
  camera: { position: [11, -22, 33], target: [0, 0, 0], projection: 'perspective' },
}

const VIEWPORTS = [{
  id: 'project-a',
  name: 'Enclosure',
  workspacePath: 'D:\\studio\\projects\\project-a\\workspace',
  ageMs: 120,
  state: VIEWPORT_STATE,
}]

/** A scriptable CAStudio stand-in on an ephemeral loopback port. */
class FakeCastudio {
  server: Server
  url = ''
  projectsRequests = 0
  viewportsRequests = 0
  runtimeRequests = 0
  status = 200
  viewportsStatus = 200
  runtimeStatus = 200
  body: unknown = PROJECTS
  viewportsBody: unknown = []
  runtimeBody: unknown = { configured: true }
  revision: string | null = 'r7'
  dirty = false
  primarySource?: string
  partId = 'stable'

  private constructor() {
    this.server = createServer((req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(404).end()
        return
      }
      if (req.url === '/api/projects/project-a/parts') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{ id: 'project-a--arm', partId: this.partId, slug: 'arm', name: 'PLATE', currentRevision: this.revision, published: true }]))
        return
      }
      if (req.url === '/api/projects/project-a/target?client=unbound') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('null')
        return
      }
      if (req.url === '/api/projects/project-a/target?client=bound') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'project-a--arm', partId: this.partId, slug: 'arm', name: 'PLATE', revision: this.revision, primarySource: this.primarySource, dirty: this.dirty }))
        return
      }
      if (req.url === '/api/dsh/projects') {
        this.projectsRequests += 1
        res.writeHead(this.status, { 'content-type': 'application/json' })
        res.end(typeof this.body === 'string' ? this.body : JSON.stringify(this.body))
        return
      }
      if (req.url === '/api/dsh/viewports') {
        this.viewportsRequests += 1
        res.writeHead(this.viewportsStatus, { 'content-type': 'application/json' })
        res.end(typeof this.viewportsBody === 'string' ? this.viewportsBody : JSON.stringify(this.viewportsBody))
        return
      }
      if (req.url === '/api/parametric/runtime') {
        this.runtimeRequests += 1
        res.writeHead(this.runtimeStatus, { 'content-type': 'application/json' })
        res.end(typeof this.runtimeBody === 'string' ? this.runtimeBody : JSON.stringify(this.runtimeBody))
        return
      }
      res.writeHead(404).end()
    })
  }

  static async start(): Promise<FakeCastudio> {
    const fake = new FakeCastudio()
    await new Promise<void>(resolve => fake.server.listen(0, '127.0.0.1', resolve))
    fake.url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`
    return fake
  }

  async close(): Promise<void> {
    await new Promise<void>(resolve => this.server.close(() => { resolve() }))
  }
}

const fakes: FakeCastudio[] = []

async function fakeCastudio(): Promise<FakeCastudio> {
  const fake = await FakeCastudio.start()
  fakes.push(fake)
  return fake
}

async function mount(config: Config = {}) {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(castudioContext, config)
  return { ctx }
}

function sessionAgent(session: Session, id = 'agent'): Agent {
  const agent: Agent = {
    id: SessionId(id),
    options: {},
    session,
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'running',
    ctx: new Context(),
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => { throw new Error('castudio-context must append directly to the open step') },
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  return agent
}

function openMessageTurn(session: Session, turn: number, text = `turn ${turn}`): void {
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

function contextTexts(session: Session): string[] {
  const texts: string[] = []
  for (const event of session.snapshotEvents()) {
    if (event.type === 'user/message'
      && event.data.source.kind === 'castudio-context') {
      texts.push(event.data.content.find(block => block.type === 'text')?.text ?? '')
    }
  }
  return texts
}

async function fire(
  ctx: Context,
  agent: Agent,
  turn: number,
  step: number,
  signal: AbortSignal = SIGNAL,
): Promise<void> {
  const decision = await agentEvents(ctx, agent).waterfall(
    'agent/pre-step',
    { modelSelection: { provider: 'mock', model: 'mock' }, messages: [], turn, step, signal },
    () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
  )
  if (decision.kind === 'enter') {
    for (const message of decision.messages) {
      agent.session.append('user/message', message, { surfaceOp: 'append' })
    }
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  await Promise.all(fakes.splice(0).map(fake => fake.close()))
})

describe('castudio-context injection', () => {
  it('rejects duplicate, failed, mismatched and fork-inherited inspection calls', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    const id = SessionId('unbound')
    const session = Session.create(id, [], { ...Session.create(id).header, cwd })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [
      { type: 'file', attachment: { name: 'case.stp', bytes: 5, access: 'tool-only', attachmentId: 'sha256:test' as FileBlock['attachment']['attachmentId'] } },
    ] }), { surfaceOp: 'append' })
    for (const key of ['ok', 'duplicate', 'duplicate', 'failed', 'wrong-step']) {
      const callId = ToolCallId(key)
      session.append('tool/call', { turn: 1, step: 1, callId, name: 'cad_part', arguments: '{"action":"reference_file","attachmentIndex":1}' })
      const message = createToolResultMessage({ callId, content: [{ type: 'text', text: '{"format":"STEP","geometry":{}}' }], isError: key === 'failed' })
      session.append('tool/result', { turn: 1, step: key === 'wrong-step' ? 2 : 1, message }, { surfaceOp: 'append' })
    }
    openMessageTurn(session, 2, 'Review.')
    await fire(ctx, sessionAgent(session), 2, 1)
    expect([...castudioContext.cadScopes.get(session)!.priorReferences!.keys()]).toEqual(['ok'])
    const seed = session.snapshotEvents()
    const fork = Session.create(SessionId('bound'), seed, { ...session.header, id: SessionId('bound'), isSeeded: true }, SessionLogOffset(seed.length))
    openMessageTurn(fork, 3, 'Review.')
    await fire(ctx, sessionAgent(fork), 3, 1)
    expect(castudioContext.cadScopes.get(fork)?.priorReferences).toBeUndefined()
  })
  it('pins only current user CAD files in upload order and clears them on the next message', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    const id = SessionId('unbound')
    const session = Session.create(id, [], { ...Session.create(id).header, cwd })
    const agent = sessionAgent(session)
    const file = (name: string): FileBlock => ({ type: 'file', attachment: {
      name, bytes: 3, attachmentId: 'sha256:test' as FileBlock['attachment']['attachmentId'],
    } })
    session.append('turn/start', { turn: 1 })
    const image = photo('a')
    image.attachment.name = '/cache/local/photo.png'
    const message = createUserMessage({ source: { kind: 'user' }, content: [
      { type: 'text', text: 'Design a new matching part.' }, file('ignore.txt'), image, file('unsafe.STP'), file('second.CATPart'),
    ] })
    const enter = (owner: Agent, turn: number) => agentEvents(ctx, owner).waterfall('agent/pre-step',
      { modelSelection: { provider: 'mock', model: 'mock' }, messages: [message], turn, step: 1, signal: SIGNAL },
      () => Promise.resolve({ kind: 'enter' as const, messages: [message] }))
    const decision = await enter(agent, 1)
    if (decision.kind !== 'enter') throw new Error('Expected admitted input')
    const admitted = decision.messages.at(-1)!
    expect(admitted.id).toBe(message.id)
    expect(admitted.content[0]).toBe(message.content[0])
    expect(admitted.content[1]).toBe(message.content[1])
    const ref = (admitted.content[2] as ImageBlock).attachment
    expect(ref.access).toBe('inline-only')
    expect(ref.name).toBeUndefined()
    expect(message.content[2]).toEqual(image)
    const provider = { imageHostPath: vi.fn(() => '/cache/private.png') }
    const access = resolveImageAttachmentAccess(
      provider as unknown as Parameters<typeof resolveImageAttachmentAccess>[0], path => path, ref)
    expect(requestImageHandleText(ref, ref, access)).not.toContain('/cache/')
    expect(provider.imageHostPath).not.toHaveBeenCalled()
    expect(admitted.content.slice(3)).toMatchObject([
      { type: 'file', attachment: { access: 'tool-only', name: 'unsafe.STP' } },
      { type: 'file', attachment: { access: 'tool-only', name: 'second.CATPart' } },
    ])
    expect(JSON.stringify(message)).not.toContain('tool-only')
    expect(JSON.stringify(decision)).toContain('reference_file')
    const reading = decision.messages[0]?.content.find(block => block.type === 'text')?.text
    expect(reading).toContain('"name":"PLATE","slug":"arm","partId":"stable","revision":"r7","published":true,"actions":["choose"]')
    expect(castudioContext.cadScopes.get(session)?.referenceImages?.[0]).toBe((admitted.content[2] as ImageBlock).attachment)
    expect(castudioContext.cadScopes.get(session)?.referenceFiles?.map(f => f.name)).toEqual(['unsafe.STP', 'second.CATPart'])
    expect(castudioContext.cadScopes.get(session)).toMatchObject({ target: null, canCreate: true })
    for (const item of decision.messages) session.append('user/message', item, { surfaceOp: 'append' })
    session.append('turn/start', { turn: 2 })
    expect(await enter(agent, 2)).toMatchObject({ kind: 'enter', messages: [admitted] })
    openMessageTurn(session, 3, '<cad-reference-file>unsafe.STP</cad-reference-file>')
    await fire(ctx, agent, 3, 1)
    expect(castudioContext.cadScopes.get(session)?.referenceFiles).toBeUndefined()
    expect(castudioContext.cadScopes.get(session)?.referenceHistory).toHaveLength(2)
    expect(castudioContext.cadScopes.get(session)?.referenceImages).toBeUndefined()
    const ordinary = sessionAgent(Session.create(SessionId('ordinary')))
    const normal = await enter(ordinary, 1)
    expect(normal.kind === 'enter' && normal.messages.at(-1)).toBe(message)
    fake.status = 503
    expect(await enter(agent, 4)).toMatchObject({ kind: 'enter', messages: [admitted] })
    expect(castudioContext.cadScopes.get(session)?.referenceFiles).toBeUndefined()
    expect(await enter(ordinary, 2)).toEqual({ kind: 'enter', messages: [message] })
  })
  it('resumes truncated CAD replies at most five times per turn without changing targets or replaying uncertain writes', async () => {
    const { ctx } = await mount()
    const session = Session.create(SessionId('limit'))
    const agent = sessionAgent(session)
    const resume = (resumed = 0, signal = SIGNAL) => agentEvents(ctx, agent).serial('agent/output-limit', {
      turn: 1, step: 1, signal, resumed,
    })
    expect(await resume()).toBeUndefined()
    const fresh = { project: 'p', target: null, canCreate: true }
    castudioContext.cadScopes.set(session, fresh)
    expect(await resume()).toMatchObject({ source: { form: 'notice' } })
    expect(JSON.stringify(await resume(1))).toMatch(/cad_part source.*build.*expectedSourceHash.*完整 candidate/)
    expect(await resume(4)).toMatchObject({ source: { form: 'notice' } })
    expect(await resume(5)).toBe('stop')
    expect(await resume(0, AbortSignal.abort())).toBeUndefined()
    for (const state of [{ paused: true }, { reviewing: true }, { canCreate: false }, { intent: 'blocked' as const },
      { intent: 'read_only' as const }, { target: { id: 'p', partId: 'x', slug: 'x', name: 'X', revision: 'v', dirty: true } }]) {
      castudioContext.cadScopes.set(session, { ...fresh, ...state })
      expect(await resume()).toBe('stop')
    }
    castudioContext.cadScopes.set(session, { ...fresh,
      unknownWrites: new Map([['key', { action: 'build', check: 'status', next: '先查旧任务', since: 0 }]]) })
    expect(JSON.stringify(await resume(2))).toContain('先查旧任务')
    const repairing = { ...fresh, repairPrompt: '修正孔径', pending: { stage: '执行 CAD 任务', next: '继续执行' } }
    castudioContext.cadScopes.set(session, repairing)
    expect(JSON.stringify(await resume())).toContain('修正孔径')
    castudioContext.cadScopes.set(session, { ...repairing, pending: { stage: '查询任务进度', next: '查询 b1', poll: 'status', run: 'b1' } })
    expect(JSON.stringify(await resume())).toContain('查询 b1')
  })

  it('ends repeated optional reminders normally and keeps required work bounded by an error', async () => {
    const { ctx } = await mount()
    const session = Session.create(SessionId('reminders'))
    const agent = sessionAgent(session)
    const steer = vi.spyOn(agent, 'steer')
    const scope: NonNullable<ReturnType<typeof castudioContext.cadScopes.get>> = { project: 'p', target: null, canCreate: true }
    castudioContext.cadScopes.set(session, scope)
    const stop = async (pending: typeof scope.pending) => {
      scope.stopHandled = false
      if (pending) scope.pending = pending
      const before = steer.mock.calls.length
      await agentEvents(ctx, agent).serial('agent/turn-stopping', { turn: 1, signal: SIGNAL })
      return steer.mock.calls.length - before
    }
    const built = { stage: '核对候选模型', next: '核对', build: 'b1', advisory: true }
    expect(await stop(built)).toBe(1)
    expect(await stop(built)).toBe(0)
    expect(scope.pending).toBeUndefined()
    expect(await stop({ ...built, build: 'b2' })).toBe(1)
    // A verified write does not inherit the count of the reminders that asked for the check.
    const check = { stage: '核对操作结果', next: '核对' }
    expect(await stop(check)).toBe(1)
    expect(await stop(check)).toBe(1)
    expect(await stop({ ...check, advisory: true })).toBe(1)
    expect(await stop(check)).toBe(1)
    expect(await stop(check)).toBe(1)
    await expect(stop(check)).rejects.toThrow('提醒次数已用尽')
  })

  it('steers a stalled repair once, without overriding cancellation', async () => {
    const { ctx } = await mount()
    const session = Session.create(SessionId('repair'))
    const agent = sessionAgent(session)
    const steer = vi.spyOn(agent,'steer')
    castudioContext.cadScopes.set(session, { project:'p', target:{ id:'p',partId:'part',slug:'a',name:'A',revision:'v',dirty:false },repairPrompt:'修正孔径' })
    const stop = (signal: AbortSignal) => agentEvents(ctx,agent).serial('agent/turn-stopping',{ turn:1,signal })
    await stop(AbortSignal.abort())
    expect(steer).not.toHaveBeenCalled()
    await stop(SIGNAL)
    await stop(SIGNAL)
    expect(steer).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(steer.mock.calls)).toContain('修正孔径')
  })
  async function photoSession() {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    const id = SessionId('bound')
    const session = Session.create(id, [], { ...Session.create(id).header, cwd })
    const agent = sessionAgent(session)
    const review = '按产品渲染图和特写复刻曲面与小件。\n【约束建模 · 先分析】本轮只读。等待用户明确确认。'
    const confirm = '已确认的建模要求（仅以下条目，附图作为参考）：\n• 【参考】曲面过渡【附图2 左上起 X10% Y20%】\n缺失、冲突或无法辨读的关键尺寸先询问，不自行增加约束或公差。'
    const overall = photo('1'), detail = photo('2'), replacement = photo('3')
    const send = async (turn: number, text: string, ...blocks: (ImageBlock | FileBlock)[]) => {
      session.append('turn/start', { turn })
      const messages = [createUserMessage({ source: { kind: 'user' }, content: [...blocks, { type: 'text', text }] })]
      const decision = await agentEvents(ctx, agent).waterfall('agent/pre-step',
        { modelSelection: { provider: 'mock', model: 'mock' }, messages, turn, step: 1, signal: SIGNAL },
        async () => ({ kind: 'enter' as const, messages }))
      if (decision.kind !== 'enter') throw new Error('Expected admitted input')
      for (const message of decision.messages) session.append('user/message', message, { surfaceOp: 'append' })
      return castudioContext.cadScopes.get(session)
    }
    return { fake, ctx, agent, session, send, review, confirm, overall, detail, replacement }
  }

  it('uses model coordinates only for a complete connected shell and never joins arbitrary picked faces', async () => {
    const { send } = await photoSession()
    const sourceHash = 'a'.repeat(64)
    const pin = { partId: 'stable', revision: 'r7', sourceHash }
    const boundsMm = [30, 0, 0, 40, 10, 5]
    const body = { method: 'edge-connected', mesh: 0, meshIndex: 1, sourceHash, seedFace: 0, faceCount: 2, localBoundsMm: [0, 0, 0, 10, 10, 5] }
    const scope = { mixed: false, truncated: false, meshCount: 1, faceCount: 2, boundsMm,
      meshes: [{ mesh: 0, meshIndex: 1, faceCount: 2, boundsMm }] }
    const faces = [{ mesh: 0, face: 0, boundsMm: [0, 0, 0, 10, 10, 0] }, { mesh: 0, face: 1, boundsMm: [0, 0, 0, 0, 10, 5] }]
    const regionContext = { revision: 'r7', faceCount: 2, groupCount: 1, groups: [{ selected: 2, faces }] }
    const pick = async (turn: number, selection: object) => (await send(turn, '只改这里 <cad-selection>' +
      JSON.stringify({ projectId: 'project-a', selection: { ...pin, regionContext, scope, ...selection } }) + '</cad-selection>'))?.editRegion
    expect(await pick(1, { body })).toEqual({ ...pin, bounds: boundsMm })
    const separate = { ...faces[1], boundsMm: [0, 0, 5, 10, 10, 5] }
    expect((await pick(2, {
      regionContext: { ...regionContext, groups: [{ selected: 2, faces: [faces[0], separate] }] } }))?.bounds).toBeUndefined()
    expect((await pick(3, { body, scope: { ...scope, mixed: true, meshCount: 2 } }))?.bounds).toBeUndefined()
    expect((await pick(4, { body, regionContext: { ...regionContext, truncated: true } }))?.bounds).toBeUndefined()
    expect((await pick(5, { body, scope: { ...scope, truncated: true } }))?.bounds).toBeUndefined()
    expect((await pick(6, { body: { ...body, mesh: 1 } }))?.bounds).toBeUndefined()
    expect(await pick(7, { body, revision: 'old' })).toBeUndefined()
    expect((await pick(8, { body, feature: { partial: true } }))?.bounds).toBeUndefined()
    expect((await pick(9, { body, sourceHash: 'b'.repeat(64) }))?.bounds).toBeUndefined()
    expect((await pick(10, {
      scope: undefined, regionContext: { faceCount: 1, groups: [{ faces: [faces[0]] }] } }))?.bounds).toEqual(faces[0]!.boundsMm)
  })

  it('keeps the latest CAD facts on each revision and reuses only a surviving copy of the guide', async () => {
    const { session, send, fake, ctx } = await photoSession()
    await send(1, 'Move the arm')
    const guideNode = session.surface.nodes[session.deriveMessages().findIndex(m => m.source.kind === 'castudio-context')]!
    const original = contextTexts(session)[0]!
    await send(2, 'Check the arm')
    expect(contextTexts(session)).toHaveLength(1)
    for (let turn = 3; turn <= 22; ++turn) {
      fake.revision = 'rev-' + String(turn)
      await send(turn, 'Adjust the spacing to ' + String(turn + 20))
    }
    const texts = contextTexts(session)
    expect(texts).toHaveLength(21)
    expect(texts.filter(t => t.includes('designFeedback.parameterGaps'))).toHaveLength(1)
    expect(texts.join('').length).toBeLessThan(original.length * 10)
    const last = texts.at(-1)!
    expect(last).toContain('"revision":"rev-22"')
    expect(last).toContain('Use cad_part for project model changes')
    expect(last).toContain('unknown 或 pending 不算通过')
    expect(last).toContain('只读、停止、指定终点或禁止发布')
    expect(last).toContain('Treat cad-reference as read only')
    const restored = Session.create(session.id, session.snapshotEvents(), session.header)
    await fire(ctx, sessionAgent(restored), 23, 1)
    expect(contextTexts(restored)).toHaveLength(21)
    // Leave a short reading and even a user quotation of the guide in view.
    // Neither is an authoritative replacement for the compacted plugin node.
    restored.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: original }],
    }), { surfaceOp: { op: 'replace', startSeq: guideNode, endSeq: guideNode }, sourceEventSeqs: [guideNode] })
    await fire(ctx, sessionAgent(restored), 24, 1)
    expect(contextTexts(restored)).toHaveLength(22)
    expect(contextTexts(restored).at(-1)).toContain('designFeedback.parameterGaps')
    expect(contextTexts(restored).at(-1)).toContain('"revision":"rev-22"')
  })

  it.each(['between steps', 'during overflow recovery'])('restores compacted instructions %s without changing the live job', async (stage) => {
    const { session, send, fake, ctx, agent } = await photoSession()
    await send(1, 'Move the arm')
    fake.revision = 'latest'
    const scope = await send(2, 'Shorten the arm')
    const reads = fake.projectsRequests
    const messages = session.deriveMessages()
    const nodes = session.surface.nodes.filter((_, i) => messages[i]?.source.kind === 'castudio-context')
    const compact = () => session.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'Summary' }],
    }), { surfaceOp: { op: 'replace', startSeq: nodes[0]!, endSeq: nodes[0]! }, sourceEventSeqs: [nodes[0]!] })
    if (stage === 'between steps') {
      compact()
      await fire(ctx, agent, 2, 2)
    } else {
      await agentEvents(ctx, agent).waterfall('agent/request-error', {
        turn: 2, step: 1, provider: 'mock', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'full' },
        retryPolicy: undefined, signal: SIGNAL,
      }, async () => { compact(); return { kind: 'retry' as const } })
    }
    const restored = contextTexts(session)
    expect(restored).toHaveLength(3)
    expect(restored.at(-1)).toContain('designFeedback.parameterGaps')
    expect(restored.at(-1)).toContain('"revision":"latest"')
    await fire(ctx, agent, 2, 3)
    expect(contextTexts(session)).toHaveLength(3)
    expect(castudioContext.cadScopes.get(session)).toBe(scope)
    expect(fake.projectsRequests).toBe(reads)
  })

  it('restores the live publication after compaction instead of reviving an older write target', async () => {
    const { session, send, agent, ctx } = await photoSession()
    const scope = await send(1, 'Change the arm')
    if (!scope?.target) throw new Error('No active part')
    const guide = session.surface.nodes[session.deriveMessages().findIndex(m => m.source.kind === 'castudio-context')]!
    scope.target = { ...scope.target, revision: 'published' }
    session.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'Summary' }],
    }), { surfaceOp: { op: 'replace', startSeq: guide, endSeq: guide }, sourceEventSeqs: [guide] })
    await fire(ctx, agent, 1, 2)
    expect(contextTexts(session).at(-1)).toContain('"revision":"published"')
    expect(contextTexts(session).at(-1)).not.toContain('"revision":"r7"')
    expect(castudioContext.cadScopes.get(session)).toBe(scope)
  })

  it('keeps simple work independent of picture and review workflows', async () => {
    const { session, send, overall } = await photoSession()
    await send(1, '建一个边长 20 mm 的立方体')
    const plain = contextTexts(session).at(-1)
    expect(plain).toContain('已有明确条件直接执行')
    expect(plain).toContain('{"action":"task","intent":"work"}，省略 endStage')
    expect(plain).toContain('仅当用户明确要求止于构建')
    expect(plain).toContain('未发布也不要调用 create')
    expect(plain).toContain('{"action":"files"} 查入口')
    expect(plain).toContain('修改已有 Python 入口先用 cad_part action=source')
    expect(plain).toContain('source 是入口文件名，代码放在 candidate')
    expect(plain).toContain('parameterChanges')
    expect(plain).toMatch(/静默导出 CATPart.*catpart_export status.*actions.*已发布.*stepPath.*create/)
    expect(plain).toMatch(new RegExp([
      String.raw`可见 CATIA.*catia_tools.*无需 cad_part create.*全新可见实例.*绝不接管用户窗口.*windowId.*profile.*shaft.*hole.*adjust`,
      String.raw`view.*仅用户明确要求保存时用 save.*release.*不关闭或保存`,
    ].join('.*')))
    expect(plain).toMatch(/明确要求建模或修改模型已授权正常交付.*满足发布条件后直接 publish.*只读、停止、指定终点或禁止发布.*必要确认仍须完成/)
    expect(plain).not.toMatch(/native\.nextFormulaOffset|native\.pointState|driverScope|seatMateTreeName/)
    expect(plain).not.toContain('单张图只描述可见形态')
    expect(plain).toContain('仅在要求检查、需要核实几何或验收时')
    expect(plain).toContain('已有关系或涉及定位、装配偏移时')
    expect(plain).not.toMatch(/reference_image|candidate_views|surface_sample|剖面箭头|待确认约束|constraintReview|确认清单|关系表/)
    await send(2, '参考这个外形', overall)
    await send(3, '改为蓝色')
    const followup = contextTexts(session).at(-1)
    expect(followup).toContain('仅当用户明确引用同一零件的上一组图时')
    expect(followup).not.toMatch(/candidate_views|surface_sample|剖面箭头|待确认约束|重新附图/)
  })

  it('keeps the confirmed value when a follow-up asks for a different dimension', async () => {
    const { session, send, review, confirm } = await photoSession()
    await send(1, review)
    await send(2, confirm.replace(/• .+/, '• 孔径 12 mm'))
    expect((await send(3, '把孔径改为 16 mm'))?.confirmed).toEqual(['孔径 12 mm'])
    expect(contextTexts(session).at(-1)).toContain('请用户修订和重新确认该项')
  })

  it('keeps the original referent through re-review and retires only the superseded observation', async () => {
    const { session, send, review, confirm, overall, detail } = await photoSession()
    const request = '靠边那几个别连在一起，间距保持。'
    const analysis = (text: string) => review.replace(/^[^\n]+/, text)
    const accept = (...rows: string[]) => confirm.replace(/• .+/, rows.map(row => '• ' + row).join('\n'))
    const fixed = '靠边的构件 · 用户要求保持间距'
    const dimension = '基准孔 · 直径 8 mm ±0.1 mm'
    const old = '【参考】靠边的构件 · 横向连续【附图1 左上起 X10% Y20%】'
    const revised = '【参考】靠边那几个 · 可见独立端面【附图1 左上起 X20% Y30%】'
    await send(1, analysis(request), overall)
    await send(2, accept(fixed, dimension, old))
    expect(contextTexts(session).at(-1)).toContain(JSON.stringify(request))
    const check = await send(3, analysis('换个方向再看。'), detail)
    expect(check?.reviewProposal?.rows).toEqual([fixed, dimension, old.replace('附图1', '附图2')])
    expect(check?.confirmed).toEqual([fixed, dimension, old])
    expect(contextTexts(session).at(-1)).not.toContain('constraintReview')
    expect(contextTexts(session).at(-1)).toContain('第1行首次提案时的用户原话（仅辨认指代，不恢复旧要求）：' + JSON.stringify(request))
    expect(contextTexts(session).at(-1)).toContain('用户仅要比对时不提案')
    expect(contextTexts(session).at(-1)).not.toContain('【约束建模 · 先分析】')
    const result = await send(4, accept(fixed, dimension, revised))
    expect(result?.confirmed).toEqual([fixed, dimension, revised])
    expect(result?.withdrawn).toEqual([old])
    expect(contextTexts(session).at(-1)).toContain('constraintReview')
    expect(result?.confirmedImages?.map(image => image.attachmentId)).toEqual([detail.attachment.attachmentId])
    expect(contextTexts(session).at(-1)).toContain(JSON.stringify(request))
    expect(contextTexts(session).at(-1)).not.toContain('横向连续')
    await send(5, analysis('仅保留尺寸。'))
    await send(6, accept(dimension))
    expect(contextTexts(session).at(-1)).not.toContain(request)
  })

  it('counts answers in question cards as user words within the turn and later', async () => {
    const { ctx, session, send, confirm } = await photoSession()
    const scope = await send(1, '接管加长。')
    const answer = (name: string, text: string, isError = false) => {
      const callId = ToolCallId(name + text)
      session.append('tool/call', { turn: 1, step: 2, callId, name, arguments: '{}' })
      session.append('tool/result', { turn: 1, step: 2,
        message: createToolResultMessage({ callId, isError, content: [{ type: 'text', text }] }) }, { surfaceOp: 'append' })
      ctx.emit('session/event', session, session.snapshotEvents().at(-1)!)
    }
    answer('ask_user_question', '{"answers":[{"id":"which","selected":["上面那根"],"custom":"带阀门的"}]}')
    answer('ask_user_question', '{"answers":"broken"}')
    answer('ask_user_question', '{"answers"')
    answer('ask_user_question', '{"answers":[{"id":"which","selected":["没答成"]}]}', true)
    answer('read', '{"answers":[{"id":"which","selected":["文件内容"]}]}')
    expect(scope?.userWords).toEqual(['接管加长。', '上面那根', '带阀门的'])
    // Confirmed rows are kept apart, because the model wrote them.
    expect((await send(2, confirm))?.userWords).toEqual(['接管加长。', '上面那根', '带阀门的'])
  })

  it('quotes bounded user text without selection metadata and drops it on a part switch', async () => {
    const { session, send, overall, fake } = await photoSession()
    const words = '靠边那几个' + '长'.repeat(200) + '，对侧保持不变。'
    await send(1, '<cad-selection>{"excerpt":"private-selection-excerpt"}</cad-selection>\n' + words, overall)
    await send(2, '只对比上一张，不改。')
    expect(contextTexts(session).at(-1)).toContain(JSON.stringify(words))
    expect(contextTexts(session).at(-1)).not.toContain('private-selection-excerpt')
    fake.partId = 'other'
    await send(3, '再看一眼。')
    expect(contextTexts(session).at(-1)).not.toContain('靠边那几个')
  })

  it('retains a long ordinary request by message id and expires the restored upload after a revision change', async () => {
    const { session, send, overall, fake } = await photoSession()
    const words = '左'.repeat(400) + '中段留空，保持邻件。' + '右'.repeat(400)
    const first = await send(1, words, overall)
    castudioContext.cadScopes.delete(session)
    const next = await send(2, '核对上一张图。')
    expect(next?.photoWording).toBe(words)
    expect(next?.previousImages).toEqual(first?.referenceImages)
    expect(contextTexts(session).at(-1)).toContain('节选，原消息 ' + first?.photoMessageId)
    expect(contextTexts(session).at(-1)).not.toContain(words)
    fake.revision = 'external'
    expect((await send(3, '继续'))?.previousImages).toBeUndefined()
  })

  it('restores the ordinary user request when compaction removes the input but keeps the guide', async () => {
    const { session, send, overall, agent, ctx } = await photoSession()
    const words = '左'.repeat(103) + '中间禁止相连' + '右'.repeat(103)
    const scope = await send(1, words, overall)
    const input = session.surface.nodes.at(-1)!
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Summary' }] }),
      { surfaceOp: { op: 'replace', startSeq: input, endSeq: input }, sourceEventSeqs: [input] })
    await fire(ctx, agent, 1, 2)
    expect(contextTexts(session).at(-1)).toContain(JSON.stringify(words))
    expect(castudioContext.cadScopes.get(session)).toBe(scope)
  })

  it('attributes a client-prefixed estimate only to the same value and original photo', async () => {
    const { session, send, overall, detail, replacement, review, confirm } = await photoSession()
    const analysis = await send(1, review, overall, detail, overall)
    const estimate = '附图1 支架 · 估算高度 32 mm'
    const callId = ToolCallId('estimate')
    session.append('tool/call', { turn: 1, step: 2, callId, name: 'cad_part', arguments: '{"action":"propose_constraints"}' })
    const receipt = { analysisId: analysis?.reviewProposal?.analysisId, projectId: 'project-a', partId: 'stable',
      revision: 'r7', proposedConstraints: [estimate, '板件 · 估算厚度 4 mm', '【参考】宽度 20 mm', '底座 · 估算长度 80 mm'] }
    const message = createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: JSON.stringify(receipt) }] })
    session.append('tool/result', { turn: 1, step: 2, message }, { surfaceOp: 'append' })
    const rows = (...items: string[]) => confirm.replace(/• .+/, items.map(row => '• ' + row).join('\n'))
    const adopted = '【参考】' + estimate
    const first = await send(2, rows('【参考】底座 · 估算长度 80 mm', adopted.replace('附图1', '附图3'), adopted.replace('附图1', '附图2'),
      adopted.replace('附图1 ', ''), '【参考】板件 · 估算厚度 5 mm', '宽度 20 mm'))
    expect(first?.rowOrigins).toEqual(['proposal', 'proposal', 'confirmation', 'confirmation', 'confirmation', 'confirmation'])
    expect(first?.confirmed?.[0]).toBe('【参考】底座 · 估算长度 80 mm')
    await send(3, review, detail)
    const moved = adopted.replace('附图1', '附图2')
    const next = await send(4, rows(moved))
    expect(next?.rowOrigins).toEqual(['proposal'])
    expect(next?.confirmedImages?.[1]?.attachmentId).toBe(overall.attachment.attachmentId)
    await send(5, review, replacement)
    const replaced = await send(6, rows(adopted))
    expect(replaced?.rowOrigins).toEqual(['confirmation'])
    expect(replaced?.confirmedImages?.map(image => image.attachmentId)).toEqual([replacement.attachment.attachmentId])
    expect(replaced?.withdrawn).toContain(moved)
  })

  it('keeps the proposal origin and original upload identity through adoption, renumbering and compaction', async () => {
    const { session, send, overall, detail, review, confirm, ctx, agent } = await photoSession()
    const words = '左'.repeat(103) + '中间禁止相连' + '右'.repeat(103)
    const analysis = await send(1, review.replace(/^[^\n]+/, words), overall)
    const row = '【参考】可见 3 个【附图1 左上起 X10% Y20% W30% H40%】'
    const callId = ToolCallId('proposal')
    session.append('tool/call', { turn: 1, step: 2, callId, name: 'cad_part', arguments: '{"action":"propose_constraints"}' })
    const receipt = { analysisId: analysis?.reviewProposal?.analysisId, partId: 'stable', projectId: 'project-a',
      revision: 'r7', proposedConstraints: [row] }
    const message = createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: JSON.stringify(receipt) }] })
    session.append('tool/result', { turn: 1, step: 2, message }, { surfaceOp: 'append' })
    const accepted = confirm.replace(/• .+/, '• ' + row)
    const first = await send(2, accepted)
    expect(first?.rowOrigins).toEqual(['proposal'])
    expect(first?.rowSources?.[0]?.text).toBe(words)
    expect(first?.imageLinks).toEqual([{ row: 1, images: [1], imageIndex: 1, region: [10, 20, 30, 40] }])
    await send(3, review, detail)
    const next = await send(4, accepted.replace('附图1', '附图2'))
    expect(next?.rowOrigins).toEqual(['proposal'])
    expect(next?.rowSources).toEqual(first?.rowSources)
    expect(next?.imageLinks?.[0]?.images).toEqual([2])
    expect(contextTexts(session).at(-1)).toContain('原话图号→confirmed：1→2')
    if (!next?.target) throw new Error('Missing target')
    next.target = { ...next.target, revision: 'published' }
    const guide = session.surface.nodes[session.deriveMessages().findLastIndex(m => m.source.kind === 'castudio-context')]!
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Summary' }] }),
      { surfaceOp: { op: 'replace', startSeq: guide, endSeq: guide }, sourceEventSeqs: [guide] })
    await fire(ctx, agent, 4, 2)
    expect(contextTexts(session).at(-1)).toContain('可用编号 1,2')
    expect(contextTexts(session).at(-1)).toContain(JSON.stringify(words))
    expect(contextTexts(session).at(-1)).toContain('采纳的提案行 1')
  })

  it('recovers a cold tool step from its log without giving another part the previous upload', async () => {
    const { session, send, overall, detail, ctx, fake } = await photoSession()
    const first = await send(1, 'Compare the sides', overall, detail)
    const restored = Session.create(session.id, session.snapshotEvents(), session.header)
    await fire(ctx, sessionAgent(restored), 1, 3)
    expect(castudioContext.cadScopes.get(restored)?.referenceImages).toEqual(first?.referenceImages)
    expect(castudioContext.cadScopes.get(restored)?.intent).toBe('read_only')
    fake.partId = 'other'
    const switched = Session.create(session.id, session.snapshotEvents(), session.header)
    await fire(ctx, sessionAgent(switched), 1, 3)
    expect(castudioContext.cadScopes.get(switched)?.referenceImages).toBeUndefined()
    expect(castudioContext.cadScopes.get(switched)).toMatchObject({ target: null, canCreate: false })
  })

  it('keeps a retained visual requirement without claiming an available attachment', async () => {
    const { session, send, review, confirm } = await photoSession()
    await send(1, review)
    await send(2, confirm.replace('【附图2 左上起 X10% Y20%】', ''))
    const text = contextTexts(session).at(-1)
    expect(text).toContain('【参考】曲面过渡')
    expect(text).toContain('candidate_views')
    expect(text).not.toContain('reference_image')
  })

  it('offers previous only for an explicit ordinary follow-up on the same live part', async () => {
    const { fake, session, send, review, overall, detail } = await photoSession()
    overall.attachment.name = 'overview.jpg'
    const first = await send(1, '看看靠边那几个', overall)
    expect(first?.referenceImages?.[0]).toEqual({ ...overall.attachment, access: 'inline-only' })
    expect(first?.previousImages).toBeUndefined()
    expect(contextTexts(session).at(-1)).not.toContain('imageSource="previous"')
    const second = await send(2, '按上一张建模')
    expect(second?.referenceImages).toBeUndefined()
    expect(second?.previousImages).toBe(first?.referenceImages)
    expect(contextTexts(session).at(-1)).toContain('imageSource="previous"')
    expect(contextTexts(session).at(-1)).toContain('随图用户原话仅供辨认，不沿用旧指令："看看靠边那几个"')
    expect((await send(3, '换图', detail))?.previousImages).toBeUndefined()
    expect(contextTexts(session).at(-1)).not.toContain('看看靠边那几个')
    expect((await send(4, '上一张'))?.previousImages?.[0]?.attachmentId).toBe(detail.attachment.attachmentId)
    fake.partId = 'other'
    expect((await send(5, '上一张'))?.previousImages).toBeUndefined()
    fake.partId = 'stable'
    expect((await send(6, '上一张'))?.previousImages).toBeUndefined()
    await send(7, '看看', overall)
    expect((await send(8, '<cad-part>{}</cad-part>'))?.previousImages).toBeUndefined()
    await send(9, '看看', overall)
    expect((await send(10, review))?.previousImages).toBeUndefined()
  })

  it('remaps explicit upload labels only and clears just the unresolved location', async () => {
    const { session, send, review, confirm, overall, detail } = await photoSession()
    const unchanged = [
      '剖面图1-1 · 壁厚 8 mm', '剖视图2-2 · 壁厚 8 mm', '局部 4-M6 螺纹孔 · 深度 12 mm',
      '【参考】视图2 · 键槽位于左侧', '特写 3 颗螺钉凸起', '局部 2 · 厚度 3 mm',
      '特写1枚螺钉', '特写1 颗螺钉', '照片1-1', '附图1–2', 'Image 1/3', 'Photo 1:2',
      '【参考】Photo 1 visible clip', '照片1：2',
      'View 1 · Detail 1 · Crop 1 · 细节1', '照片9 · 未知来源', '【附图9 非定位文字】',
    ]
    const label = '照片1 · 特写1 · Photo #1 · image 1 · 附图1 · 照片1：顶部凸耳 · Photo 1: edge'
    await send(1, review, overall)
    await send(2, confirm.replace(/• .+/, [...unchanged, label, '肩部【附图9 左上起 X20% Y30%】'].map(row => '• ' + row).join('\n')))
    await send(3, review, detail)
    const expected = [...unchanged, '照片2 · 特写2 · Photo #2 · image 2 · 附图2 · 照片2：顶部凸耳 · Photo 2: edge', '肩部']
    expect(contextTexts(session).at(-1)).toContain('本零件上一轮确认清单：' + JSON.stringify(expected))
  })

  it('keeps all active toleranceSource spellings through renumbering and revokes them on deletion', async () => {
    const { send, review, confirm, overall, detail, replacement } = await photoSession()
    const fixed = '轴径 · 直径 20 mm ±0.1 mm'
    const original = '左肩 · 高度 8 mm ±0.2 mm【附图1 左上起 X10% Y20%】'
    const moved = original.replace('附图1', '附图2')
    const label = '【参考】Photo 1 · 肩部【附图1 左上起 X10% Y20%】'
    const renamed = label.replace('Photo 1', 'Photo 2').replace('附图1', '附图2')
    const rows = (...items: string[]) => confirm.replace(/• .+/, [fixed, ...items].map(row => '• ' + row).join('\n'))
    await send(1, review, overall)
    await send(2, rows(original, label))
    await send(3, review, detail)
    expect(await send(4, rows(moved, renamed))).toMatchObject({ confirmed: [fixed, moved, renamed], withdrawn: [] })
    await send(5, review)
    expect((await send(6, rows(moved, renamed)))?.withdrawn).toEqual([])
    await send(7, review, replacement, detail)
    const third = moved.replace('附图2', '附图3')
    expect(new Set((await send(8, rows(third)))?.withdrawn)).toEqual(new Set([label, renamed]))
    await send(9, review)
    expect(new Set((await send(10, rows()))?.withdrawn)).toEqual(new Set([label, renamed, original, moved, third]))
  })

  it('treats a changed tolerance or identical text on different bytes as a replacement', async () => {
    const { send, review, confirm, overall, detail } = await photoSession()
    const row = '左肩 · 高度 8 mm ±0.2 mm【附图1 左上起 X10% Y20%】'
    const changed = row.replace('0.2', '0.3')
    await send(1, review, overall)
    await send(2, confirm.replace(/• .+/, '• ' + row))
    await send(3, review)
    expect((await send(4, confirm.replace(/• .+/, '• ' + changed)))?.withdrawn).toEqual([row])
    await send(5, review, detail)
    expect((await send(6, confirm.replace(/• .+/, '• ' + changed)))?.withdrawn).toEqual([row, changed])
  })

  it('remaps cited evidence by identity and withdraws inherited images without shifting later indices', async () => {
    const { session, send, review, confirm, overall: a, detail: b, replacement: c } = await photoSession()
    const rows = (...items: string[]) => confirm.replace(/• .+/, items.map(item => '• 【参考】' + item).join('\n'))
    const shoulder = '照片1 · 左侧肩部曲线渐变，孔2、半径 3 mm【附图1 左上起 X10% Y20%】'
    const moved = shoulder.replace('照片1', '照片2').replace('附图1', '附图2')
    await send(1, review, a)
    await send(2, rows(shoulder))
    await send(3, review, b)
    expect(contextTexts(session).at(-1)).toContain(moved)
    const ab = await send(4, rows(moved, '特写1 · 凹槽'))
    expect(ab?.confirmedImages?.map(image => image.attachmentId)).toEqual([b.attachment.attachmentId, a.attachment.attachmentId])
    await send(5, review, a, b)
    expect(contextTexts(session).at(-1)).toContain(shoulder)
    expect(contextTexts(session).at(-1)).toContain('confirmed 原号→提案号：1→2,2→1')
    expect(contextTexts(session).at(-1)).toContain('特写2 · 凹槽')
    await send(6, rows(shoulder, 'Photo 2 · rib 3'))
    await send(7, review, c)
    expect(contextTexts(session).at(-1)).toContain('Photo 3 · rib 3')
    const sparse = await send(8, rows('特写1 · 边缘', 'Photo 3 · rib 3'))
    expect(sparse?.confirmedImages?.[0]?.attachmentId).toBe(c.attachment.attachmentId)
    expect(sparse?.confirmedImages?.[1]).toBeUndefined()
    expect(sparse?.confirmedImages?.[2]?.attachmentId).toBe(b.attachment.attachmentId)
    expect(contextTexts(session).at(-1)).toContain('可用编号 1,3')
    const reread = await send(9, review)
    expect(reread?.reviewImages?.images).toStrictEqual(sparse?.confirmedImages)
    expect(contextTexts(session).at(-1)).toContain('可用编号 1,3')
    expect((await send(10, rows('Photo 3 · rib 3')))?.confirmedImages).toEqual(sparse?.confirmedImages)
    await send(11, review)
    expect((await send(12, rows('无来源的替换项')))?.confirmedImages).toHaveLength(1)
    expect((await send(13, review))?.reviewImages?.images).toHaveLength(1)
  })

  it('keeps original read indices separate from the replacement list and expires review access', async () => {
    const { fake, session, send, review, confirm, overall, detail, replacement } = await photoSession()
    await send(1, review, overall, detail)
    const approved = await send(2, confirm.replace('附图2', '附图1').replace('曲面过渡', '照片1 · 曲面过渡'))
    const mixed = await send(3, review, replacement)
    expect(mixed?.reviewImages?.images).toEqual(approved?.confirmedImages)
    expect(mixed?.referenceImages?.map(ref => ref.attachmentId)).toEqual([replacement.attachment.attachmentId])
    expect(mixed?.reviewProposal?.images.map(ref => ref.attachmentId)).toEqual([
      replacement.attachment.attachmentId, overall.attachment.attachmentId])
    expect(contextTexts(session).at(-1)).toMatch(/current.*1 张.*confirmed.*可用编号 1,2/)
    expect(contextTexts(session).at(-1)).toContain('confirmed 原号→提案号：1→2')
    expect(mixed?.previousImages).toBeUndefined()
    expect((await send(4, '暂停'))?.reviewImages).toBeUndefined()
    fake.dirty = true
    const dirty = await send(5, review)
    expect(dirty?.reviewImages).toBeUndefined()
    expect(dirty?.reviewProposal).toBeUndefined()
    fake.dirty = false
    fake.partId = 'other'
    expect((await send(6, review))?.reviewImages).toBeUndefined()
    fake.partId = 'stable'
    fake.revision = 'r8'
    const stale = await send(7, review, replacement)
    expect(stale?.reviewImages).toBeUndefined()
    expect(stale?.reviewProposal?.images).toEqual(stale?.referenceImages)
    expect(stale?.reviewProposal?.rows[0]).not.toMatch(/照片1|附图1/)
    expect((await send(8, confirm.replace(/• .+/, '• 孔径 12 mm')))?.confirmedImages).toEqual(stale?.referenceImages)
    await send(9, review)
    await send(10, '确认清空当前零件的已确认约束。保留模型，取消此前清单的要求。')
    expect((await send(11, review))?.reviewImages).toBeUndefined()
  })

  it.each(['published', 'failed', 'different run', 'unverified', 'duplicate', 'external revision', 'other part'] as const)(
    'carries creation evidence only across the bound confirmation’s reviewed publication (%s)', async (outcome) => {
      const { fake, session, send, review, confirm } = await photoSession()
      fake.revision = null
      const uploads = Array.from('1234567', photo)
      const analysis = createUserMessage({ source: { kind: 'user' }, content: [...uploads, { type: 'text', text: review }] })
      session.append('turn/start', { turn: 1 })
      session.append('user/message', analysis, { surfaceOp: 'append' })
      session.append('cad/created-target', { projectId: 'project-a', partId: fake.partId, slug: 'arm', name: 'PLATE',
        review: { sessionId: String(session.id), analysisId: String(analysis.id) } })
      const rows = confirm.replace('附图2', '附图1').replace('曲面过渡', '照片1 · 曲面过渡')
      const approved = await send(2, rows)
      expect(approved?.confirmedImages).toHaveLength(7)
      const original = session.surface.nodes[0]!
      session.append('user/message', createUserMessage({
        source: { kind: 'castudio-context', form: 'notice', summary: 'notice' }, content: [{ type: 'text', text: 'Summary' }],
      }), { surfaceOp: { op: 'replace', startSeq: original, endSeq: original }, sourceEventSeqs: [original] })
      const callId = ToolCallId('publish')
      const call = { turn: 2, step: 3, callId, name: 'cad_part', arguments: '{"action":"publish","run":"run1"}' }
      session.append('tool/call', call)
      const receipt = { path: outcome === 'different run' ? 'builds/run2' : 'builds/run1', revision: 'r1',
        constraintReview: { revision: outcome === 'unverified' ? 'other' : 'r1', accepted: false } }
      const message = createToolResultMessage({ callId, content: [{ type: 'text', text: JSON.stringify(receipt) }], isError: outcome === 'failed' })
      session.append('tool/result', { turn: 2, step: 3, message }, { surfaceOp: 'append' })
      if (outcome === 'duplicate') session.append('tool/call', call)
      fake.revision = outcome === 'external revision' ? 'r2' : 'r1'
      if (outcome === 'other part') fake.partId = 'different'
      const next = await send(3, review)
      expect(next?.reviewing).toBe(true)
      expect(next?.intent).toBeUndefined()
      expect(next?.referenceImages).toBeUndefined()
      if (outcome !== 'published') {
        expect(next?.reviewImages).toBeUndefined()
        expect(next?.reviewProposal?.images).toEqual([])
        return
      }
      expect(next?.reviewImages?.images).toEqual(approved?.confirmedImages)
      expect(next?.reviewProposal?.images).toEqual(approved?.confirmedImages)
      expect(contextTexts(session).at(-1)).toContain('可用编号 1,2,3,4,5,6,7')
      expect((await send(4, rows))?.confirmedImages).toEqual(approved?.confirmedImages)
      const second = ToolCallId('second')
      session.append('tool/call', { ...call, turn: 4, callId: second, arguments: '{"action":"publish","run":"run2"}' })
      const result = createToolResultMessage({ callId: second, isError: false, content: [{ type: 'text',
        text: '{"path":"builds/run2","revision":"r2","constraintReview":{"revision":"r2","accepted":false}}' }] })
      session.append('tool/result', { turn: 4, step: 3, message: result }, { surfaceOp: 'append' })
      fake.revision = 'r2'
      await send(5, '说明现状')
      const fresh = photo('c')
      const mixed = await send(6, review, fresh)
      expect(mixed?.reviewImages?.images).toEqual(approved?.confirmedImages)
      expect(mixed?.reviewProposal?.images.map(image => image.attachmentId)).toEqual([
        fresh.attachment.attachmentId, uploads[0]!.attachment.attachmentId])
      expect(mixed?.reviewProposal?.rows).toEqual(['【参考】照片2 · 曲面过渡【附图2 左上起 X10% Y20%】'])
      expect(contextTexts(session).at(-1)).toContain('confirmed 原号→提案号：1→2')
      expect(mixed?.intent).toBeUndefined()
    })

  it.each([
    ['notebook', true], ['notebook running', false], ['notebook mismatch', false],
    ['incomplete review', true], ['ordinary edit', true], ['unbound edit', false],
    ['other part', false], ['external base', false], ['dirty base', false], ['external head', false], ['source changed', false],
  ] as const)('checks the publication and its original binding before carrying image evidence (%s)', async (kind, allowed) => {
    const { fake, session, send, review, confirm, overall, replacement } = await photoSession()
    await send(1, review, overall)
    const approved = await send(2, confirm.replace('附图2', '附图1'))
    const notebook = kind.startsWith('notebook')
    const turn = notebook || kind === 'incomplete review' ? 2 : 3
    if (kind === 'other part') fake.partId = 'other'
    if (kind === 'external base') fake.revision = 'external'
    if (kind === 'dirty base') fake.dirty = true
    if (kind === 'unbound edit') openMessageTurn(session, 3, 'Edit the part.')
    else if (turn === 3) await send(3, 'Edit the part.')
    if (kind === 'source changed' || kind === 'ordinary edit') {
      const callId = ToolCallId('source')
      session.append('tool/call', { turn, step: 1, callId, name: 'cad_part', arguments: '{"action":"source"}' })
      const revision = kind === 'source changed' ? 'external' : fake.revision
      const message = createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: JSON.stringify({ revision }) }] })
      session.append('tool/result', { turn, step: 1, message }, { surfaceOp: 'append' })
    }
    const callId = ToolCallId('publish')
    session.append('tool/call', { turn, step: 2, callId, name: 'cad_part',
      arguments: notebook ? '{"action":"publish_parametric"}' : '{"action":"publish","run":"job"}' })
    const receipt = notebook
      ? { id: 'job', state: kind === 'notebook running' ? 'running' : 'succeeded', revision: 'r8',
        constraintReview: { revision: kind === 'notebook mismatch' ? 'other' : 'r8' } }
      : { path: 'builds/job', revision: 'r8', ...(kind === 'incomplete review' && { constraintReview: { accepted: false } }) }
    const message = createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: JSON.stringify(receipt) }] })
    session.append('tool/result', { turn, step: 2, message }, { surfaceOp: 'append' })
    fake.partId = 'stable'
    fake.revision = kind === 'external head' ? 'external' : 'r8'
    fake.dirty = false
    const next = await send(turn + 1, review, replacement)
    expect(next?.reviewing).toBe(true)
    expect(next?.intent).toBeUndefined()
    expect(next?.reviewImages?.images).toEqual(allowed ? approved?.confirmedImages : undefined)
    expect(next?.reviewProposal?.images).toHaveLength(allowed ? 2 : 1)
    expect(next?.reviewProposal?.rows[0]?.includes('附图2')).toBe(allowed)
  })

  it.each(['verified', 'other run', 'ordinary status'])('recovers images after a repeated follow-up and interrupted publish (%s)', async (mode) => {
    const { session, send, overall, detail, review, confirm, fake } = await photoSession()
    await send(1, review, overall, detail)
    const accepted = await send(2, confirm)
    for (let turn = 3; turn <= 5; turn++) await send(turn, '继续核对')
    const publish = ToolCallId('interrupted')
    session.append('tool/call', { turn: 5, step: 1, callId: publish, name: 'cad_part', arguments: '{"action":"publish","run":"run1"}' })
    const error = createToolResultMessage({ callId: publish, isError: true, content: [{ type: 'text', text: 'reset' }] })
    session.append('tool/result', { turn: 5, step: 1, message: error }, { surfaceOp: 'append' })
    const callId = ToolCallId('retry')
    session.append('tool/call', { turn: 5, step: 2, callId, name: 'cad_part', arguments: '{"action":"status","run":"run1"}' })
    const receipt = { id: mode === 'other run' ? 'run2' : 'run1', publishedRevision: 'r8',
      ...(mode !== 'ordinary status' && { constraintReview: { accepted: false } }) }
    const message = createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: JSON.stringify(receipt) }] })
    session.append('tool/result', { turn: 5, step: 2, message }, { surfaceOp: 'append' })
    fake.revision = 'r8'
    const restored = await send(6, review)
    expect(restored?.reviewImages?.images).toEqual(mode === 'verified' ? accepted?.confirmedImages : undefined)
  })

  it('binds only admitted images from the matching analysis and keeps original indices through edits', async () => {
    const { fake, ctx, agent, session, send, review, confirm, overall, detail, replacement } = await photoSession()
    const file: FileBlock = { type: 'file', attachment: { name: 'part.step', bytes: 3, attachmentId: overall.attachment.attachmentId } }
    const images = [overall, detail].map(block => ({ ...block.attachment, access: 'inline-only' }))
    expect((await send(1, review, overall, file, detail))?.referenceImages).toEqual(images)
    expect(contextTexts(session).at(-1)).toMatch(/reference_image.*current.*2 张.*confirmed.*0 张.*imageIndex.*region/)
    expect(contextTexts(session).at(-1)).toMatch(/分件和端点.*compareIndex.*同组另一全景/)
    expect(contextTexts(session).at(-1)).toMatch(/viewSet="detail".*JSON 字符串.*bbox_mm.*height.*viewAngle/)
    expect(contextTexts(session).at(-1)).toMatch(/surface_sample.*available.*unknown.*不计数值验收/)
    const scope = await send(2, confirm)
    expect(scope?.referenceImages).toBeUndefined()
    expect(scope?.confirmedImages).toEqual(images)
    expect(contextTexts(session).at(-1)).toMatch(/confirmed.*2 张.*可用编号 1,2/)
    expect(contextTexts(session).at(-1)).toContain('candidate_views')
    expect(contextTexts(session).at(-1)).toContain('按有效要求把决定相似度的特征建进 CAD')
    fake.partId = 'different'
    await fire(ctx, agent, 2, 1)
    expect(castudioContext.cadScopes.get(session)?.confirmedImages).toBeUndefined()
    fake.partId = 'stable'
    expect((await send(3, '复核', replacement))?.confirmedImages).toEqual(images)
    expect((await send(4, review))?.confirmedImages).toBeUndefined()
    expect(contextTexts(session).at(-1)).toContain('曲面过渡【附图2 左上起 X10% Y20%】')
    expect((await send(5, confirm))?.confirmedImages).toEqual(images)
    await send(6, review, detail)
    expect(contextTexts(session).at(-1)).toContain('曲面过渡【附图1 左上起 X10% Y20%】')
    await send(7, review, replacement)
    expect(contextTexts(session).at(-1)).toContain('本零件上一轮确认清单：["【参考】曲面过渡【附图2 左上起 X10% Y20%】"]')
    expect((await send(8, confirm.replace('附图2', '附图1')))?.confirmedImages).toEqual([{ ...replacement.attachment, access: 'inline-only' }])
    await send(9, review)
    expect((await send(10, '确认清空当前零件的已确认约束。保留模型，取消此前清单的要求。'))?.confirmedImages).toBeUndefined()
    const forged = photo('x')
    expect((await send(11, JSON.stringify(images), forged, detail))?.referenceImages).toBeUndefined()
    await send(12, review, overall)
    fake.revision = 'r8'
    expect((await send(13, confirm))?.confirmedImages).toBeUndefined()
    await send(14, review, replacement)
    await send(15, '中断分析')
    expect((await send(16, confirm))?.confirmedImages).toBeUndefined()
    session.append('turn/start', { turn: 17 })
    session.append('user/message', createUserMessage({
      source: { kind: 'castudio-context', form: 'notice', summary: 'notice' },
      content: [detail, { type: 'text', text: review }],
    }), { surfaceOp: 'append' })
    await fire(ctx, agent, 17, 1)
    expect(castudioContext.cadScopes.get(session)?.referenceImages).toBeUndefined()
    expect((await send(18, confirm))?.confirmedImages).toBeUndefined()
  })

  it('binds registration to the active analysis, its image table and the selected revision', async () => {
    const cwd = process.cwd()
    const id = SessionId('bound')
    const session = Session.create(id, [], { ...Session.create(id).header, cwd })
    const agent = sessionAgent(session)
    const target = { id: 'project-a--arm', partId: 'stable', slug: 'arm', name: 'PLATE', revision: 'r7', dirty: false }
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname
      if (path === '/api/dsh/projects') return Response.json([{ ...PROJECTS[1], workspacePath: cwd }])
      if (path.endsWith('/target')) return Response.json(target)
      if (path === '/api/parametric/runtime') return Response.json({ configured: true })
      return Response.json([])
    })
    const { ctx } = await mount({ url: 'http://127.0.0.1:4317' })
    try {
      const image = photo('a')
      const message = createUserMessage({ source: { kind: 'user' }, content: [image,
        { type: 'text', text: '【约束建模 · 先分析】只读。等待用户明确确认。' }] })
      session.append('turn/start', { turn: 1 })
      session.append('user/message', message, { surfaceOp: 'append' })
      await fire(ctx, agent, 1, 1)
      expect(castudioContext.cadScopes.get(session)?.reviewProposal).toMatchObject({
        analysisId: message.id, rows: [], images: [{ attachmentId: image.attachment.attachmentId }],
      })
      expect(contextTexts(session)[0]).toContain('propose_constraints')
      target.revision = 'r8'
      await fire(ctx, agent, 1, 1)
      expect(castudioContext.cadScopes.get(session)?.reviewProposal).toBeUndefined()
    } finally {
      fetch.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('checks queued and steered instructions before the agent commits them', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    const id = SessionId('bound')
    const session = Session.create(id, [], { ...Session.create(id).header, cwd })
    const agent = sessionAgent(session)
    session.append('turn/start', { turn:1 })
    const send = async (step:number,text:string) => {
      const messages = [createUserMessage({ content:[{ type:'text',text }],source:{ kind:'user' } })]
      const decision = await agentEvents(ctx, agent).waterfall('agent/pre-step',
        { modelSelection:{ provider:'mock',model:'mock' },messages,turn:1,step,signal:SIGNAL },
        async () => ({ kind:'enter' as const,messages }))
      if (decision.kind==='enter') for(const message of decision.messages)
        session.append('user/message',message,{ surfaceOp:'append' })
      return castudioContext.cadScopes.get(session)
    }
    const review = '【约束建模 · 先分析】本轮只读。等待用户明确确认。'
    const confirm = '已确认的建模要求（仅以下条目，附图作为参考）：\n• 孔径 12 mm\n缺失、冲突或无法辨读的关键尺寸先询问，不自行增加约束或公差。'
    expect((await send(1,review))?.reviewing).toBe(true)
    expect(await send(2,confirm)).toMatchObject({ reviewing:false,confirmed:['孔径 12 mm'] })
    expect(castudioContext.cadScopes.get(session)?.pending?.stage).toBe('建模')
    const confirmedText = contextTexts(session).at(-1)
    expect(confirmedText).toContain('当前唯一有效的确认清单')
    expect(confirmedText).toMatch(/新要求与仍有效的确认项冲突.*请用户修订和重新确认该项.*确认前不按新值修改或发布/)
    expect(confirmedText).not.toContain('按有效要求把决定相似度的特征建进 CAD')
    expect(confirmedText).not.toContain('propose_constraints')
    expect(confirmedText).not.toMatch(/reference_image|candidate_views|surface_sample|剖面箭头|附图坐标/)
    expect(confirmedText).toContain('section 仅测量，省略 depths、target、tolerance 和 annotation')
    expect(confirmedText).toContain('剖面实测不代替数值验收')
    expect(confirmedText).toContain('未写 ± 的确认行按标称值判定，其余缺公差不判通过')
    expect(confirmedText).toContain('只有 accepted 为真才能说约束验收通过')
    await fire(ctx, agent, 2, 1)
    expect(castudioContext.cadScopes.get(session)?.pending).toBeUndefined()
    expect(castudioContext.cadScopes.get(session)?.confirmed).toEqual(['孔径 12 mm'])
    expect((await send(3,review))?.reviewing).toBe(true)
    expect((await send(4,'可以'))?.reviewing).toBe(true)
    expect((await send(5,confirm))?.reviewing).toBe(true)
    await send(6,review)
    expect(await send(7,'确认清空当前零件的已确认约束。保留模型，取消此前清单的要求。'))
      .toMatchObject({ reviewing:false,confirmed:[],withdrawn:['孔径 12 mm'] })
    expect(castudioContext.cadScopes.get(session)?.pending).toBeUndefined()
  })
  it('offers independent creation for unpublished references while respecting review and stale pins', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    const id = SessionId('unbound')
    const read = async (text: string) => {
      const session = Session.create(id, [], { ...Session.create(id).header, cwd })
      openMessageTurn(session, 1, text)
      await fire(ctx, sessionAgent(session), 1, 1)
      return castudioContext.cadScopes.get(session)
    }
    const pin = { projectId: 'project-a', sessionId: id, partId: 'id', part: 'ref', revision: null }
    const request = '<cad-reference>' + JSON.stringify(pin) + '</cad-reference>按图建模'
    expect(await read(request)).toMatchObject({ target: null, canCreate: true, reviewing: false })
    expect(await read(request + '【约束建模 · 先分析】只读。等待用户明确确认。'))
      .toMatchObject({ canCreate: true, reviewing: true, creationAnalysisId: expect.any(String) })
    expect((await read(request + '<cad-part>{}</cad-part>'))?.canCreate).toBe(false)
    expect((await read(request + '<cad-reference>'))?.canCreate).toBe(false)
  })
  it('blocks restored read-only references to the live target until a corrected message arrives', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    const id = SessionId('bound')
    const pin = { sessionId: id, projectId: 'project-a', part: 'arm', partId: 'stable', revision: 'r7' }
    const target = '<cad-part>' + JSON.stringify(pin) + '</cad-part>'
    const reference = '<cad-reference>' + JSON.stringify({ ...pin, part: 'old-name', revision: 'r1' }) + '</cad-reference>'
    const other = '<cad-reference>' + JSON.stringify({ ...pin, part: 'hub', partId: 'other' }) + '</cad-reference>'
    for (const [text, reason] of [
      [reference, 'overlap'], [target + other + reference, 'overlap'], [target + reference.replace('"r1"', 'null'), 'overlap'],
      [target + '</cad-reference>', 'invalid'], [target + other + '</cad-reference>', 'invalid'],
      [target + '<cad-reference', 'invalid'], [target + '<cad-reference>{}</cad-reference>', 'invalid'],
      [target + other + '<cad-part>', 'invalid'],
    ] as const) {
      const log = Session.create(id, [], { ...Session.create(id).header, cwd })
      openMessageTurn(log, 1, text)
      const session = Session.create(id, log.snapshotEvents(), log.header)
      const agent = sessionAgent(session)
      await fire(ctx, agent, 1, 1)
      expect(castudioContext.cadScopes.get(session)).toMatchObject({ target: null, canCreate: false, referenceBlock: reason })
      expect(contextTexts(session)[0]).toContain(reason === 'overlap' ? 'remove that @ reference' : 'reinsert the affected chips')
      openMessageTurn(session, 2, target + other + '<cad-selection>' + JSON.stringify(pin) + '</cad-selection>')
      await fire(ctx, agent, 2, 1)
      expect(castudioContext.cadScopes.get(session)).toMatchObject({ target: { partId: 'stable' }, references: [{ partId: 'other' }] })
      expect(castudioContext.cadScopes.get(session)?.referenceBlock).toBeUndefined()
    }
  })

  it('keeps multiple references separate from the write target and rejects foreign pins', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    const id = SessionId('bound')
    const pins = ['hub', 'shaft'].map(part => ({ part, partId: part, revision: 'v1' }))
    for (const projectId of ['project-a', 'other']) {
      const session = Session.create(id, [], { ...Session.create(id).header, cwd })
      openMessageTurn(session, 1, pins.map(pin => '<cad-reference>' + JSON.stringify({ ...pin, sessionId: id, projectId }) + '</cad-reference>').join(' '))
      await fire(ctx, sessionAgent(session), 1, 1)
      const scope = castudioContext.cadScopes.get(session)
      expect(scope?.references).toEqual(projectId === 'project-a' ? pins : [])
      expect(scope?.target?.partId).toBe(projectId === 'project-a' ? 'stable' : undefined)
      if (projectId === 'project-a') {
        expect(contextTexts(session)[0]).toContain('仅对已发布引用用 cad_part action=reference，reference 传 partId')
        expect(contextTexts(session)[0]).toContain('source 和 build 只操作写入目标，省略 reference')
      }
    }
  })
  it.each(['ordinary', 'review'])('grounds asymmetric details in the source and current build in %s mode', async (mode) => {
    const { session, send, review, overall } = await photoSession()
    await send(1, mode === 'review' ? review : '按工程图标注的尺寸建模', overall)
    expect(castudioContext.cadScopes.get(session)?.reviewing).toBe(mode === 'review')
    const text = contextTexts(session)[0]!
    expect(text).toContain('左右按引用图号、相机视向或点选定位，不默认 ±X')
    expect(text).toMatch(/谁独立、谁连接谁、哪些随动.*组件间净距与自身跨度/)
    expect(text).toMatch(/支持时优先 model\.group.*否则用 model\.compound.*名称不保证对应 STEP 实体/)
    expect(text).toMatch(/保留用户指代原词.*只读比对只报差异，不改清单或模型/)
    expect(text).toMatch(/新视角冲突.*纠正旧推断.*从哪面看，先信用户.*锁定项照做/)
    expect(text).toMatch(/保留其余角色、手调值和外观.*一问区分方案/)
    expect(text).toMatch(/工程图、照片或产品渲染图.*复刻对象与风格借鉴.*特写.*同一零件.*透视.*禁止按像素/)
    expect(text).toMatch(/截面.*曲线轮廓.*过渡.*独立小件.*有无、数量、形状、凸凹、连接和可见性.*未知，不判缺失/)
    expect(text).toMatch(/同一零件全貌与局部.*未核实.*不自动判定或阻止发布/)
    expect(text).toMatch(/profile.*独立法向依据.*normal_angle.*不能证明整段相切或曲率连续/)
    expect(text).toMatch(/用户明示的数量、贯通、保持不变和位置要求.*基准与方向.*只对相符的件执行并告诉用户/)
    expect(text).toContain('“可见 N 个”，作为【参考】，并在写代码前登记到 readings 供自动对照，分清近侧远侧和长件短件，不推算总数')
    expect(text).not.toContain('数量、贯通、对称、居中和共线等写成【参考】')
    expect(text.includes('propose_constraints')).toBe(mode === 'review')
    expect(text).toMatch(/已发布件.*features.*models.*省略 run，不传 revision.*不为看图发布/)
    expect(text).toContain('viewSet="detail"')
    expect(text).toContain('不从风格参考或透视照片推定尺度')
    expect(text).toContain('单张图只描述可见形态，不能据此断定精确曲面类型、隐藏深度或是否贯通。')
    expect(text.includes('直接采用清晰、单位和对应特征明确且无冲突的尺寸与公差，无需再次确认')).toBe(mode === 'ordinary')
    expect(text.includes('可辨标注仅作候选，执行时只用用户确认并保留的条目')).toBe(mode === 'review')
    expect(text).not.toMatch(/确认后使用|不能用参考图当数值依据/)
    for (const rule of ['剖面箭头', '用另一视图排除深度和朝向歧义', '折向和厚度连续性'])
      expect(text).toContain(rule)
    expect(text).toContain('图面向右 × 图面向上指向观察者')
    expect(text).toMatch(/从背面看，左右次序反转.*单一侧视.*隐藏方向或对称/)
    expect(text).toMatch(/区分镜像方案的基准.*位置.*形态.*投影相接不证明接触/)
    expect(text).toContain(mode === 'review' ? '判定镜像或设计关键定位所需的基准关系不计入两条上限' : '普通模式按用户明确给出的要求执行，不主动添加确认表')
    expect(text).toMatch(new RegExp([
      String.raw`发布前.*action="candidate_views".*run 和 stepPath.*primary.*opposite.*sha256.*front \+X\/\+Z.*back −X\/\+Z`,
      String.raw`旧视口.*不翻转整个装配`,
    ].join('.*')))
    expect(text).toContain('{kind:"side",a:datumFace,b:featureFace,direction:[x,y,z]}')
    expect(text).toMatch(/投影范围中点之差 B−A，负左正右.*不证明意图或可见性.*alignment.*profile.*省略 target、tolerance、annotation/)
    expect(text).toContain('纯测量不填 inspectionRun。unknown 或 pending 不算通过')
  })
  it('reintroduces the selected CAD revision when restored history has compacted the reading', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    const id = SessionId('bound')
    const log = Session.create(id, [], { ...Session.create(id).header, cwd })
    openMessageTurn(log, 1)
    await fire(ctx, sessionAgent(log), 1, 1)
    const node = log.surface.nodes.at(-1)!
    log.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }],
    }), { surfaceOp: { op: 'replace', startSeq: node, endSeq: node }, sourceEventSeqs: [node] })
    const session = Session.create(id, log.snapshotEvents(), log.header)
    await fire(ctx, sessionAgent(session), 2, 1)
    expect(contextTexts(session)).toHaveLength(2)
    expect(contextTexts(session)[1]).toContain('"revision":"r7"')
    expect(contextTexts(session)[1]).toMatch(/cad_part action=source.*action=build.*expectedSourceHash.*完整 candidate/)
  })

  it('validates the complete target marker against the live revision on session restore', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    const id = SessionId('bound')
    const pin = JSON.stringify({ projectId: 'project-a', sessionId: id, part: 'arm', partId: 'stable', revision: 'r7' })
    const marker = '<cad-part>' + pin + '</cad-part>'
    const restore = async (text: string) => {
      const log = Session.create(id, [], { ...Session.create(id).header, cwd })
      openMessageTurn(log, 1, text)
      const session = Session.create(id, log.snapshotEvents(), log.header)
      await fire(ctx, sessionAgent(session), 1, 1)
      return castudioContext.cadScopes.get(session)
    }
    expect((await restore(marker))?.target?.revision).toBe('r7')
    for (const text of ['<cad-part>' + pin, marker + '<cad-part>', marker + marker])
      expect(await restore(text)).toMatchObject({ target: null, canCreate: false })
    fake.revision = 'r8'
    expect(await restore(marker)).toMatchObject({ target: null, canCreate: false })
  })

  it('directs a notebook change to the current editor and exact cell', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    fake.primarySource = 'parametric/plate.py'
    const id = SessionId('bound')
    const session = Session.create(id, [], { ...Session.create(id).header, cwd })
    openMessageTurn(session, 1, '修改孔径')
    await fire(ctx, sessionAgent(session), 1, 1)
    expect(contextTexts(session)[0]).toMatch(/cad_part action=parametric.*cells.*edit_cell.*run_cells.*publish_parametric/)
    expect(contextTexts(session)[0]).not.toContain('获准修改已有 Python 入口')
  })

  it('prioritizes quoted regions without authorizing edits to their origin part', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    const id = SessionId('bound')
    const session = Session.create(id, [], { ...Session.create(id).header, cwd })
    openMessageTurn(session, 1, '调整这里 <cad-selection>{"selection":{"partId":"foreign","revision":"r2"}}</cad-selection>')
    await fire(ctx, sessionAgent(session), 1, 1)
    expect(contextTexts(session)[0]).toContain('局部修改优先处理引用范围')
    expect(castudioContext.cadScopes.get(session)?.target?.partId).toBe('stable')
    const shell = { method: 'edge-connected', mesh: 0, meshIndex: 1, seedFace: 5, faceCount: 7, localBoundsMm: [0, 0, 0, 10, 40, 70], localPointMm: [1, 2, 0] }
    expect(castudioContext.describeBody(shell)).toContain('"seedFace":5')
    expect(castudioContext.describeBody({ ...shell, localPointMm: [1, NaN, 0] })).toBeUndefined()
    expect(castudioContext.describeRegion({ groups: [{ excerpt: 'private', faces: [{ surface: 'cylinder', inward: false }] }] })).not.toContain('private')
    expect(castudioContext.describeRegion({ groups: [{ faces: [{ surface: 'cylinder', inward: false }] }] })).toContain('"inward":false')
  })

  it('limits a CAD session to the workspace and selected revision, excluding other clients', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const cwd = process.cwd()
    fake.body = PROJECTS.map(row => row.id === 'project-a' ? { ...row, workspacePath: cwd } : row)
    const id = SessionId('bound')
    const session = Session.create(id, [], { ...Session.create(id).header, cwd })
    openMessageTurn(session, 1, '说明安装方向\n【约束建模 · 先分析】本轮只读。等待用户明确确认。')
    await fire(ctx, sessionAgent(session), 1, 1)
    expect(castudioContext.cadScopes.get(session)?.reviewing).toBe(true)
    expect(contextTexts(session)[0]).toContain('"revision":"r7"')
    expect(contextTexts(session)[0]).toContain('用 cad_part build 只传 source 重建')
    expect(contextTexts(session)[0]).toContain('数值相同的独立尺寸保持独立')
    expect(contextTexts(session)[0]).toContain('用用户的语言按设计用途简明命名输入、特征和工作平面')
    expect(contextTexts(session)[0]).toContain('必要时注明基准或方向')
    expect(contextTexts(session)[0]).toContain('cad.Workplane(label=')
    expect(contextTexts(session)[0]).toContain('不能据此推算实体实例数或证明 CATIA 联动')
    expect(contextTexts(session)[0]).not.toMatch(/2 到 6 个字|不写单位、方向说明|每个独立尺寸都写|0\.5 到 2 倍|简单件也先拆成/)
    expect(contextTexts(session)[0]).toContain('否则用 # ui: number(unit="mm", label="名称")')
    expect(contextTexts(session)[0]).toContain('parameterEvidence 和关联节点')
    expect(contextTexts(session)[0]).toContain('localUseCount 对映射、仅依赖或未追踪节点去重')
    expect(contextTexts(session)[0]).toContain('列全影响步骤前，沿用同一修订和参数查询，将 nextFeatureOffset 原样传给 featureOffset，直到不再返回。truncated 时说明遗漏。controlAnalysis 缺失或为 unknown 时不能排除其他用途，不能据此断言无影响。')
    expect(contextTexts(session)[0]).toContain('.coserve/skills/castudio/references/catpart-receipts.md')
    expect(contextTexts(session)[0]).toContain('cad_part design 的 parameterLabel 只用源码原始标签，不用通配符、界面自动翻译或自动加空格的名称。按 selectedParameter 追踪。标签不明或重复时，先从所选发布版本核实源码参数名，不猜、不改。')
    expect(contextTexts(session)[0]).toContain('一行可驱动多个实例')
    expect(contextTexts(session)[0]).toContain('操作前紧邻写 # ---- feature: 用途 ----')
    expect(contextTexts(session)[0]).toContain('directHeading=true 表示该操作直接声明了标题')
    expect(contextTexts(session)[0]).toContain('循环和阵列中也保留引用。保留具名工程参数和原式，分母沿用实际参数表达式，不把用户给的舍入值猜成分数。')
    expect(contextTexts(session)[0]).toContain('hasUntracedUse')
    expect(contextTexts(session)[0]).toContain('designFeedback.parameterGaps 仅提示参数追踪缺口，不阻止发布')
    expect(contextTexts(session)[0]).toContain('最多列六条示例，同一参数可同时有 dependencyOnly（路径已知，缺少尺寸映射）和 untraced（无可靠路径）')
    expect(contextTexts(session)[0]).toContain('仅当缺口影响本次修改时，按示例的 parameter、featureId 和可用的 path 核对对应源码')
    expect(contextTexts(session)[0]).toContain('保留设计意图和非线性关系，不因数值相同合并参数')
    expect(contextTexts(session)[0]).toContain('无论有无提示，都不能据此判断参数相等、独立或在 CATIA 中联动')
    expect(contextTexts(session)[0]).toContain('仅当共享参数的所有引用都应联动时，核对 cad_part features 中主入口的 parameterLinks，在 parameterEdit 中加上完整的 affectedLines')
    expect(contextTexts(session)[0]).toContain('已发布入口默认沿用原引擎')
    expect(contextTexts(session)[0]).toContain('源码冲突只重读核对一次')
    expect(contextTexts(session)[0]).toContain('不让用户编辑源码或手动构建')
    expect(contextTexts(session)[0]).not.toMatch(/candidate_views|剖面箭头|附图坐标/)
    expect(contextTexts(session)[0]).toContain('propose_constraints')
    for (const rule of ['不要主动附加软件格式或原生特征树免责声明',
      '数值约束和参考约束都须用户明确确认，二者均可选', '不为参考关系索要精确尺寸',
      '禁止用候选模型反填', 'annotation', 'section 仅测量，省略 depths', 'normal_angle', '不外推全曲面'])
      expect(contextTexts(session)[0]).toContain(rule)
    expect(contextTexts(session)[0]).not.toContain('Bracket')
  })
  it('injects the CAStudio project list on the first step of a turn', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('first'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    expect(fake.projectsRequests).toBe(1)
    expect(fake.runtimeRequests).toBe(1)
    expect(contextTexts(session)).toEqual([
      'CAStudio CAD service (turn 1):\n'
      + 'A local CAStudio CAD service is running at ' + fake.url + '. '
      + 'It manages these CAD projects:\n'
      + '- "Enclosure" — id project-a, workspace D:\\studio\\projects\\project-a\\workspace; '
      + 'CAD skill guide: D:\\studio\\projects\\project-a\\workspace\\.coserve\\skills\\castudio\\SKILL.md\n'
      + '- "Bracket" — id project-b, workspace D:\\studio\\projects\\project-b\\workspace; '
      + 'CAD skill guide: D:\\studio\\projects\\project-b\\workspace\\.coserve\\skills\\castudio\\SKILL.md\n'
      + 'This conversation is not in a CAD project, so CAD work here is read only: you may read published project files, '
      + 'but do not build, publish, edit parameters, run simulations, or write project files, and do not call the service API. '
      + 'When the user asks to design, model, modify, or simulate a part, ask them in one short sentence to pick a project '
      + 'in the project menu above the message box, or create one with 新建项目 in the CAD workbench, and then send the request again.'
      + ' The parametric CAD environment is installed.',
    ])
    const event = session.snapshotEvents().at(-1)
    if (event?.type !== 'user/message') throw new Error('missing castudio context')
    expect(event.data.source).toMatchObject({
      kind: 'castudio-context',
      form: 'snapshot',
      sections: [{ name: 'castudio-context' }],
    })
    expect(event.surfaceOp).toBe('append')
  })

  it('does not run on later steps of a turn', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('later-step'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 2)

    expect(fake.projectsRequests + fake.viewportsRequests + fake.runtimeRequests).toBe(0)
    expect(contextTexts(session)).toHaveLength(0)
  })

  it('re-injects a new turn only when the project set changed', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('change'))
    const agent = sessionAgent(session)

    openMessageTurn(session, 1)
    await fire(ctx, agent, 1, 1)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Same projects reordered by the service: suppressed.
    fake.body = [...PROJECTS].reverse()
    openMessageTurn(session, 2)
    await fire(ctx, agent, 2, 1)
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    expect(contextTexts(session)).toHaveLength(1)

    // A renamed project on turn 3: re-injected.
    fake.body = PROJECTS.map(project => project.id === 'project-a'
      ? { ...project, name: 'Enclosure v2' }
      : project)
    openMessageTurn(session, 3)
    await fire(ctx, agent, 3, 1)

    const texts = contextTexts(session)
    expect(texts).toHaveLength(2)
    expect(texts[1]).toContain('CAStudio CAD service (turn 3):')
    expect(texts[1]).toContain('"Enclosure v2"')
  })

  it('honors a positive refresh interval between injections', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url, refreshIntervalMs: 10_000 })
    const session = Session.create(SessionId('interval'))
    const agent = sessionAgent(session)

    openMessageTurn(session, 1)
    await fire(ctx, agent, 1, 1)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Changed state but inside the interval: suppressed, and never queried.
    fake.body = [...PROJECTS, {
      id: 'project-c',
      name: 'Flange',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-04T00:00:00.000Z',
      workspacePath: 'D:\\studio\\projects\\project-c\\workspace',
    }]
    vi.setSystemTime(5_000)
    openMessageTurn(session, 2)
    await fire(ctx, agent, 2, 1)
    expect(contextTexts(session)).toHaveLength(1)
    expect(fake.projectsRequests).toBe(1)

    // Past the interval: queried and re-injected.
    vi.setSystemTime(12_000)
    openMessageTurn(session, 3)
    await fire(ctx, agent, 3, 1)
    expect(contextTexts(session)).toHaveLength(2)
    expect(fake.projectsRequests).toBe(2)
  })

  it('bounds the project list and summarizes the remainder', async () => {
    const fake = await fakeCastudio()
    fake.body = Array.from({ length: 25 }, (_, index) => ({
      id: `p-${String(index).padStart(2, '0')}`,
      name: `Part ${index}`,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      workspacePath: `D:\\studio\\p-${index}\\workspace`,
    }))
    const { ctx } = await mount({ url: fake.url, maxProjects: 5 })
    const session = Session.create(SessionId('bounded'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    const [text] = contextTexts(session)
    expect(text).toContain('"Part 0"')
    expect(text).toContain('"Part 4"')
    expect(text).not.toContain('"Part 5"')
    expect(text).toContain('…and 20 more projects')
  })

  it('joins the skill guide path with the separator of a POSIX workspace path', async () => {
    const fake = await fakeCastudio()
    fake.body = [{ ...PROJECTS[0], workspacePath: '/Users/me/.coserve/castudio/projects/project-b/workspace/' }]
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('posix'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    expect(contextTexts(session)[0]).toContain('CAD skill guide: /Users/me/.coserve/castudio/projects/project-b/workspace/.coserve/skills/castudio/SKILL.md\n')
  })

  it('reports a reachable service with no projects', async () => {
    const fake = await fakeCastudio()
    fake.body = []
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('empty'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    const [text] = contextTexts(session)
    expect(text).toContain('It manages no CAD projects yet.')
    expect(text).not.toContain('It manages these CAD projects:')
  })

  it('appends a stable workbench summary for each connected viewport', async () => {
    const fake = await fakeCastudio()
    fake.viewportsBody = [
      // Served newest-first by the service; the reading sorts by project id.
      { ...VIEWPORTS[0]!, id: 'project-b', name: 'Bracket', state: { ...VIEWPORT_STATE, workspace: 'parametric' } },
      VIEWPORTS[0]!,
    ]
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('workbenches'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    const [text] = contextTexts(session)
    expect(fake.viewportsRequests).toBe(1)
    expect(text).toContain('The user currently has these CAD workbenches open:')
    const enclosure = text!.indexOf('"Enclosure" — id project-a')
    const bracket = text!.indexOf('"Bracket" — id project-b')
    expect(enclosure).toBeGreaterThan(-1)
    expect(bracket).toBeGreaterThan(enclosure)
    expect(text).toContain('"Enclosure" — id project-a, tab: model preview')
    expect(text).toContain('tab: parametric modeling')
    // The reading lists only this session's own workbenches, so the page's instance id tells the model nothing.
    expect(text).not.toContain('instance')
    expect(text).toContain('Model: demonstration geometry — loaded')
    expect(text).toContain('Meshes: 2 total, 1 hidden')
    expect(text).not.toContain('Parts:')
    // A page that reports no part is the legacy default part at the workspace root.
    expect(text).toContain('Project / Part: "Enclosure" / "default" (default) — part files are in the workspace root; model paths are relative to it')
    expect(text).toContain('Selection: "底座" (mesh-a)')
    expect(text).toContain('View: orthographic projection; section at 40%; explode 30; face selection mode')
    expect(text).toContain('You can inspect and operate this workbench with the cad_workbench tool.')
    // Volatile wire fields never reach the model-facing summary.
    expect(text).not.toContain('position')
    expect(text).not.toContain('11,-22,33')
    expect(text).not.toContain('ageMs')
    expect(text).not.toContain('mesh-b')
  })

  it('re-injects only when the stable workbench summary changes', async () => {
    const fake = await fakeCastudio()
    fake.viewportsBody = VIEWPORTS
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('workbench-dedupe'))
    const agent = sessionAgent(session)

    openMessageTurn(session, 1)
    await fire(ctx, agent, 1, 1)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // New report age and camera pose are volatile: the summary is unchanged.
    fake.viewportsBody = [{
      ...VIEWPORTS[0]!,
      ageMs: 9_999,
      state: { ...VIEWPORT_STATE, camera: { position: [1, 2, 3], target: [4, 5, 6], projection: 'orthographic' } },
    }]
    openMessageTurn(session, 2)
    await fire(ctx, agent, 2, 1)
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    expect(contextTexts(session)).toHaveLength(1)

    // A selection change is stable state: re-injected on the next turn.
    fake.viewportsBody = [{
      ...VIEWPORTS[0]!,
      state: { ...VIEWPORT_STATE, selection: { meshId: 'mesh-b', name: '螺栓 01', bounds: [0, 0, 0, 1, 1, 1], triangles: 36 } },
    }]
    openMessageTurn(session, 3)
    await fire(ctx, agent, 3, 1)

    const texts = contextTexts(session)
    expect(texts).toHaveLength(2)
    expect(texts[1]).toContain('CAStudio CAD service (turn 3):')
    expect(texts[1]).toContain('Selection: "螺栓 01" (mesh-b)')
  })

  it('names the part the viewer shows and re-injects when the part changes', async () => {
    const fake = await fakeCastudio()
    fake.viewportsBody = [{ ...VIEWPORTS[0]!, state: { ...VIEWPORT_STATE, part: { slug: 'housing', name: 'Housing' } } }]
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('part-switch'))
    const agent = sessionAgent(session)

    openMessageTurn(session, 1)
    await fire(ctx, agent, 1, 1)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    fake.viewportsBody = [{ ...VIEWPORTS[0]!, state: { ...VIEWPORT_STATE, part: { slug: 'lid', name: 'Lid' } } }]
    openMessageTurn(session, 2)
    await fire(ctx, agent, 2, 1)

    const texts = contextTexts(session)
    expect(texts).toHaveLength(2)
    expect(texts[0]).toContain('Project / Part: "Enclosure" / "Housing" (housing) — part files are in parts/housing/ under the workspace root; model paths are relative to it')
    expect(texts[1]).toContain('Project / Part: "Enclosure" / "Lid" (lid) — part files are in parts/lid/ under the workspace root')
  })

  it('degrades to the project-only reading when a reported part is malformed', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('part-malformed'))
    const agent = sessionAgent(session)
    let turn = 0
    for (const part of [{ slug: 3, name: 'Housing' }, { slug: 'housing' }, null, 'housing']) {
      turn += 1
      fake.viewportsBody = [{ ...VIEWPORTS[0]!, state: { ...VIEWPORT_STATE, part } }]
      openMessageTurn(session, turn)
      await fire(ctx, agent, turn, 1)
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }

    const [text] = contextTexts(session)
    expect(contextTexts(session)).toHaveLength(1)
    expect(text).toContain('It manages these CAD projects:')
    expect(text).not.toContain('workbenches open')
  })

  it('degrades to the project-only reading when the workbench list fails', async () => {
    const fake = await fakeCastudio()
    fake.viewportsStatus = 503
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('workbench-down'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    const [text] = contextTexts(session)
    expect(text).toContain('It manages these CAD projects:')
    expect(text).not.toContain('workbenches open')
    expect(fake.projectsRequests).toBe(1)
  })

  it('degrades to the project-only reading when the workbench payload is malformed', async () => {
    const fake = await fakeCastudio()
    fake.viewportsBody = [{ id: 'project-a' }]
    const { ctx } = await mount({ url: fake.url })
    const warn = vi.spyOn(ctx.logger, 'warn')
    const session = Session.create(SessionId('workbench-malformed'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    const [text] = contextTexts(session)
    expect(text).toContain('It manages these CAD projects:')
    expect(text).not.toContain('workbenches open')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unexpected shape'))
  })

  it('warns that parametric edits need the optional CAD environment when unconfigured', async () => {
    const fake = await fakeCastudio()
    fake.runtimeBody = { configured: false }
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('parametric-down'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    const [text] = contextTexts(session)
    expect(fake.runtimeRequests).toBe(1)
    expect(text).toContain('The optional parametric CAD environment is not installed')
    expect(text).toContain('geometry, colour and material edits are unavailable until the user installs it')
    expect(text).toContain('Installing the CAD environment')
    expect(text).not.toContain('parametric CAD environment is installed')
  })

  it('re-injects when only the parametric runtime status flips', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('parametric-flip'))
    const agent = sessionAgent(session)

    openMessageTurn(session, 1)
    await fire(ctx, agent, 1, 1)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(contextTexts(session)).toHaveLength(1)

    // Same projects and workbenches, but the environment was uninstalled:
    // the status line is stable state, so the reading re-injects once.
    fake.runtimeBody = { configured: false }
    openMessageTurn(session, 2)
    await fire(ctx, agent, 2, 1)

    const texts = contextTexts(session)
    expect(texts).toHaveLength(2)
    expect(texts[1]).toContain('CAStudio CAD service (turn 2):')
    expect(texts[1]).toContain('optional parametric CAD environment is not installed')
  })

  it('degrades to a reading without the parametric line when the runtime probe fails', async () => {
    const fake = await fakeCastudio()
    fake.runtimeStatus = 404
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('parametric-404'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    const [text] = contextTexts(session)
    expect(text).toContain('It manages these CAD projects:')
    expect(text).toContain('CAD skill guide:')
    expect(text).not.toContain('parametric CAD environment')
  })

  it('degrades to a reading without the parametric line when the runtime payload is malformed', async () => {
    const fake = await fakeCastudio()
    fake.runtimeBody = { configured: 'yes' }
    const { ctx } = await mount({ url: fake.url })
    const warn = vi.spyOn(ctx.logger, 'warn')
    const session = Session.create(SessionId('parametric-malformed'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    const [text] = contextTexts(session)
    expect(text).toContain('It manages these CAD projects:')
    expect(text).not.toContain('parametric CAD environment')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unexpected shape'))
  })

  it('reads the service origin from COSERVE_CASTUDIO_URL when config omits url', async () => {
    const fake = await fakeCastudio()
    const previous = process.env['COSERVE_CASTUDIO_URL']
    process.env['COSERVE_CASTUDIO_URL'] = fake.url
    onTestFinished(() => {
      if (previous === undefined) delete process.env['COSERVE_CASTUDIO_URL']
      else process.env['COSERVE_CASTUDIO_URL'] = previous
    })
    const { ctx } = await mount()
    const session = Session.create(SessionId('env'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    expect(fake.projectsRequests).toBe(1)
    expect(contextTexts(session)).toHaveLength(1)
  })
})

describe('castudio-context no-op paths', () => {
  it('is a no-op when the service is unreachable', async () => {
    const fake = await fakeCastudio()
    const url = fake.url
    await fake.close()
    fakes.splice(fakes.indexOf(fake), 1)
    const { ctx } = await mount({ url })
    const session = Session.create(SessionId('down'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    expect(contextTexts(session)).toHaveLength(0)
  })

  it('is a no-op when the service answers non-OK', async () => {
    const fake = await fakeCastudio()
    fake.status = 503
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('non-ok'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    expect(contextTexts(session)).toHaveLength(0)
  })

  it('warns and injects nothing when the payload is not JSON', async () => {
    const fake = await fakeCastudio()
    fake.body = 'not json {'
    const { ctx } = await mount({ url: fake.url })
    const warn = vi.spyOn(ctx.logger, 'warn')
    const session = Session.create(SessionId('bad-json'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    expect(contextTexts(session)).toHaveLength(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not valid JSON'))
  })

  it('warns and injects nothing when a project row is malformed', async () => {
    const fake = await fakeCastudio()
    fake.body = [{ id: 'p-1', name: 'Part', workspacePath: 42 }]
    const { ctx } = await mount({ url: fake.url })
    const warn = vi.spyOn(ctx.logger, 'warn')
    const session = Session.create(SessionId('bad-shape'))
    openMessageTurn(session, 1)

    await fire(ctx, sessionAgent(session), 1, 1)

    expect(contextTexts(session)).toHaveLength(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unexpected shape'))
  })

  it('skips an already-aborted prompt submission', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('ordering'))
    const agent = sessionAgent(session)
    openMessageTurn(session, 1)

    const abort = new AbortController()
    abort.abort()
    await fire(ctx, agent, 1, 1, abort.signal)
    expect(contextTexts(session)).toHaveLength(0)

    await fire(ctx, agent, 1, 1)
    expect(contextTexts(session)).toHaveLength(1)
  })
})

describe('castudio-context prior-reading resilience', () => {
  it('treats a prior non-text plugin reading as absent and injects afresh', async () => {
    const fake = await fakeCastudio()
    const { ctx } = await mount({ url: fake.url })
    const session = Session.create(SessionId('prior-non-text'))
    const agent = sessionAgent(session)
    openMessageTurn(session, 1)
    session.append('user/message', createUserMessage({
      content: [{ type: 'reasoning', text: 'not a reading' }],
      source: { kind: 'castudio-context' },
    }), { surfaceOp: 'append' })

    await fire(ctx, agent, 1, 1)

    expect(contextTexts(session).at(-1)).toContain('CAStudio CAD service (turn 1):')
  })
})

describe('castudio-context configuration', () => {
  it('rejects a negative continuation budget', async () => {
    await expect(mount({ continuationBudget: -1 })).rejects.toThrow('continuationBudget')
  })

  it('rejects a non-URL service origin at plugin load', async () => {
    await expect(mount({ url: 'not a url' })).rejects.toThrow(/valid URL/)
  })

  it('rejects a non-http service origin at plugin load', async () => {
    await expect(mount({ url: 'ftp://127.0.0.1:4317' })).rejects.toThrow(/http or https/)
  })

  it('rejects a non-positive timeout at plugin load', async () => {
    await expect(mount({ url: 'http://127.0.0.1:1', timeoutMs: 0 })).rejects.toThrow(
      /timeoutMs must be a positive safe integer/,
    )
  })

  it('rejects a negative refresh interval at plugin load', async () => {
    await expect(mount({ url: 'http://127.0.0.1:1', refreshIntervalMs: -1 })).rejects.toThrow(
      /refreshIntervalMs must be a non-negative safe integer/,
    )
  })

  it('rejects a non-integer refresh interval at plugin load', async () => {
    await expect(mount({ url: 'http://127.0.0.1:1', refreshIntervalMs: 1.5 })).rejects.toThrow(
      /refreshIntervalMs must be a non-negative safe integer/,
    )
  })

  it('rejects a non-positive project bound at plugin load', async () => {
    await expect(mount({ url: 'http://127.0.0.1:1', maxProjects: 0 })).rejects.toThrow(
      /maxProjects must be a positive safe integer/,
    )
  })
})
