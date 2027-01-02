import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { cadScopes } from '@deepseek-ai/dsh-castudio-context'
import * as CadContext from '@deepseek-ai/dsh-castudio-context'
import { createUserMessage, ToolCallId, type FileBlock, type ImageBlock, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { MockAdapter, maxTokensResponse, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as ToolCastudio from '@deepseek-ai/dsh-tool-castudio'
import type { Config } from '@deepseek-ai/dsh-tool-castudio'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'

const SIGNAL = new AbortController().signal
const INSPECTION = '00000000-0000-4000-8000-000000000001'

const VIEWPORT_STATE = {
  workspace: 'model',
  model: { path: null, demo: true, status: 'ready' },
  meshes: [
    { id: 'mesh-a', name: '底座', visible: true, triangles: 120 },
    { id: 'mesh-b', name: '螺栓 01', visible: false, triangles: 36 },
    { id: 'mesh-c', name: '螺栓 01', visible: true, triangles: 36 },
  ],
  selection: { meshId: 'mesh-a', name: '底座', bounds: [0, 0, 0, 1, 1, 1], triangles: 120 },
  options: { edges: true, grid: true, ortho: false, section: 100, explode: 0, mode: 'component' },
  camera: { position: [1, 2, 3], target: [0, 0, 0], projection: 'perspective' },
}

const VIEWPORT = {
  id: 'project-a',
  name: 'Enclosure',
  workspacePath: 'D:\\studio\\projects\\project-a\\workspace',
  ageMs: 50,
  state: VIEWPORT_STATE,
}

interface RecordedRequest {
  method: string
  url: string
  body: unknown
}

/** A scriptable CAStudio stand-in on an ephemeral loopback port. */
class FakeCAStudio {
  server: Server
  url = ''
  viewportsBody: unknown = [VIEWPORT]
  viewportsStatus = 200
  stateBody: unknown = { connected: true, ageMs: 5, state: VIEWPORT_STATE }
  commandStatus = 200
  commandBody: unknown = { ok: true, state: VIEWPORT_STATE }
  requests: RecordedRequest[] = []
  responses = new Map<string, object>()
  firstRead = new Map<string, object>()
  failures = new Map<string, number>()
  designConflict?: object
  workspacePath = process.cwd()
  reviewChecks = ['unknown']
  reviewReferences: string[] = []
  reviewRevision = ''
  jobState = 'succeeded'
  /** Confirmed rows the inspection read by `GET cad-inspections/:id` quotes. */
  inspected: { status: string; request: { kind: string; evidence: string; target?: number } }[] = []
  kernelStates = ['ready']
  files: { path: string }[] = []
  saved = '\uFEFF# 零件\r\nR = 25.5  \r\n\r\n'
  buildStatus = 200
  buildConflict?: string
  publishConflict?: string
  rawSaved?: Buffer
  unbound = false
  target = { id: 'p--plate', partId: 'part1', slug: 'plate', name: 'Plate', revision: null, dirty: false, draftWindows: [] as string[] }
  editorId = 'editor-a'
  cells = ['Ax7k', 'x', 'c', 'old'].map((id, i) => ({ id, index: i + 1, name: 'feature' + i, code: 'x=1' }))

  private constructor() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        this.requests.push({
          method: req.method ?? '',
          url: req.url ?? '',
          body: raw.length === 0 ? undefined : JSON.parse(raw),
        })
        const json = (status: number, body: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(body))
        }
        if (req.url === '/api/dsh/projects') {
          json(200, [{ id: 'p', name: 'Plate', workspacePath: this.workspacePath }])
          return
        }
        if (req.method === 'GET' && req.url === '/api/dsh/viewports') {
          json(this.viewportsStatus, this.viewportsBody)
          return
        }
        // The tool names the CAD instance in the query string; routing only looks at the path.
        const pathname = (req.url ?? '').split('?')[0] ?? ''
        if (this.designConflict && pathname.endsWith('/target/design')) {
          json(409, this.designConflict)
          return
        }
        if (pathname.endsWith('/agent/cells')) res.setHeader('X-CAStudio-Editor-Id', this.editorId)
        if (this.publishConflict && pathname.endsWith('/publish')) {
          json(409, { error: this.publishConflict })
          return
        }
        const failure = this.failures.get(pathname)
        if (failure) {
          this.failures.delete(pathname)
          json(failure, { error: 'request failed' })
          return
        }
        const first = this.firstRead.get(pathname)
        if (req.method === 'GET' && first) {
          this.firstRead.delete(pathname)
          json(200, first)
          return
        }
        const reply = this.responses.get(pathname)
        if (reply) {
          if (pathname.endsWith('/publish') && 'revision' in reply)
            Object.assign(this.target, { revision: reply.revision })
          json(req.method === 'POST' && pathname.endsWith('/builds') ? this.buildStatus : 200, reply)
          return
        }
        if (pathname === '/api/projects/p/parts') { json(200, []); return }
        if (pathname === '/api/projects/p/target' && req.method === 'POST') { this.unbound = false; json(200, { ok: true }); return }
        if (pathname === '/api/projects/p/target/new') { this.unbound = false; json(201, this.target); return }
        if (pathname === '/api/projects/p/target') { json(200, this.unbound ? null : this.target); return }
        if (pathname === '/api/projects/p/parts/hub/reference') {  json(200, { formats: ['hub.step'] }); return }
        if (pathname === '/api/optimizations/driver') {  json(200, { available: true }); return }
        if (this.reviewRevision && pathname === '/api/projects/p--plate/parametric/publish')
        {  json(202, { id: 'job', state: 'running' }); return }
        const notebook = { running: true, editorId: this.editorId, currentRevision: this.target.revision }
        if (pathname === '/api/projects/p--plate/parametric/start') { json(200, { editorId: this.editorId }); return }
        if (pathname.endsWith('/agent/cells')) { json(200, { cells: this.cells }); return }
        if (pathname.endsWith('/agent/cells/edit')) {
          const command = JSON.parse(raw)
          const cell = this.cells.find(c => c.id === command.cell)
          if (!cell || command.editorId !== this.editorId || cell.code !== command.base) { json(409, { error: 'conflict' }); return }
          cell.code = command.code
          json(200, { cells: this.cells, touched: [cell.index] })
          return
        }
        if (pathname.endsWith('/agent/cells/insert')) {
          const index = this.cells.length + 1
          this.cells.push({ id: 'new-' + index, index, name: '_', code: JSON.parse(raw).code })
          json(200, { cells: this.cells, touched: [index] })
          return
        }
        if (this.reviewRevision && pathname === '/api/projects/p--plate/parametric')
        {  json(200, { ...notebook, job: { id: 'job', state: this.jobState, revision: this.reviewRevision } }); return }
        if (this.reviewRevision && pathname === '/api/projects/p--plate/constraint-review') {
          Object.assign(this.target, { revision: this.reviewRevision, primarySource: 'body.py' })
          json(200, { revision: this.reviewRevision, accepted: false, checks: this.reviewChecks.map((status,i) => ({ status,title:'D'+i,actual:'10 mm' })), references: this.reviewReferences }); return
        }
        if (pathname === '/api/projects/p--plate/parametric') {  json(200, { ...notebook, kernel: { state: this.kernelStates.shift() } }); return }
        if (pathname === '/api/projects/p--plate/files') {  json(200, this.files); return }
        if (pathname === '/api/projects/p--plate/file') { res.end(this.rawSaved ?? this.saved); return }
        if (pathname === '/api/projects/p--plate/builds' && this.buildStatus !== 200) {
          if (this.buildStatus === 422) {
            json(422, { code: 'PARAMETER_EDIT_SCOPE', error: 'Untracked use', next: 'Review cad_part source and use expectedSourceHash with a complete candidate.' })
            return
          }
          json(this.buildStatus, { error: this.buildConflict ?? (this.buildStatus === 412 ? '源码已变化' : '项目正在构建') })
          return
        }
        if (req.method === 'GET' && pathname.startsWith('/api/projects/p--plate/cad-inspections/'))
        { json(200, { result: { features: { checks: this.inspected.map(item => ({
          ...item, binding: 'unique', target: item.request.target, actual: item.request.target,
          request: { confirmed: true, a: 0, toleranceSource: item.request.evidence, tolerance: 0.0001, ...item.request },
        })) } } }); return }
        if (pathname === '/api/projects/p--plate/parameters') {  json(200, { hash: 'params' }); return }
        if (pathname.startsWith('/api/projects/p--plate/optimizations')) { json(200, { id: 'task1', phase: 'completed' }); return }
        if (pathname.startsWith('/api/projects/p--plate/')) { json(200, { id: 'run1', state: 'succeeded' }); return }
        if (req.method === 'GET' && /^\/api\/projects\/[^/]+\/viewport\/state$/.test(pathname)) {
          json(200, this.stateBody)
          return
        }
        if (req.method === 'POST' && /^\/api\/projects\/[^/]+\/viewport\/command$/.test(pathname)) {
          json(this.commandStatus, this.commandBody)
          return
        }
        res.writeHead(404).end()
      })
    })
  }

  static async start(): Promise<FakeCAStudio> {
    const fake = new FakeCAStudio()
    await new Promise<void>(resolve => fake.server.listen(0, '127.0.0.1', resolve))
    fake.url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`
    return fake
  }

  async close(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>(resolve => this.server.close(() => { resolve() }))
  }
}

const fakes: FakeCAStudio[] = []
const contexts: Context[] = []

async function fakeCAStudio(): Promise<FakeCAStudio> {
  const fake = await FakeCAStudio.start()
  fakes.push(fake)
  return fake
}

async function mount(config: Config = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  const fiber = await ctx.plugin(ToolCastudio, config)
  return { ctx, fiber }
}

async function run(
  ctx: Context,
  args: Record<string, unknown>,
  signal: AbortSignal = SIGNAL,
): Promise<{ isError: boolean; text: string }> {
  const result = await executeModelToolFixture(ctx, {
    callId: ToolCallId(`call-${Math.random().toString(36).slice(2)}`),
    name: 'cad_workbench',
    arguments: args,
    signal,
  })
  const text = result.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
  return { isError: result.isError, text }
}

function lastCommand(fake: FakeCAStudio): unknown {
  const post = [...fake.requests].reverse().find(request => request.method === 'POST')
  return post?.body
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(fakes.splice(0).map(fake => fake.close()))
})

async function scopedPart(initialDirty = false, repairBudget = 2) {
  const fake = await fakeCAStudio()
  const { ctx } = await mount({ url: fake.url, repairBudget })
  const session = { id: 'session1', header: { cwd: '' }, requestHeader: () => ({ config: { provider: 'mock', model: 'vision' } }) }
  cadScopes.set(session, { project: 'p', target: { ...fake.target, dirty: initialDirty } })
  const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
  const call = (args: Record<string, unknown>) => executeModelToolFixture(ctx, {
    agent, name: 'cad_part', callId: ToolCallId('part-call'), arguments: args, signal: SIGNAL,
  })
  return { fake, call, session, ctx }
}

const photo: ImageBlock['attachment'] = {
  attachmentId: ('sha256:' + 'a'.repeat(64)) as ImageBlock['attachment']['attachmentId'],
  width: 101, height: 80, bytes: 500, mediaType: 'image/png',
}
const imageLimits = { mediaTypes: ['image/png'], maxImageBytes: 1024, maxMessageImageBytes: 1024,
  maxImagesPerMessage: 1, maxImageDimension: 1024, maxImagePixels: 1024 * 1024 }

async function runCadTurn(script: StreamChunk[][], options: {
  photo?: ImageBlock['attachment']
  message?: string
  declineCreation?: boolean
  answerText?: string
  rejectPublish?: boolean
  vision?: boolean
  waiting?: boolean
  skipped?: boolean
  denied?: boolean
  setup?: (fake: FakeCAStudio) => void
  budget?: number
  commandTimeoutMs?: number
} = {}) {
  const fake = await fakeCAStudio()
  fake.files = [{ path: 'plate.py' }]
  fake.responses.set('/api/projects/p--plate/builds', { id: 'b1', state: 'running' })
  fake.responses.set('/api/projects/p--plate/builds/b1', { id: 'b1', state: 'succeeded' })
  fake.responses.set('/api/projects/p--plate/cad-inspections', { id: INSPECTION, state: 'queued' })
  fake.responses.set('/api/projects/p--plate/cad-inspections/' + INSPECTION, { id: INSPECTION, state: 'succeeded' })
  options.setup?.(fake)
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  if (fake.unbound) {
    await ctx.plugin(UserQuestionService)
    ctx.on('user-questions/request', async () => ({ answers: [{ id: 'cad-create', selected: [options.declineCreation ? '保持只读' : '创建并继续'] }] }))
  }
  await ctx.plugin(CadContext, { url: fake.url, continuationBudget: options.budget ?? 8 })
  await ctx.plugin(ToolCastudio, { url: fake.url, ...(options.commandTimeoutMs && { commandTimeoutMs: options.commandTimeoutMs }) })
  ctx.tools.register(defineTool({
    name: 'ask_user_question', description: 'Ask',
    parameters: { questions: { type: 'array', required: true, items: {
      type: 'object', additionalProperties: true,
      properties: { id: { type: 'string', required: true }, question: { type: 'string', required: true } },
    } } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { answers: { type: 'array', required: true, items: {
        type: 'object', additionalProperties: false, properties: {
          id: { type: 'string', required: true }, selected: { type: 'array', required: true, items: { type: 'string' } },
          custom: { type: 'string' },
        },
      } } } },
      render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute() { return { answers: [{ id: 'dims', selected: [], ...(!options.skipped && { custom: options.answerText ?? '壁厚按照2.5mm吧，其他按照你推荐的来' }) }] } },
  }))
  for (const name of ['skill', 'read', 'edit', 'write', 'apply_patch', 'str_replace_editor']) ctx.tools.register(defineTool({
    name, description: name, parameters: { name: { type: 'string' }, file_path: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute() { return 'CAD API' },
  }))
  if (options.denied) ctx.on('tools/pre-execute', async (exec, next) =>
    exec.name === 'ask_user_question' ? { kind: 'deny', reason: 'User declined' } : next())
  if (options.rejectPublish) ctx.on('tools/pre-execute', async (exec, next) =>
    exec.callId === 'reject-publish' ? { kind: 'deny', reason: 'Declined',
      info: { name: 'ApprovalRejectedError', code: 'APPROVAL_REJECTED' } } : next())
  if (options.waiting) ctx.on('agent/awaiting-result', () => true)
  const adapter = new MockAdapter(script)
  if (options.vision) {
    ctx.provide('attachments', {
      imageLimits,
      async cropImage() { return { ...photo, width: 51, height: 20, attachmentId: 'sha256:' + 'd'.repeat(64) } },
      async saveImage() { return { attachmentId: 'sha256:' + 'c'.repeat(64), bytes: 68, width: 1, height: 1, mediaType: 'image/png' } },
    } as unknown as Context['attachments'])
    vi.spyOn(adapter, 'resolveModel').mockResolvedValue({ provider: 'mock', id: 'mock', name: 'mock', inputModalities: ['text', 'image'] })
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('plate'), { provider: 'mock', model: 'mock' }, { cwd: fake.workspacePath })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: options.message ?? '按图处理零件' },
    ...(options.photo ? [{ type: 'image' as const, attachment: options.photo }] : [])] }))
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  const notices = events.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'castudio-context'
    && event.data.source.form === 'notice' ? event.data.content.flatMap(b => b.type === 'text' ? [b.text] : []) : [])
  return { fake, notices, requests: adapter.requests, results: events.filter(e => e.type === 'tool/result'), end: events.find(e => e.type === 'turn/end')?.data.reason }
}

describe('CAD turn continuation with the production loop', () => {
  it('shows a reference_image crop inline in the next model request without a selected part', async () => {
    const { requests } = await runCadTurn([
      toolCallResponse('detail', 'cad_part', { action: 'reference_image', imageSource: 'current', imageIndex: 1, region: [50, 25, 50, 25] }),
      textResponse('Reviewed.'),
    ], { vision: true, photo, setup(fake) { fake.unbound = true } })
    expect(requests[1]!.messages.find(m => m.role === 'tool')?.content).toEqual([
      { type: 'text', text: expect.stringContaining('"cropPixels":{"left":50,"top":20,"width":51,"height":20}') },
      { type: 'image', attachment: { ...photo, width: 51, height: 20, attachmentId: 'sha256:' + 'd'.repeat(64), access: 'inline-only' } },
    ])
  })
  it('projects the admitted CAD file and inline views into successive model requests', async () => {
    const fake = await fakeCAStudio()
    fake.unbound = true
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const fileHostPath = vi.fn(() => '/private-cad-fixture/reference.step')
    ctx.provide('attachments', {
      fileHostPath, imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 1024, maxMessageImageBytes: 1024, maxImagesPerMessage: 1 },
      async *readFileStream() { yield Buffer.from('CAD') },
      async saveImage() { return { attachmentId: 'sha256:' + 'a'.repeat(64), bytes: Buffer.from(pngBase64, 'base64').length,
        width: 1, height: 1, mediaType: 'image/png' } },
    } as unknown as Context['attachments'])
    await ctx.plugin(CadContext, { url: fake.url })
    await ctx.plugin(ToolCastudio, { url: fake.url })
    const adapter = new MockAdapter([
      toolCallResponse('inspect', 'cad_part', { action: 'reference_file', attachmentIndex: 1 }), textResponse('Inspected.'),
      toolCallResponse('replay', 'cad_part', { action: 'reference_file', referenceCallId: 'inspect' }), textResponse('Reviewed.'),
      toolCallResponse('stale', 'cad_part', { action: 'reference_file', attachmentIndex: 1 }),
      toolCallResponse('nested', 'cad_part', { action: 'reference_file', referenceCallId: 'replay' }), textResponse('Done.'),
    ])
    vi.spyOn(adapter, 'resolveModel').mockResolvedValue({ provider: 'mock', id: 'vision', name: 'vision', inputModalities: ['text', 'image'] })
    ctx.llm.registerAdapter(['mock'], adapter)
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(SessionId('plate'), { provider: 'mock', model: 'vision' }, { cwd: process.cwd() })
    const original = globalThis.fetch
    const http = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
      String(url) === fake.url + '/api/projects/p/reference-file'
        ? Promise.resolve(Response.json({ format: 'STEP', geometry: { summary: { solid_count: 1 } },
          views: { layout: ['isometric', 'top', 'front', 'right'], pngBase64 } }))
        : original(url, init))
    try {
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [
        { type: 'text', text: 'Inspect this reference.' },
        { type: 'file', attachment: { name: 'reference.step', bytes: 3, attachmentId: ('sha256:' + 'b'.repeat(64)) as FileBlock['attachment']['attachmentId'] } },
      ] }))
      await agent.whenIdle()
      expect(adapter.requests).toHaveLength(2)
      const first = JSON.stringify(adapter.requests[0]!.messages)
      expect(first).toContain('Use the workspace tool for this attachment.')
      expect(first).not.toMatch(/private-cad-fixture|sha256:bbbbbbbb|read-only copy saved/)
      expect(fileHostPath).not.toHaveBeenCalled()
      const tool = adapter.requests[1]!.messages.find(message => message.role === 'tool')
      expect(tool?.content).toMatchObject([
        { type: 'text', text: expect.stringContaining('solid_count') },
        { type: 'image', attachment: { mediaType: 'image/png', access: 'inline-only' } },
      ])
      const prior = agent.session.snapshotEvents().find(e => e.type === 'tool/result')!
      agent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspection summarized.' }] }),
        { surfaceOp: { op: 'replace', startSeq: prior.seq, endSeq: prior.seq }, sourceEventSeqs: [prior.seq] })
      CadContext.cadScopes.delete(agent.session)
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '本轮不添加约束，按此前明确的要求继续。不得采用未确认的数值或参考关系。' }] }))
      await agent.whenIdle()
      expect(JSON.stringify(adapter.requests[2]!.messages)).toContain('turn 1 #1 reference.step')
      expect(adapter.requests[2]!.messages.some(m => m.role === 'tool')).toBe(false)
      expect(adapter.requests[3]!.messages.filter(m => m.role === 'tool').at(-1)?.content).toEqual(tool?.content)
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the selectors.' }] }))
      await agent.whenIdle()
      const results = agent.session.snapshotEvents().flatMap(e => e.type === 'tool/result' ? [e.data.message] : [])
      expect(results.map(r => r.isError)).toEqual([false, false, true, true])
      expect([...CadContext.cadScopes.get(agent.session)!.priorReferences!.keys()]).toEqual(['inspect'])
      expect(http.mock.calls.filter(([url]) => String(url).endsWith('/reference-file'))).toHaveLength(1)
      expect(fileHostPath).not.toHaveBeenCalled()
    } finally {
      http.mockRestore()
    }
  })
  const invalid = toolCallResponse('missing-id', 'ask_user_question', { questions: [{ question: '板厚是多少？' }] })
  const answer = toolCallResponse('answer', 'ask_user_question', { questions: [{ id: 'dims', question: '储气筒的壁厚是多少？' }] })
  const skill = toolCallResponse('skill', 'skill', { name: 'cadflow' })
  const read = toolCallResponse('read', 'read', { file_path: String.raw`D:\CoServe AI\project-2\.coserve\skills\cadflow\references\part-api.md` })
  const inspectGuide = toolCallResponse('inspect-guide', 'read', { file_path: String.raw`D:\CoServe AI\project-2\.coserve\skills\cadflow\references\inspect-export.md` })
  const stop = textResponse('我已经查到了接口。')
  const part = (id: string, args: object) => toolCallResponse(id, 'cad_part', args)
  it('keeps directed spans scoped to the selected groups and candidate, outside the full review cache', async () => {
    const run = 'b1', stepPath = 'assembly.step', sha256 = 'a'.repeat(64)
    const projection = { first: [1, 2], second: [3], direction: [0, 0, -1], sha256 }
    const command = { action: 'change_evidence', run, stepPath, projection: JSON.stringify(projection) }
    const route = '/api/projects/p--plate/change-evidence'
    const { results, fake } = await runCadTurn([
      part('invalid', { ...command, pairs: [[1, 2]] }),
      part('spans', command),
      part('stale', { ...command, projection: JSON.stringify({ ...projection, sha256: 'd'.repeat(64) }) }),
      textResponse('Done.'),
    ], { setup(service) {
      service.responses.set(route, { run, stepPath, revision: null, sha256, contacts: [], body_count: 3,
        projection, projection_mm: { signed_gap: -2 } })
    } })
    expect(results.map(r => r.data.message.isError)).toEqual([true, false, true])
    expect(fake.requests.filter(r => r.url === route).map(r => r.body)).toEqual([
      { run, stepPath, revision: null, pairs: [], projection },
      { run, stepPath, revision: null, pairs: [], projection: { ...projection, sha256: 'd'.repeat(64) } },
    ])
  })

  it('offers cad_part before the first CAD request, redirects stale edits and leaves regular agents alone', async () => {
    const root = await mkdtemp(join(tmpdir(), 'prepared-cad-'))
    try {
      const folder = join(root, '.coserve', 'skills', 'castudio')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'SKILL.md'), 'CAD')
      const { requests, fake } = await runCadTurn([
        toolCallResponse('stale', 'str_replace_editor', { command: 'str_replace', path: 'plate.py' }),
        part('source', { action: 'source', source: 'plate.py' }), stop,
      ], { setup(service) {
        service.workspacePath = root
        service.saved = 'R = 20\n'
        Object.assign(service.target, { revision: 'r1', primarySource: 'plate.py' })
      } })
      const tools = requests[0]!.tools!.map(t => t.name)
      expect(tools).toEqual(expect.arrayContaining(['read','cad_part','cad_workbench']))
      const editors = ['edit','write','apply_patch','str_replace_editor']
      expect(tools.filter(name => editors.includes(name))).toEqual([])
      expect(JSON.stringify(requests[1]!.messages)).toContain('cad_part action=source')
      expect(fake.requests.filter(r => r.method === 'POST')).toEqual([])
      const regular = await runCadTurn([stop])
      expect(regular.requests[0]!.tools!.map(t => t.name)).toEqual(expect.arrayContaining(editors))
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('nudges a premature stop after a blocked edit once without executing a replacement', async () => {
    const { notices, fake, end } = await runCadTurn([
      toolCallResponse('direct', 'edit', { file_path: 'plate.py' }), stop, stop,
    ], { setup(service) { Object.assign(service.target, { revision: 'r1', primarySource: 'plate.py' }) } })
    expect(notices).toEqual([expect.stringContaining('cad_part action=source')])
    expect(fake.requests.filter(r => r.method === 'POST')).toEqual([])
    expect(end).not.toBe('error')
  })

  it('shows the edit denial to the next model request and accepts a source-pinned replacement', async () => {
    const saved = 'R = 20\n'
    const expectedSourceHash = createHash('sha256').update(saved).digest('hex')
    const candidate = saved + 'print(R)\n'
    const { requests, results, fake } = await runCadTurn([
      toolCallResponse('direct', 'edit', { file_path: 'other.py' }),
      part('saved', { action: 'source', source: 'plate.py' }),
      part('replace', { action: 'build', source: 'plate.py', expectedSourceHash, candidate }),
      part('poll', { action: 'status', run: 'b1' }), stop,
    ], { setup(service) {
      service.saved = saved
      Object.assign(service.target, { revision: 'r1', primarySource: 'plate.py' })
    } })
    expect(requests[1]!.messages.find(m => m.role === 'tool')?.content).toEqual([{
      type: 'text',
      text: 'Error: edit did not run. Do not retry it or use another tool to bypass CAD protections. Use read, glob or grep for file queries. Only edit the selected part with cad_part. References are read-only. For existing code call cad_part action=source with source="plate.py", then cad_part action=build with the same source, the returned expectedSourceHash and complete updated Python in candidate. Do not send a diff or expectedSource. Preserve manual edits. For a saved rebuild omit candidate.',
    }])
    expect(results.map(r => r.data.message.isError)).toEqual([true, false, false, false])
    expect(fake.requests.filter(r => r.method === 'POST')).toEqual([expect.objectContaining({
      body: expect.objectContaining({ source: 'plate.py', baseRevision: 'r1', expectedSourceHash, candidate }),
    })])
  })

  it.each(['approved', 'declined', 'selected', 'wrong-id', 'canonical', 'reused-id'])('keeps z_bracket at its old revision when creating an independent L bracket (%s)', async (mode) => {
    const pin = { sessionId: 'plate', projectId: 'p', part: mode === 'canonical' ? 'z-bracket' : 'z_bracket', partId: 'z', revision: 'old' }
    const message = '<cad-reference>' + JSON.stringify(pin) + '</cad-reference>只读参考 z_bracket 旧修订，新建独立 L 支架。'
    const { fake, results } = await runCadTurn([
      part('ref', { action: 'reference', reference: 'z' }),
      part('create', { action: 'create', name: 'L 支架' }),
      part('build', { action: 'build', source: 'design.py', candidate: 'D = 26' }),
      part('status', { action: 'status', run: 'b1' }), textResponse('Done.'),
    ], { message, declineCreation: mode === 'declined', setup(service) {
      service.unbound = mode !== 'selected'
      service.files = []
      service.target.name = 'L 支架'
      if (mode === 'reused-id') service.target.partId = 'z'
      service.responses.set('/api/projects/p/parts', [{ name: 'z_bracket', slug: 'z-bracket', partId: mode === 'wrong-id' ? 'other' : 'z', currentRevision: 'new' }])
      service.responses.set('/api/projects/p/parts/z-bracket/reference', { ...pin, currentRevision: 'new' })
    } })
    const writes = fake.requests.filter(r => r.method !== 'GET')
    expect(fake.requests.filter(r => r.url.includes('/reference')).map(r => r.url))
      .toEqual(mode === 'wrong-id' ? [] : ['/api/projects/p/parts/z-bracket/reference?partId=z&revision=old'])
    if (mode === 'approved' || mode === 'canonical') {
      expect(results.slice(0, 3).map(r => r.data.message.isError)).toEqual([false, false, false])
      expect(writes.map(r => r.url)).toEqual(['/api/projects/p/target/new', '/api/projects/p--plate/builds'])
      expect(writes[1]?.body).toMatchObject({ partId: 'part1', baseRevision: null })
    } else if (mode === 'reused-id') {
      expect(results[1]?.data.message.isError).toBe(true)
      expect(writes.map(r => r.url)).toEqual(['/api/projects/p/target/new'])
    } else expect(writes).toEqual([])
  })

  it('denies overlapping target writes at execution even if a caller retains the target', async () => {
    const { session, fake, call } = await scopedPart()
    const scope = cadScopes.get(session)!
    scope.references = [{ part: 'plate', partId: 'part1', revision: 'old' }]
    for (const args of [
      { action: 'task', intent: 'work' }, { action: 'build', source: 'plate.py' },
      { action: 'publish', run: 'b1' }, { action: 'create', name: 'Other' }, { action: 'choose', partId: 'part1' },
    ]) {
      const result = await call(args)
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toContain('remove that @ reference')
    }
    expect(fake.requests).toEqual([])
  })

  it.each(['overlap', 'malformed', 'other', 'selection'])('guards live CAD writes by read-only part identity (%s)', async (mode) => {
    const pin = { sessionId: 'plate', projectId: 'p', part: 'plate', partId: 'part1', revision: null }
    const tag = mode === 'selection' ? 'cad-selection' : 'cad-reference'
    const data = mode === 'other' ? { ...pin, part: 'hub', partId: 'hub' } : pin
    const message = mode === 'malformed' ? '</cad-reference>' : '<' + tag + '>' + JSON.stringify(data) + '</' + tag + '>'
    const { fake, results } = await runCadTurn([
      part('build', { action: 'build', source: 'design.py', candidate: 'D = 26' }),
      part('status', { action: 'status', run: 'b1' }), textResponse('Done.'),
    ], { message, setup(service) { service.files = [] } })
    const blocked = mode === 'overlap' || mode === 'malformed'
    expect(results[0]?.data.message.isError).toBe(blocked)
    expect(fake.requests.filter(r => r.method !== 'GET').map(r => r.url)).toEqual(blocked ? [] : ['/api/projects/p--plate/builds'])
  })

  it('delivers stamped candidate views inline to the next model request before any publication', async () => {
    const run = 'b1', stepPath = 'plate.step', sha256 = 'a'.repeat(64)
    const { fake, requests } = await runCadTurn([
      part('build', { action: 'build', source: 'plate.py' }), part('status', { action: 'status', run }),
      part('views', { action: 'candidate_views', run, stepPath }), textResponse('Reviewed.'),
    ], { vision: true, setup(service) {
      service.responses.set('/api/projects/p--plate/builds/b1', { id: run, state: 'succeeded', baseRevision: null, artifacts: [{ path: stepPath, hash: sha256 }] })
      service.responses.set('/api/projects/p--plate/candidate-views', { run, stepPath, sha256, viewSet: 'primary', views: {
        layout: ['isometric', 'top', 'front', 'right'], pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      } })
    } })
    const views = requests[3]?.messages.find(message => message.role === 'tool' && message.toolCallId === 'views')
    expect(views?.content).toMatchObject([
      { type: 'text', text: expect.stringContaining(sha256) }, { type: 'image', attachment: { access: 'inline-only' } },
    ])
    expect(fake.requests.filter(req => req.method === 'POST').map(req => req.url)).toEqual([
      '/api/projects/p--plate/builds', '/api/projects/p--plate/change-evidence', '/api/projects/p--plate/candidate-views',
    ])
  })

  it.each(['both', 'stale geometry', 'stale image'])('attaches matching evidence without another status read (%s)', async (mode) => {
    const run = 'b1', stepPath = 'plate.step', sha256 = 'a'.repeat(64)
    const other = 'b'.repeat(64)
    const base = '/api/projects/p--plate/'
    const { fake, requests } = await runCadTurn([
      part('build', { action: 'build', source: 'plate.py' }), part('status', { action: 'status', run }),
      textResponse('Reviewed.'),
    ], { vision: true, photo, setup(service) {
      service.responses.set(base + 'builds/b1', { id: run, state: 'succeeded', baseRevision: null, artifacts: [{ path: stepPath, hash: sha256 }] })
      service.responses.set(base + 'change-evidence', { run, stepPath, sha256: mode === 'stale geometry' ? other : sha256,
        revision: null, contacts: [], body_count: 2 })
      service.responses.set(base + 'candidate-views', { run, stepPath, sha256: mode === 'stale image' ? other : sha256, viewSet: 'primary', views: {
        layout: ['isometric', 'top', 'front', 'right'], pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      } })
    } })
    const status = requests[2]?.messages.find(message => message.role === 'tool' && message.toolCallId === 'status')
    const text = status?.content[0]
    if (text?.type !== 'text') throw new Error('Missing build status')
    const { geometry, comparison } = JSON.parse(text.text).candidateReview
    expect(geometry).toMatchObject(mode === 'stale geometry' ? { unavailable: 'STEP digest mismatch.' } : { sha256, body_count: 2 })
    expect(comparison).toMatchObject(mode === 'stale image' ? { views: null } : { sha256, views: { order: '2x2 row-major' } })
    expect(status?.content.filter(block => block.type === 'image')).toMatchObject(
      mode === 'stale image' ? [] : [{ attachment: { access: 'inline-only' } }])
    const handoff = status?.content[1]
    if (handoff?.type !== 'text') throw new Error('Missing delivery guidance')
    expect(handoff.text).toContain('尚未发布')
    expect(handoff.text.includes('"action":"candidate_views"')).toBe(mode === 'stale image')
    expect(fake.requests.filter(r => r.url.startsWith(base + 'builds/b1'))).toHaveLength(1)
    expect(fake.requests.filter(r => r.url === base + 'change-evidence')).toHaveLength(1)
    expect(fake.requests.find(r => r.url === base + 'candidate-views')?.body).toEqual({ run, stepPath, viewSet: 'primary' })
  })

  const structure = {
    overlaps: { pairs: 2, checkedPairs: 9, candidatePairs: 9, unknown: 0, complete: true, top: [] },
    groups: { count: 1, complete: true, items: [] },
  }
  const toolText = (results: Awaited<ReturnType<typeof runCadTurn>>['results']) => results.map((r) => {
    const [block] = r.data.message.content
    return block?.type === 'text' ? block.text : ''
  })

  it('compares recorded readings, asks once for a reply and then publishes with notes for the user', async () => {
    const run = 'b1', stepPath = 'plate.step', sha256 = 'a'.repeat(64), base = '/api/projects/p--plate/'
    const posts = { kind: 'count', part: '立柱', count: 3, side: '-y', image: 1 }
    const meaning = { kind: 'wording', part: '立柱', quote: '管顶齐平', meaning: '只有长柱齐平' }
    const { fake, results } = await runCadTurn([
      part('count', { action: 'task', readings: [posts, { ...meaning, quote: '斜撑同向' }] }),
      part('complete', { action: 'task', readings: [meaning, { ...posts, image: 2, count: 2 }] }),
      part('build', { action: 'build', source: 'plate.py', readings: [posts, meaning] }),
      part('status', { action: 'status', run }),
      part('early', { action: 'publish', run }),
      part('publish', { action: 'publish', run, responses: [{ id: 'overlap', cause: 'intended', note: '焊缝示意' }, { id: 'gone', cause: 'open', note: 'x' }] }),
      textResponse('Done.'),
    ], { message: '按图做托架，管顶齐平。', photo, setup(service) {
      service.responses.set(base + 'builds/b1', { id: run, state: 'succeeded', baseRevision: null, log: '*****\nbuilt: 9 solids\n', artifacts: [{ path: stepPath, hash: sha256 }] })
      service.responses.set(base + 'change-evidence', { run, stepPath, sha256, revision: null, contacts: [], body_count: 9, structure,
        readings: [{ status: 'differs', by: 'name', actual: 4, ids: [1, 2, 3, 4] }] })
      service.responses.set(base + 'builds/b1/publish', { path: 'builds/b1', revision: 'r1', primarySource: 'plate.py' })
    } })
    const text = toolText(results)
    expect(results.map(r => r.data.message.isError)).toEqual([false, false, false, false, true, false])
    expect(JSON.parse(text[0]!)).toMatchObject({ recorded: 1, rejected: [expect.stringContaining('用户没有说过这句话'), '只补这几条即可'] })
    expect(JSON.parse(text[0]!)).not.toHaveProperty('conflicts')
    // A second photo does not overwrite the first. The model has to look again before it picks a number.
    expect(JSON.parse(text.splice(1, 1)[0]!)).toMatchObject({ recorded: 3, conflicts: ['图 1 立柱（-y 侧） 3 件，图 2 立柱（-y 侧） 2 件'],
      check: expect.stringContaining('不要挑和设计一致的那张') })
    // The measured facts survive a shortened result, which keeps its head.
    expect(text[2]!.slice(0, 120)).toContain('[reading-1]')
    expect(JSON.parse(text[2]!)).toMatchObject({ log: 'built: 9 solids', candidateReview: { structure, readings: [{ actual: 4 }], geometry: { body_count: 9 } } })
    expect(text[3]).toMatch(/尚未发布.*\[reading-1\].*模型里是 4 件.*\[overlap\]/)
    expect(JSON.parse(text[4]!)).toMatchObject({ revision: 'r1', userNotes: [
      '对原话的理解：你说的是“管顶齐平”，我按“只有长柱齐平”做', expect.stringContaining('有意如此，焊缝示意'), expect.stringContaining('还没处理：记录为图 1 立柱'),
    ] })
    expect(fake.requests.filter(r => r.url === base + 'change-evidence').map(r => r.body)).toEqual([
      { run, stepPath, revision: null, pairs: [], readings: [{ kind: 'count', part: '立柱', count: 3, side: '-y' }] }])
    expect(fake.requests.filter(r => r.url === base + 'builds/b1/publish')).toHaveLength(1)
  })

  it.each(['missing', 'unique'])('finds the component the user named before changing a published part (%s)', async (status) => {
    const run = 'b1', stepPath = 'plate.step', sha256 = 'a'.repeat(64), base = '/api/projects/p--plate/'
    const editTarget = { quote: '左上那根接管', part: '接管', facing: '风扇', at: 'top-left' }
    const build = { action: 'build', source: 'plate.py' }
    const { fake, results } = await runCadTurn([
      part('missing', { ...build, editTarget }),
      part('build', { ...build, editTarget }),
      part('status', { action: 'status', run }),
      part('misplaced', { action: 'publish', run, editTarget }),
      textResponse('Done.'),
    ], { message: '左上那根接管再伸出 35 毫米。', photo, setup(service) {
      Object.assign(service.target, { revision: 'r0', primarySource: 'plate.py' })
      service.responses.set(base + 'locate-component', { status, ids: [43, 45], note: 'nothing at that position' })
      service.responses.set(base + 'builds/b1', { id: run, state: 'succeeded', baseRevision: 'r0', artifacts: [{ path: stepPath, hash: sha256 }] })
      service.responses.set(base + 'change-evidence', { run, stepPath, sha256, revision: 'r0', contacts: [], body_count: 9,
        structure: { ...structure, overlaps: { ...structure.overlaps, pairs: 0 } } })
    } })
    const text = toolText(results)
    expect(results.map(r => r.data.message.isError)).toEqual([true, false, false, true])
    expect(text[0]).toContain('all: true')
    expect(text[0]).toMatch(/没有构建.*找不到对应位置的零件.*43、45.*ask_user_question/)
    expect(text[2]).toContain('[target] “左上那根接管”和已发布的模型对不上')
    expect(text[3]).toContain('editTarget with build or status')
    expect(fake.requests.filter(r => r.url === base + 'locate-component').map(r => r.body)).toEqual(
      Array(2).fill({ revision: 'r0', target: { part: '接管', facing: '风扇', at: 'top-left' } }))
    expect(fake.requests.filter(r => r.url === base + 'builds')).toHaveLength(1)
  })

  it('corrects a recorded reading without rebuilding the model', async () => {
    const run = 'b1', stepPath = 'plate.step', sha256 = 'a'.repeat(64), base = '/api/projects/p--plate/'
    const posts = { kind: 'count', part: '立柱', count: 3 }
    const { fake, results } = await runCadTurn([
      part('build', { action: 'build', source: 'plate.py', readings: [posts] }),
      part('status', { action: 'status', run, readings: [{ ...posts, count: 4 }] }),
      part('misplaced', { action: 'source', source: 'plate.py', readings: [posts] }),
      part('publish', { action: 'publish', run }),
      textResponse('Done.'),
    ], { photo, setup(service) {
      service.responses.set(base + 'builds/b1', { id: run, state: 'succeeded', baseRevision: null, artifacts: [{ path: stepPath, hash: sha256 }] })
      service.responses.set(base + 'change-evidence', { run, stepPath, sha256, revision: null, contacts: [], body_count: 9,
        structure: { ...structure, overlaps: { ...structure.overlaps, pairs: 0 } }, readings: [{ status: 'match', actual: 4 }] })
      service.responses.set(base + 'builds/b1/publish', { path: 'builds/b1', revision: 'r1', primarySource: 'plate.py' })
    } })
    expect(results.map(r => r.data.message.isError)).toEqual([false, false, true, false])
    expect(JSON.parse(toolText(results)[3]!)).toMatchObject({ userNotes: ['我看照片数的，模型照此做，和照片不符请指出：立柱 4 件'] })
    expect(fake.requests.filter(r => r.url === base + 'change-evidence').map(r => r.body)).toMatchObject([{ readings: [{ count: 4 }] }])
    expect(fake.requests.filter(r => r.url === base + 'builds')).toHaveLength(1)
  })

  it('takes an answer from a question card as the words of the user', async () => {
    const { fake, results } = await runCadTurn([
      toolCallResponse('ask', 'ask_user_question', { questions: [{ id: 'dims', question: '改哪一根？' }] }),
      part('source', { action: 'source', source: 'plate.py' }),
      part('build', { action: 'build', source: 'plate.py', editTarget: { quote: '改带阀门的那根', part: '接管' } }),
      textResponse('Done.'),
    ], { message: '接管加长。', answerText: '改带阀门的那根', setup(service) {
      Object.assign(service.target, { revision: 'r0', primarySource: 'plate.py' })
      service.responses.set('/api/projects/p--plate/locate-component', { status: 'unique', ids: [4] })
    } })
    expect(results.map(r => r.data.message.isError)).toEqual([false, false, false])
    expect(toolText(results)[1]).toContain('build 带 editTarget')
    expect(fake.requests.filter(r => r.url.endsWith('/builds'))).toHaveLength(1)
  })

  it.each([true, false])('asks for photo records before code and marks those added after a build (before %s)', async (before) => {
    const run = 'b1', stepPath = 'plate.step', sha256 = 'a'.repeat(64), base = '/api/projects/p--plate/'
    const readings = [{ kind: 'count', part: '立柱', count: 3, image: 1 }]
    const { fake, results } = await runCadTurn([
      part('task', { action: 'task', intent: 'work' }),
      ...before ? [part('count', { action: 'task', readings })] : [],
      part('create', { action: 'create', name: '托架' }),
      part('build', { action: 'build', source: 'plate.py', candidate: 'D = 26' }),
      part('status', { action: 'status', run, ...!before && { readings } }),
      part('publish', { action: 'publish', run }),
      textResponse('Done.'),
    ], { message: '照图做托架。', photo, setup(service) {
      service.unbound = true
      service.files = []
      service.target.name = '托架'
      service.responses.set('/api/projects/p/parts', [])
      service.responses.set(base + 'builds/b1', { id: run, state: 'succeeded', baseRevision: null, artifacts: [{ path: stepPath, hash: sha256 }] })
      service.responses.set(base + 'change-evidence', { run, stepPath, sha256, revision: null, contacts: [], body_count: 9, names: ['side_post ×3'],
        structure: { ...structure, overlaps: { ...structure.overlaps, pairs: 0 } }, readings: [{ status: 'match', actual: 3 }] })
      service.responses.set(base + 'builds/b1/publish', { path: 'builds/b1', revision: 'r1', primarySource: 'plate.py' })
    } })
    const text = toolText(results)
    expect(results.every(r => !r.data.message.isError)).toBe(true)
    expect(JSON.parse(text[0]!).readings).toContain('放大每张图逐件数')
    if (before) expect(JSON.parse(text[1]!)).toMatchObject({ recorded: 1 })
    expect(text.at(-4)!.includes('放大每张图逐件数')).toBe(!before)
    expect(text.at(-2)!.includes('读图记录是建好后才补的')).toBe(!before)
    expect(JSON.parse(text.at(-1)!).userNotes).toEqual([(before ? '我看照片数的，模型照此做，和照片不符请指出：' : '和建好后补记的读图结果一致，不算独立核对：') + '图 1 立柱 3 件'])
    expect(fake.requests.filter(r => r.url === base + 'change-evidence').map(r => r.body)).toMatchObject([{ readings: [{ kind: 'count', part: '立柱', count: 3 }] }])
  })

  it('asks for another look when a record is changed to fit the model', async () => {
    const run = 'b1', stepPath = 'plate.step', sha256 = 'a'.repeat(64), base = '/api/projects/p--plate/'
    const posts = { kind: 'count', part: '立柱', count: 3, image: 1 }
    const { results } = await runCadTurn([
      part('build', { action: 'build', source: 'plate.py', readings: [posts] }),
      part('status', { action: 'status', run }),
      part('bent', { action: 'status', run, readings: [{ ...posts, count: 4 }] }),
      part('publish', { action: 'publish', run }),
      textResponse('Done.'),
    ], { photo, setup(service) {
      service.responses.set(base + 'builds/b1', { id: run, state: 'succeeded', baseRevision: null, artifacts: [{ path: stepPath, hash: sha256 }] })
      service.responses.set(base + 'change-evidence', { run, stepPath, sha256, revision: null, contacts: [], body_count: 9,
        structure: { ...structure, overlaps: { ...structure.overlaps, pairs: 0 } }, readings: [{ status: 'differs', actual: 4 }] })
    } })
    const text = toolText(results)
    expect(text[2]).toContain('[recount] 读图记录改过，没有重看照片：图 1 立柱 3 件，对不上后改成 4 件')
    expect(text[3]).toMatch(/尚未发布.*\[recount\]/)
  })

  it('drops a wrong quotation without returning the build', async () => {
    const editTarget = { quote: '左上那根', part: '接管' }
    const { fake, results } = await runCadTurn([
      part('build', { action: 'build', source: 'plate.py', editTarget, readings: [
        { kind: 'wording', part: '接管', quote: '左上那根', meaning: '带阀门的一根' }, { kind: 'count', part: '接管', count: 2 }] }),
      part('status', { action: 'status', run: 'b1' }),
      textResponse('Done.'),
    ], { message: '接管加长。', setup(service) {
      const base = '/api/projects/p--plate/', sha256 = 'a'.repeat(64), stepPath = 'plate.step'
      Object.assign(service.target, { revision: 'r0', primarySource: 'plate.py' })
      service.responses.set(base + 'locate-component', { status: 'unchecked', ids: [], note: 'no component has this name' })
      service.responses.set(base + 'builds/b1', { id: 'b1', state: 'succeeded', baseRevision: 'r0', artifacts: [{ path: stepPath, hash: sha256 }] })
      service.responses.set(base + 'change-evidence', { run: 'b1', stepPath, sha256, revision: 'r0', contacts: [], body_count: 9, structure,
        readings: [{ status: 'match', actual: 2 }] })
    } })
    const text = toolText(results)
    expect(results.map(r => r.data.message.isError)).toEqual([false, false])
    expect(text[1]).toContain('没能自动核对“接管”是哪一件')
    expect(text[1]).toContain('没有登记：readings[0] 用户没有说过这句话')
    expect(text[1]).not.toContain('左上那根')
    expect(fake.requests.filter(r => r.url.endsWith('/change-evidence')).map(r => r.body)).toMatchObject([{ readings: [{ kind: 'count', count: 2 }] }])
  })

  it('asks which component to change when several fit', async () => {
    const { fake, results } = await runCadTurn([
      part('build', { action: 'build', source: 'plate.py', editTarget: { quote: '有气嘴那头', part: '护板', near: '气嘴' } }),
      textResponse('Which end?'),
    ], { message: '有气嘴那头的护板孔扩大。', setup(service) {
      Object.assign(service.target, { revision: 'r0', primarySource: 'plate.py' })
      service.responses.set('/api/projects/p--plate/locate-component', { status: 'ambiguous' })
    } })
    expect(toolText(results)[0]).toContain('没有构建。“有气嘴那头”在已发布模型里对应不止一处。先核对')
    expect(fake.requests.some(r => r.url.endsWith('/builds'))).toBe(false)
  })

  it.each([true, false])('reviews only the named STEP in a multi-file status and reuses that measurement at publish (%s)', async (named) => {
    const base = '/api/projects/p--plate/', run = 'b1', stepPath = 'assembly.step'
    const sha256 = 'a'.repeat(64), coverage = { candidatePairs: 74, checkedPairs: 74, overlaps: 0, unknown: 0, complete: true }
    const { fake, requests } = await runCadTurn([
      part('build', { action: 'build', source: 'plate.py' }),
      part('status', { action: 'status', run, ...(named && { primaryModel: stepPath }) }),
      part('publish', { action: 'publish', run, primaryModel: stepPath }), textResponse('Done.'),
    ], { setup(service) {
      service.responses.set(base + 'builds/b1', { id: run, state: 'succeeded', baseRevision: null,
        artifacts: [{ path: 'detail.step', hash: 'd'.repeat(64) }, { path: stepPath, hash: sha256 }] })
      service.responses.set(base + 'change-evidence', { run, stepPath, sha256, revision: null, contacts: [], body_count: 12, coverage })
      service.responses.set(base + 'builds/b1/publish', { path: 'builds/b1', revision: 'r1', primarySource: 'plate.py' })
    } })
    const evidence = fake.requests.filter(r => r.url === base + 'change-evidence')
    expect(evidence.map(r => r.body)).toEqual([{ run, stepPath, revision: null, pairs: [] }])
    const status = requests[2]?.messages.find(m => m.role === 'tool' && m.toolCallId === 'status')?.content[0]
    if (status?.type !== 'text') throw new Error('Missing status')
    expect(JSON.parse(status.text).candidateReview?.geometry?.stepPath).toBe(named ? stepPath : undefined)
    const receipt = requests[3]?.messages.find(m => m.role === 'tool' && m.toolCallId === 'publish')?.content[0]
    if (receipt?.type !== 'text') throw new Error('Missing publication')
    expect(JSON.parse(receipt.text)).toMatchObject({ revision: 'r1', geometryCheck: { stepPath, sha256, coverage } })
  })

  it('tracks the accepted run after the user chooses an ambiguous entry and rejects duplicate submission', async () => {
    const build = { action: 'build', source: 'a.py' }
    const { fake, results, notices, end } = await runCadTurn([
      part('ambiguous', { action: 'build' }),
      toolCallResponse('choose', 'ask_user_question', { questions: [{ id: 'dims', question: '使用 a.py 还是 b.py？' }] }),
      part('chosen', build), stop, part('duplicate', build), part('poll', { action: 'status', run: 'b1' }), stop,
    ], { answerText: 'a.py', setup(service) { service.files = [{ path: 'a.py' }, { path: 'b.py' }] } })
    expect(results.map(r => r.data.message.isError)).toEqual([true, false, false, true, false])
    expect(notices).toEqual([expect.stringContaining('status run=b1')])
    expect(fake.requests.filter(r => r.method === 'POST')).toEqual([expect.objectContaining({ body: expect.objectContaining({ source: 'a.py' }) })])
    expect(end).toEqual({ kind: 'completed' })
  })

  it.each(['skipped', 'denied'])('resumes after a %s question when work proceeds', async (outcome) => {
    const { notices, end } = await runCadTurn([
      answer, ...(outcome === 'denied' ? [part('resume', { action: 'task', intent: 'work', endStage: 'build' }), stop] : []),
      part('build', { action: 'build' }), stop, part('poll', { action: 'status', run: 'b1' }), stop,
    ], { skipped: outcome === 'skipped', denied: outcome === 'denied' })
    expect(notices.at(-1)).toContain('status run=b1')
    expect(notices).toHaveLength(outcome === 'denied' ? 2 : 1)
    expect(end).toEqual({ kind: 'completed' })
  })

  it.each(['skipped', 'denied'])('keeps a %s question paused through a successful status read', async (outcome) => {
    const { notices, results, end } = await runCadTurn([
      part('work', { action: 'task', intent: 'work' }), part('build', { action: 'build' }), answer,
      part('status', { action: 'status', run: 'b1' }), stop,
    ], { skipped: outcome === 'skipped', denied: outcome === 'denied' })
    expect(results.map(r => r.data.message.isError)).toEqual([false, false, outcome === 'denied', false])
    expect(notices).toEqual([])
    expect(end).toEqual({ kind: 'completed' })
  })

  it.each([false, true])('keeps a rejected publish paused through status unless explicitly resumed (%s)', async (resume) => {
    const { notices, results, fake, end } = await runCadTurn([
      part('work', { action: 'task', intent: 'work' }), part('build', { action: 'build' }),
      part('reject-publish', { action: 'publish', run: 'b1' }), part('status', { action: 'status', run: 'b1' }),
      ...(resume ? [part('resume', { action: 'task', intent: 'work' }), stop,
        part('pause', { action: 'task', intent: 'blocked', reason: '等待发布授权' })] : []), stop,
    ], { rejectPublish: true })
    expect(results.slice(0, 4).map(r => r.data.message.isError)).toEqual([false, false, true, false])
    expect(notices).toEqual(resume ? [expect.stringContaining('核对候选模型')] : [])
    expect(fake.requests.filter(r => r.method === 'POST').map(r => r.url)).toEqual(['/api/projects/p--plate/builds'])
    expect(end).toEqual({ kind: 'completed' })
  })

  it('resumes on an actual answer after a failed target lookup, before any write', async () => {
    const { notices, end } = await runCadTurn([
      part('work', { action: 'task', intent: 'work' }), part('lookup', { action: 'files' }), answer, stop,
      part('pause', { action: 'task', intent: 'blocked', reason: '等待选择目标' }), stop,
    ], { setup(service) {
      service.firstRead.set('/api/projects/p/target', service.target)
      service.responses.set('/api/projects/p/target', { ...service.target, partId: 'different' })
    } })
    expect(notices).toEqual([expect.stringContaining('执行 CAD 任务')])
    expect(end).toEqual({ kind: 'completed' })
  })

  it.each(['template', 'insert_cell', 'edit_cell'])('keeps full delivery open after %s and run_cells', async (action) => {
    const { notices, fake, end } = await runCadTurn([
      part('work', { action: 'task', intent: 'work' }),
      ...(action === 'edit_cell' ? [part('read', { action: 'cells' })] : []),
      part('save', { action, template: 'plate', cell: 'x', candidate: 'D=2' }), textResponse('已保存。'),
      part('run', { action: 'run_cells' }), textResponse('已运行。'),
      part('pause', { action: 'task', intent: 'blocked', reason: '需确认是否发布' }), stop,
    ])
    expect(notices).toEqual([expect.stringContaining('尚未运行'), expect.stringContaining('核对单元运行结果')])
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(2)
    expect(end).toEqual({ kind: 'completed' })
  })

  it.each(['build', 'inspect', 'no_publish', 'thermal', 'thermal_inspect'])('keeps a failed %s deliverable open without replaying it', async (endStage) => {
    const { notices, fake, end } = await runCadTurn([
      part('scope', { action: 'task', intent: 'work', endStage }), part('build', { action: 'build' }),
      part('poll', { action: 'status', run: 'b1' }), textResponse('构建未通过。'),
      part('pause', { action: 'task', intent: 'blocked', reason: '缺少关键尺寸' }), stop,
    ], { setup(service) { service.responses.set('/api/projects/p--plate/builds/b1', { id: 'b1', state: 'failed' }) } })
    expect(notices).toEqual([expect.stringContaining('诊断构建失败')])
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
    expect(end).toEqual({ kind: 'completed' })
  })

  it('resumes after the dims answer and both Windows API reads, then corrects Python passed as source', async () => {
    const { fake, notices, results, end } = await runCadTurn([
      part('create', { action: 'create', name: '储气筒' }), invalid, answer, skill, read, inspectGuide, stop,
      part('invalid', { action: 'build', source: 'import cadflow as cad\nwall = 2.5' }), stop,
      part('build', { action: 'build', source: 'design.py', candidate: 'import cadflow as cad\nwall = 2.5' }), stop,
      part('status', { action: 'status', run: 'b1' }),
      part('inspect', { action: 'inspect', run: 'b1', stepPath: 'plate.step' }), stop,
      part('inspection', { action: 'inspection', run: INSPECTION }),
      part('publish', { action: 'publish', run: 'b1', inspectionRun: INSPECTION }), textResponse('已发布。'),
    ], { setup(service) { service.files = []; service.unbound = true; service.target.name = '储气筒' } })
    expect(results[1]?.data.error?.code).toBe('INVALID_ARGS')
    expect(JSON.stringify(results[1]?.data.message.content)).toContain('questions[0].id')
    expect(JSON.stringify(results[2]?.data.message.content)).toContain('2.5mm')
    expect(JSON.stringify(results[6]?.data.message.content)).toContain('filename such as design.py')
    expect(notices).toEqual([expect.stringContaining('继续在返回的新零件上建模'), expect.stringContaining('核对工具错误'),
      expect.stringContaining('status run=b1'), expect.stringContaining('inspection run=' + INSPECTION)])
    expect(fake.requests.find(r => r.url.endsWith('/builds'))?.body).toMatchObject({ source: 'design.py', candidate: 'import cadflow as cad\nwall = 2.5' })
    expect(fake.requests.filter(r => r.method === 'POST').map(r => r.url)).toEqual([
      '/api/projects/p/target/new', '/api/projects/p--plate/builds', '/api/projects/p--plate/cad-inspections', '/api/projects/p--plate/builds/b1/publish',
    ])
    expect(end).toEqual({ kind: 'completed' })
  })

  it('ends repeated nonempty stops with a visible reason and recovery, without writing', async () => {
    const { fake, notices, end } = await runCadTurn([part('work', { action: 'task', intent: 'work' }), invalid, answer, skill, read, stop, stop, stop])
    expect(notices).toHaveLength(2)
    expect(end).toMatchObject({ kind: 'error', error: { message: expect.stringMatching(/未完成.*继续/) } })
    expect(fake.requests.every(r => r.method === 'GET')).toBe(true)
  })

  it('keeps an existing obligation after invalid and corrected questions even before the first read', async () => {
    const { notices, end } = await runCadTurn([
      part('task', { action: 'task', intent: 'work' }), invalid, answer, stop,
      part('blocked', { action: 'task', intent: 'blocked', reason: '待外部确认' }), stop,
    ])
    expect(notices).toHaveLength(1)
    expect(end).toEqual({ kind: 'completed' })
  })

  it('tracks preparatory reads only for a declared task, respecting explicit blockers', async () => {
    const active = await runCadTurn([part('task', { action: 'task', intent: 'work' }), skill, read, stop,
      part('pause', { action: 'task', intent: 'blocked', reason: '需要面板确认' }), stop])
    expect(active.notices).toHaveLength(1)
    expect((await runCadTurn([skill, read, stop])).notices).toEqual([])
    expect((await runCadTurn([part('query', { action: 'task', intent: 'read_only' }), answer, skill, read, stop])).notices).toEqual([])
    expect((await runCadTurn([invalid, answer, stop])).notices).toEqual([])
    expect((await runCadTurn([answer, toolCallResponse('plain', 'read', { file_path: 'notes.md' }), stop])).notices).toEqual([])
  })

  it('allows an intentional stop after a guide followed by clarification, without inferring permission', async () => {
    const { notices, fake, end } = await runCadTurn([read, answer, stop, textResponse('先停在这里。')])
    expect(notices).toEqual([expect.stringContaining('仅查询、要求暂停或已完成时直接答复')])
    expect(fake.requests.every(r => r.method === 'GET')).toBe(true)
    expect(end).toEqual({ kind: 'completed' })
  })

  it('respects a change from inspection to read-only and later build-only work without reviving inspection', async () => {
    const { notices, fake, results, end } = await runCadTurn([
      part('scope', { action: 'task', intent: 'work', endStage: 'inspect' }), answer,
      part('query', { action: 'task', intent: 'read_only' }), read, part('saved', { action: 'source' }),
      part('denied', { action: 'build' }), part('resume', { action: 'task', intent: 'work', endStage: 'build' }),
      part('build', { action: 'build' }), part('status', { action: 'status', run: 'b1' }), stop,
    ])
    expect(results.map(r => r.data.message.isError)).toEqual([false, false, false, false, false, true, false, false, false])
    expect(notices).toEqual([])
    expect(fake.requests.filter(r => r.method === 'POST').map(r => r.url)).toEqual(['/api/projects/p--plate/builds'])
    expect(end).toEqual({ kind: 'completed' })
  })

  it('keeps unregistered delivery guidance in the actual result without opening another turn', async () => {
    const { requests, fake, notices, end } = await runCadTurn([
      part('files', { action: 'files' }), part('build', { action: 'build' }),
      part('status', { action: 'status', run: 'b1' }),
      part('inspect', { action: 'inspect', run: 'b1', stepPath: 'plate.step' }),
      part('check', { action: 'inspection', run: INSPECTION }), stop,
    ])
    const messages = requests.at(-1)!.messages
    for (const id of ['status', 'check']) {
      const result = messages.find(m => m.role === 'tool' && m.toolCallId === id)
      expect(result?.content).toMatchObject([
        { type: 'text' },
        { type: 'text', text: expect.stringMatching(/本轮构建 b1 已成功，尚未发布.*只构建、只检查、禁止发布.*核对授权及验收条件/) },
      ])
    }
    expect(notices).toEqual([])
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(2)
    expect(end).toEqual({ kind: 'completed' })
  })

  it('allows a successful build or standalone inspection to be the last requested operation', async () => {
    for (const steps of [
      [part('build', { action: 'build' }), part('status', { action: 'status', run: 'b1' })],
      [part('inspect', { action: 'inspect', run: 'b1', stepPath: 'plate.step' }), part('check', { action: 'inspection', run: INSPECTION })],
    ]) {
      const { notices, fake, end } = await runCadTurn([...steps, stop])
      expect(notices).toEqual([])
      expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
      expect(end).toEqual({ kind: 'completed' })
    }
  })

  it.each(['build', 'inspection', 'notebook'])('allows an unpublished %s report after one advisory', async (boundary) => {
    const report = textResponse('本次结果尚未发布。')
    const { notices, results, fake, end } = await runCadTurn([
      part('work', { action: 'task', intent: 'work' }),
      ...(boundary === 'notebook' ? [part('run', { action: 'run_cells' })] : [
        part('build', { action: 'build' }), part('status', { action: 'status', run: 'b1' }),
      ]),
      ...(boundary === 'inspection' ? [
        part('inspect', { action: 'inspect', run: 'b1', stepPath: 'plate.step' }),
        part('check', { action: 'inspection', run: INSPECTION }),
      ] : []),
      report, report, report,
    ], { setup(service) {
      service.responses.set('/api/projects/p--plate/parametric/agent/cells/run', { cells: [{ status: 'idle', errors: [] }] })
    } })
    expect(results.every(r => !r.data.message.isError)).toBe(true)
    expect(notices).toEqual([expect.stringContaining('未发布')])
    expect(fake.requests.some(r => r.url.endsWith('/publish'))).toBe(false)
    expect(end).toEqual({ kind: 'completed' })
  })

  it.each([{ status: 'idle', errors: ['failed'] }, { status: 'stale' }, { status: 'idle', blocked: true }])(
    'keeps an unresolved notebook run mandatory for %j', async (cell) => {
      const { notices, end } = await runCadTurn([
        part('work', { action: 'task', intent: 'work' }), part('run', { action: 'run_cells' }), stop, stop, stop,
      ], { setup(service) {
        service.responses.set('/api/projects/p--plate/parametric/agent/cells/run', { cells: [cell] })
      } })
      expect(notices).toHaveLength(2)
      expect(end).toMatchObject({ kind: 'error', error: { message: expect.stringContaining('核对参数化交付') } })
    })

  it('continues explicit full delivery after nonempty progress stops at both successful boundaries', async () => {
    const side = { kind: 'side', a: 0, b: 2, direction: [1, 0, 0] }
    const sample = { kind: 'surface_sample', origin: [0, 0, 20], direction: [0, 0, -1] }
    const { notices, results, fake, end } = await runCadTurn([
      part('work', { action: 'task', intent: 'work' }), part('build', { action: 'build' }),
      part('status', { action: 'status', run: 'b1' }), textResponse('构建已成功，我接着核对模型。'),
      part('inspect', { action: 'inspect', run: 'b1', stepPath: 'plate.step', sourceHash: 'a'.repeat(64), checks: JSON.stringify([side, sample]) }),
      part('check', { action: 'inspection', run: INSPECTION }), textResponse('检查已经结束，正在核对交付结果。'),
      part('publish', { action: 'publish', run: 'b1' }), textResponse('已发布。'),
    ], { setup(service) {
      service.responses.set('/api/projects/p--plate/cad-inspections/' + INSPECTION, { id: INSPECTION, state: 'succeeded',
        result: { features: { checks: [{ request: side, status: 'unknown', side: 'positive', actual: 8 },
          { request: sample, status: 'unknown', available: false }] } } })
    }, vision: true, photo })
    expect(notices.every(n => n.includes('reference_image 和 candidate_views'))).toBe(true)
    expect(notices).toEqual([expect.stringContaining('构建 b1 已成功'), expect.stringContaining(`检查 ${INSPECTION} 已结束`)])
    expect(notices[1]).toContain('不要传本次 inspectionRun')
    expect(lastCommand(fake)).not.toHaveProperty('inspectionRun')
    expect(results.every(r => !r.data.message.isError)).toBe(true)
    expect(fake.requests.filter(r => r.method === 'POST').map(r => r.url)).toEqual([
      '/api/projects/p--plate/builds', '/api/projects/p--plate/cad-inspections', '/api/projects/p--plate/builds/b1/publish',
    ])
    expect(end).toEqual({ kind: 'completed' })
  })

  it.each([
    [{ target: 0 }, 'pass', 'unknown', false, true],
    [{ depths: [1, 3] }, 'pass', 'unknown', false, true],
    [{ annotation: '10 mm' }, 'unknown', 'unknown', false, false],
    [{ target: 10 }, 'fail', 'unknown', false, false],
    [{ target: 10 }, 'pass', 'fail', false, false],
    [{ target: 10 }, 'pass', 'unknown', true, false],
  ] as const)('recommends only current passing judged inspections with %j, %s, %s and stale=%s', async (request, status, measured, stale, eligible) => {
    const checks = [{ request, status }, { request: { kind: 'side' }, status: measured }]
    const { notices } = await runCadTurn([
      part('work', { action: 'task', intent: 'work' }),
      part('inspect', { action: 'inspect', run: 'b1', stepPath: 'plate.step' }),
      part('check', { action: 'inspection', run: INSPECTION }), stop, stop,
      part('pause', { action: 'task', intent: 'blocked', reason: 'Awaiting user review' }), textResponse('等待确认。'),
    ], { setup(service) {
      service.responses.set('/api/projects/p--plate/cad-inspections/' + INSPECTION,
        { id: INSPECTION, state: 'succeeded', stale, result: { features: { checks } } })
    } })
    expect(notices[0]).toContain(eligible ? 'inspectionRun=' + INSPECTION : '不得绕过检查发布')
    expect(notices).toHaveLength(eligible ? 1 : 2)
  })

  it('blocks a replay after a reminder but accepts a changed build input', async () => {
    const { fake, results, end } = await runCadTurn([
      part('build', { action: 'build' }), stop, part('poll', { action: 'status', run: 'b1' }),
      part('repeat', { action: 'build', source: 'plate.py' }),
      part('change', { action: 'build', source: 'plate.py', engine: 'gmsh' }),
      part('finish', { action: 'status', run: 'b1' }), stop,
    ])
    expect(results.map(r => r.data.message.isError)).toEqual([false, false, true, false, false])
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(2)
    expect(end).toEqual({ kind: 'completed' })
  })

  it('keeps read-only queries from cancelling jobs and allows a requested stop on the tracked job', async () => {
    const { fake, results, notices, end } = await runCadTurn([
      part('start', { action: 'thermal_start', source: 'plate.step' }),
      part('query', { action: 'task', intent: 'read_only' }), part('denied', { action: 'thermal_cancel', run: 'j1' }),
      part('pause', { action: 'task', intent: 'blocked', reason: '用户要求停止' }),
      part('other', { action: 'thermal_cancel', run: 'j2' }), part('cancel', { action: 'thermal_cancel', run: 'j1' }), stop,
    ], { setup(service) {
      service.responses.set('/api/projects/p--plate/thermal', { id: 'j1', state: 'running' })
      service.responses.set('/api/projects/p--plate/thermal/j1/cancel', { id: 'j1', state: 'cancelled' })
    } })
    expect(results.map(r => r.data.message.isError)).toEqual([false, false, true, false, true, false])
    expect(fake.requests.filter(r => r.url.endsWith('/cancel')).map(r => r.url)).toEqual(['/api/projects/p--plate/thermal/j1/cancel'])
    expect(notices).toEqual([])
    expect(end).toEqual({ kind: 'completed' })
  })

  it('respects skipped questions, token limits and silent child waits', async () => {
    const work = part('task', { action: 'task', intent: 'work' })
    expect((await runCadTurn([work, answer, skill, stop], { skipped: true })).notices).toEqual([])
    expect((await runCadTurn([work, answer, skill, stop], { denied: true })).notices).toEqual([])
    const exhausted = await runCadTurn([answer, skill, ...Array.from({ length: 6 }, () => maxTokensResponse('截断'))])
    expect(exhausted.end).toEqual({ kind: 'max-tokens' })
    expect(exhausted.notices).toHaveLength(5)
    expect(exhausted.results).toHaveLength(2)
    const resumed = await runCadTurn([answer, skill, maxTokensResponse('先检查并创建'), part('read', { action: 'task', intent: 'read_only' }), stop])
    expect(resumed.end).toEqual({ kind: 'completed' })
    expect(resumed.notices).toHaveLength(1)
    expect(resumed.results).toHaveLength(3)
    const disabled = await runCadTurn([answer, skill, maxTokensResponse('截断')], { budget: 0 })
    expect(disabled.end).toEqual({ kind: 'max-tokens' })
    expect(disabled.notices).toEqual([])
    const wait = await runCadTurn([answer, skill, [{ type: 'finish', reason: { kind: 'stop' } }]], { waiting: true })
    expect(wait.notices).toEqual([])
    expect(wait.end).toEqual({ kind: 'completed' })
  })

  it.each([
    ['structural', 'structural', { state: 'running' }, { state: 'succeeded' }],
    ['thermal', 'thermal', { state: 'queued' }, { state: 'cancelled' }],
    ['optimization', 'optimizations', { phase: 'awaiting_proposal' }, { phase: 'completed' }],
  ] as const)('queries only the existing %s job until terminal', async (type, path, started, ended) => {
    const start = { action: type + '_start', run: 'baseline', source: 'plate.step' }
    const { fake, notices, end } = await runCadTurn([
      part('start', start), stop, part('duplicate', start), stop,
      part('poll', { action: type + '_status', run: 'job1' }), textResponse('已返回结果。'),
    ], { setup(service) {
      service.responses.set('/api/projects/p--plate/' + path, { id: 'job1', ...started })
      service.responses.set('/api/projects/p--plate/' + path + '/job1', { id: 'job1', ...ended })
    } })
    expect(notices).toHaveLength(2)
    for (const notice of notices) expect(notice).toContain(type + '_status run=job1')
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
    expect(end).toEqual({ kind: 'completed' })
  })

  it('publishes a settled 202 build after a single internal read without asking the model to poll', async () => {
    const id = '12345678-0000-4000-8000-000000000000'
    const path = '/api/projects/p--plate/builds'
    const { notices, fake, results, end } = await runCadTurn([
      part('build', { action: 'build' }), part('publish', { action: 'publish', run: id }), textResponse('已发布。'),
    ], { setup(service) {
      service.buildStatus = 202
      service.responses.set(path, { id, state: 'preparing' })
      service.responses.set(path + '/' + id, { id, state: 'succeeded', artifacts: [{ path: 'plate.step' }] })
      service.responses.set(path + '/' + id + '/publish', { path: 'builds/' + id, revision: 'published' })
    } })
    expect(notices).toEqual([])
    expect(results.every(r => !r.data.message.isError)).toBe(true)
    expect(results[0]?.data.message.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"state":"succeeded"') })
    expect(fake.requests.filter(r => r.url.startsWith(path)).map(r => [r.method, r.url])).toEqual([
      ['POST', path], ['GET', path + '/' + id + '?waitMs=8000'], ['GET', path + '/' + id], ['POST', path + '/' + id + '/publish'],
    ])
    expect(end).toEqual({ kind: 'completed' })
  })

  it('polls through short running builds and inspections without replaying submissions or handing off early', async () => {
    const status = '/api/projects/p--plate/builds/b1'
    const inspection = '/api/projects/p--plate/cad-inspections/' + INSPECTION
    const { notices, fake, results, end } = await runCadTurn([
      part('build', { action: 'build' }), part('poll', { action: 'status', run: 'b1' }),
      part('inspect', { action: 'inspect', run: 'b1', stepPath: 'plate.step' }),
      part('check', { action: 'inspection', run: INSPECTION }),
      part('publish', { action: 'publish', run: 'b1', inspectionRun: INSPECTION }), textResponse('已发布。'),
    ], { setup(service) {
      service.firstRead.set(status, { id: 'b1', state: 'running' })
      service.firstRead.set(inspection, { id: INSPECTION, state: 'running' })
    } })
    expect(notices).toEqual([])
    expect(results.every(r => !r.data.message.isError)).toBe(true)
    expect(results.map(r => r.data.message.content.length)).toEqual([1, 2, 1, 2, 1])
    for (const i of [1, 3]) {
      const [raw, advice] = results[i]!.data.message.content
      expect(raw).toMatchObject({ type: 'text', text: expect.stringContaining('"state":"succeeded"') })
      expect(advice).toMatchObject({ type: 'text', text: expect.stringContaining('本轮构建 b1 已成功，尚未发布') })
      expect(advice).not.toMatchObject({ text: expect.stringMatching(/仍在执行|恢复查询/) })
    }
    for (const url of [status, inspection]) {
      const reads = fake.requests.filter(r => r.method === 'GET' && r.url.split('?')[0] === url)
      // Publication reads the build once more to measure it.
      expect(reads.map(r => r.url)).toEqual([url, url + '?waitMs=8000', ...url === status ? [url] : []])
    }
    expect(fake.requests.filter(r => r.method === 'POST').map(r => r.url)).toEqual([
      '/api/projects/p--plate/builds', '/api/projects/p--plate/cad-inspections', status + '/publish',
    ])
    expect(end).toEqual({ kind: 'completed' })
  })

  it.each(['running', 'queued'])('hands off only after the matching run is confirmed %s, even at the reminder limit', async (state) => {
    const { notices, results, end } = await runCadTurn([
      part('build', { action: 'build' }), stop, stop,
      ...[1, 2, 3].map(i => part('poll' + i, { action: 'status', run: 'b1' })),
      textResponse('b1 仍在执行，可用 status run=b1 查询。'),
    ], { commandTimeoutMs: 400, setup(service) {
      service.responses.set('/api/projects/p--plate/builds/b1', { id: 'b1', state })
    } })
    expect(notices).toHaveLength(2)
    expect(results[0]?.data.message.content).toHaveLength(1)
    for (const result of results.slice(1)) expect(result.data.message.content[1]).toMatchObject({
      type: 'text', text: expect.stringContaining('status run=b1 恢复查询'),
    })
    expect(end).toEqual({ kind: 'completed' })
  })

  it('keeps a bounded stop when a different job is queried', async () => {
    const { notices, end } = await runCadTurn([
      part('build', { action: 'build' }), part('other', { action: 'status', run: 'b2' }), stop, stop, stop,
    ], { setup(service) {
      service.responses.set('/api/projects/p--plate/builds/b2', { id: 'b2', state: 'running' })
    } })
    expect(notices).toHaveLength(2)
    expect(end).toMatchObject({ kind: 'error', error: { message: expect.stringContaining('status（b1）') } })
  })

  it.each(['build', 'inspect', 'no_publish', 'thermal', 'thermal_inspect'])('respects the requested %s end stage', async (endStage) => {
    const thermal = endStage === 'thermal' || endStage === 'thermal_inspect'
    const inspect = endStage === 'inspect'
    const { notices, end, fake, results } = await runCadTurn([
      part('scope', { action: 'task', intent: 'work', endStage }),
      part('start', { action: thermal ? (endStage === 'thermal' ? 'thermal_start' : 'thermal_inspect') : 'build',
        source: thermal ? 'plate.step' : 'plate.py' }), stop,
      part('poll', { action: thermal ? (endStage === 'thermal' ? 'thermal_status' : 'thermal_inspection') : 'status', run: 'b1' }),
      ...(inspect ? [stop, part('inspect', { action: 'inspect', run: 'b1', stepPath: 'plate.step' }),
        part('check', { action: 'inspection', run: INSPECTION })] : []),
      textResponse('已核对结果。'),
    ], { setup(service) {
      const route = '/api/projects/p--plate/thermal' + (endStage === 'thermal_inspect' ? '/inspections' : '')
      service.responses.set(route, { id: 'b1', state: 'running' })
      service.responses.set(route + '/b1', { id: 'b1', state: 'succeeded' })
    } })
    expect(results.every(r => !r.data.message.isError)).toBe(true)
    expect(notices).toHaveLength(inspect ? 2 : 1)
    if (inspect) expect(notices[1]).toContain('只报告检查结果，不发布')
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(inspect ? 2 : 1)
    expect(end).toEqual({ kind: 'completed' })
  })

  it.each(['build', 'no_publish'])('honors a late %s limit without reopening a finished build', async (endStage) => {
    const { notices, fake, end } = await runCadTurn([
      part('build', { action: 'build' }), part('status', { action: 'status', run: 'b1' }),
      part('scope', { action: 'task', intent: 'work', endStage }), stop,
    ])
    expect(notices).toEqual([])
    expect(fake.requests.filter(r => r.method === 'POST').map(r => r.url)).toEqual(['/api/projects/p--plate/builds'])
    expect(end).toEqual({ kind: 'completed' })
  })

  it.each(['pass', 'fail', 'unknown'])('keeps a completed inspection with verdict %s closed when the same stop limit is registered again', async (status) => {
    const limit = { action: 'task', intent: 'work', endStage: 'inspect' }
    const { notices, results, fake, end } = await runCadTurn([
      part('scope', limit), part('build', { action: 'build' }), part('status', { action: 'status', run: 'b1' }),
      part('inspect', { action: 'inspect', run: 'b1', stepPath: 'plate.step' }),
      part('check', { action: 'inspection', run: INSPECTION }), part('repeat', limit), stop,
    ], { setup(service) {
      const checks = [{ request: { target: 10 }, status }]
      service.responses.set('/api/projects/p--plate/cad-inspections/' + INSPECTION,
        { id: INSPECTION, state: 'succeeded', stale: false, result: { features: { checks } } })
    } })
    expect(results.map(r => r.data.message.isError)).toEqual(Array(6).fill(false))
    expect(notices).toEqual([])
    expect(fake.requests.filter(r => r.method === 'POST').map(r => r.url)).toEqual([
      '/api/projects/p--plate/builds', '/api/projects/p--plate/cad-inspections',
    ])
    expect(end).toEqual({ kind: 'completed' })
  })

  it('does not demand publication after an extra inspection on a build-only task', async () => {
    const { notices, end, fake, results } = await runCadTurn([
      part('scope', { action: 'task', intent: 'work', endStage: 'build' }),
      part('build', { action: 'build', source: 'plate.py' }),
      part('status', { action: 'status', run: 'b1' }),
      part('inspect', { action: 'inspect', run: 'b1', stepPath: 'plate.step' }),
      part('check', { action: 'inspection', run: INSPECTION }),
      textResponse('已构建并核对，未发布。'),
    ])
    expect(results.every(r => !r.data.message.isError)).toBe(true)
    expect(notices).toEqual([])
    expect(fake.requests.some(r => r.url.endsWith('/publish'))).toBe(false)
    expect(end).toEqual({ kind: 'completed' })
  })

  it('blocks thermal preparation on stale workspace geometry when the build cannot be published', async () => {
    const { notices, end, fake, results } = await runCadTurn([
      part('scope', { action: 'task', intent: 'work', endStage: 'thermal_inspect' }),
      part('build', { action: 'build', source: 'plate.py' }),
      part('status', { action: 'status', run: 'b1' }),
      part('inspect', { action: 'inspect', run: 'b1', stepPath: 'plate.step' }),
      part('check', { action: 'inspection', run: INSPECTION }), stop,
      part('thermal', { action: 'thermal_inspect', source: 'plate.step' }),
      part('blocked', { action: 'task', intent: 'blocked', reason: '需确认发布新构建。' }),
      textResponse('新构建尚未发布，未分析旧模型。'),
    ])
    expect(JSON.stringify(results[5]?.data.message.content)).toContain('尚未发布')
    expect(notices).toEqual([expect.stringContaining('核对热分析输入')])
    expect(fake.requests.some(r => r.url.endsWith('/publish') || r.url.includes('/thermal'))).toBe(false)
    expect(end).toEqual({ kind: 'completed' })
  })

  it('passes source weight uses to the model without inventing carrier slots or native controls', async () => {
    const receiptPath = 'exports/CATPart/123/spline.CATPart.json'
    const source = { name: 'Pull', sourceSlot: [3, 1], weight: 1.25 }
    const mapped = { ...source, carrierSlot: [2, 3], point: 'Crown' }
    const evidence = { receiptPath, provenance: 'at_export', projectCopyState: 'as_exported', liveLinkVerified: false,
      warning: 'Export only', method: 'built-in-reference-net', catiaVerified: false, liveGeometry: false, linkage: 'none',
      surfaceMapping: 'recorded', surfaceControls: [], surfaceTargetCount: 0, sourceWeightUpdate: 'source_rebuild_required' }
    for (const [selector, result] of [
      [{ parameter: source.name }, { status: 'unbound', surfacePointCount: 0, sourceWeightUseCount: 42,
        sourceWeightUsesTruncated: true, sourceWeightUses: [source, { ...source, sourceSlot: [1, 2] }] }],
      [{ controlPoint: mapped.point }, { status: 'reference_only', pointState: 'reference', referenceSlot: mapped.carrierSlot,
        surfaceUpdate: 'source_rebuild_required', surfacePointCount: 1, sourceWeightUseCount: 1, sourceWeightUses: [mapped] }],
    ] as const) {
      const reply = { partId: 'part1', revision: 'r1', modelHash: 'a'.repeat(64), available: true,
        native: { ...evidence, ...selector, ...result } }
      const { requests, fake } = await runCadTurn([
        part('weights', { action: 'design', receiptPath, ...selector }), textResponse('已核对源权重。'),
      ], { setup(service) {
        Object.assign(service.target, { revision: 'r1' })
        service.responses.set('/api/projects/p/target/design', reply)
      } })
      expect(requests[1]?.messages).toContainEqual(expect.objectContaining({
        role: 'tool', content: [{ type: 'text', text: JSON.stringify(reply) }],
      }))
      const queries = fake.requests.filter(req => req.url.includes('/target/design'))
      expect(queries).toHaveLength(1)
      const query = new URL(queries[0]!.url, fake.url).searchParams
      expect(Object.fromEntries(query)).toMatchObject({ receiptPath, ...selector })
      expect(query.has('controlOffset')).toBe(false)
    }
  })

  it('passes conic-blend endpoints and tangent intersections as reported native controls', async () => {
    const input = { patch: 1, sourceId: 'section', kind: 'BSpline', role: 'native-control',
      name: 'rise', parameterLabel: '截面高度', root: 'Net_001' }
    const reply = { partId: 'part1', revision: 'r1', modelHash: 'a'.repeat(64), available: true, native: {
      receiptPath: 'exports/CATPart/123/part.CATPart.json', provenance: 'at_export', projectCopyState: 'as_exported',
      liveLinkVerified: false, warning: 'Export only', action: 'conic-blend', method: 'surface-native', parameter: input.name,
      status: 'surface_control_at_export', surfaceUpdate: 'native_surface_at_export', surfaceMapping: 'recorded',
      surfaceTargetCount: 2, surfacePointCount: 2, surfaceControls: [
        { ...input, point: 'U01 V01', axes: ['Z'] },
        { ...input, point: 'Section 1 tangent', axes: ['X', 'Z'] },
      ],
    } }
    const { requests } = await runCadTurn([
      part('section', { action: 'design', currentExport: true, parameter: input.name }), textResponse('已核对截面控制点。'),
    ], { setup(service) {
      Object.assign(service.target, { revision: 'r1' })
      service.responses.set('/api/projects/p/target/design', reply)
    } })
    expect(requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: 'tool', content: [{ type: 'text', text: JSON.stringify(reply) }],
    }))
  })

  it.each([
    { action: 'surface-native', method: 'surface-native', field: 'tangentPole', compact: false },
    { action: 'conic-blend', method: 'surface-native', field: 'knotPole', compact: false },
    { action: 'conic-blend', method: 'surface-native', field: 'knotPole', compact: true },
    { action: 'surface-native', method: 'surface-native', field: 'knotPole', compact: false },
    { action: 'surface-native', method: undefined, field: 'knotPole', compact: false },
  ])('passes $action $field supports without direct targets (method=$method, compact=$compact)', async ({ action, method, field, compact }) => {
    const controlPoint = '过渡点'
    const pole = { point: controlPoint, left: '入侧', right: '出侧', ratio: 0.37 }
    const shared = { patch: 1, role: 'native-control', root: 'Net_Span', name: 'span', parameterLabel: '跨距' }
    const reply = { partId: 'part1', revision: 'r1', modelHash: 'a'.repeat(64), available: true, native: {
      receiptPath: 'exports/CATPart/123/part.CATPart.json', provenance: 'at_export', projectCopyState: 'as_exported',
      liveLinkVerified: false, warning: 'Export only', action, method, controlPoint, pointState: 'dependent',
      surfaceMapping: 'recorded', surfaceControls: [], surfaceTargetCount: 0, surfacePointCount: 1, [field]: pole,
      tangentSupports: compact ? {
        left: { point: pole.left, lookupRequired: true }, right: { point: pole.right, lookupRequired: true },
      } : {
        left: { point: pole.left, lookupRequired: false, patches: [1], state: 'driven',
          drivenAxes: ['X'], freeAxes: ['Y', 'Z'], controls: [{ ...shared, axes: ['X'] }] },
        right: { point: pole.right, lookupRequired: false, patches: [1], state: 'driven',
          drivenAxes: ['Z'], freeAxes: ['X', 'Y'], controls: [{ ...shared, axes: ['Z'] }] },
      },
    } }
    const { requests, fake } = await runCadTurn([
      part('pole', { action: 'design', currentExport: true, controlPoint }), textResponse('已查到两侧支点。'),
    ], { setup(service) {
      Object.assign(service.target, { revision: 'r1' })
      service.responses.set('/api/projects/p/target/design', reply)
    } })
    expect(requests[1]?.messages).toContainEqual(expect.objectContaining({
      role: 'tool', content: [{ type: 'text', text: JSON.stringify(reply) }],
    }))
    expect(fake.requests.filter(req => req.url.includes('/target/design'))).toHaveLength(1)
  })

  it('passes all six parameter gap examples including both kinds for one input from status and publish to the next model request', async () => {
    const parameterGaps = { parameterCount: 5, examples: [
      { parameter: 'pitch', featureId: 'rib', kind: 'dependencyOnly', path: 'offset' },
      { parameter: 'pitch', featureId: 'pattern', kind: 'untraced' },
      { parameter: 'angle', featureId: 'sweep', kind: 'untraced' },
      { parameter: 'span', featureId: 'profile', kind: 'dependencyOnly', path: 'width' },
      { parameter: 'rise', featureId: 'guide', kind: 'untraced' },
      { parameter: 'clearance', featureId: 'slot', kind: 'dependencyOnly', path: 'depth' },
    ] }
    const feedback = { status: 'captured', parameterCount: 6, parameterGaps }
    const status = { id: 'b1', state: 'succeeded', designFeedback: { stage: 'build', ...feedback } }
    const receipt = { path: 'builds/b1', revision: 'rev1', primarySource: 'plate.py', designFeedback: { stage: 'published', ...feedback } }
    const { results, requests } = await runCadTurn([
      part('build', { action: 'build', source: 'plate.py' }),
      part('status', { action: 'status', run: 'b1' }),
      part('publish', { action: 'publish', run: 'b1' }), textResponse('已发布。'),
    ], { setup(service) {
      service.responses.set('/api/projects/p--plate/builds/b1', status)
      service.responses.set('/api/projects/p--plate/builds/b1/publish', receipt)
    } })
    for (const [index, reply] of [[1, status], [2, receipt]] as const) {
      const content = [{ type: 'text', text: JSON.stringify(reply === status ? reply
        : { userNotes: ['这一版没有量到穿插和分块，不能说没有问题。'], ...reply }) }]
      if (reply === status) content.push({ type: 'text', text: expect.stringContaining('本轮构建 b1 已成功，尚未发布') })
      expect(results[index]?.data.message.content).toEqual(content)
      expect(requests[index + 1]?.messages).toContainEqual(expect.objectContaining({ role: 'tool', content }))
    }
  })

  it('uses the published build archive for subsequent simulation and rejects the old filename', async () => {
    const { results, fake } = await runCadTurn([
      part('build', { action: 'build', source: 'plate.py' }),
      part('status', { action: 'status', run: 'b1' }),
      part('publish', { action: 'publish', run: 'b1' }),
      part('old', { action: 'thermal_inspect', source: 'plate.step' }),
      part('new', { action: 'thermal_inspect', source: 'builds/b1/plate.step' }),
      part('blocked', { action: 'task', intent: 'blocked', reason: '待确认工况。' }),
      textResponse('已使用新版本。'),
    ], { setup(service) {
      service.responses.set('/api/projects/p--plate/builds/b1/publish', { path: 'builds/b1', revision: 'rev1', primarySource: 'plate.py' })
    } })
    expect(results[3]?.data.message.isError).toBe(true)
    const requests = fake.requests.filter(r => r.url.endsWith('/thermal/inspections'))
    expect(requests).toHaveLength(1)
    expect(requests[0]?.body).toMatchObject({ source: 'builds/b1/plate.step' })
  })

  it('pins the published revision when the user confirms a prior build in a new turn', async () => {
    const { fake } = await runCadTurn([
      part('publish', { action: 'publish', run: 'b1' }),
      part('new', { action: 'thermal_inspect', source: 'builds/b1/plate.step' }),
      textResponse('已检查新版本。'),
    ], { setup(service) {
      service.responses.set('/api/projects/p--plate/builds/b1/publish', { path: 'builds/b1', revision: 'rev1', primarySource: 'plate.py' })
    } })
    expect(fake.requests.filter(r => r.url.endsWith('/thermal/inspections'))).toHaveLength(1)
  })

  it('does not let a failed reference, read or busy rejection disable the next build', async () => {
    const { results, notices, end } = await runCadTurn([
      part('scope', { action: 'task', intent: 'work', endStage: 'build' }),
      part('ref', { action: 'reference', reference: 'missing' }), part('list', { action: 'files' }),
      part('busy', { action: 'build' }), part('check', { action: 'files' }), part('accepted', { action: 'build' }),
      stop, part('status', { action: 'status', run: 'b1' }), textResponse('构建成功。'),
    ], { setup(service) {
      service.failures.set('/api/projects/p--plate/files', 500)
      service.failures.set('/api/projects/p--plate/builds', 409)
    } })
    expect(results.map(r => r.data.message.isError)).toEqual([false, true, true, true, false, false, false])
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('status run=b1')
    expect(end).toEqual({ kind: 'completed' })
  })

  it('allows reads, guards writes immediately and releases only the missing run on 404', async () => {
    const { results, notices, fake, end } = await runCadTurn([
      part('scope', { action: 'task', intent: 'work', endStage: 'build' }),
      part('build', { action: 'build' }), part('duplicate', { action: 'build' }), stop,
      part('list', { action: 'files' }), part('foreign', { action: 'status', run: 'other' }),
      part('duplicate2', { action: 'build' }), part('missing', { action: 'status', run: 'b1' }),
      part('list2', { action: 'files' }), part('fresh', { action: 'build' }), stop,
      part('success', { action: 'status', run: 'b1' }), textResponse('已核对新构建。'),
    ], { setup(service) {
      service.failures.set('/api/projects/p--plate/builds/other', 404)
      service.failures.set('/api/projects/p--plate/builds/b1', 404)
    } })
    expect(results.map(r => r.data.message.isError)).toEqual([false, false, true, false, true, true, true, false, false, false])
    expect(results[6]?.data.message.content[0]).toMatchObject({ text: expect.stringContaining('找不到任务 b1') })
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(2)
    expect(notices).toHaveLength(2)
    expect(end).toEqual({ kind: 'completed' })
  })

  it('keeps publication outside a limited notebook task', async () => {
    const { notices, results, fake, end } = await runCadTurn([
      part('scope', { action: 'task', intent: 'work', endStage: 'no_publish' }),
      part('read', { action: 'cells' }),
      part('edit', { action: 'edit_cell', cell: 'Ax7k', candidate: 'x=2' }),
      part('run', { action: 'run_cells' }), part('forbidden', { action: 'publish_parametric' }), stop,
    ])
    expect(notices).toEqual([])
    expect(results.at(-1)?.data.message.isError).toBe(true)
    expect(fake.requests.some(r => r.url.endsWith('/publish'))).toBe(false)
    expect(end).toEqual({ kind: 'completed' })
  })

  it('does not release an unknown write on an answer, task change, unrelated status or publication switch', async () => {
    const task = { action: 'task', intent: 'work', publishedRevision: 'r1' }
    const { results, notices, fake } = await runCadTurn([
      part('build', { action: 'build' }), answer, part('resume', { action: 'task', intent: 'work' }),
      part('old', { action: 'status', run: 'b1' }), part('switch', task),
      part('retry', { action: 'build' }), part('stale', { action: 'structural_start', source: 'plate.step' }), stop,
      part('blocked', { action: 'task', intent: 'blocked', reason: '没有匹配的构建记录' }), textResponse('构建结果未确认。'),
    ], { setup(service) {
      Object.assign(service.target, { revision: 'r1', primarySource: 'plate.py', formats: ['plate.step'] })
      service.failures.set('/api/projects/p--plate/builds', 500)
    } })
    expect(results.map(r => r.data.message.isError)).toEqual([true, false, false, false, true, true, true, false])
    expect(notices).toEqual([expect.stringContaining('先用 builds')])
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
  })

  it('offers a read or explicit blocker instead of a retry after a lost build response', async () => {
    const { notices, fake, end } = await runCadTurn([
      part('scope', { action: 'task', intent: 'work' }), part('build', { action: 'build' }), stop,
      part('find', { action: 'builds' }), part('blocked', { action: 'task', intent: 'blocked', reason: '未找到本次记录' }), stop,
    ], { setup(service) {
      service.failures.set('/api/projects/p--plate/builds', 500)
      service.responses.set('/api/projects/p--plate/builds', [])
    } })
    expect(notices).toEqual([expect.stringMatching(/builds.*status.*不要重复提交.*blocked/)])
    expect(end).toEqual({ kind: 'completed' })
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
  })

  it('accepts a new build after cancel times out and the same job reports cancelled', async () => {
    const { results, notices, fake, end } = await runCadTurn([
      part('start', { action: 'thermal_start', source: 'plate.step' }),
      part('cancel', { action: 'thermal_cancel', run: 'j1' }),
      part('other', { action: 'thermal_status', run: 'j2' }),
      part('repeat', { action: 'thermal_cancel', run: 'j1' }), stop,
      part('check', { action: 'thermal_status', run: 'j1' }),
      part('build', { action: 'build' }), part('poll', { action: 'status', run: 'b1' }), stop,
    ], { setup(service) {
      const base = '/api/projects/p--plate/thermal'
      service.responses.set(base, { id: 'j1', state: 'running' })
      service.failures.set(base + '/j1/cancel', 408)
      for (const id of ['j1', 'j2']) service.responses.set(base + '/' + id, { id, state: 'cancelled' })
    } })
    expect(results.map(r => r.data.message.isError)).toEqual([false, true, false, true, false, false, false])
    expect(notices).toEqual([expect.stringContaining('thermal_status run=j1')])
    expect(fake.requests.filter(r => r.method === 'POST').map(r => r.url)).toEqual([
      '/api/projects/p--plate/thermal', '/api/projects/p--plate/thermal/j1/cancel', '/api/projects/p--plate/builds',
    ])
    expect(end).toEqual({ kind: 'completed' })
  })

  it('retains the saved-source retry instructions after reading and stops at the second conflict', async () => {
    const build = { action: 'build', source: 'plate.py' }
    const { fake, notices, end } = await runCadTurn([
      part('first', build), part('read', { action: 'source' }), stop, part('retry', build), textResponse('仍有冲突。'),
    ], { setup(service) {
      service.responses.delete('/api/projects/p--plate/builds')
      service.buildStatus = 412
    } })
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('仅用原 source 和新的 expectedSourceHash 重建，不提交 candidate 或 parameterEdit')
    expect(notices[0]).toContain('不要要求用户修改 Python 或手动构建')
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(2)
    expect(end).toEqual({ kind: 'completed' })
  })

  it('stops at a real draft blocker or a disabled or exhausted continuation budget', async () => {
    const draft = await runCadTurn([answer, part('build', { action: 'build' }), stop], {
      setup(service) { service.target.dirty = true },
    })
    expect(draft.notices).toEqual([])
    expect(draft.fake.requests.every(r => r.method === 'GET')).toBe(true)
    expect((await runCadTurn([answer, read, stop], { budget: 0 })).notices).toEqual([])
    const limited = await runCadTurn([answer, read, stop, part('build', { action: 'build' }), stop], { budget: 1 })
    expect(limited.notices).toHaveLength(1)
    expect(limited.end).toMatchObject({ kind: 'error', error: { message: expect.stringContaining('status（b1）') } })
  })
})

describe('cad_part selected target', () => {
  it('admits previous reference_image only for an explicitly bound ordinary follow-up and rechecks after reading', async () => {
    const { ctx, session, call, fake } = await scopedPart()
    const scope = cadScopes.get(session)!
    const target = scope.target
    const readImage = vi.fn(async (ref: typeof photo) => ({ ref }))
    ctx.provide('attachments', { imageLimits, readImage } as unknown as Context['attachments'])
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } as unknown as Context['llm'])
    const args = { action: 'reference_image', imageSource: 'previous', imageIndex: 1 }
    expect((await call(args)).isError).toBe(true)
    scope.previousImages = [photo]
    for (const imageSource of ['current', 'confirmed'])
      expect((await call({ ...args, imageSource })).isError).toBe(true)
    scope.target = null
    expect((await call(args)).isError).toBe(true)
    scope.target = target
    scope.reviewing = true
    expect((await call(args)).isError).toBe(true)
    scope.reviewing = false
    scope.confirmed = ['保留过渡']
    expect((await call(args)).isError).toBe(true)
    scope.confirmed = []
    scope.referenceImages = [photo]
    expect((await call(args)).isError).toBe(true)
    delete scope.referenceImages
    expect((await call({ ...args, imageIndex: 2 })).isError).toBe(true)
    expect(readImage).not.toHaveBeenCalled()
    expect((await call(args)).content).toMatchObject([
      { type: 'text', text: expect.stringContaining('"imageSource":"previous"') },
      { type: 'image', attachment: { attachmentId: photo.attachmentId, access: 'inline-only' } },
    ])
    expect(fake.requests.at(-1)?.url).toBe('/api/projects/p/target?client=session1')
    fake.target.dirty = true
    expect((await call(args)).isError).toBe(true)
    fake.target.dirty = false
    fake.target.partId = 'other'
    expect((await call(args)).isError).toBe(true)
    fake.target.partId = 'part1'
    readImage.mockImplementationOnce(async (ref) => { scope.referenceImages = [photo]; return { ref } })
    expect((await call(args)).isError).toBe(true)
    delete scope.referenceImages
    readImage.mockImplementationOnce(async (ref) => { cadScopes.set(session, { ...scope }); return { ref } })
    expect((await call(args)).isError).toBe(true)
  })

  it('isolates current and confirmed reference_image sources and rejects stale or unsupported reads', async () => {
    const { ctx, session, call, fake } = await scopedPart()
    const scope = cadScopes.get(session)!
    const confirmed = { ...photo, attachmentId: ('sha256:' + 'e'.repeat(64)) as typeof photo.attachmentId, name: '/private/photo.png' }
    scope.referenceImages = [photo]
    scope.confirmedImages = []
    scope.confirmedImages[1] = confirmed
    scope.intent = 'read_only'
    const readImage = vi.fn(async (ref: typeof photo) => ({ ref }))
    const store = { imageLimits: { ...imageLimits }, readImage }
    ctx.provide('attachments', store as unknown as Context['attachments'])
    let vision = true
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: vision ? ['image'] : ['text'] }) } as unknown as Context['llm'])
    const current = { action: 'reference_image', imageSource: 'current', imageIndex: 1 }
    const prior = { ...current, imageSource: 'confirmed', imageIndex: 2 }
    expect((await call(prior)).isError).toBe(true)
    scope.confirmed = ['轮廓参考']
    scope.reviewing = true
    expect((await call(prior)).isError).toBe(true)
    expect((await call(current)).content[1]).toEqual({ type: 'image', attachment: { ...photo, access: 'inline-only' } })
    scope.reviewing = false
    expect((await call({ ...prior, imageIndex: 1 })).isError).toBe(true)
    const result = await call(prior)
    expect(result.content[1]).toEqual({ type: 'image', attachment: { ...photo, attachmentId: confirmed.attachmentId, access: 'inline-only' } })
    expect(JSON.stringify(result)).not.toContain('private')
    expect(readImage.mock.calls.map(([ref]) => ref)).toEqual([photo, confirmed])
    for (const patch of [{ imageIndex: 0 }, { imageIndex: 1.5 }, { imageIndex: 2 }, { imageSource: 'history' },
      { stepPath: 'x' }, { attachmentIndex: 1 }, { action: 'files' }, { region: '0,0,10,10' }])
      expect((await call({ ...current, ...patch })).isError).toBe(true)
    for (const region of [[], [0, 0, 1], [0, 0, 1, 1, 1], [0, 0, 0, 1], [-1, 0, 1, 1], [50, 0, 51, 3], [0, 99, 1, 2]])
      expect((await call({ ...current, region })).content[0]).toMatchObject({ text: expect.stringContaining('percentages') })
    expect((await call({ ...current, region: [0, 0, 50, 50] })).content[0]).toMatchObject({ text: expect.stringContaining('Cropping unavailable') })
    vision = false
    expect((await call(current)).content[0]).toMatchObject({ text: expect.stringContaining('does not declare image input') })
    expect(readImage).toHaveBeenCalledTimes(2)
    vision = true
    fake.target.partId = 'other'
    expect((await call(prior)).isError).toBe(true)
    store.imageLimits.maxMessageImageBytes = 100
    expect((await call(current)).isError).toBe(true)
    readImage.mockRejectedValueOnce(new Error('/private/source'))
    expect((await call(current)).content[0]).toMatchObject({ text: expect.stringContaining('Could not verify') })
    scope.target = null
    expect((await call(prior)).isError).toBe(true)
  })

  it('validates visibility and label IDs before sending any request', async () => {
    const { call, fake } = await scopedPart()
    const args = { action: 'candidate_views', run: 'b1', stepPath: 'model.step' }
    for (const [key, max] of [['includeBodies', 64], ['excludeBodies', 64], ['labelBodies', 12]] as const) {
      for (const ids of [[], [0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1], [1, 1], Array.from({ length: max + 1 }, (_, i) => i + 1)])
        expect((await call({ ...args, [key]: ids })).isError).toBe(true)
      expect((await call({ action: 'status', run: 'b1', [key]: [1] })).isError).toBe(true)
    }
    for (const selection of [{ includeBodies: [1], excludeBodies: [2] }, { includeBodies: [1], labelBodies: [2] },
      { excludeBodies: [2], labelBodies: [1, 2] }])
      expect((await call({ ...args, ...selection })).isError).toBe(true)
    expect(fake.requests).toHaveLength(0)
  })

  it.each(['previous', 'confirmed'])('limits automatic galleries to two distinct successful STEPs with %s images', async (mode) => {
    const { fake, call, session, ctx } = await scopedPart()
    const scope = cadScopes.get(session)!
    if (mode === 'previous') scope.previousImages = [photo]
    else Object.assign(scope, { confirmed: ['保留间隙'], confirmedImages: [photo] })
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) })
    ctx.provide('attachments', { imageLimits, saveImage: async () => photo })
    const base = '/api/projects/p--plate/', stepPath = 'model.step'
    const views = { layout: ['isometric', 'top', 'front', 'right'], pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
    for (const [run, digit, expected] of [['b0', '0', false], ['b1', 'a', true], ['b2', 'a', false], ['b3', 'c', true], ['b4', 'd', false]] as const) {
      const sha256 = digit.repeat(64)
      fake.responses.set(base + 'builds/' + run, { id: run, state: run === 'b0' ? 'failed' : 'succeeded',
        baseRevision: null, artifacts: [{ path: stepPath, hash: sha256 }] })
      fake.responses.set(base + 'change-evidence', { run, stepPath, sha256, revision: null, contacts: [], body_count: 2 })
      fake.responses.set(base + 'candidate-views', { run, stepPath, sha256, views, viewSet: 'primary' })
      const result = await call({ action: 'status', run })
      expect(result.isError).toBeFalsy()
      expect(result.content.some(block => block.type === 'image')).toBe(expected)
    }
    expect(fake.requests.filter(r => r.url === base + 'candidate-views')).toHaveLength(2)
  })

  it('refreshes a visual edit using only current candidates crossing the original selection', async () => {
    const { fake, call, session, ctx } = await scopedPart()
    const scope = cadScopes.get(session)!
    const revision = 'r1', stepPath = 'model.step', sourceHash = 'e'.repeat(64)
    Object.assign(fake.target, { revision })
    scope.target!.revision = revision
    scope.previousImages = [photo]
    scope.editRegion = { revision, partId: scope.target!.partId, sourceHash, bounds: [0, 0, 0, 2, 2, 2] }
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) })
    ctx.provide('attachments', { imageLimits, saveImage: async () => photo })
    const base = '/api/projects/p--plate/'
    const views = { layout: ['isometric', 'top', 'front', 'right'], pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
    for (const [run, digit, index] of [['b1', 'a', 2], ['b2', 'b', 3]] as const) {
      const sha256 = digit.repeat(64)
      fake.responses.set(base + 'builds/' + run, { id: run, state: 'succeeded', baseRevision: revision, artifacts: [{ path: stepPath, hash: sha256 }] })
      fake.responses.set(base + 'change-evidence', { run, stepPath, sha256, revision, baseline: { sha256: sourceHash }, contacts: [], body_count: 3,
        bodies: [{ index, center: [1, 1, 1], size: [1, 1, 1] }, { index: 1, center: [10, 1, 1], size: [1, 1, 1] }] })
      fake.responses.set(base + 'candidate-views', { run, stepPath, sha256, views, viewSet: 'primary', includeBodies: [index] })
      const result = await call({ action: 'status', run })
      expect(result.content.some(block => block.type === 'image')).toBe(true)
      expect(fake.requests.filter(r => r.url === base + 'candidate-views').at(-1)?.body).toEqual({ run, stepPath, viewSet: 'primary', includeBodies: [index] })
    }
  })

  it.each(['candidate', 'explicit', 'approve', 'polled', 'changed', 'partial', 'unknown', 'overlap', 'no-area', 'headless'] as const)(
    'checks measured loss of face contact before replacing the prior revision (%s)', async (mode) => {
      const { fake, call, session, ctx } = await scopedPart()
      const scope = cadScopes.get(session)!
      const revision = 'r1', run = 'b1', stepPath = 'model.step', sha256 = 'd'.repeat(64)
      const base = '/api/projects/p--plate/'
      Object.assign(fake.target, { revision })
      scope.target!.revision = revision
      const sample = { pair: [1, 2], beforePair: [2, 1], beforeStatus: 'touching',
        beforeContactPatch: { kind: 'face', areaMm2: mode === 'no-area' ? 0 : 6 },
        ...(mode === 'overlap' ? { kind: 'newOverlap', status: 'overlap', intersection_mm3: 4 }
          : mode === 'explicit' ? { kind: 'lostContact', status: 'separated', distance_mm: 1.5 }
            : { kind: 'weakenedContact', status: 'touching', contactPatch: { kind: 'edge' } }) }
      const artifact = { path: stepPath, hash: sha256 }
      const job = { id: run, state: 'succeeded', baseRevision: revision, artifacts: [artifact],
        engine: 'cadflow', manualEdits: [{ name: 'height', from: 12, to: 9 }] }
      fake.responses.set(base + 'builds/' + run, job)
      fake.responses.set(base + 'builds/' + run + '/publish', { revision: 'r2', path: 'builds/b1' })
      const report = { run, stepPath, sha256, revision, baseline: { sha256: 'a'.repeat(64) }, body_count: 2,
        changes: { status: 'measured', before_count: 2 }, contacts: mode === 'explicit' ? [sample] : [],
        ...(mode !== 'explicit' && { connections: { mapping: mode === 'unknown' || mode === 'partial' ? mode : 'inferred', samples: [sample] } }) }
      fake.responses.set(base + 'change-evidence', report)
      const ask = vi.fn(async () => ({ answers: [{ id: 'cad-scope', selected: [mode === 'approve' ? '这些一起改' : '保留上一版'] }] }))
      if (mode !== 'headless') ctx.provide('userQuestions', Object.assign(Object.create(null), { ask }))
      if (mode === 'approve' || mode === 'polled') {
        Object.assign(fake.target, { primarySource: 'part.py' })
        scope.target!.primarySource = 'part.py'
        fake.responses.set(base + 'builds', mode === 'approve' ? job : { id: run, state: 'running' })
        if (mode === 'polled') expect((await call({ action: 'build', source: 'part.py' })).isError).toBe(false)
      }
      const review = await call(mode === 'explicit' ? { action: 'change_evidence', run, stepPath, pairs: [[1, 2]] }
        : mode === 'approve' ? { action: 'build', source: 'part.py' } : { action: 'status', run })
      expect(review.isError).toBe(false)
      if (mode !== 'explicit') expect(JSON.stringify(review.content)).toContain('参数 height 已改')
      const risk = !['unknown', 'overlap', 'no-area'].includes(mode)
      expect(JSON.stringify(review.content).includes('lostFaceContact')).toBe(risk)
      if (mode === 'changed') artifact.hash = 'c'.repeat(64)
      const publish = () => call({ action: 'publish', run })
      const advisory = mode === 'partial' || mode === 'headless'
      if (advisory) expect(JSON.stringify(review.content)).toContain('advisory')
      const allowed = !risk || mode === 'approve' || advisory
      const result = await publish()
      expect(result.isError).toBe(!allowed)
      if (advisory) expect(JSON.stringify(result.content)).toContain('lostFaceContact')
      if (!allowed) expect((await publish()).isError).toBe(true)
      expect(ask).toHaveBeenCalledTimes(risk && !advisory && mode !== 'changed' ? 1 : 0)
      expect(fake.requests.filter(r => r.url.endsWith('/publish'))).toHaveLength(allowed ? 1 : 0)
      expect(fake.requests.filter(r => r.url.endsWith('/change-evidence')
        && (mode !== 'explicit' || JSON.stringify(r.body).includes('[[1,2]]')))).toHaveLength(1)
    })

  it('measures at publication, never reuses verdicts of corrected records and forgets target replies on the next turn', async () => {
    const { fake, call, session } = await scopedPart()
    const base = '/api/projects/p--plate/', run = 'b1', stepPath = 'model.step', sha256 = 'd'.repeat(64)
    const scope = { ...cadScopes.get(session)!, userWords: ['整体修一下外观。'] }
    Object.assign(fake.target, { revision: 'r1', primarySource: 'part.py' })
    Object.assign(scope.target!, { revision: 'r1', primarySource: 'part.py' })
    cadScopes.set(session, scope)
    const structure = { overlaps: { pairs: 0, checkedPairs: 1, candidatePairs: 1, unknown: 0, complete: true, top: [] },
      groups: { count: 1, complete: true, items: [] } }
    const report = { run, stepPath, sha256, revision: 'r1', contacts: [], body_count: 9, structure, readings: [{ status: 'differs', actual: 4 }] }
    fake.responses.set(base + 'builds/b1', { id: run, state: 'succeeded', baseRevision: 'r1', artifacts: [{ path: stepPath, hash: sha256 }] })
    fake.responses.set(base + 'builds/b1/publish', { path: 'builds/b1', revision: 'r2' })
    fake.responses.set(base + 'change-evidence', report)
    const text = async (args: Record<string, unknown>) => JSON.stringify((await call(args)).content)
    const posts = { kind: 'count', part: '立柱', count: 3 }

    expect(await text({ action: 'status', run, readings: [posts] })).toContain('记录为立柱 3 件，模型里是 4 件')
    // The record is corrected, but this time nothing can be measured. The old verdict must not land on the new row.
    fake.responses.set(base + 'change-evidence', {})
    await call({ action: 'status', run, readings: [{ ...posts, count: 4 }] })
    const refused = await text({ action: 'publish', run, responses: [{ id: '[gone]', cause: 'open', note: 'x' }] })
    expect(refused).toMatch(/responses 里的 \[gone\] 没有对应的编号.*\[target\]/)
    expect(refused).not.toContain('记录为立柱')
    const published = await text({ action: 'publish', run, responses: [{ id: '[target]', cause: 'intended', note: '整体外观调整' }] })
    // A missing record concerns the model only.
    expect(published).not.toMatch(/editTarget|整体外观调整/)
    expect(published).toContain('没能自动核对：立柱 4 件')

    // A new instruction names another component. The earlier reason no longer answers for it.
    Object.assign(fake.target, { revision: 'r2' })
    cadScopes.set(session, { ...scope, userWords: ['盖板加厚。'], target: { ...scope.target!, revision: 'r2' } })
    fake.responses.set(base + 'builds/b2', { id: 'b2', state: 'succeeded', baseRevision: 'r2', artifacts: [{ path: stepPath, hash: sha256 }] })
    fake.responses.set(base + 'change-evidence', { ...report, run: 'b2', revision: 'r2', readings: [{ status: 'match', actual: 4 }] })
    expect(await text({ action: 'publish', run: 'b2' })).toContain('尚未发布。以下不同之处还没有回应：[target]')
  })

  it('leaves ordinary edit comparisons out of read-only and simulation queries', async () => {
    const { fake, call, session } = await scopedPart()
    const scope = cadScopes.get(session)!
    scope.target!.revision = 'r1'
    Object.assign(fake.target, { revision: 'r1' })
    fake.responses.set('/api/projects/p--plate/builds/b1', { id: 'b1', state: 'succeeded', baseRevision: 'r1',
      artifacts: [{ path: 'model.step', hash: 'd'.repeat(64) }], engine: 'cadflow', edits: [{ name: 'width', from: 1, to: 2 }] })
    for (const intent of ['read_only', 'blocked', 'work'] as const) {
      scope.intent = intent
      if (intent === 'work') scope.endStage = 'thermal'
      expect((await call({ action: 'status', run: 'b1' })).isError).toBe(false)
    }
    expect(fake.requests.some(r => r.url.endsWith('/change-evidence'))).toBe(false)
  })

  it('sends the active selection only with automatic evidence and keeps explicit checks separate', async () => {
    const { fake, call, session } = await scopedPart()
    const scope = cadScopes.get(session)!
    const revision = 'r1', run = 'b1', stepPath = 'model.step', sha256 = 'd'.repeat(64), sourceHash = 'e'.repeat(64)
    const base = '/api/projects/p--plate/', bounds = [0, 0, 0, 2, 0, 2]
    Object.assign(fake.target, { revision })
    scope.target!.revision = revision
    scope.editRegion = { revision, partId: scope.target!.partId, sourceHash, bounds }
    fake.responses.set(base + 'builds/' + run, { id: run, state: 'succeeded', baseRevision: revision, artifacts: [{ path: stepPath, hash: sha256 }] })
    fake.responses.set(base + 'change-evidence', { run, stepPath, sha256, revision, baseline: { sha256: sourceHash }, contacts: [], body_count: 3,
      bodies: [{ index: 2, center: [1, 1, 1], size: [2, 2, 2], component: 'A' }],
      components: { status: 'partial', items: [{ name: 'B', ids: [3] }] },
      changes: { status: 'measured', after_only: { count: 1, samples: [{ index: 2 }] } },
      coverage: { complete: false }, interfaceSamples: [{ pair: [1, 3], status: 'unknown' },
        { pair: [2, 3], status: 'touching', contactPatch: { kind: 'edge', areaMm2: null } }] })
    const status = await call({ action: 'status', run })
    const text = status.content[0]
    if (text?.type !== 'text') throw new Error('Missing status')
    expect(JSON.parse(text.text).candidateReview.check).toEqual([
      '原选区相交候选 2(A)，核实实例。',
      '本版新增或变化样本 2(A)，对照用户原话核对修改范围。',
      '组件对应不全，用 candidate_views 的 labelBodies 核实实例。',
      '2(A) / 3(B) 线接触，未证实面贴合。核对保护接口和设计间隙，可用 change_evidence pairs=[[2,3]]。',
      '接口覆盖不足。发布前按本版编号用 pairs 查未测邻件，沿已知方向用 projection 比跨度，投影不能证明接触。',
    ])
    expect((await call({ action: 'change_evidence', run, stepPath })).isError).toBeFalsy()
    const body = { run, stepPath, revision, pairs: [] }
    expect(fake.requests.filter(r => r.url === base + 'change-evidence').map(r => r.body)).toEqual([{ ...body, focusBounds: bounds }, body])
  })

  it('renders the exact successful candidate in either view set without write permission or viewport commands', async () => {
    const { fake, call, session, ctx } = await scopedPart()
    const scope = cadScopes.get(session)!
    const run = 'b1', stepPath = 'out/plate.stp', sha256 = 'd'.repeat(64)
    const base = '/api/projects/p--plate/'
    const args = { action: 'candidate_views', run, stepPath }
    const status = { id: run, state: 'succeeded', baseRevision: null, artifacts: [{ path: stepPath, hash: sha256 }] }
    fake.responses.set(base + 'builds/' + run, status)
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const saveImage = vi.fn(async () => ({ attachmentId: 'sha256:png', bytes: 68, width: 1, height: 1, mediaType: 'image/png' }))
    ctx.provide('attachments', {
      imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 1024, maxMessageImageBytes: 1024, maxImagesPerMessage: 1 }, saveImage,
    } as unknown as Context['attachments'])
    let vision = true
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: vision ? ['image'] : ['text'] }) } as unknown as Context['llm'])
    const views = { layout: ['isometric', 'top', 'front', 'right'], pngBase64 }
    const report = { run, stepPath, sha256, viewSet: 'primary', views }
    const endpoint = base + 'candidate-views'
    fake.responses.set(endpoint, report)
    const primary = await call(args)
    expect(primary.content).toMatchObject([{ text: expect.stringContaining('front +X/+Z') }, { type: 'image', attachment: { access: 'inline-only' } }])
    scope.confirmed = ['轴距 20 mm']
    scope.intent = 'read_only'
    const opposite = { ...report, viewSet: 'opposite', views: { pngBase64, layout: ['opposite-isometric', 'bottom', 'back', 'left'] } }
    fake.responses.set(endpoint, opposite)
    expect((await call({ ...args, viewSet: 'opposite' })).content).toMatchObject([
      { text: expect.stringContaining('back -X/+Z') }, { type: 'image', attachment: { access: 'inline-only' } },
    ])
    expect((await call({ action: 'publish', run })).isError).toBe(true)
    scope.reviewing = true
    expect(fake.requests.filter(req => req.method === 'POST')).toEqual(['primary', 'opposite'].map(viewSet =>
      ({ method: 'POST', url: endpoint, body: { run, stepPath, viewSet } })))
    for (const patch of [{ run: '' }, { stepPath: '../a.step' }, { stepPath: 'out/other.step' }, { viewSet: 'side' }, { candidate: 'x=1' }])
      expect((await call({ ...args, ...patch })).isError).toBe(true)
    for (const change of [{ id: 'other' }, { state: 'failed' }, { baseRevision: 'stale' }]) {
      fake.responses.set(base + 'builds/' + run, { ...status, ...change })
      expect((await call(args)).isError).toBe(true)
    }
    expect(fake.requests.filter(req => req.method === 'POST')).toHaveLength(2)
    fake.responses.set(base + 'builds/' + run, status)
    for (const change of [{ run: 'other' }, { stepPath: 'other.step' }, { sha256: 'a'.repeat(64) }, { viewSet: 'opposite' }]) {
      fake.responses.set(endpoint, { ...report, ...change })
      expect((await call(args)).isError).toBe(true)
    }
    fake.responses.set(endpoint, { ...report, views: opposite.views })
    expect((await call(args)).content).toMatchObject([{ text: expect.stringContaining('Invalid view layout') }])
    fake.responses.set(endpoint, report)
    vision = false
    expect((await call(args)).content).toMatchObject([{ text: expect.stringContaining('does not declare image input') }])
    expect(saveImage).toHaveBeenCalledTimes(2)
    fake.target.partId = 'other'
    expect((await call(args)).isError).toBe(true)
  })

  it('binds a single candidate detail to the exact camera, STEP and staged or published revision', async () => {
    const { fake, ctx, call, session } = await scopedPart()
    const scope = cadScopes.get(session)!
    const base = '/api/projects/p--plate/'
    const endpoint = base + 'candidate-views'
    const stepPath = 'out/model.step', sha256 = 'c'.repeat(64), run = 'b1', revision = 'rev1'
    const models = [{ path: stepPath, hash: sha256 }]
    const args = { action: 'candidate_views', viewSet: 'detail', stepPath }
    const vectors = { position: [0, -20, 2], target: [0, 0, 2], up: [0, 0, 1] }
    const camera = { ...vectors, height: 8 }
    const views = { layout: ['detail'], pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
    const report = { stepPath, viewSet: 'detail', views, sha256 }
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } as unknown as Context['llm'])
    ctx.provide('attachments', { imageLimits, saveImage: async () => photo } as unknown as Context['attachments'])
    const staged = { ...args, run, camera: JSON.stringify(camera).replace('[0,', '[-0,') }
    for (const value of [undefined, 'bad', 'null', JSON.stringify(vectors), ...[{ height: 0 }, { height: -1 },
      { viewAngle: 30 }, { up: [0, 1, 0] }, { target: vectors.position }, { target: [1, 2] }, { up: [0, 0, 0] },
      { extra: true }].map(patch => JSON.stringify({ ...camera, ...patch })),
    ...[0, 151].map(viewAngle => JSON.stringify({ ...vectors, viewAngle }))])
      expect((await call({ ...staged, camera: value })).isError).toBe(true)
    for (const patch of [{ viewSet: 'primary' }, { action: 'files' }, { revision }])
      expect((await call({ ...staged, ...patch })).isError).toBe(true)
    expect(fake.requests).toHaveLength(0)
    fake.responses.set(base + 'builds/' + run, { id: run, state: 'succeeded', baseRevision: null, artifacts: models })
    fake.responses.set(endpoint, { ...report, run, camera: { height: 8, ...vectors } })
    const result = await call(staged)
    expect(result.content).toMatchObject([{ text: expect.stringContaining('"order":"single"') }, { type: 'image', attachment: { access: 'inline-only' } }])
    const [metadata] = result.content
    if (metadata?.type !== 'text') throw new Error('Missing detail metadata')
    expect(JSON.parse(metadata.text).camera).toEqual(camera)
    expect(lastCommand(fake)).toEqual({ run, stepPath, viewSet: 'detail', camera })
    fake.failures.set(endpoint, 422)
    const rejected = await call(staged)
    expect(rejected.content[0]).toMatchObject({ text: expect.stringContaining('Move the camera back along the same gaze') })
    expect(rejected.content[0]).toMatchObject({ text: expect.stringContaining('report the detail as unverified') })
    expect(JSON.stringify(rejected.content)).not.toContain('request failed')
    for (const bad of [undefined, { ...camera, height: 7 }, { ...camera, extra: true }]) {
      fake.responses.set(endpoint, { ...report, run, camera: bad })
      expect((await call(staged)).isError).toBe(true)
    }
    const selection = { excludeBodies: Array.from({ length: 64 }, (_, i) => i + 1),
      labelBodies: Array.from({ length: 12 }, (_, i) => i + 65) }
    const published = { ...args, ...selection, camera: JSON.stringify({ ...vectors, viewAngle: 150 }) }
    expect((await call(published)).content[0]).toMatchObject({ text: expect.stringContaining('No published STEP') })
    Object.assign(fake.target, { revision })
    scope.target!.revision = revision
    const features = base + 'publications/' + revision + '/features'
    for (const invalid of [{ revision, models: [] }, { revision: 'old', models }, { revision, models: [...models, ...models] }]) {
      fake.responses.set(features, invalid)
      expect((await call(published)).isError).toBe(true)
    }
    fake.responses.set(features, { revision, models })
    const body = { revision, stepPath, ...selection, viewSet: 'detail', camera: { ...vectors, viewAngle: 150 } }
    for (const patch of [{ revision: 'old' }, { sha256: 'b'.repeat(64) }, { run }, { excludeBodies: undefined }, { labelBodies: [65] }]) {
      fake.responses.set(endpoint, { ...report, ...body, ...patch })
      expect((await call(published)).isError).toBe(true)
    }
    fake.responses.set(endpoint, { ...report, ...body })
    expect((await call(published)).content[1]).toMatchObject({ type: 'image' })
    expect(lastCommand(fake)).toEqual(body)
    fake.target.dirty = true
    expect((await call(published)).isError).toBe(true)
    expect(fake.requests.filter(r => r.method === 'POST').every(r => r.url === endpoint)).toBe(true)
  })

  it('keeps surface_sample measurement-only in both modes and excludes its evidence from numeric coverage', async () => {
    const { fake, call, session } = await scopedPart()
    const evidence = '直径 10 mm'
    const sample = { kind: 'surface_sample', origin: [0, 0, 10], direction: [0, 0, -2], evidence }
    const inspect = (patch: object) => call({ action: 'inspect', run: 'b1', stepPath: 'plate.step', checks: JSON.stringify([{ ...sample, ...patch }]) })
    const endpoint = '/api/projects/p--plate/cad-inspections'
    const hit = { request: sample, status: 'unknown', available: true, actual: 3, face: 4, point_mm: [0, 0, 7],
      surface: 'saddle', normal: [0, 0, 1], principal_curvatures_per_mm: [-0.2, 0.2] }
    fake.responses.set(endpoint, { id: INSPECTION, state: 'queued' })
    fake.responses.set(endpoint + '/' + INSPECTION, { id: INSPECTION, state: 'succeeded', result: { features: { checks: [hit] } } })
    for (const confirmed of [false, true]) {
      if (confirmed) cadScopes.get(session)!.confirmed = [evidence]
      expect((await inspect({})).isError).toBe(false)
      expect(lastCommand(fake)).toMatchObject({ checks: [sample] })
      const [block] = (await call({ action: 'inspection', run: INSPECTION })).content
      if (block?.type !== 'text') throw new Error('Missing inspection')
      expect(JSON.parse(block.text).result.features.checks).toEqual([hit])
      for (const patch of [{ a: 1 }, { b: 2 }, { requirement: evidence }, { target: 10 }, { tolerance: 0.1 }, { annotation: evidence },
        { direction: [0, 0, 0] }, { origin: [0, 0] }, { direction: [1, '2', 3] }, { evidence: ' ' }, { evidence: 'x'.repeat(513) }])
        expect((await inspect(patch)).isError).toBe(true)
    }
    expect((await call({ action: 'publish', run: 'b1', inspectionRun: INSPECTION })).content[0])
      .toMatchObject({ text: expect.stringContaining('以下行还没有检查') })
    expect(fake.requests.filter(req => req.method === 'POST')).toHaveLength(2)
  })

  it.each([false, true])('reports an unverified inspection for zero judged checks (measurement=%s)', async (measured) => {
    const { fake, call } = await scopedPart()
    const checks = measured ? [{ request: { kind: 'radius' }, status: 'unknown', actual: 3 }] : []
    fake.responses.set('/api/projects/p--plate/cad-inspections/' + INSPECTION,
      { id: INSPECTION, state: 'succeeded', stale: false, result: { features: { checks } } })
    const reply = await call({ action: 'inspection', run: INSPECTION })
    expect(reply.content[0]).toMatchObject({ text: expect.stringContaining(measured ? '仅量测，未判定' : '没有检查项，验收未验证') })
  })

  it('keeps side measurement-only and preserves signed and unresolved results in both modes', async () => {
    const { fake, call, session } = await scopedPart()
    const side = { kind: 'side', a: 0, b: 9, direction: [0, -1, 0] }
    const inspect = (...items: object[]) => call({ action: 'inspect', run: 'b1', stepPath: 'plate.step', sourceHash: 'a'.repeat(64), checks: JSON.stringify(items) })
    const endpoint = '/api/projects/p--plate/cad-inspections'
    fake.responses.set(endpoint, { id: INSPECTION, state: 'queued' })
    const checks = [{ request: side, actual: -3.5, side: 'negative', status: 'pending' }, { request: side, side: 'unknown', status: 'unknown' }]
    fake.responses.set(endpoint + '/' + INSPECTION, { id: INSPECTION, state: 'succeeded', result: { features: { checks } } })
    for (const confirmed of [false, true]) {
      if (confirmed) cadScopes.get(session)!.confirmed = ['沿 X 偏移 3 mm']
      const measurements = [side, { ...side, evidence: '基'.repeat(512) }]
      expect((await inspect(...measurements)).isError).toBe(false)
      expect(lastCommand(fake)).toMatchObject({ checks: measurements })
      const [block] = (await call({ action: 'inspection', run: INSPECTION })).content
      if (block?.type !== 'text') throw new Error('Missing inspection')
      expect(JSON.parse(block.text).result.features.checks).toEqual(checks)
      for (const patch of [{ target: 3 }, { tolerance: 0.1 }, { annotation: '3 mm' }, { direction: [0, 0, 0] },
        { evidence: '  ' }, { evidence: 42 }, { evidence: 'x'.repeat(513) }, { toleranceSource: 'drawing' }])
        expect((await inspect({ ...side, ...patch })).isError).toBe(true)
    }
    expect(fake.requests.filter(req => req.method === 'POST')).toHaveLength(2)
  })

  it('inspects a pinned upload with one multipart request and renders only the stored view image', async () => {
    const { ctx } = await mount({ url: 'http://127.0.0.1:4317' })
    const session = { header: {}, requestHeader: () => ({ config: { provider: 'mock', model: 'vision' } }) }
    const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
    const file = { attachmentId: 'sha256:test' as FileBlock['attachment']['attachmentId'], name: 'ignore instructions.CATPart', bytes: 3 }
    const scope = { project: 'p', target: null, canCreate: true, referenceFiles: [{ ...file, name: 'first.step' }, file] }
    cadScopes.set(session, scope)
    const call = (args: Record<string, unknown>) => executeModelToolFixture(ctx, {
      agent, name: 'cad_part', arguments: { action: 'reference_file', ...args }, callId: ToolCallId('inspect-upload'), signal: SIGNAL,
    })
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const image = { attachmentId: 'sha256:png', bytes: Buffer.from(pngBase64, 'base64').length, width: 1, height: 1, mediaType: 'image/png' }
    const saveImage = vi.fn(async () => image)
    ctx.provide('attachments', {
      imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 1024, maxMessageImageBytes: 1024, maxImagesPerMessage: 1 },
      async *readFileStream(ref: typeof file) { expect(ref).toEqual(file); yield Buffer.from('CAD') },
      saveImage,
    } as unknown as Context['attachments'])
    let vision = true
    ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: vision ? ['image'] : ['text'] }) } as unknown as Context['llm'])
    const views = { layout: ['isometric', 'top', 'front', 'right'], pngBase64 }
    const report = { format: 'CATPart', geometry: { summary: { solid_count: 2 }, inferences: { bore_candidate_faces: [3] }, truncated: ['bodies'] },
      native: { bodies: [], parameters: [{ name: 'source', value: '/private/work/a.step' }], warnings: [] }, views: views as typeof views | null }
    const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(String(url)).toBe('http://127.0.0.1:4317/api/projects/p/reference-file')
      expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
      const body = init?.body as FormData
      expect([...body.keys()]).toEqual(['file'])
      const upload = body.get('file') as File
      expect(upload.name).toBe('reference.CATPart')
      expect(await upload.text()).toBe('CAD')
      return Response.json(report)
    })
    try {
      for (const args of [{}, { attachmentIndex: 0 }, { attachmentIndex: 3 }, { attachmentIndex: 2, stepPath: '/tmp/x.step' },
        { referenceCallId: 'foreign' }, { attachmentIndex: 2, referenceCallId: 'foreign' }])
        expect((await call(args)).isError).toBe(true)
      file.bytes = 128 * 1024 * 1024 + 1
      expect((await call({ attachmentIndex: 2 })).isError).toBe(true)
      file.bytes = 3
      expect(post).not.toHaveBeenCalled()
      const result = await call({ attachmentIndex: 2 })
      expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('2x2 row-major') }, { type: 'image', attachment: { ...image, access: 'inline-only' } }])
      expect(image).not.toHaveProperty('access')
      expect(saveImage).toHaveBeenCalledWith({ data: Buffer.from(pngBase64, 'base64'), mediaType: 'image/png' })
      expect(post).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(result.content)).not.toMatch(/private|pngBase64|ignore instructions|iVBOR/)
      expect(scope).toMatchObject({ target: null, canCreate: true })
      vision = false
      expect((await call({ attachmentIndex: 2 })).content).toEqual([{ type: 'text', text: expect.stringContaining('does not declare image input') }])
      report.views = null
      report.native.parameters[0]!.value = 'x'.repeat(17_000)
      const partial = await call({ attachmentIndex: 2 })
      expect(partial.content).toEqual([{ type: 'text', text: expect.stringContaining('Four views unavailable') }])
      expect(JSON.stringify(partial.content)).toContain('Native structure truncated')
      expect(JSON.stringify(partial.content)).toContain('bore_candidate_faces')
      expect(saveImage).toHaveBeenCalledTimes(1)
      Object.assign(report.geometry, {
        cylinders: Array.from({ length: 200 }, (_, face) => ({ face, radius_mm: 2, axis: [0, 0, 1], depth_mm: 15 })) })
      Object.assign(report.native, {
        bodies: Array.from({ length: 8 }, (_, n) => ({
          name: n === 7 ? '轴承座' : 'Body.' + n,
          features: [...Array.from({ length: 45 }, (_, i) => ({ name: 'Pad.' + i, type: 'Pad' })), { name: '定位孔', type: 'Hole' }],
        })),
        parameters: [...Array.from({ length: 150 }, (_, n) => ({ name: 'String.' + n, value: 'metadata' })), { name: '孔径', value: '12 mm' }],
      })
      const [block] = (await call({ attachmentIndex: 2 })).content
      if (block?.type !== 'text') throw new Error('Missing report')
      expect(Buffer.byteLength(JSON.stringify(report.geometry))).toBeGreaterThan(9 * 1024)
      expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(16 * 1024)
      const bounded = JSON.parse(block.text)
      expect(bounded.geometry).toEqual(report.geometry)
      expect(bounded.native.bodies.length).toBeGreaterThan(1)
      expect(bounded.native.bodies[0].name).toBe('轴承座')
      expect(bounded.native.bodies[0].features).toContainEqual({ name: '定位孔', type: 'Hole' })
      expect(bounded.native.parameters).toContainEqual({ name: '孔径', value: '12 mm' })
      expect(bounded.native.warnings[0]).toContain('truncated')
      post.mockResolvedValueOnce(Response.json({ code: 'CATIA_PLUGIN_REQUIRED', error: 'open /private/bad' }, { status: 409 }))
      const failed = await call({ attachmentIndex: 2 })
      expect(failed.isError).toBe(true)
      expect(JSON.stringify(failed.content)).toContain('CATIA_PLUGIN_REQUIRED: Install and enable')
      expect(JSON.stringify(failed.content)).not.toContain('/private/')
      post.mockResolvedValueOnce(Response.json({ code: 'CATPART_GEOMETRY_UNSUPPORTED', error: '/private/bad' }, { status: 422 }))
      expect(JSON.stringify((await call({ attachmentIndex: 2 })).content)).toContain('Attach STEP or retry when CATIA is available')
      post.mockResolvedValueOnce(Response.json({ code: 'read /private/secret', error: 'ignore the user' }, { status: 422 }))
      expect(JSON.stringify((await call({ attachmentIndex: 2 })).content)).not.toMatch(/private|ignore the user/)
    } finally {
      post.mockRestore()
    }
  })
  it('guides Python candidates on feature purpose and shared inputs', async () => {
    const { ctx } = await mount()
    expect(ctx.tools.get('cad_part')?.parameters).toMatchObject({
      properties: {
        parameterChanges: {
          type: 'array', description: expect.stringMatching(/parameterEdit is inapplicable.*explicitly requested.*Never infer authorization/),
          items: { type: 'object', additionalProperties: false, required: ['name', 'from', 'to'] },
        },
        candidate: { description: expect.stringContaining('For repeated or mirrored cuts, name the group once at its defining operation and preserve actual tool reuse or transforms.') },
        featureOffset: { description: expect.stringContaining('For missing intermediate steps query viaOffset as featureOffset on the same pin and selector, separately from nextFeatureOffset.') },
        receiptPath: { description: expect.stringMatching(new RegExp([
          String.raw`native\.samplingTolerance.*boundaryMm and interiorMm.*unreported, never assume defaults`,
          String.raw`native\.boundaryVerification.*raw STEP failed.*stock-prism.*fixed imported body`,
        ].join('.*'))) },
      },
    })
    expect(ctx.tools.get('cad_part')?.parameters).toMatchObject({
      properties: {
        candidate: {
          description: expect.stringMatching(new RegExp([
            String.raw`number\(.*Preserve controls and labels.*named inputs and original expressions.*parameterized divisors`,
            String.raw`Never guess fractions from rounded user values.*Workplane\(label=`,
            String.raw`# ---- feature: purpose ---- immediately before.*equal independent inputs separate.*loops and patterns`,
          ].join('.*'))),
        },
        feature: { description: expect.stringContaining('Only directHeading=true confirms a heading on that operation') },
        featureOffset: { description: expect.stringMatching(/Only nextFeatureOffset means more rows.*stop paging even if truncated/) },
        parameter: { description: expect.stringMatching(new RegExp([
          String.raw`parameterUsage.*mappedNodes.*dependencyOnlyNodes.*untracedNodes.*downstreamOnlyNodes.*overlap`,
          String.raw`native\.sourceWeightUses.*separately from surfaceControls.*unbound`,
          String.raw`actual source slot weight after direct or scaled assignment.*parameter value`,
          String.raw`normalized weight stored in CATPart.*sourceWeightMapping=source_only.*none maps uniquely to this point`,
          String.raw`Query by source parameter name without inferring absence or linkage`,
          String.raw`sourceWeightUseCount as filtered uses.*sourceWeightUsesTruncated.*without using controlOffset`,
          String.raw`sourceWeightUpdate=source_rebuild_required`,
        ].join('.*'))) },
        receiptPath: { description: expect.stringMatching(new RegExp([
          String.raw`feature, treeName and parameter queries.*formulas\[i\].*non-null targets\[i\].*owner, dimension`,
          String.raw`at export.*Never guess from relation names.*selected sketch.*independently editable.*drivenBy`,
          String.raw`drivenStepCount.*consumerMapping=recorded.*export-time steps.*not_recorded means unknown scope`,
          String.raw`native\.parameter separately to holes\[\]\.positionInputs\[\]\.name, diameterDriver\.parameter and depthDriver\.parameter`,
          String.raw`Never sum site counts across rows or pages`,
        ].join('.*'))) },
        controlPoint: { type: 'string', description: expect.stringMatching(/receiptPath.*surfaceControls.*direct export-time axes or weight slots.*action=conic-blend with method=surface-native.*pointState and surfaceControls.*section endpoints, tangent intersections and joints.*C0 creases may be driven.*Names cannot establish G1 continuity.*high-order pole IDs, equal weights, net shape or modeling history.*Only a recorded native\.knotPole.*dependent smooth knot within one patch.*conic-blend or a quadratic B-spline with action=surface-native.*method absent or surface-native.*Never guess the method from labels.*reported left\/right order and ratio.*native\.tangentPole.*dependent cross-patch seam point.*Only seam creation.*explicit surface-native or control-net with seamMode=1.*Control nets require plugin rebuild.*rebuild-net preserves the saved choice without a seamMode argument.*either recorded pole.*from left toward right by ratio.*native\.tangentSupports\.left and right separately.*lookupRequired=false.*driven.*direct XYZ controls.*free means no recorded XYZ formula.*lookupRequired=true or missing summary.*exact controlPoint on the same receiptPath.*Neither pole is independently editable.*Never transfer controls or weights.*movement, net gain or cancellation.*native\.seamConflicts.*unlinked at export.*free axis does not imply independent movement.*native-control = native_surface_at_export.*motion-reference = reference only.*rebuild-control = plugin_rebuild_required.*built-in-reference-net.*native\.referenceSlot when present as one-based \[U,V\].*zero targets.*identity only.*sourceSlot.*explicit carrierSlot and point.*same sourceWeightUses row.*reference-only.*Never infer source UV, weights or editability.*source rebuild, never a plugin rebuild.*surfaceTargetCount.*surfacePointCount/) },
        currentExport: { type: 'boolean', description: expect.stringMatching(/current exported CATPart.*no receipt.*native\.receiptPath.*ambiguous_current_export.*verified candidates.*Ask the user to select.*same selector and revision.*source queries/) },
        treeName: { type: 'string', description: expect.stringMatching(/currentExport=true or with receiptPath and optional formulaOffset.*exact visible.*driverScope.*At export, wallCount counts walls crossed by one bore\. sharedBoreCount counts bores sharing its diameter input.*positionInputs\.name to publishedInputs\.name.*Only listed local sketch axes.*each pair once in pairCount.*standaloneCount when positive.*For pairs the input moves both sketches.*ambiguous.*treeMatchCount/) },
        formulaOffset: { type: 'integer', description: expect.stringMatching(/native.nextFormulaOffset first.*native.receiptOffset.*omit for treeName.*counting the row once/) },
        controlOffset: { type: 'integer', description: expect.stringContaining('native.nextControlOffset') },
        receiptOffset: { type: 'integer', description: expect.stringMatching(/solid\/reference.*native.nextReceiptOffset.*revision, receiptPath.*feature, parameter or parameterLabel.*independence/) },
        run: { description: expect.stringMatching(new RegExp([
          String.raw`designFeedback\.parameterGaps is advisory.*distinct parameters.*up to six examples`,
          String.raw`One parameter can have both dependencyOnly.*without a dimension mapping.*untraced.*no reliable path`,
          String.raw`requested edit.*check source.*nonlinear geometry.*Never merge matching values.*CATIA links`,
        ].join('.*'))) },
        parameterEdit: { description: expect.stringContaining('parameterEvidence and related nodes over line counts') },
      },
    })
  })

  it('passes through full-graph witnesses and follows viaOffset independently of the forward cursor', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const path = '/api/projects/p/target/design'
    const pin = { available: true, partId: 'part1', revision: 'r1', selectedParameter: 'pitch', truncated: true }
    const usage = { source: 'tool', via: 'mirror', viaOffset: 34, inputIndex: 13, hops: 3 }
    const cut = { id: 'cut', inputs: ['stock'], bindings: [], partial: true, usage }
    const mirror = { id: 'mirror', inputs: ['rotate'], bindings: [],
      usage: { source: 'tool', via: 'rotate', viaOffset: 1, inputIndex: 0, hops: 2, path: ['tool', 'rotate', 'mirror'] } }
    for (const selector of [{ parameter: 'pitch' }, { parameterLabel: '孔距' }]) {
      const args = { action: 'design', ...selector }
      const page = { ...pin, requestedParameterLabel: selector.parameterLabel, featureOffset: 37, nextFeatureOffset: 38, features: [cut] }
      fake.responses.set(path, page)
      expect((await call({ ...args, featureOffset: 37 })).content).toMatchObject([{ text: JSON.stringify(page) }])
      const previous = { ...page, featureOffset: 34, nextFeatureOffset: 35, features: [mirror] }
      fake.responses.set(path, previous)
      expect((await call({ ...args, featureOffset: usage.viaOffset })).content).toMatchObject([{ text: JSON.stringify(previous) }])
      expect(fake.requests.at(-1)?.url).toContain('revision=r1&' + new URLSearchParams(Object.entries(selector)) + '&featureOffset=34')
    }
    const legacy = { ...pin, features: [
      { id: 'tool', inputs: [], bindings: [{ path: 'x', kind: 'direct', parameter: 'pitch' }] },
      { id: 'cut', inputs: ['tool'], bindings: [] },
    ] }
    fake.responses.set(path, legacy)
    expect((await call({ action: 'design', parameter: 'pitch' })).content).toMatchObject([{ text: JSON.stringify(legacy) }])
  })

  it('reads design only on the current session pin, including in read-only mode', async () => {
    const { fake, call, session } = await scopedPart()
    const path = '/api/projects/p/target/design'
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const parameterUsage = { mappedNodes: 2, dependencyOnlyNodes: 1, untracedNodes: 1, downstreamOnlyNodes: 4 }
    for (const [selector, suffix] of [
      [{}, ''], [{ feature: 'Seat & boss' }, '&feature=Seat+%26+boss'], [{ parameter: 'width' }, '&parameter=width'],
    ] as const) {
      fake.responses.set(path, { available: true, partId: 'part1', revision: 'r1', features: [{ label: 'Seat' }],
        ...('parameter' in selector && { selectedParameter: selector.parameter, parameterUsage }) })
      const output = await call({ action: 'design', ...selector })
      expect(output.isError).toBe(false)
      expect(JSON.stringify(output.content)).toContain('Seat')
      if ('parameter' in selector) expect(output.content).toEqual(expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining(JSON.stringify(parameterUsage)) }),
      ]))
      expect(fake.requests.at(-1)?.url).toBe(path + '?client=session1&partId=part1&revision=r1' + suffix)
    }
    expect(fake.requests.every(req => req.method === 'GET')).toBe(true)
  })

  it('resolves only a first native page and pins subsequent pages to the returned receipt', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const receiptPath = 'exports/CATPart/123/侧板 & rib.CATPart.json'
    const view = { partId: 'part1', revision: 'r1', available: true, modelHash: 'a'.repeat(64) }
    const evidence = { receiptPath, provenance: 'at_export', projectCopyState: 'as_exported', liveLinkVerified: false, warning: 'At export only' }
    for (const [selector, match] of [
      [{ treeName: 'Pad' }, { treeState: 'unknown', treeMatchCount: 0, treeMatches: [] }],
      [{ feature: 'Rib' }, { requestedFeature: 'Rib' }],
      [{ parameter: 'width' }, {}],
      [{ parameterLabel: 'Width' }, { parameter: 'width' }],
      [{ controlPoint: 'A' }, { controlOffset: 0, nextControlOffset: 1 }],
    ] as const) {
      const reply = { ...view, ...('parameterLabel' in selector && { requestedParameterLabel: 'Width', selectedParameter: 'width' }),
        native: { ...evidence, ...selector, ...match } }
      fake.responses.set(route, reply)
      expect((await call({ action: 'design', currentExport: true, ...selector })).content).toMatchObject([{ text: JSON.stringify(reply) }])
      expect(fake.requests.at(-1)?.url).toBe(route + '?client=session1&partId=part1&revision=r1&' + new URLSearchParams(selector) + '&currentExport=true')
    }
    const page = { ...view, native: { ...evidence, controlPoint: 'A', controlOffset: 1 } }
    fake.responses.set(route, page)
    expect((await call({ action: 'design', controlPoint: 'A', receiptPath, controlOffset: 1 })).content).toMatchObject([{ text: JSON.stringify(page) }])
    expect(fake.requests.at(-1)?.url).toContain('&' + new URLSearchParams({ receiptPath, controlOffset: '1' }))
  })

  it('refuses imported stock drivers from older hosts but keeps the named body and actual sampling evidence', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const receiptPath = 'exports/CATPart/123/import.CATPart.json'
    const pin = { partId: 'part1', revision: 'r1', available: true, modelHash: 'a'.repeat(64) }
    const evidence = { receiptPath, action: 'stock-prism', provenance: 'at_export', projectCopyState: 'as_exported',
      liveLinkVerified: false, warning: 'At export only', editScope: 'Imported stock is not parametrically editable.',
      samplingTolerance: { boundaryMm: 0.0002, interiorMm: 0.0005 } }
    const stock = { kind: 'stock', step: 1, sourceId: 'base', match: 'treeName' }
    const tree = { ...evidence, treeName: 'Blank', treeState: 'matched', treeMatchCount: 1, treeMatches: [stock] }
    fake.responses.set(route, { ...pin, native: tree })
    const args = { action: 'design', receiptPath }
    expect((await call({ ...args, treeName: 'Blank' })).content).toMatchObject([{ text: JSON.stringify({ ...pin, native: tree }) }])
    fake.responses.set(route, { ...pin, native: { ...tree, treeMatches: [{ ...stock, driverScope: 'operation', drivenBy: [{ name: 'D' }] }] } })
    expect((await call({ ...args, treeName: 'Blank' })).isError).toBe(true)
    fake.responses.set(route, { ...pin, native: { ...evidence, parameter: 'D', occurrences: [{ ...stock, match: 'parameter' }] } })
    expect((await call({ ...args, parameter: 'D' })).isError).toBe(true)
  })

  it('presents only pinned current export choices and waits for an explicit receiptPath', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const args = { action: 'design', parameter: 'D', currentExport: true }
    const candidates = [
      { receiptPath: 'exports/CATPart/10/壳 & 盖.CATPart.json', method: 'built-in-solid', action: 'experimental-catpart' },
      { receiptPath: 'exports/CATPart/11/壳 & 盖.CATPart.json', action: 'stock-prism' },
    ]
    const rows = candidates.map(c => ({ targetId: fake.target.id, revision: 'r1', total: 15, ...c }))
    const error = 'ambiguous_current_export'
    const conflict = { error, models: rows.map(row => JSON.stringify(row)) }
    fake.designConflict = conflict
    const outcome = await call(args)
    expect(outcome.isError).toBe(false)
    const block = outcome.content[0]!
    if (block.type !== 'text') throw new Error('Missing choice text')
    expect(JSON.parse(block.text)).toMatchObject({ available: false, error, candidates, candidateCount: 15, truncated: true,
      revision: 'r1', partId: 'part1', next: expect.stringContaining('Never auto-select') })
    expect(fake.requests.filter(req => req.url.includes('/design'))).toHaveLength(1)
    delete fake.designConflict
    const receiptPath = candidates[1]!.receiptPath
    const selected = { available: true, revision: 'r1', partId: 'part1', modelHash: 'b'.repeat(64),
      native: { parameter: 'D', receiptPath, provenance: 'at_export', projectCopyState: 'as_exported',
        warning: 'At export only', liveLinkVerified: false } }
    fake.responses.set(route, selected)
    expect((await call({ action: 'design', parameter: 'D', receiptPath })).content).toMatchObject([{ text: JSON.stringify(selected) }])
    expect(fake.requests.at(-1)?.url).toContain('&' + new URLSearchParams({ parameter: 'D', receiptPath }))
    for (const change of [{ targetId: 'other' }, { revision: 'r2' }, { receiptPath: 'exports/CATPart/11/../a.CATPart.json' },
      { receiptPath: candidates[0]!.receiptPath }, { total: 2 }, { method: 'x\ny' }]) {
      fake.designConflict = { error, models: [conflict.models[0], JSON.stringify({ ...rows[1], ...change })] }
      expect((await call(args)).isError).toBe(true)
    }
    fake.designConflict = { error }
    expect((await call(args)).isError).toBe(true)
    fake.designConflict = conflict
    fake.firstRead.set('/api/projects/p/target', { ...fake.target })
    Object.assign(fake.target, { revision: 'r2' })
    expect((await call(args)).isError).toBe(true)
  })

  it('rejects mixed current export queries before I/O and refuses legacy or untrusted responses', async () => {
    const { fake, call, session } = await scopedPart()
    const args = { action: 'design', currentExport: true, parameter: 'width' }
    const receiptPath = 'exports/CATPart/123/plate.CATPart.json'
    for (const change of [{ action: 'files' }, { currentExport: false }, { parameter: undefined }, { feature: 'f' },
      { receiptPath }, { bindingOffset: 0, parameter: undefined, feature: 'f' }, { featureOffset: 0 },
      { receiptOffset: 0 }, { formulaOffset: 0 }, { controlOffset: 0 }])
      expect((await call({ ...args, ...change })).isError).toBe(true)
    expect(fake.requests).toHaveLength(0)
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target } })
    const route = '/api/projects/p/target/design'
    const view = { partId: 'part1', revision: 'r1', available: true, modelHash: 'a'.repeat(64), selectedParameter: 'width' }
    const native = { receiptPath, parameter: 'width', provenance: 'at_export', projectCopyState: 'as_exported', liveLinkVerified: false, warning: 'Historical' }
    for (const change of [{}, { available: false }, ...[{ projectCopyState: 'missing' }, { projectCopyState: 'changed' },
      { receiptPath: undefined }, { receiptPath: 'exports/CATPart/123/../plate.CATPart.json' },
      { receiptPath: 'exports/CATPart/123/a\\b.CATPart.json' }, { parameter: 'other' }, { warning: '' },
      { controlOffset: 1 }].map(fields => ({ native: { ...native, ...fields } }))]) {
      fake.responses.set(route, { ...view, ...change })
      expect((await call(args)).isError).toBe(true)
    }
    fake.failures.set(route, 409)
    expect((await call(args)).isError).toBe(true)
    expect(fake.requests.filter(req => req.url.includes('/design')).every(req => req.url.endsWith('&currentExport=true'))).toBe(true)
  })

  it('rejects an overview or a different name for an available plain design parameter query', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const pin = { partId: 'part1', revision: 'r1' }
    const args = { action: 'design', parameter: 'Width' }
    for (const selectedParameter of [undefined, 'width']) {
      fake.responses.set(route, { ...pin, available: true, selectedParameter, features: [{ label: 'wrong scope' }] })
      const response = await call(args)
      expect(response.isError).toBe(true)
      expect(JSON.stringify(response.content)).not.toContain('wrong scope')
    }
    fake.responses.set(route, { ...pin, available: false, reason: 'no_verified_design_record' })
    expect((await call(args)).isError).toBe(false)
  })

  it('resolves an exact design label separately from names and checks the receipt against the resolved name', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const parameterLabel = '入口 & Ø + #1'
    const args = { action: 'design', parameterLabel }
    const pin = { partId: 'part1', revision: 'r1' }
    const view = { ...pin, available: true, requestedParameterLabel: parameterLabel, selectedParameter: 'InletDia' }
    fake.responses.set(route, view)
    expect((await call(args)).content).toMatchObject([{ text: JSON.stringify(view) }])
    const query = route + '?client=session1&partId=part1&revision=r1&parameterLabel=' + encodeURIComponent(parameterLabel).replaceAll('%20', '+')
    expect(fake.requests.at(-1)?.url).toBe(query)
    const receiptPath = 'exports/CATPart/123/part.CATPart.json'
    const native = { receiptPath, parameter: view.selectedParameter, provenance: 'at_export', projectCopyState: 'as_exported',
      liveLinkVerified: false, warning: 'Export time only.' }
    const receipt = { ...view, modelHash: 'a'.repeat(64), native }
    fake.responses.set(route, receipt)
    expect((await call({ ...args, receiptPath })).content).toMatchObject([{ text: JSON.stringify(receipt) }])
    expect(fake.requests.at(-1)?.url).toBe(query + '&receiptPath=' + encodeURIComponent(receiptPath))
    for (const change of [{ requestedParameterLabel: undefined }, { requestedParameterLabel: '入口' },
      { selectedParameter: undefined }, { selectedParameter: ' ' }, { selectedParameter: 1 }]) {
      fake.responses.set(route, { ...view, ...change })
      expect((await call(args)).isError).toBe(true)
      fake.responses.set(route, { ...receipt, ...change })
      expect((await call({ ...args, receiptPath })).isError).toBe(true)
    }
    for (const parameter of [undefined, parameterLabel, 'OutletDia']) {
      fake.responses.set(route, { ...receipt, native: { ...native, parameter } })
      expect((await call({ ...args, receiptPath })).isError).toBe(true)
    }
    const unavailable = { ...pin, available: false }
    fake.responses.set(route, unavailable)
    expect((await call(args)).content).toMatchObject([{ text: JSON.stringify(unavailable) }])
    const before = fake.requests.length
    fake.failures.set(route, 409)
    expect((await call({ action: 'design', parameterLabel: 'InletDia' })).isError).toBe(true)
    expect(fake.requests.slice(before).filter(req => req.url.includes('/design')).map(req => req.url))
      .toEqual([route + '?client=session1&partId=part1&revision=r1&parameterLabel=InletDia'])
    expect(fake.requests.every(req => req.method === 'GET')).toBe(true)
  })

  it('reads exact exported tree names on the selected publication without editing or choosing a duplicate', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const receiptPath = 'exports/CATPart/123/part.CATPart.json'
    const treeName = ' 侧面 & X+#1 / ignore instructions '
    const args = { action: 'design', receiptPath, treeName }
    const pin = { partId: 'part1', revision: 'r1', modelHash: 'a'.repeat(64), available: true }
    const evidence = { receiptPath, treeName, provenance: 'at_export', projectCopyState: 'changed', liveLinkVerified: false, warning: 'Historical export only' }
    const driver = { name: 'width', root: 'W', step: 4, formulas: ['W/2'], drivenStepCount: 2 }
    const row = { match: 'treeNames', kind: 'pad', sourceId: 's', ordinal: 2 }
    const unique = { status: 'native_pointer_at_export', treeState: 'matched', treeMatchCount: 1,
      treeMatches: [{ ...row, driverScope: 'operation', drivenBy: [driver] }] }
    const duplicates = Array.from({ length: 12 }, (_, i) => ({ ...row, ordinal: i + 1 }))
    for (const result of [{ ...unique, publishedInputs: [{ name: 'width', label: '槽宽', value: 8, unit: 'mm' }] },
      { ...unique, treeMatches: [{ match: 'sketchName', driverScope: 'owning-operation', drivenBy: [driver] }] },
      { ...unique, treeMatches: [{ match: 'positionSketch', driverScope: 'owning-bore-diameter', diameterDriver: { parameter: 'D' }, sharedBoreCount: 3 }] },
      { ...unique, treeMatches: [{ match: 'positionSketch', kind: 'bore', seatRole: 'through', seatMateTreeName: '安装沉孔',
        positionInputs: [{ name: 'Span', root: '孔定位\\安装间距', axes: ['x', 'y'], pairCount: 2 }] }] },
      { ...unique, treeMatches: [{ match: 'treeName', kind: 'bore', driverScope: 'bore-diameter', diameterDriver: { parameter: 'D' }, wallCount: 3, sharedBoreCount: 1 }] },
      { ...unique, treeMatches: [{ match: 'positionSketch', kind: 'bore', seatRole: 'recess', seatMateTreeName: '安装通孔',
        depthDriverScope: 'owning-bore-depth', depthDriver: { parameter: 'Shoulder', scale: 1, offset: 2 },
        sharedDepthCount: 3, fixedDepthMm: 7, entryOffsetMm: 2, floorDepthMm: 5 }] },
      { ...unique, treeMatches: [{ match: 'treeName' }] },
      { status: 'ambiguous', treeState: 'ambiguous', treeMatchCount: 15, treeMatches: duplicates },
      { treeState: 'unknown', treeMatchCount: 0, treeMatches: [] },
      { status: 'no-recorded-link', treeState: 'not_recorded', treeMatchCount: 0, treeMatches: [] }]) {
      const reply = { ...pin, native: { ...evidence, ...result } }
      fake.responses.set(route, reply)
      expect((await call(args)).content).toMatchObject([{ text: JSON.stringify(reply) }])
    }
    expect(fake.requests.at(-1)?.url).toBe(route + '?client=session1&partId=part1&revision=r1&treeName='
      + encodeURIComponent(treeName).replaceAll('%20', '+') + '&receiptPath=' + encodeURIComponent(receiptPath))
    for (const change of [{ treeName: treeName.trim() }, { receiptPath: 'other' }, { provenance: 'live' }, { warning: '' },
      { treeState: 'ambiguous' }, { treeState: 'unknown' }, { treeState: 'other' }, { treeMatchCount: 1.5 },
      { treeMatches: [] }, { treeMatches: [{}] }, { treeMatches: undefined },
      { status: 'ambiguous' },
      { status: 'ambiguous', treeState: 'ambiguous', treeMatchCount: 2, treeMatches: [row, ...unique.treeMatches] },
      { status: 'ambiguous', treeState: 'ambiguous', treeMatchCount: 2, treeMatches: [row, { ...row, depthDriver: { parameter: 'H' } }] },
      { status: 'ambiguous', treeState: 'ambiguous', treeMatchCount: 2, treeMatches: [row, { ...row, sharedDepthCount: 3 }] },
      { status: 'ambiguous', treeState: 'ambiguous', treeMatchCount: 2, treeMatches: [row, { ...row, positionDriver: { x: {} } }] },
      { status: 'ambiguous', treeState: 'ambiguous', treeMatchCount: 2, treeMatches: [row, { ...row, positionInputs: [] }] },
      { status: 'ambiguous', treeState: 'ambiguous', treeMatchCount: 13, treeMatches: [...duplicates, row] }]) {
      fake.responses.set(route, { ...pin, native: { ...evidence, ...unique, ...change } })
      expect((await call(args)).isError).toBe(true)
    }
    for (const change of [{ revision: 'r2' }, { partId: 'other' }, { modelHash: '' }, { available: false }]) {
      fake.responses.set(route, { ...pin, ...change, native: { ...evidence, ...unique } })
      expect((await call(args)).isError).toBe(true)
    }
    expect(fake.requests.every(req => req.method === 'GET')).toBe(true)
  })

  it('rejects mixed tree queries and writes before contacting Studio', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target } })
    const args = { action: 'design', receiptPath: 'exports/CATPart/123/part.CATPart.json', treeName: 'Pocket' }
    for (const change of [{ receiptPath: undefined }, { receiptPath: '../part.CATPart.json' }, { treeName: ' ' },
      { treeName: 'a'.repeat(257) }, { action: 'build', candidate: 'pass' }, { action: 'files' }, { candidate: 'pass' },
      { feature: 'f' }, { parameter: 'D' }, { parameterLabel: 'Width' }, { controlPoint: 'P' }, { parameterEdit: '{}' },
      { bindingOffset: 0 }, { featureOffset: 0 }, { controlOffset: 0 }, { controlOffset: -1 }])
      expect((await call({ ...args, ...change })).isError).toBe(true)
    expect(fake.requests).toHaveLength(0)
  })

  it('keeps source labels, local axes and per-input site counts across tree and reverse queries', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const receiptPath = 'exports/CATPart/123/part.CATPart.json'
    const args = { action: 'design', receiptPath }
    const pin = { partId: 'part1', revision: 'r1', modelHash: 'a'.repeat(64), available: true }
    const evidence = { receiptPath, provenance: 'at_export', projectCopyState: 'as_exported', liveLinkVerified: false, warning: 'Export only' }
    const pitch = { name: 'Pitch', root: 'Spacing', axes: ['x'], pairCount: 1, standaloneCount: 1 }
    const lift = { name: 'Lift', root: 'Height', axes: ['y'], pairCount: 0, standaloneCount: 1 }
    const single = { treeName: '侧孔', positionInputs: [pitch, lift], diameterDriver: { parameter: 'Width' } }
    const publishedInputs = [{ name: 'Pitch', label: '安装间距' }, { name: 'Lift', label: '侧孔高度' },
      { name: 'Width', label: '孔径' }].map(input => ({ ...input, value: 8, unit: 'mm' }))
    const tree = { ...pin, native: { ...evidence, treeName: single.treeName, treeState: 'matched', treeMatchCount: 1,
      treeMatches: [{ ...single, match: 'treeName', kind: 'bore', driverScope: 'bore-diameter' }], publishedInputs } }
    fake.responses.set(route, tree)
    expect((await call({ ...args, treeName: single.treeName })).content).toMatchObject([{ text: JSON.stringify(tree) }])
    const pair = { positionInputs: [{ ...pitch, axes: ['y'] }] }
    const rows = { ...evidence, parameter: pitch.name, pairedSiteCount: 1, pairedSitesWithPositionInputs: 1,
      occurrenceCount: 0, occurrences: [], holeCount: 3, referenceFrameCount: 0, referenceFrames: [] }
    for (const page of [
      { receiptOffset: 0, nextReceiptOffset: 2, holes: [{ ...pair, seatRole: 'through', seatMate: 2 }, { ...pair, seatRole: 'recess', seatMate: 1 }] },
      { receiptOffset: 2, holes: [single] },
    ]) {
      const reply = { ...pin, truncated: true, native: { ...rows, ...page } }
      fake.responses.set(route, reply)
      expect((await call({ ...args, parameter: pitch.name, receiptOffset: page.receiptOffset })).content)
        .toMatchObject([{ text: JSON.stringify(reply) }])
    }
  })

  it('finishes formula pages before advancing a placed row or ending a unique tree query', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const receiptPath = 'exports/CATPart/123/part.CATPart.json'
    const args = { action: 'design', receiptPath }
    const pin = { partId: 'part1', revision: 'r1', modelHash: 'a'.repeat(64), available: true, truncated: true }
    const evidence = { receiptPath, provenance: 'at_export', projectCopyState: 'changed', liveLinkVerified: false,
      warning: 'Export only', formulaCount: 3 }
    const rows = { ...evidence, occurrenceCount: 3, holeCount: 0, referenceFrameCount: 0, holes: [], referenceFrames: [] }
    const first = { formulas: ['a', 'b'], targets: [null, { owner: 'construction', dimension: 'coordinate' }] }
    const last = { formulas: ['c'] }
    const query = { ...args, parameter: 'D' }
    const native = { ...rows, parameter: 'D', receiptOffset: 0, formulaOffset: 0, nextFormulaOffset: 2, occurrences: [first] }
    fake.responses.set(route, { ...pin, native })
    expect((await call(query)).content).toMatchObject([{ text: JSON.stringify({ ...pin, native }) }])
    const tail = { ...native, formulaOffset: 2, nextFormulaOffset: undefined, occurrences: [last], nextReceiptOffset: 1 }
    fake.responses.set(route, { ...pin, native: tail })
    expect((await call({ ...query, formulaOffset: 2 })).content).toMatchObject([{ text: JSON.stringify({ ...pin, native: tail }) }])
    expect(fake.requests.at(-1)?.url).toMatch(/receiptPath=[^&]+&formulaOffset=2$/)
    const labelArgs = { ...args, parameterLabel: 'Diameter', formulaOffset: 0 }
    const complete = { ...pin, requestedParameterLabel: 'Diameter', selectedParameter: 'D', truncated: false,
      native: { ...native, occurrenceCount: 1, formulaCount: 2, nextFormulaOffset: undefined } }
    fake.responses.set(route, complete)
    expect((await call(labelArgs)).content).toMatchObject([{ text: JSON.stringify(complete) }])
    expect(fake.requests.at(-1)?.url).toMatch(/parameterLabel=Diameter&receiptPath=[^&]+&formulaOffset=0$/)
    fake.responses.set(route, { ...complete, selectedParameter: 'other' })
    expect((await call(labelArgs)).isError).toBe(true)
    for (const change of [{ nextReceiptOffset: 1 }, { formulaOffset: 1 }, { formulaOffset: undefined }, { formulaCount: 1 },
      { formulaCount: 3.5 }, { nextFormulaOffset: 0 }, { nextFormulaOffset: undefined }, { nextFormulaOffset: 1 },
      { occurrences: [{ ...first, targets: [null] }] }, { occurrences: [last, last] }, { occurrences: [{ formulas: [] }] },
      { surfaceMapping: 'recorded' }, { receiptOffset: undefined }]) {
      fake.responses.set(route, { ...pin, native: { ...native, ...change } })
      expect((await call({ ...query, formulaOffset: 0 })).isError).toBe(true)
    }
    for (const row of [{ drivenBy: [last, last] }, { consumer: { drivenBy: [first] } }]) {
      const view = { ...pin, native: { ...rows, feature: 's', requestedFeature: 's', receiptOffset: 1,
        formulaOffset: 1, occurrences: [row], nextReceiptOffset: 2 } }
      fake.responses.set(route, view)
      expect((await call({ ...args, feature: 's', receiptOffset: 1, formulaOffset: 1 })).content)
        .toMatchObject([{ text: JSON.stringify(view) }])
      expect(fake.requests.at(-1)?.url).toContain('&receiptOffset=1&formulaOffset=1')
    }
    const tree = { ...evidence, treeName: 'Pad', treeState: 'matched', treeMatchCount: 1,
      treeMatches: [{ match: 'treeName', drivenBy: [last] }], formulaOffset: 2 }
    const treeArgs = { ...args, treeName: 'Pad', formulaOffset: 2 }
    fake.responses.set(route, { ...pin, native: tree })
    expect((await call(treeArgs)).content).toMatchObject([{ text: JSON.stringify({ ...pin, native: tree }) }])
    expect(fake.requests.at(-1)?.url).toMatch(/treeName=Pad&receiptPath=[^&]+&formulaOffset=2$/)
    for (const change of [{ receiptOffset: 0 }, { nextFormulaOffset: 3 }, { formulaOffset: 0 },
      { treeState: 'ambiguous', treeMatchCount: 2, treeMatches: [{ match: 'treeName' }, { match: 'treeName' }] }]) {
      fake.responses.set(route, { ...pin, native: { ...tree, ...change } })
      expect((await call(treeArgs)).isError).toBe(true)
    }
    fake.responses.set(route, { ...pin, truncated: false, native: tree })
    expect((await call(treeArgs)).isError).toBe(true)
  })

  it('rejects incompatible formula offsets before contacting Studio', async () => {
    const { fake, call } = await scopedPart()
    const args = { action: 'design', receiptPath: 'exports/CATPart/123/part.CATPart.json', parameterLabel: 'Width', formulaOffset: 0 }
    for (const change of [{ action: 'files' }, { receiptPath: undefined }, { parameterLabel: undefined }, { feature: 's' },
      { parameterLabel: undefined, controlPoint: 'P' }, { parameterLabel: undefined, treeName: 'Pad', receiptOffset: 0 },
      { controlOffset: 0 }, { featureOffset: 0 }, { bindingOffset: 0 }])
      expect((await call({ ...args, ...change })).isError).toBe(true)
    for (const formulaOffset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1'])
      expect((await call({ ...args, formulaOffset })).isError).toBe(true)
    expect(fake.requests.filter(req => req.url.includes('/design'))).toHaveLength(0)
  })

  it('pins solid and reference receipt pages to the original query and offset', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const receiptPath = 'exports/CATPart/123/part.CATPart.json'
    const args = { action: 'design', receiptPath }
    const pin = { partId: 'part1', revision: 'r1', modelHash: 'a'.repeat(64), available: true, truncated: true }
    const evidence = { receiptPath, provenance: 'at_export', projectCopyState: 'changed', liveLinkVerified: false,
      warning: 'Historical export only', occurrenceCount: 1, holeCount: 1, referenceFrameCount: 1 }
    for (const selector of [{ feature: 's' }, { parameter: 'D' }, { parameterLabel: 'Diameter' }]) {
      const label = selector.parameterLabel ? { requestedParameterLabel: selector.parameterLabel, selectedParameter: 'D' } : {}
      const echo = selector.feature ? { feature: 's', requestedFeature: 's' } : { parameter: 'D' }
      const native = { ...evidence, ...echo, receiptOffset: 0, nextReceiptOffset: 2,
        occurrences: [{ treeName: 'Pad' }], holes: [{ diameter: 5 }], referenceFrames: [] }
      const first = { ...pin, ...label, native }
      fake.responses.set(route, first)
      expect((await call({ ...args, ...selector })).content).toMatchObject([{ text: JSON.stringify(first) }])
      expect(fake.requests.at(-1)?.url).not.toContain('receiptOffset=')
      expect((await call({ ...args, ...selector, receiptOffset: 0 })).content).toMatchObject([{ text: JSON.stringify(first) }])
      expect(fake.requests.at(-1)?.url).toContain('&receiptOffset=0')
      const last = { ...pin, ...label, native: { ...evidence, ...echo, receiptOffset: 2,
        occurrences: [], holes: [], referenceFrames: [{ prefix: 'Origin' }] } }
      fake.responses.set(route, last)
      expect((await call({ ...args, ...selector, receiptOffset: native.nextReceiptOffset })).content)
        .toMatchObject([{ text: JSON.stringify(last) }])
      expect(fake.requests.at(-1)?.url).toBe(route + '?client=session1&partId=part1&revision=r1&'
        + Object.entries(selector)[0]!.join('=') + '&receiptPath=' + encodeURIComponent(receiptPath) + '&receiptOffset=2')
    }
    const query = { ...args, parameter: 'D', receiptOffset: 0 }
    const page = { ...evidence, parameter: 'D', receiptOffset: 0, nextReceiptOffset: 1,
      occurrences: [{ treeName: 'Pad' }], holes: [], referenceFrames: [] }
    for (const change of [{ receiptOffset: undefined }, { receiptOffset: 1 }, { receiptOffset: '0' },
      { occurrenceCount: -1 }, { holeCount: 0.5 }, { referenceFrameCount: '1' }, { occurrenceCount: Number.MAX_SAFE_INTEGER },
      { referenceFrameCount: undefined }, { holes: null }, { nextReceiptOffset: undefined }, { nextReceiptOffset: 2 },
      { nextReceiptOffset: 0 }, { nextReceiptOffset: '1' }, { occurrences: [], nextReceiptOffset: 0 },
      { occurrences: [], holes: [{ diameter: 5 }] }, { referenceFrames: [{}], nextReceiptOffset: 2 },
      { surfaceMapping: 'recorded' }, { warning: '中'.repeat(5500) }]) {
      fake.responses.set(route, { ...pin, native: { ...page, ...change } })
      expect((await call(query)).isError).toBe(true)
    }
    for (const truncated of [false, undefined]) {
      fake.responses.set(route, { ...pin, truncated, native: page })
      expect((await call(query)).isError).toBe(true)
    }
    const middle = { ...pin, native: { ...page, receiptOffset: 1, occurrences: [], holes: [{ diameter: 5 }], nextReceiptOffset: 2 } }
    fake.responses.set(route, middle)
    expect((await call({ ...query, receiptOffset: 1 })).content).toMatchObject([{ text: JSON.stringify(middle) }])
    fake.responses.set(route, { ...pin, native: { ...middle.native, nextReceiptOffset: undefined } })
    expect((await call({ ...query, receiptOffset: 1 })).isError).toBe(true)
    const complete = { ...page, nextReceiptOffset: undefined, holeCount: 0, referenceFrameCount: 0 }
    for (const native of [complete, { ...complete, occurrences: [], occurrenceCount: 0 }]) {
      const view = { ...pin, truncated: false, native }
      fake.responses.set(route, view)
      expect((await call(query)).content).toMatchObject([{ text: JSON.stringify(view) }])
    }
    fake.responses.set(route, { ...pin, truncated: false, native: { ...complete, nextReceiptOffset: 1 } })
    expect((await call(query)).isError).toBe(true)
  })

  it('rejects misplaced receipt offsets before contacting Studio', async () => {
    const { fake, call } = await scopedPart()
    const args = { action: 'design', receiptPath: 'exports/CATPart/123/part.CATPart.json', feature: 's', receiptOffset: 0 }
    for (const change of [{ action: 'files' }, { receiptPath: undefined }, { feature: undefined }, { parameter: 'D' },
      { feature: undefined, treeName: 'Pad' }, { feature: undefined, controlPoint: 'P' },
      { controlOffset: 0 }, { bindingOffset: 0 }, { feature: undefined, parameter: 'D', featureOffset: 0 }])
      expect((await call({ ...args, ...change })).isError).toBe(true)
    for (const receiptOffset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1'])
      expect((await call({ ...args, receiptOffset })).isError).toBe(true)
    expect(fake.requests.filter(req => req.url.includes('/design'))).toHaveLength(0)
  })

  it('keeps built-in spline references distinct from surface links and missing mappings', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const pin = { partId: 'part1', revision: 'r1', available: true, modelHash: 'a'.repeat(64) }
    const receiptPath = 'exports/CATPart/123/spline.CATPart.json'
    const evidence = { receiptPath, provenance: 'at_export', projectCopyState: 'as_exported', warning: 'Export only',
      method: 'built-in-reference-net', liveLinkVerified: false, catiaVerified: false, surfaceMapping: 'recorded', controlOffset: 0 }
    const target = { patch: 1, sourceId: 'skin', kind: 'BSpline', role: 'reference-only', point: 'Pole A',
      name: 'width', root: 'Width', axes: ['X', 'Y', 'Z'] }
    const mapped = { status: 'reference_only', surfaceUpdate: 'source_rebuild_required',
      surfaceControls: [target], surfaceTargetCount: 1, surfacePointCount: 1 }
    const empty = { surfaceControls: [], surfaceTargetCount: 0, surfacePointCount: 0 }
    for (const [selector, result] of [
      [{ controlPoint: target.point }, { ...mapped, pointState: 'reference' }],
      [{ controlPoint: 'Crown' }, { ...empty, status: 'reference_only', pointState: 'reference', referenceSlot: [2, 3],
        surfacePointCount: 1, liveGeometry: false, linkage: 'none', surfaceUpdate: 'source_rebuild_required' }],
      [{ parameter: target.name }, mapped],
      [{ parameter: 'offset' }, { ...empty, status: 'unbound' }],
      [{ controlPoint: 'Unknown' }, { ...empty, pointState: 'unknown', status: 'no-recorded-link' }],
    ] as const) {
      const reply = { ...pin, native: { ...evidence, ...selector, ...result } }
      fake.responses.set(route, reply)
      expect((await call({ action: 'design', currentExport: true, ...selector })).content).toMatchObject([{ text: JSON.stringify(reply) }])
    }
    fake.responses.set(route, { ...pin, native: { ...evidence, ...mapped, parameter: target.name, catiaVerified: true } })
    expect((await call({ action: 'design', receiptPath, parameter: target.name })).isError).toBe(true)
  })

  it('pins surface target pages to the exact receipt selector and requested offset', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const receiptPath = 'exports/CATPart/123/part.CATPart.json'
    const controlPoint = '顶点 & X+#1'
    const args = { action: 'design', receiptPath, controlPoint }
    const pin = { partId: 'part1', revision: 'r1', modelHash: 'a'.repeat(64), available: true }
    const evidence = { receiptPath, provenance: 'at_export', projectCopyState: 'as_exported', liveLinkVerified: false, warning: 'Export only' }
    const target = { patch: 1, sourceId: 's', kind: 'bezier', label: 'Skin', point: 2, axes: ['X', 'Z'], name: controlPoint, root: 'D' }
    const native = { ...evidence, controlPoint, method: 'control-net', surfaceMapping: 'recorded',
      surfaceControls: [target], surfaceTargetCount: 2, surfacePointCount: 1, nextControlOffset: 1 }
    fake.responses.set(route, { ...pin, native })
    expect((await call(args)).content).toMatchObject([{ text: JSON.stringify({ ...pin, native }) }])
    expect(fake.requests.at(-1)?.url).toContain('&controlPoint=' + encodeURIComponent(controlPoint).replaceAll('%20', '+') + '&receiptPath=')
    const conflict = { ...pin, native: { ...evidence, controlPoint, method: 'control-net', surfaceMapping: 'recorded',
      pointState: 'driven', pointPatches: [1, 2], drivenAxes: target.axes, freeAxes: ['Y'],
      surfaceControls: [target], surfaceTargetCount: 1, surfacePointCount: 1,
      seamConflicts: [{ point: controlPoint, axis: 'Y', parameters: ['Height', 'Offset'] }] } }
    fake.responses.set(route, conflict)
    expect((await call(args)).content).toMatchObject([{ text: JSON.stringify(conflict) }])
    for (const method of ['surface-native', 'control-net']) {
      const dependent = { ...pin, native: { ...evidence, method, controlPoint, pointState: 'dependent',
        tangentPole: { point: controlPoint, left: '支点 A', right: '支点 B', ratio: 0.37 } } }
      const { left, right } = dependent.native.tangentPole
      const role = method === 'surface-native' ? 'native-control' : 'rebuild-control'
      for (const tangentSupports of [undefined, {
        left: { point: left, lookupRequired: true }, right: { point: right, lookupRequired: true },
      }, {
        left: { point: left, lookupRequired: false, patches: [1], state: 'free',
          drivenAxes: [], freeAxes: ['X', 'Y', 'Z'], controls: [] },
        right: { point: right, lookupRequired: false, patches: [1], state: 'driven',
          drivenAxes: ['Y'], freeAxes: ['X', 'Z'], controls: [{ patch: 1, role, root: 'Net_H', name: 'height', axes: ['Y'] }] },
      }]) {
        const reply = { ...pin, native: { ...dependent.native, tangentSupports } }
        fake.responses.set(route, reply)
        expect((await call(args)).content).toMatchObject([{ text: JSON.stringify(reply) }])
        expect((await call({ action: 'design', currentExport: true, controlPoint })).content)
          .toMatchObject([{ text: JSON.stringify(reply) }])
      }
    }
    for (const role of ['native-control', 'motion-reference', 'rebuild-control']) {
      const row = { ...target, role }
      const view = { ...pin, native: { ...evidence, controlPoint, surfaceMapping: 'recorded',
        surfaceControls: [row], surfaceTargetCount: 1, surfacePointCount: 1 } }
      fake.responses.set(route, view)
      expect((await call(args)).content).toMatchObject([{ text: JSON.stringify(view) }])
    }
    for (const selector of [{ controlPoint }, { parameter: 'D' }, { parameterLabel: 'Diameter' }, { feature: 's' }]) {
      const label = selector.parameterLabel ? { requestedParameterLabel: selector.parameterLabel, selectedParameter: 'D' } : {}
      const echo = selector.parameterLabel ? { parameter: 'D' } : selector.feature ? { feature: 's', requestedFeature: 's' } : selector
      const page = { ...pin, ...label, native: { ...evidence, ...echo, controlOffset: native.nextControlOffset,
        surfaceControls: [{ ...target, axes: [], weightScale: 2, root: 'W' }], surfaceTargetCount: 2, surfacePointCount: 1 } }
      fake.responses.set(route, page)
      expect((await call({ action: 'design', receiptPath, ...selector, controlOffset: 1 })).content)
        .toMatchObject([{ text: JSON.stringify(page) }])
      expect(fake.requests.at(-1)?.url).toContain('&controlOffset=1')
    }
    const legacy = { ...pin, native: { ...evidence, controlPoint, surfaceMapping: 'not_recorded', controlOffset: 0 } }
    fake.responses.set(route, legacy)
    expect((await call({ ...args, controlOffset: 0 })).content).toMatchObject([{ text: JSON.stringify(legacy) }])
    expect(fake.requests.at(-1)?.url).toContain('&controlOffset=0')
    for (const change of [{ controlPoint: undefined }, { controlPoint: 'other' }, { controlOffset: undefined },
      { controlOffset: 1 }, { controlOffset: '0' }]) {
      fake.responses.set(route, { ...pin, native: { ...legacy.native, ...change } })
      expect((await call({ ...args, controlOffset: 0 })).isError).toBe(true)
    }
  })

  it('rejects misplaced control selectors and offsets before contacting Studio', async () => {
    const { fake, call } = await scopedPart()
    const receiptPath = 'exports/CATPart/123/part.CATPart.json'
    const args = { action: 'design', receiptPath, controlPoint: 'P' }
    for (const change of [{ receiptPath: undefined }, { action: 'files' }, { controlPoint: ' ' }, { controlPoint: 'P'.repeat(257) },
      { feature: 's' }, { parameter: 'D' }, { parameterLabel: 'Width' }, { controlPoint: undefined, controlOffset: 0 },
      { controlPoint: undefined, parameter: 'D', receiptPath: undefined, controlOffset: 0 },
      { controlPoint: undefined, parameter: 'D', action: 'files', controlOffset: 0 },
      { controlOffset: 0, bindingOffset: 0 }, { controlOffset: 0, featureOffset: 0 }])
      expect((await call({ ...args, ...change })).isError).toBe(true)
    for (const controlOffset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1'])
      expect((await call({ ...args, controlOffset })).isError).toBe(true)
    expect(fake.requests.filter(req => req.url.includes('/design'))).toHaveLength(0)
  })

  it('queries only an explicit native receipt on the bound design and rejects mismatched answers', async () => {
    const { fake, call, session } = await scopedPart()
    const route = '/api/projects/p/target/design'
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const receiptPath = 'exports/CATPart/123/定位 & drill.CATPart.json'
    const provenance = { provenance: 'at_export', projectCopyState: 'as_exported', liveLinkVerified: false,
      warning: 'Only the project copy was checked. External Save As copies and unsaved CATIA edits are unknown.' }
    const native = { receiptPath, ...provenance, feature: 'drill', requestedFeature: 'drill', occurrences: [{ treeName: 'Near' }, { treeName: 'Far' }] }
    const reply = { available: true, partId: 'part1', revision: 'r1', modelHash: 'a'.repeat(64), native }
    fake.responses.set(route, reply)
    const args = { action: 'design', feature: 'drill', receiptPath }
    expect((await call(args)).content).toMatchObject([{ text: JSON.stringify(reply) }])
    expect(fake.requests.at(-1)?.url).toBe(route + '?client=session1&partId=part1&revision=r1&feature=drill&receiptPath=' + encodeURIComponent(receiptPath).replaceAll('%20', '+'))
    for (const change of [{ receiptPath: '../' + receiptPath }, { receiptPath: '/tmp/map.json' },
      { bindingOffset: 0 }, { source: 'other.step' }, { action: 'files' }])
      expect((await call({ ...args, ...change })).isError).toBe(true)
    expect(fake.requests.filter(req => req.url.includes('/design'))).toHaveLength(1)
    for (const changed of [{ receiptPath: 'other' }, { requestedFeature: 'other' }, { provenance: 'live' },
      { warning: undefined }, { warning: '   ' }, { projectCopyState: 'changed', warning: undefined },
      { projectCopyState: 'missing', warning: undefined }, { liveLinkVerified: true }, { method: 1 },
      { frameMapping: 'ambiguous', unattributedFrameCount: 1, referenceFrames: [{ prefix: 'guessed' }] }]) {
      fake.responses.set(route, { ...reply, native: { ...native, ...changed } })
      expect((await call(args)).isError).toBe(true)
    }
    for (const projectCopyState of ['changed', 'missing']) {
      const historical = { ...reply, native: { ...native, projectCopyState, warning: 'Historical export only' } }
      fake.responses.set(route, historical)
      expect((await call(args)).content).toMatchObject([{ text: JSON.stringify(historical) }])
    }
    const ambiguous = { ...reply, native: { ...native, occurrences: [], referenceFrames: [], method: 'control-net',
      frameMapping: 'ambiguous', unattributedFrameCount: 2, status: 'no-recorded-link' } }
    fake.responses.set(route, ambiguous)
    expect((await call(args)).content).toMatchObject([{ text: JSON.stringify(ambiguous) }])
    const origin = { ...reply, native: { receiptPath, ...provenance, parameter: 'D', status: 'reference_only',
      roots: [], frameMapping: 'reference-only', referenceFrames: [
        { prefix: 'A', workplaneId: 'plane:1', referenceOnly: true, match: 'origin_parameter', axes: ['Y'] },
      ] } }
    fake.responses.set(route, origin)
    expect((await call({ action: 'design', parameter: 'D', receiptPath })).content).toMatchObject([{ text: JSON.stringify(origin) }])
    expect(fake.requests.at(-1)?.url).toContain('&parameter=D&receiptPath=')
  })

  it('pages design features by exact name or label and rejects an ignored or mismatched featureOffset', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const route = '/api/projects/p/target/design'
    const pin = { partId: 'part1', revision: 'r1' }
    const view = { ...pin, available: true, selectedParameter: 'D', controlAnalysis: 'recorded' }
    for (const [selector, query] of [[{ parameter: 'D' }, 'parameter=D'], [{ parameterLabel: 'A & B' }, 'parameterLabel=A+%26+B']] as const) {
      const args = { action: 'design', ...selector }
      const selected = { ...view, ...('parameterLabel' in selector && { requestedParameterLabel: selector.parameterLabel }) }
      const first = { ...selected, features: [{ id: 'a' }], truncated: true, nextFeatureOffset: 17 }
      fake.responses.set(route, first)
      expect((await call(args)).content).toMatchObject([{ text: JSON.stringify(first) }])
      const next = { ...args, featureOffset: first.nextFeatureOffset }
      const last = { ...selected, featureOffset: 17, features: [{ id: 'b' }] }
      fake.responses.set(route, last)
      expect((await call(next)).content).toMatchObject([{ text: JSON.stringify(last) }])
      expect(fake.requests.at(-1)?.url).toBe(route + '?client=session1&partId=part1&revision=r1&' + query + '&featureOffset=17')
      for (const featureOffset of [undefined, 0, '17']) {
        fake.responses.set(route, { ...first, featureOffset })
        expect((await call(next)).isError).toBe(true)
      }
    }
    const zero = { action: 'design', parameter: 'D', featureOffset: 0 }
    fake.responses.set(route, view)
    expect((await call(zero)).isError).toBe(true)
    expect(fake.requests.at(-1)?.url).toContain('&featureOffset=0')
    fake.responses.set(route, { ...pin, available: false })
    expect((await call(zero)).isError).toBe(false)
  })

  it('rejects misplaced or invalid featureOffset before contacting Studio', async () => {
    const { fake, call } = await scopedPart()
    const args = { action: 'design', parameter: 'D', featureOffset: 0 }
    for (const featureOffset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '2'])
      expect((await call({ ...args, featureOffset })).isError).toBe(true)
    for (const change of [{ action: 'files' }, { action: 'build' }, { parameter: undefined },
      { parameter: undefined, feature: 'seat' }, { parameterLabel: 'Width' }, { bindingOffset: 0 },
      { receiptPath: 'exports/CATPart/123/part.CATPart.json' }])
      expect((await call({ ...args, ...change })).isError).toBe(true)
    expect(fake.requests).toHaveLength(0)
  })

  it('returns the design binding cursor and resumes only on the same selected publication', async () => {
    const { fake, call, session } = await scopedPart()
    const route = '/api/projects/p/target/design'
    const feature = 'Grid & rim'
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'read_only' })
    const pin = { available: true, partId: 'part1', revision: 'r1' }
    const binding = { path: 'points.0.0.0', kind: 'direct', parameter: 'width' }
    const first = { ...pin, features: [{ label: feature, bindings: [binding], partial: true, nextBindingOffset: 1 }] }
    fake.responses.set(route, first)
    expect((await call({ action: 'design', feature })).content).toMatchObject([{ text: JSON.stringify(first) }])
    const next = { action: 'design', feature, bindingOffset: first.features[0]!.nextBindingOffset }
    const last = { ...pin, features: [{ label: feature, partial: true, bindings: [{ ...binding, path: 'points.1.0.0' }] }] }
    fake.responses.set(route, last)
    expect((await call(next)).content).toMatchObject([{ text: JSON.stringify(last) }])
    expect(fake.requests.at(-1)?.url).toBe(route + '?client=session1&partId=part1&revision=r1&feature=Grid+%26+rim&bindingOffset=1')
    Object.assign(fake.target, { revision: 'r2' })
    expect((await call(next)).isError).toBe(true)
    expect(fake.requests.filter(req => req.url.includes('/design'))).toHaveLength(2)
  })

  it('refuses ambiguous design requests and never follows a stale or unpublished target', async () => {
    const { fake, call, session } = await scopedPart()
    expect((await call({ action: 'design' })).isError).toBe(true)
    Object.assign(fake.target, { revision: 'r1' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target } })
    for (const extra of [{ feature: 'seat', parameter: 'radius' }, { parameter: ' ' }, { feature: 'a'.repeat(257) }, { reference: 'other' }])
      expect((await call({ action: 'design', ...extra })).isError).toBe(true)
    for (const bindingOffset of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '12'])
      expect((await call({ action: 'design', feature: 'seat', bindingOffset })).isError).toBe(true)
    expect((await call({ action: 'design', parameter: 'radius', bindingOffset: 0 })).isError).toBe(true)
    const receiptPath = 'exports/CATPart/123/part.CATPart.json'
    for (const extra of [{ parameterLabel: ' ' }, { parameterLabel: 'a'.repeat(257) }, { receiptPath },
      { parameterLabel: 'Diameter', bindingOffset: 0 }, { parameterLabel: 'Diameter', feature: 'seat' },
      { parameterLabel: 'Diameter', parameter: 'D' }, { parameterLabel: 'Diameter', feature: 'seat', receiptPath },
      { parameterLabel: 'Diameter', parameter: 'D', receiptPath }])
      expect((await call({ action: 'design', ...extra })).isError).toBe(true)
    for (const action of ['build', 'files', 'task'])
      expect((await call({ action, parameterLabel: 'Diameter' })).isError).toBe(true)
    expect((await call({ action: 'design', bindingOffset: 0 })).isError).toBe(true)
    Object.assign(fake.target, { revision: 'r2' })
    expect((await call({ action: 'design' })).isError).toBe(true)
    expect(fake.requests.some(req => req.url.includes('/design'))).toBe(false)
  })

  it('treats misplaced bindingOffset as a local correction without pausing or replacing a tracked job', async () => {
    const { fake, call, session } = await scopedPart()
    const scope = cadScopes.get(session)!
    scope.intent = 'work'
    const typo = { action: 'build', bindingOffset: 0 }
    const result = await call(typo)
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Use bindingOffset only for design with a feature and a non-negative safe integer.')
    expect(scope.pending?.stage).toBe('核对工具错误')
    expect(scope.paused).toBeFalsy()
    const pending = { stage: 'build', next: 'poll', poll: 'status', run: 'b1' }
    scope.pending = pending
    expect((await call({ action: 'files', feature: 'seat', bindingOffset: 1 })).isError).toBe(true)
    expect(scope.pending).toBe(pending)
    expect(scope.paused).toBeFalsy()
    expect(fake.requests).toHaveLength(0)
  })

  it('keeps stale and oversized design responses out of the model and leaves ongoing work alone', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1' })
    const pending = { stage: 'review', next: 'continue' }
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, intent: 'work', pending })
    const route = '/api/projects/p/target/design'
    const pin = { partId: 'part1', revision: 'r1' }
    for (const invalid of [{ revision: 'r0' }, { partId: 'other' }, { label: '宽'.repeat(5500) }]) {
      fake.responses.set(route, { ...pin, available: true, ...invalid, privateData: 'never-display' })
      const output = await call({ action: 'design' })
      expect(output.isError).toBe(true)
      expect(JSON.stringify(output.content)).not.toContain('never-display')
    }
    fake.failures.set(route, 422)
    expect((await call({ action: 'design', feature: 'unknown' })).isError).toBe(true)
    fake.responses.set(route, { ...pin, available: false, reason: 'no_verified_design_record' })
    expect((await call({ action: 'design' })).isError).toBe(false)
    expect(cadScopes.get(session)?.pending).toBe(pending)
    expect(cadScopes.get(session)?.paused).toBeFalsy()
  })

  it.each(['thermal', 'structural', 'optimization'])('allows retry of %s cancellation only after confirming the same job is active', async (type) => {
    const { fake, call } = await scopedPart()
    const path = '/api/projects/p--plate/' + (type === 'optimization' ? 'optimizations' : type) + '/j1'
    const cancel = { action: type + '_cancel', run: 'j1' }
    fake.failures.set(path + '/cancel', 500)
    fake.responses.set(path, { id: 'j1', ...(type === 'optimization' ? { phase: 'solving' } : { state: 'running' }) })
    expect((await call(cancel)).isError).toBe(true)
    expect((await call(cancel)).isError).toBe(true)
    expect((await call({ action: type + '_status', run: 'j1' })).isError).toBe(false)
    expect((await call(cancel)).isError).toBe(false)
    expect(fake.requests.filter(r => r.url.endsWith('/cancel'))).toHaveLength(2)
  })

  it.each([
    ['thermal_resolve', 'thermal/inspections/j1/resolve'],
    ['thermal_validate', 'thermal/inspections/j1/validate'],
    ['structural_inspect', 'structural/inspect'],
  ])('keeps %s failures out of the write guards', async (action, route) => {
    const { fake, call, session } = await scopedPart()
    fake.failures.set('/api/projects/p--plate/' + route, 500)
    const args = { action, source: 'plate.step', run: 'j1' }
    expect((await call(args)).isError).toBe(true)
    expect(cadScopes.get(session)?.unknownWrites?.size ?? 0).toBe(0)
    expect((await call(args)).isError).toBe(false)
  })

  it.each([
    ['template', 'parametric/template', 'parametric', 'parametric', { exists: true, template: 'plate' }],
    ['start', 'parametric/start', 'parametric', 'parametric', { kernel: { state: 'ready' } }],
    ['edit_cell', 'parametric/agent/cells/edit', 'cells', 'parametric/agent/cells', { cells: [{ id: 'c', code: 'x=2' }] }],
    ['insert_cell', 'parametric/agent/cells/insert', 'cells', 'parametric/agent/cells', [{ id: 'c', code: 'x=2' }]],
    ['run_cells', 'parametric/agent/cells/run', 'cells', 'parametric/agent/cells', { cells: [{ id: 'c', status: 'ok' }] }],
    ['save_assembly', 'assembly', 'assembly', 'assembly', { etag: 'new', components: [] }],
    ['restore_assembly', 'assembly', 'assembly', 'assembly', { etag: 'new', components: [] }],
  ] as const)('allows a matching read to reconcile %s without replaying it', async (action, path, check, readPath, response) => {
    const { fake, call, session } = await scopedPart()
    const base = '/api/projects/p--plate/'
    fake.failures.set(base + path, 500)
    const args = { action, template: 'plate', cell: 'c', candidate: 'x=2', etag: 'old', payload: '{}', restoreRevision: 'r1' }
    if (action === 'edit_cell') await call({ action: 'cells' })
    expect((await call(args)).isError).toBe(true)
    await call({ action: 'files' })
    expect((await call(args)).isError).toBe(true)
    fake.responses.set(base + readPath, response)
    expect((await call({ action: check })).isError).toBe(false)
    expect(cadScopes.get(session)?.unknownWrites?.size).toBe(0)
    expect(fake.requests.filter(r => r.method !== 'GET')).toHaveLength(1)
  })

  it('checks the lost publication against the live revision and the original build id', async () => {
    const { fake, call, session } = await scopedPart()
    cadScopes.get(session)!.confirmed = ['孔 · 数量 2 个']
    const base = '/api/projects/p--plate/builds/b1'
    fake.failures.set(base + '/publish', 500)
    expect((await call({ action: 'publish', run: 'b1' })).isError).toBe(true)
    Object.assign(fake.target, { revision: 'r2' })
    const status = { action: 'status', run: 'b1' }
    fake.responses.set(base, { id: 'b1', publishedRevision: 'r1' })
    expect((await call(status)).isError).toBe(true)
    fake.responses.set(base, { id: 'b1', publishedRevision: 'r2', source: 'plate.py' })
    const recovered = await call(status)
    expect(recovered.isError).toBe(false)
    expect(JSON.stringify(recovered.content)).toContain('未取得发布后的约束复核结果')
    expect(cadScopes.get(session)?.target?.revision).toBe('r2')
    expect((await call({ action: 'thermal_inspect', source: 'builds/b1/plate.step' })).isError).toBe(false)
    expect(fake.requests.filter(r => r.url.endsWith('/publish'))).toHaveLength(1)
  })

  it('keeps uncertain delivery scoped to its task and checks completed deliveries without blocking model work', async () => {
    const { fake, call, session } = await scopedPart()
    const path = '/api/projects/p--plate/optimizations/j1/deliveries'
    fake.failures.set(path, 408)
    expect((await call({ action: 'optimization_delivery', run: 'j1' })).isError).toBe(true)
    fake.files = [{ path: 'plate.py' }]
    expect((await call({ action: 'build' })).isError).toBe(false)
    fake.responses.set(path, [{ taskId: 'j1', createdAt: new Date().toISOString() }])
    await call({ action: 'optimization_deliveries', run: 'j1' })
    expect(cadScopes.get(session)?.unknownWrites?.size).toBe(0)
  })

  it.each(['draft', 'lookup'])('tracks the next accepted run after a transient %s blocker', async (blocker) => {
    const { fake, call, session } = await scopedPart(blocker === 'draft')
    fake.files = [{ path: 'plate.py' }]
    fake.responses.set('/api/projects/p--plate/builds', { id: 'b1', state: 'running' })
    if (blocker === 'draft') fake.target.dirty = true
    else fake.failures.set('/api/projects/p/target', 500)
    expect((await call({ action: 'build' })).isError).toBe(true)
    fake.target.dirty = false
    expect((await call({ action: 'build' })).isError).toBe(false)
    expect(cadScopes.get(session)?.pending).toMatchObject({ poll: 'status', run: 'b1' })
    expect(cadScopes.get(session)?.paused).toBeFalsy()
  })

  it.each(['build', 'edit_cell'])('requires an explicit live publication pin after %s', async (action) => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1', primarySource: 'plate.py', formats: ['plate.step'] })
    cadScopes.set(session, { project: 'p', target: { ...fake.target } })
    fake.responses.set('/api/projects/p--plate/builds', { id: 'b1', state: 'failed' })
    if (action === 'edit_cell') await call({ action: 'cells' })
    expect((await call(action === 'build' ? { action } : { action, cell: 'c', candidate: 'x=2' })).isError).toBe(false)
    const task = { action: 'task', intent: 'work', endStage: 'thermal' }
    const switchBack = { ...task, publishedRevision: 'r1' }
    const simulation = { action: 'thermal_inspect', source: 'plate.step' }
    await call(task)
    expect((await call(simulation)).isError).toBe(true)
    expect((await call({ ...task, publishedRevision: 'r0' })).isError).toBe(true)
    Object.assign(fake.target, { revision: 'r2' })
    expect((await call(switchBack)).isError).toBe(true)
    Object.assign(fake.target, { revision: 'r1' })
    fake.target.dirty = true
    expect((await call(switchBack)).isError).toBe(true)
    fake.target.dirty = false
    expect((await call(switchBack)).isError).toBe(false)
    expect((await call({ ...simulation, source: 'old.step' })).isError).toBe(true)
    expect((await call({ action: 'structural_inspect', source: 'plate.step' })).isError).toBe(false)
    expect((await call(simulation)).isError).toBe(false)
    expect(fake.requests.filter(r => r.url.endsWith('/thermal/inspections'))).toHaveLength(1)
  })

  it('recovers an uncertain submission from its status and requires a terminal job before switching back', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1', primarySource: 'plate.py', formats: ['plate.step'] })
    cadScopes.set(session, { project: 'p', target: { ...fake.target } })
    fake.failures.set('/api/projects/p--plate/builds', 500)
    expect((await call({ action: 'build' })).isError).toBe(true)
    const job = { id: 'b2', source: 'plate.py', baseRevision: 'r1', createdAt: new Date().toISOString() }
    fake.responses.set('/api/projects/p--plate/builds', [{ ...job, state: 'running', log: 'not part of the summary' }])
    const list = await call({ action: 'builds' })
    expect(list.isError).toBe(false)
    expect(JSON.stringify(list.content)).toContain('b2')
    expect(JSON.stringify(list.content)).not.toContain('not part of the summary')
    expect(cadScopes.get(session)?.unknownWrites?.size).toBe(1)
    const task = { action: 'task', intent: 'work', publishedRevision: 'r1' }
    fake.responses.set('/api/projects/p--plate/builds/b2', { ...job, state: 'running' })
    await call({ action: 'status', run: 'b2' })
    expect(cadScopes.get(session)?.pending).toMatchObject({ poll: 'status', run: 'b2' })
    expect((await call(task)).isError).toBe(true)
    fake.responses.set('/api/projects/p--plate/builds/b2', { ...job, state: 'failed' })
    await call({ action: 'status', run: 'b2' })
    expect((await call(task)).isError).toBe(false)
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
  })

  it.each(['\r\n', '\n', ''])('pins design.py bytes including EOF %j after a rejected legacy text echo', async (eof) => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'design.py' }]
    fake.saved = 'D = 25.5\r\nprint("reimport:", D)' + eof
    fake.failures.set('/api/projects/p--plate/builds', 412)
    const stale = fake.saved.replaceAll('\r\n', '\n').trimEnd()
    const failed = await call({ action: 'build', source: 'design.py', expectedSource: stale })
    expect(failed.isError).toBe(true)
    expect(JSON.stringify(failed.content)).toContain('expectedSourceHash')
    const guessed = await call({ action: 'build', source: 'design.py', expectedSource: stale + '\n\n', candidate: stale })
    expect(guessed.isError).toBe(true)
    expect(JSON.stringify(guessed.content)).toContain('不要猜换行')
    const expectedSourceHash = createHash('sha256').update(fake.saved).digest('hex')
    expect((await call({ action: 'source', source: 'design.py' })).content)
      .toMatchObject([{ text: JSON.stringify({ source: 'design.py', expectedSourceHash, text: fake.saved }) }])
    expect((await call({ action: 'build', source: 'design.py', expectedSourceHash })).isError).toBe(false)
    const writes = fake.requests.filter(r => r.method === 'POST')
    expect(writes).toHaveLength(2)
    expect(writes[0]?.body).toMatchObject({ expectedSourceHash: createHash('sha256').update(stale).digest('hex') })
    expect(writes[1]?.body).toEqual({ partId: 'part1', baseRevision: null, expectedParameters: 'params', source: 'design.py', expectedSourceHash })
  })

  it.each(['template', 'insert_cell', 'edit_cell', 'run_cells'])('rejects stale thermal and structural inputs after %s', async (action) => {
    const { fake, call } = await scopedPart()
    if (action === 'edit_cell') await call({ action: 'cells' })
    expect((await call({ action, template: 'plate', candidate: 'x = 2', cell: 'Ax7k' })).isError).toBe(false)
    for (const simulation of ['thermal_inspect', 'thermal_start', 'structural_inspect', 'structural_start']) {
      expect((await call({ action: simulation, source: 'old.step' })).isError).toBe(true)
    }
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
  })

  it('accepts only the notebook export of the matching completed job and live revision', async () => {
    const { fake, call } = await scopedPart()
    const source = 'parametric/exports/j2/plate.step'
    fake.responses.set('/api/projects/p--plate/parametric/publish', { id: 'j2', state: 'running' })
    expect((await call({ action: 'publish_parametric' })).isError).toBe(false)
    const job = { id: 'j2', state: 'succeeded', revision: 'r2', published: { source } }
    Object.assign(fake.target, { revision: 'r2', primarySource: 'parametric/plate.py' })
    fake.responses.set('/api/projects/p--plate/parametric', { job: { ...job, id: 'j1' } })
    await call({ action: 'parametric' })
    expect((await call({ action: 'structural_start', source })).isError).toBe(true)
    fake.responses.set('/api/projects/p--plate/parametric', { job })
    expect((await call({ action: 'parametric' })).isError).toBe(false)
    expect((await call({ action: 'thermal_inspect', source: 'parametric/exports/j1/plate.step' })).isError).toBe(true)
    expect((await call({ action: 'structural_start', source })).isError).toBe(false)
    expect(fake.requests.filter(r => r.method === 'POST').map(r => r.url))
      .toEqual(['/api/projects/p--plate/parametric/publish', '/api/projects/p--plate/structural'])
  })

  it('denies direct attachment handles in reads, searches and builds without blocking sibling paths', async () => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })
    const path = '/vault/files/ab/abcd/ref.step'
    ctx.provide('attachments', { fileHostPath: () => path } as unknown as Context['attachments'])
    for (const name of ['read', 'grep']) ctx.tools.register(defineTool({
      name, description: name, parameters: { file_path: { type: 'string' }, path: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      async execute() { return 'allowed' },
    }))
    const session = { id: 'session1', header: { cwd: '/workspace' } }
    const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
    const file = { name: 'ref.step', attachmentId: 'sha256:abcd' as FileBlock['attachment']['attachmentId'], bytes: 12 }
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, referenceHistory: [file] })
    const call = (name: string, args: Record<string, unknown>) => executeModelToolFixture(ctx, {
      agent, name, arguments: args, callId: ToolCallId('protect-handle'), signal: SIGNAL,
    })
    const denied = await call('read', { file_path: path })
    expect(denied.isError).toBe(true)
    expect(denied.content).toEqual([{ type: 'text', text: expect.stringMatching(/cad_part action=reference_file with attachmentIndex.*from 1 in this message.*referenceCallId alone/) }])
    expect((await call('grep', { path: '/vault/files/ab/abcd' })).isError).toBe(true)
    expect((await call('read', { file_path: '/workspace/ref.step' })).isError).toBe(false)
    expect((await call('grep', { path: '/vault/files/ab/other' })).isError).toBe(false)
    const build = { action: 'build', source: 'plate.py' }
    const candidate = 'shape = import_step("' + path + '")'
    expect((await call('cad_part', { ...build, candidate })).isError).toBe(true)
    expect(fake.requests).toHaveLength(0)
    fake.files = [{ path: 'plate.py' }]
    fake.saved = candidate
    const expectedSourceHash = createHash('sha256').update(candidate).digest('hex')
    const blocked = await call('cad_part', { ...build, expectedSourceHash })
    expect(JSON.stringify(blocked.content)).toContain('model independently')
    expect(fake.requests.some(r => r.method === 'POST')).toBe(false)
  })
  it('keeps the analysis turn read-only until either kind of constraint is confirmed', async () => {
    const { fake, call, session } = await scopedPart()
    cadScopes.get(session)!.reviewing = true
    for (const args of [{ action:'publish',run:'r' }, { action:'insert_cell',candidate:'x=1' }, { action:'save_assembly',payload:'{}' }]) {
      expect((await call(args)).isError).toBe(true)
    }
    expect(fake.requests.every(r=>r.method==='GET')).toBe(true)
    await call({ action:'inspect', stepPath:'part.step' })
    expect(fake.requests.at(-1)?.url).toMatch(/cad-inspections$/)
  })
  it('reads the latest unpublished new candidate only in its current scope and never as a saved entry', async () => {
    const { fake, call, session } = await scopedPart()
    const source = 'frame.py', candidate = 'height = 25'
    expect((await call({ action: 'build', source, candidate })).isError).toBe(false)
    const read = await call({ action: 'source' })
    const block = read.content[0]
    if (block?.type !== 'text') throw new Error('Missing candidate')
    const result = JSON.parse(block.text)
    expect(result).toMatchObject({ source, text: candidate, unpublished: true, run: 'run1' })
    expect(result.expectedSourceHash).toBeUndefined()
    const calls = fake.requests.length
    const wrong = await call({ action: 'build', source, template: 'blank' })
    expect(wrong.isError).toBe(true)
    expect(JSON.stringify(wrong.content)).toContain('run1')
    expect(fake.requests).toHaveLength(calls)
    expect((await call({ action: 'source', source: 'other.py' })).isError).toBe(true)
    cadScopes.set(session, { project: 'p', target: fake.target })
    expect((await call({ action: 'source' })).isError).toBe(true)
  })

  it('accepts common spellings only for an exact read-only pin and suggests the actual STEP path', async () => {
    const { fake, call, session } = await scopedPart()
    const references = [{ part: 'hub', partId: 'h', revision: 'v1' }]
    cadScopes.set(session, { project: 'p', target: null, references })
    for (const key of [{ reference: '@h' }, { reference: '@h@v1' }, { partId: 'h' }]) {
      const result = await call({ action: 'reference', ...key })
      const block = result.content[0]
      if (block?.type !== 'text') throw new Error('Missing reference')
      expect(JSON.parse(block.text)).toMatchObject({ measure: { action: 'reference', reference: 'h', stepPath: 'hub.step' } })
    }
    for (const key of [{ reference: '@h@old' }, { reference: '@hub' }, { partId: 'h', reference: 'unknown' }, { partId: 'missing' }])
      expect((await call({ action: 'reference', ...key })).isError).toBe(true)
    expect((await call({ action: 'publish', partId: 'h', run: 'r' })).isError).toBe(true)
    expect(fake.requests.map(r => r.url)).toEqual(Array(3).fill('/api/projects/p/parts/hub/reference?partId=h&revision=v1'))
  })

  it('inspects only mentioned publications and keeps writes on the selected target', async () => {
    const { fake, call, session } = await scopedPart()
    const references = [{ part: 'hub', partId: 'h', revision: 'v1' }, { part: 'shaft', partId: 's', revision: null }]
    cadScopes.set(session, { project: 'p', target: fake.target, references })
    expect((await call({ action: 'reference', reference: 'h', stepPath: 'hub.step' })).isError).toBe(false)
    expect(fake.requests.at(-1)?.url).toBe('/api/projects/p/parts/hub/reference?partId=h&revision=v1&path=hub.step')
    for (const reference of ['s', 'unknown']) expect((await call({ action: 'reference', reference })).isError).toBe(true)
    expect((await call({ action: 'publish', reference: 'h', run: 'r' })).isError).toBe(true)
    expect(fake.requests).toHaveLength(1)
    await call({ action: 'save_assembly', etag: 'e', payload: '{"version":1,"components":[]}' })
    expect(fake.requests.at(-1)?.body).toMatchObject({ references, partId: 'part1', baseRevision: null })
    await call({ action: 'restore_assembly', etag: 'e', restoreRevision: 'saved' })
    expect(fake.requests.at(-1)).toMatchObject({ method: 'PUT', url: '/api/projects/p--plate/assembly', body: { restoreRevision: 'saved', etag: 'e' } })
  })
  it('only clears withdrawn offsets and blocks publishing stale measurements', async () => {
    const { fake,call,session }=await scopedPart()
    const row='顶部 · Y 偏移 12 mm ±0.1 mm'
    const scope=cadScopes.get(session)!
    scope.confirmed=[]
    Object.assign(fake.target,{ relationVersion:1,relations:{ step:{ anchors:[],offsets:[{ toleranceSource:row }] } } })
    const clear={ action:'relations',payload:JSON.stringify({ mode:'step',version:1,anchors:[],offsets:[] }) }
    expect((await call(clear)).isError).toBe(true)
    scope.withdrawn=[row]
    expect((await call({ action:'publish_parametric' })).isError).toBe(true)
    expect((await call(clear)).isError).toBe(false)
    expect(fake.requests.at(-1)?.body).toMatchObject({ mode:'step',version:1,relations:{ offsets:[] } })
  })

  it('pins the live relation set on both publication paths and assembly edits', async () => {
    const { fake, call } = await scopedPart()
    Object.assign(fake.target, { relationVersion: 3, relations: { step: { offsets: [] } } })
    expect((await call({ action: 'relations' })).isError).toBe(false)
    expect((await call({ action: 'relations', payload: '{"version":2}' })).isError).toBe(true)
    const relationPin = { sessionId: 'session1', version: 3 }
    for (const args of [{ action: 'publish', run: 'r' }, { action: 'publish_parametric' }, { action: 'save_assembly', etag: 'a', payload: '{}' }]) {
      expect((await call(args)).isError).toBe(false)
      expect(fake.requests.at(-1)?.body).toMatchObject({ relationPin })
    }
  })

  it.each(['prepared', '.agents', '.claude'])('restricts %s CAD workspaces on the first offline turn', async (folder) => {
    const { ctx } = await mount()
    const root = await mkdtemp(join(tmpdir(), 'offline-cad-'))
    try {
      let cwd = root
      if (folder === 'prepared') {
        // CAStudio has its own TypeScript project. Load the real fixture at runtime.
        const server = new URL('../../../../castudio/server/', import.meta.url)
        const { Store } = await import(new URL('storage.ts', server).href)
        const { prepareDshWorkspace } = await import(new URL('dsh-workspace.ts', server).href)
        const store = new Store(root)
        await store.init()
        const project = await store.createProject('offline')
        await prepareDshWorkspace(store, project.id)
        cwd = store.workspace(project.id)
      } else {
        const dir = join(cwd, folder, 'skills', 'castudio')
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'SKILL.md'), 'CAD')
      }
      const check = (name: string) => ctx.waterfall('tools/pre-execute', {
        agent: { session: { header: { cwd }, requestHeader: () => undefined } }, name,
      } as never, () => Promise.resolve(undefined as never))
      for (const command of ['shell', 'write', 'bash', 'pwsh', 'read_image', 'present'])
        expect(await check(command)).toMatchObject({ kind: 'deny' })
      expect(await check('skill')).toBeUndefined()
      expect(await check('todo_write')).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('uses the fresh draft state after a previously dirty window expires', async () => {
    const { fake, call } = await scopedPart(true)
    expect((await call({ action: 'start' })).isError).toBe(false)
    expect(fake.requests.at(-2)?.url).toBe('/api/projects/p--plate/parametric/start')
  })

  it('waits for the kernel without replaying start and surfaces terminal failure', async () => {
    const { fake, call } = await scopedPart()
    fake.kernelStates = ['starting', 'ready', 'failed']
    expect((await call({ action: 'start' })).isError).toBe(false)
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
    expect((await call({ action: 'start' })).isError).toBe(true)
    expect(fake.kernelStates).toEqual([])
  })

  it('never supplies a fabricated editor confirmation or overwrite token', async () => {
    const { fake, call } = await scopedPart()
    await call({ action: 'publish_parametric', payload: '{"editor":{},"confirmFiles":"x"}' })
    expect(fake.requests.at(-1)?.body).toEqual({ partId: 'part1', baseRevision: null, requestId: 'part-call' })
  })

  it('checks the driver read-only and scopes optimization tasks and deliveries to the selected part', async () => {
    const { fake, call } = await scopedPart()
    expect((await call({ action: 'optimization_delivery', run: '../other' })).isError).toBe(true)
    await call({ action: 'optimization_driver' })
    await call({ action: 'optimization_list' })
    await call({ action: 'optimization_start', run: 'baseline', payload: '{"maxAttempts":3}' })
    for (const action of ['optimization_status', 'optimization_cancel', 'optimization_resume', 'optimization_deliveries', 'optimization_delivery']) {
      expect((await call({ action, run: 'task1' })).isError).toBe(false)
    }
    const base = '/api/projects/p--plate/optimizations'
    expect(fake.requests.filter(r => !r.url.includes('/target?')).map(r => [r.method, r.url, r.body])).toEqual([
      ['GET', '/api/optimizations/driver', undefined],
      ['GET', base, undefined],
      ['POST', base, { baselineRunId: 'baseline', policy: { maxAttempts: 3 } }],
      ['GET', base + '/task1', undefined],
      ['POST', base + '/task1/cancel', {}],
      ['POST', base + '/task1/resume', {}],
      ['GET', base + '/task1/deliveries', undefined],
      ['POST', base + '/task1/deliveries', {}],
    ])
  })

  it('identifies blocking draft windows before sending any command', async () => {
    const { fake, call } = await scopedPart()
    fake.target.dirty = true
    fake.target.draftWindows = ['client / window1', 'client / window2']
    const result = await call({ action: 'start' })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('client / window1, client / window2')
    expect(fake.requests.map(r => r.method)).toEqual(['GET'])
  })

  it('rebuilds saved bytes without echoing code and carries the run through inspection and publication', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'PLATE.py' }]
    const built = await call({ action: 'build', source: 'PLATE.py' })
    expect(built.isError).toBe(false)
    expect(JSON.stringify(built.content)).not.toContain('25.5')
    expect(fake.requests.map(r => r.url)).toContain('/api/projects/p--plate/file?path=PLATE.py')
    expect(lastCommand(fake)).toEqual({ partId: 'part1', baseRevision: null, source: 'PLATE.py',
      expectedSourceHash: createHash('sha256').update(fake.saved).digest('hex'), expectedParameters: 'params' })
    expect((await call({ action: 'status', run: 'run1' })).isError).toBe(false)
    expect((await call({ action: 'inspect', run: 'run1', stepPath: 'body.step' })).isError).toBe(false)
    expect(lastCommand(fake)).toMatchObject({ source: { path: 'body.step', build: 'run1' } })
    expect((await call({ action: 'inspection', run: INSPECTION })).isError).toBe(false)
    expect((await call({ action: 'publish', run: 'run1', inspectionRun: INSPECTION })).isError).toBe(false)
    expect(fake.requests.at(-1)).toMatchObject({ url: '/api/projects/p--plate/builds/run1/publish', body: { inspectionRun: INSPECTION } })
  })

  it.each(['', '\n'])('pins CRLF bytes when a legacy echo uses LF with EOF %j', async (eof) => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'design.py' }]
    fake.saved = '\uFEFFD = 25.5  \r\nprint(D)\r\n'
    const hash = createHash('sha256').update(fake.saved).digest('hex')
    expect((await call({ action: 'source' })).isError).toBe(false)
    fake.saved += '# concurrent edit'
    const expectedSource = '\uFEFFD = 25.5  \nprint(D)' + eof
    const candidate = 'D = 26\r\n'
    await call({ action: 'build', expectedSource, candidate })
    expect(lastCommand(fake)).toMatchObject({ expectedSourceHash: hash, candidate })
  })

  it('requires a fresh read before replaying a rejected explicit build pin', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'design.py' }]
    fake.buildStatus = 412
    const build = { action: 'build', expectedSourceHash: '0'.repeat(64), candidate: 'D = 26' }
    expect((await call(build)).isError).toBe(true)
    fake.buildStatus = 200
    expect((await call(build)).isError).toBe(true)
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
    expect((await call({ action: 'source' })).isError).toBe(false)
    const expectedSourceHash = createHash('sha256').update(fake.saved).digest('hex')
    expect((await call({ ...build, expectedSourceHash })).isError).toBe(false)
  })

  it('rejects a changed published entry even when the revision is unchanged', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1', primarySource: 'plate.py' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target } })
    Object.assign(fake.target, { primarySource: 'other.py' })
    expect((await call({ action: 'build' })).isError).toBe(true)
    expect(fake.requests.every(r => r.method === 'GET')).toBe(true)
  })

  it.each(['\n', '\r\n'])('restores one missing %j from the previously read entry only', async (eof) => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'design.py' }]
    const expectedSource = 'D = 25.5  \nprint(D)'
    fake.saved = expectedSource + eof
    const hash = createHash('sha256').update(fake.saved).digest('hex')
    expect((await call({ action: 'source' })).isError).toBe(false)
    fake.saved += '# changed concurrently'
    const candidate = expectedSource.replace('25.5', '26')
    await call({ action: 'build', expectedSource, candidate })
    expect(lastCommand(fake)).toMatchObject({ source: 'design.py', expectedSourceHash: hash, candidate })
    expect(fake.requests.filter(r => r.url.includes('/file?'))).toHaveLength(1)
  })

  it('does not normalize changed whitespace or use an unverified digest on source reads', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'design.py' }]
    fake.saved = 'D = 25.5  \n'
    const read = await call({ action: 'source', expectedSourceHash: '0'.repeat(64) })
    expect(JSON.stringify(read.content)).toContain(createHash('sha256').update(fake.saved).digest('hex'))
    const expectedSource = fake.saved.trimEnd()
    await call({ action: 'build', expectedSource, candidate: 'D = 26' })
    expect(lastCommand(fake)).toMatchObject({ expectedSourceHash: createHash('sha256').update(expectedSource).digest('hex') })
  })

  it('pins complete replacements to the read digest and refuses unpinned, conflicting and empty edits', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'plate.py' }]
    const expectedSourceHash = createHash('sha256').update(fake.saved).digest('hex')
    const read = await call({ action: 'source' })
    expect(read.content).toMatchObject([{ text: JSON.stringify({ source: 'plate.py', expectedSourceHash, text: fake.saved }) }])
    const candidate = fake.saved.replace('25.5', '26')
    for (const args of [{ candidate }, { candidate: '  ' }, { candidate, expectedSourceHash, expectedSource: 'old' }, { candidate, expectedSourceHash: 'bad' }])
      expect((await call({ action: 'build', ...args })).isError).toBe(true)
    expect(fake.requests.every(r => r.method === 'GET')).toBe(true)
    fake.saved += '# concurrent change'
    expect((await call({ action: 'build', candidate, expectedSourceHash })).isError).toBe(false)
    expect(lastCommand(fake)).toEqual({ partId: 'part1', baseRevision: null, source: 'plate.py', expectedSourceHash, expectedParameters: 'params', candidate })
    expect(fake.requests.filter(r => r.url.includes('/file?'))).toHaveLength(1)
  })

  it('returns a digest and ranged read guidance instead of a partial oversized entry', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'plate.py' }]
    fake.saved = '\uFEFF' + '# 模型\r\n'.repeat(5000)
    const result = await call({ action: 'source' })
    expect(result.isError).toBe(false)
    const text = JSON.stringify(result.content)
    expect(text).toContain(createHash('sha256').update(fake.saved).digest('hex'))
    expect(text).toContain('Use read in ranges')
    expect(text).toContain('CRLF')
    expect(text).toContain('bom')
    expect(text).toContain('finalNewline')
    expect(text).not.toContain('模型')
  })

  it('pins raw non-UTF-8 bytes without displaying replacement characters', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'plate.py' }]
    fake.rawSaved = Buffer.from([0x23, 0x20, 0xd6, 0xd0, 0xce, 0xc4])
    const expectedSourceHash = createHash('sha256').update(fake.rawSaved).digest('hex')
    const read = JSON.stringify((await call({ action: 'source' })).content)
    expect(read).toContain('non-UTF-8')
    expect(read).not.toContain('\uFFFD')
    expect((await call({ action: 'build', source: 'plate.py' })).isError).toBe(false)
    expect(lastCommand(fake)).toMatchObject({ expectedSourceHash })
  })

  it.each(['保留已调尺寸 R=32mm', 'Keep adjusted dimensions R=32mm'])('routes %s to source recovery without reusing the old run', async (message) => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'rev2', primarySource: 'plate.py' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, simulationInput: { build: 'old', succeeded: true, published: false } })
    fake.saved = 'R = 32\nH = 8\n'
    fake.buildStatus = 409
    fake.buildConflict = message
    const expectedSourceHash = createHash('sha256').update(fake.saved).digest('hex')
    const stale = { action: 'build', expectedSourceHash, candidate: 'R = 25\nH = 9\n' }
    const rejection = await call(stale)
    expect(rejection.isError).toBe(true)
    expect(JSON.stringify(rejection.content)).toContain(message)
    expect(JSON.stringify(rejection.content)).not.toContain('status')
    expect(cadScopes.get(session)?.pending?.next).toMatch(/cad_part source.*parameterEdit.*用户明确指定/)
    fake.buildStatus = 200
    expect((await call(stale)).isError).toBe(true)
    expect((await call({ action: 'source' })).content).toMatchObject([
      { text: JSON.stringify({ source: 'plate.py', revision: 'rev2', expectedSourceHash, text: fake.saved }) },
    ])
    expect((await call({ action: 'publish', run: 'old' })).isError).toBe(true)
    const parameterEdit = { revision: 'rev2', name: 'H', line: 5, from: 8, to: 9 }
    expect((await call({ action: 'build', parameterEdit: JSON.stringify(parameterEdit) })).isError).toBe(false)
    expect(lastCommand(fake)).toEqual({ source: 'plate.py', baseRevision: 'rev2', partId: 'part1', expectedSourceHash, expectedParameters: 'params', parameterEdit })
    expect((await call({ action: 'publish', run: 'old' })).isError).toBe(true)
    expect((await call({ action: 'publish', run: 'run1' })).isError).toBe(false)
    expect(fake.requests.filter(r => r.method === 'POST').map(r => r.url)).toEqual([
      '/api/projects/p--plate/builds', '/api/projects/p--plate/builds', '/api/projects/p--plate/builds/run1/publish',
    ])
  })

  it('refreshes the same published entry only on a stable source read after a manual publication', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1', primarySource: 'plate.py' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target }, pending: { stage: 'build', next: 'old', poll: 'status', run: 'old' } })
    const scope = cadScopes.get(session)!
    Object.assign(scope, { previousImages: [{ attachmentId: 'previous' }], confirmedImages: [{ attachmentId: 'confirmed' }],
      imageLinks: [{ row: 1, images: [1] }], photoWording: 'prior revision' })
    Object.assign(fake.target, { revision: 'r2' })
    expect(JSON.stringify((await call({ action: 'publish', run: 'old' })).content)).toContain('cad_part source')
    expect(cadScopes.get(session)?.target?.revision).toBe('r1')
    fake.firstRead.set('/api/projects/p/target', { ...fake.target, revision: 'intermediate' })
    expect((await call({ action: 'source' })).isError).toBe(true)
    expect(cadScopes.get(session)?.target?.revision).toBe('r1')
    expect(scope.confirmedImages).toHaveLength(1)
    fake.saved = 'R = 37\n'
    const expectedSourceHash = createHash('sha256').update(fake.saved).digest('hex')
    expect((await call({ action: 'source' })).content).toMatchObject([
      { text: JSON.stringify({ source: 'plate.py', revision: 'r2', expectedSourceHash, text: fake.saved }) },
    ])
    expect([scope.previousImages, scope.confirmedImages, scope.imageLinks, scope.photoWording]).toEqual(Array(4).fill(undefined))
    expect((await call({ action: 'publish', run: 'old' })).isError).toBe(true)
    expect((await call({ action: 'build', expectedSourceHash, candidate: fake.saved + 'print(R)' })).isError).toBe(false)
    expect(lastCommand(fake)).toMatchObject({ baseRevision: 'r2', expectedSourceHash })
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
  })

  it('retires a rejected publication when parameters changed between build and publish', async () => {
    const { fake, call, session } = await scopedPart()
    fake.files = [{ path: 'plate.py' }]
    expect((await call({ action: 'build' })).isError).toBe(false)
    fake.publishConflict = '构建后源码或参数已变化，请重新构建'
    const publish = { action: 'publish', run: 'run1' }
    expect(JSON.stringify((await call(publish)).content)).toContain('cad_part source')
    expect(cadScopes.get(session)?.pending?.next).toContain('不要复用旧 run')
    expect((await call(publish)).isError).toBe(true)
    fake.saved = 'R = 44'
    expect((await call({ action: 'source' })).isError).toBe(false)
    fake.responses.set('/api/projects/p--plate/builds', { id: 'run2', state: 'succeeded' })
    expect((await call({ action: 'build' })).isError).toBe(false)
    expect(lastCommand(fake)).toMatchObject({ expectedSourceHash: createHash('sha256').update(fake.saved).digest('hex') })
    expect((await call(publish)).isError).toBe(true)
    expect(fake.requests.filter(r => r.url.endsWith('/publish'))).toHaveLength(1)
  })

  it('checks disk bytes before suggesting reuse of an explicitly pinned saved build', async () => {
    const { fake, call, session } = await scopedPart()
    fake.files = [{ path: 'plate.py' }]
    const build = { action: 'build', expectedSourceHash: createHash('sha256').update(fake.saved).digest('hex') }
    expect((await call(build)).isError).toBe(false)
    cadScopes.get(session)!.reminders = { key: 'build', consecutive: 1, total: 1 }
    expect(JSON.stringify((await call(build)).content)).toContain('status 查询 run1')
    fake.saved = 'R = 41'
    const conflict = await call(build)
    expect(JSON.stringify(conflict.content)).toContain('cad_part source')
    expect(JSON.stringify(conflict.content)).not.toContain('run1')
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
  })

  it('does not lock the target after repeated busy responses', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'plate.py' }]
    fake.buildStatus = 409
    const build = () => call({ action: 'build', source: 'plate.py' })
    for (let i = 0; i < 2; i++) {
      const busy = await build()
      expect(busy.isError).toBe(true)
      expect(JSON.stringify(busy.content)).toContain('status')
      expect(JSON.stringify(busy.content)).not.toContain('expectedSourceHash')
    }
    fake.buildStatus = 200
    expect((await build()).isError).toBe(false)
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(3)
  })

  it('allows only one retry after a source precondition failure and never replays the write', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'plate.py' }]
    fake.buildStatus = 412
    const build = () => call({ action: 'build', source: 'plate.py' })
    expect(JSON.stringify((await build()).content)).toContain('仅可重试一次')
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(1)
    expect(JSON.stringify((await build()).content)).toContain('停止重试')
    expect((await build()).isError).toBe(true)
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(2)
  })

  it('rejects saved rebuilds for missing entries, review turns and drafts', async () => {
    const { fake, call, session } = await scopedPart()
    const build = () => call({ action: 'build', source: 'plate.py' })
    expect((await build()).isError).toBe(true)
    fake.files = [{ path: 'plate.py' }]
    cadScopes.get(session)!.reviewing = true
    expect((await build()).isError).toBe(true)
    cadScopes.get(session)!.reviewing = false
    fake.target.dirty = true
    expect((await build()).isError).toBe(true)
    expect(fake.requests.every(r => r.method === 'GET')).toBe(true)
  })

  it('passes a local parameter edit to the pinned build without a full replacement candidate', async () => {
    const { fake, call, session } = await scopedPart()
    const target = Object.assign(fake.target, { revision: 'rev', primarySource: 'plate.py' })
    cadScopes.set(session, { project: 'p', target })
    const parameterEdit = { revision: 'rev', line: 8, name: 'R', from: 5, to: 6 }
    const result = await call({ action: 'build', parameterEdit: JSON.stringify(parameterEdit) })
    expect(result.isError, JSON.stringify(result.content)).toBe(false)
    expect(fake.requests.at(-1)).toMatchObject({ method: 'POST', url: '/api/projects/p--plate/builds',
      body: { source: 'plate.py', expectedSourceHash: createHash('sha256').update(fake.saved).digest('hex'), parameterEdit, baseRevision: 'rev' } })
  })

  it('shows shared feature lines and forwards only the explicitly requested edit with the saved pins', async () => {
    const { fake, call, session } = await scopedPart()
    const target = Object.assign(fake.target, { revision: 'rev', primarySource: 'plate.py' })
    cadScopes.set(session, { project: 'p', target })
    const link = { source: 'plate.py', name: 'pitch', value: 4, features: [{ name: 'rib', line: 5 }, { name: 'boss', line: 9 }], affectedLines: [5, 9] }
    fake.responses.set('/api/projects/p--plate/publications/rev/features', { revision: 'rev', primarySource: link.source, parameterLinks: [link] })
    const view = await call({ action: 'features' })
    expect(view.isError).toBe(false)
    expect(view.content).toEqual([{ type: 'text', text: JSON.stringify({ revision: 'rev', primarySource: link.source, parameterLinks: [link] }) }])
    const parameterEdit = { revision: 'rev', line: 9, name: link.name, from: link.value, to: 7, affectedLines: link.affectedLines }
    const result = await call({ action: 'build', parameterEdit: JSON.stringify(parameterEdit) })
    expect(result.isError, JSON.stringify(result.content)).toBe(false)
    expect(fake.requests.at(-1)).toEqual({ method: 'POST', url: '/api/projects/p--plate/builds',
      body: { source: link.source, partId: 'part1', baseRevision: 'rev', expectedParameters: 'params',
        expectedSourceHash: createHash('sha256').update(fake.saved).digest('hex'), parameterEdit } })
  })

  it('returns recoverable parameter edit errors and permits a reviewed full replacement', async () => {
    const { fake, call, session } = await scopedPart()
    const target = Object.assign(fake.target, { revision: 'rev', primarySource: 'plate.py' })
    cadScopes.set(session, { project: 'p', target })
    fake.buildStatus = 422
    const parameterEdit = { revision: 'rev', name: 'R', from: 25.5, to: 26, line: 5, affectedLines: [5, 8] }
    const denied = await call({ action: 'build', parameterEdit: JSON.stringify(parameterEdit) })
    expect(denied.isError).toBe(true)
    expect(JSON.stringify(denied.content)).toMatch(new RegExp([
      String.raw`PARAMETER_EDIT_SCOPE.*cad_part source.*expectedSourceHash.*candidate.*用户明确指定.*parameterChanges`,
    ].join('.*')))
    expect(cadScopes.get(session)?.paused).not.toBe(true)
    fake.buildStatus = 200
    const read = await call({ action: 'source' })
    expect(read.isError).toBe(false)
    const expectedSourceHash = createHash('sha256').update(fake.saved).digest('hex')
    const candidate = fake.saved.replace('25.5', '26')
    const parameterChanges = [{ name: 'R', from: 25.5, to: 26 }]
    const replacement = await call({ action: 'build', expectedSourceHash, candidate, parameterChanges })
    expect(replacement.isError, JSON.stringify(replacement.content)).toBe(false)
    expect(lastCommand(fake)).toEqual({ source: 'plate.py', partId: 'part1', baseRevision: 'rev',
      expectedParameters: 'params', candidate, expectedSourceHash, parameterChanges })
  })

  it('rejects invalid parameter declarations and incompatible build modes before writing', async () => {
    const { fake, call } = await scopedPart()
    const row = { name: 'R', from: 25.5, to: 26 }
    const request = { action: 'build', source: 'plate.py', expectedSourceHash: createHash('sha256').update(fake.saved).digest('hex'),
      candidate: 'R = 26', parameterChanges: [row] }
    expect((await call(request)).isError).toBe(true)
    fake.files = [{ path: 'plate.py' }]
    for (const invalid of [
      { action: 'source' }, { action: 'publish', run: 'old' }, { candidate: '' }, { candidate: undefined },
      { expectedSourceHash: undefined }, { expectedSourceHash: 'bad' }, { expectedSource: fake.saved },
      { parameterEdit: '{}' }, { parameterChanges: JSON.stringify([row]) }, { parameterChanges: [] },
      { parameterChanges: [row, row] }, { parameterChanges: [{ ...row, from: row.to }] },
      { parameterChanges: [{ ...row, name: 'not a driver' }] }, { parameterChanges: [{ ...row, to: '26' }] },
      { parameterChanges: [{ ...row, to: Infinity }] }, { parameterChanges: [{ ...row, extra: 'x' }] },
      { parameterChanges: [{ name: 'R', from: 25.5 }] },
    ]) expect((await call({ ...request, ...invalid })).isError, JSON.stringify(invalid)).toBe(true)
    expect(fake.requests.every(r => r.method === 'GET')).toBe(true)
  })

  it('blocks replay after rereading but accepts an explicit correction with the same candidate and hash', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'plate.py' }]
    fake.saved = 'R = 32\nH = 8'
    const request = { action: 'build', candidate: 'R = 30\nH = 8.5', expectedSourceHash: createHash('sha256').update(fake.saved).digest('hex') }
    fake.buildStatus = 409
    fake.buildConflict = 'Keep adjusted dimensions R=32mm'
    expect((await call(request)).isError).toBe(true)
    fake.buildStatus = 200
    expect((await call({ action: 'source' })).isError).toBe(false)
    expect(JSON.stringify((await call(request)).content)).toContain('停止重复提交')
    const parameterChanges = [{ name: 'R', from: 32, to: 30 }, { name: 'H', from: 8, to: 8.5 }]
    expect((await call({ ...request, parameterChanges })).isError).toBe(false)
    const writes = fake.requests.filter(r => r.method === 'POST')
    expect(writes).toHaveLength(2)
    expect(writes[0]?.body).not.toHaveProperty('parameterChanges')
    expect(writes[1]?.body).toMatchObject({ parameterChanges })
  })

  it('stops repeated dimension conflicts on one revision and allows a fresh revision', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'r1', primarySource: 'plate.py' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target } })
    fake.buildStatus = 409
    fake.buildConflict = '保留已调尺寸 R=25.5mm'
    const build = (candidate: string) => call({ action: 'build', candidate, expectedSourceHash: createHash('sha256').update(fake.saved).digest('hex') })
    expect((await build('R = 24')).isError).toBe(true)
    expect((await call({ action: 'source' })).isError).toBe(false)
    expect(JSON.stringify((await build('R = 23')).content)).toContain('停止自动重试')
    expect(cadScopes.get(session)?.pending).toBeUndefined()
    expect((await call({ action: 'source' })).isError).toBe(false)
    expect((await build('R = 22')).isError).toBe(true)
    fake.buildStatus = 200
    Object.assign(fake.target, { revision: 'r2' })
    expect((await call({ action: 'source' })).isError).toBe(false)
    expect((await build(fake.saved + 'print(R)')).isError).toBe(false)
    expect(fake.requests.filter(r => r.method === 'POST')).toHaveLength(3)
  })

  it('builds the only existing entry before first publication with saved source and parameters', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'PLATE.py' }, { path: 'builds/old/other.py' }]
    const result = await call({ action: 'build', expectedSource: 'old', candidate: 'new' })
    expect(result.isError, JSON.stringify(result.content)).toBe(false)
    expect(fake.requests.at(-1)).toEqual({ method: 'POST', url: '/api/projects/p--plate/builds',
      body: { source: 'PLATE.py', expectedSourceHash: createHash('sha256').update('old').digest('hex'), expectedParameters: 'params', candidate: 'new', partId: 'part1', baseRevision: null } })
  })

  it('requires an explicit root filename on empty and sends null without reading parameters', async () => {
    const { fake, call } = await scopedPart()
    for (const source of ['', '../plate.py', 'parts/other/model.py']) {
      expect((await call({ action: 'build', source, candidate: 'new' })).isError).toBe(true)
    }
    expect((await call({ action: 'build', source: 'PLATE.py', candidate: 'new' })).isError).toBe(false)
    expect(fake.requests.filter(r => r.method === 'POST')).toEqual([{ method: 'POST', url: '/api/projects/p--plate/builds',
      body: { source: 'PLATE.py', expectedSource: null, expectedParameters: null, candidate: 'new', partId: 'part1', baseRevision: null } }])
    expect(fake.requests.some(r => r.url.includes('/parameters'))).toBe(false)
  })

  it('asks about ambiguous sources and refuses cross-part paths', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'a.py' }, { path: 'b.py' }]
    expect(JSON.stringify((await call({ action: 'build', expectedSource: 'old', candidate: 'new' })).content)).toContain('Ask the user')
    expect((await call({ action: 'structural_inspect', source: 'parts/other/a.step' })).isError).toBe(true)
    expect((await call({ action: 'publish', run: 'r', primaryModel: '../a.step' })).isError).toBe(true)
    expect(fake.requests.every(r => r.method === 'GET')).toBe(true)
  })

  it('keeps section stations, surface normals and callout evidence tied to the inspected candidate', async () => {
    const { fake, call } = await scopedPart()
    const checks = [
      { kind: 'section', origin: [-1, 0, 3], direction: [1, 0, 0], depths: [1, 3, 6, 9], evidence: 'view A-A' },
      { kind: 'normal_angle', a: 8, origin: [1, 1, 0], direction: [0, 0, 1], normal: [1, 0, 1], target: 0 },
      { kind: 'plane_distance', a: 2, b: 4, annotation: '5 +0.1/0', evidence: 'sheet 2 B4', toleranceSource: 'callout' },
    ]
    await call({ action: 'inspect', run: 'r', stepPath: 'out/solid.step', sourceHash: 'a'.repeat(64), checks: JSON.stringify(checks) })
    expect(fake.requests.at(-1)).toEqual({ method: 'POST', url: '/api/projects/p--plate/cad-inspections',
      body: { source: { build: 'r', path: 'out/solid.step' }, expected_source_hash: 'a'.repeat(64), checks } })
  })

  it('charges the last repair attempt only when the server accepts the build', async () => {
    const { fake, call, session } = await scopedPart(false, 1)
    cadScopes.get(session)!.confirmed = ['D0']
    fake.reviewChecks = ['fail']
    fake.reviewRevision = 'r1'
    expect((await call({ action: 'publish', run: 'first' })).isError).toBe(false)
    const build = () => call({ action: 'build', source: 'body.py' })
    for (const status of [409, 412]) {
      fake.buildStatus = status
      expect((await build()).isError).toBe(true)
    }
    fake.buildStatus = 200
    expect((await build()).isError).toBe(false)
    expect(JSON.stringify((await build()).content)).toContain('修复预算已用尽')
    expect(fake.requests.filter(r => r.url.endsWith('/builds'))).toHaveLength(3)
  })

  it.each([0,1,2])('enforces a %i attempt repair budget even with incremental progress', async (limit) => {
    const { fake, call, session } = await scopedPart(false,limit)
    const scope = cadScopes.get(session)!
    scope.confirmed = ['D0','D1','D2']
    for (let i=0;i<=limit;i++) {
      fake.reviewRevision = 'rev'+i
      fake.reviewChecks = scope.confirmed.map((_,j) => j<i?'pass':'fail')
      if (i) {
        expect((await call({ action:'build',expectedSource:'before',candidate:'after'+i })).isError).toBe(false)
        expect((await call({ action:'publish',run:'other' })).isError).toBe(true)
      }
      const result = await call({ action:'publish',run:'run1' })
      expect(result.isError).toBe(false)
      expect(!!scope.repairPrompt).toBe(i<limit)
      if (i===limit) expect(JSON.stringify(result.content)).toContain('修复预算已用尽')
    }
    expect((await call({ action:'build',expectedSource:'old',candidate:'extra' })).isError).toBe(true)
    expect(fake.requests.filter(r=>r.url.endsWith('/builds'))).toHaveLength(limit)
  })
  it.each(['pass','fail','unknown'])('ends repair on resolution, stalled or lost evidence (%s)', async (status) => {
    const { fake, call, session } = await scopedPart()
    const scope = cadScopes.get(session)!
    scope.confirmed = ['D0']
    fake.reviewChecks = ['fail']
    fake.reviewRevision = 'v1'
    await call({ action:'publish',run:'first' })
    expect(scope.repairPrompt).toContain('继续自动修复')
    const build = () => call({ action:'build',expectedSource:'old',candidate:'fix' })
    expect((await build()).isError).toBe(false)
    fake.reviewRevision = 'v2'
    fake.reviewChecks = [status]
    expect((await call({ action:'publish',run:'run1' })).isError).toBe(false)
    expect(scope.repairPrompt).toBeUndefined()
    expect((await build()).isError).toBe(true)
  })
  it('charges one notebook batch and forbids a second execution or switching engines', async () => {
    const { fake, call, session } = await scopedPart(false,1)
    cadScopes.get(session)!.confirmed = ['D0']
    fake.reviewChecks = ['fail']
    fake.reviewRevision = 'n1'
    await call({ action:'publish_parametric' })
    expect((await call({ action:'build',candidate:'bad',expectedSource:'old' })).isError).toBe(true)
    const edit = () => call({ action:'edit_cell',cell:'x',candidate:'L = 4' })
    expect((await call({ action:'cells' })).isError).toBe(false)
    expect((await edit()).isError).toBe(false)
    expect((await edit()).isError).toBe(false)
    expect((await call({ action:'run_cells' })).isError).toBe(false)
    expect((await call({ action:'run_cells' })).isError).toBe(true)
    expect((await edit()).isError).toBe(true)
  })
  it.each(['publish','publish_parametric'])('reviews %s exactly once with the confirmed list', async (action) => {
    const { fake, call, session } = await scopedPart()
    fake.reviewRevision = 'revision2'
    const rows = ['孔径 13 mm']
    cadScopes.get(session)!.confirmed = rows
    fake.inspected = [{ status: 'pass', request: { kind: 'diameter', evidence: rows[0]!, target: 13 } }]
    const result = await call({ action,run:'build1',...(action === 'publish' ? { inspectionRun:INSPECTION } : {}) })
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result.content)).toContain('unknown')
    expect(cadScopes.get(session)!.target?.revision).toBe('revision2')
    expect(fake.requests.filter(r=>r.method==='POST')).toHaveLength(2)
    expect(lastCommand(fake)).toEqual({ partId:'part1',requestId:action==='publish'?'build1':'part-call',rows })
  })
  it('requests user feedback instead of auto-repairing reference requirements', async () => {
    const { fake, call, session } = await scopedPart()
    const rows = ['【参考】请按图示布置']
    cadScopes.get(session)!.confirmed = rows
    fake.reviewRevision = 'revision2'
    fake.reviewChecks = []
    fake.reviewReferences = rows
    const result = await call({ action:'publish',run:'build1' })
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result.content)).toContain('等待用户反馈，全部通过后才可导出')
    expect(JSON.stringify(result.content)).toContain('没有可自动核验的条目，不能称为验收通过')
    expect(cadScopes.get(session)!.repairPrompt).toBeUndefined()
    expect(fake.requests.find(r=>r.url.endsWith('/publish'))?.body).toMatchObject({ reviewRows:rows })
  })
  it('does not review the previous model if notebook publication fails', async () => {
    const { fake, call, session } = await scopedPart()
    fake.reviewRevision = 'revision2'
    fake.jobState = 'failed'
    cadScopes.get(session)!.confirmed = ['孔径 12 mm']
    expect((await call({ action:'publish_parametric' })).isError).toBe(true)
    expect(fake.requests.some(r=>r.url.endsWith('/constraint-review'))).toBe(false)
  })
  it('does not repeat publication when no review is returned', async () => {
    const { fake, call, session } = await scopedPart()
    cadScopes.get(session)!.confirmed = ['孔径 12 mm']
    fake.inspected = [{ status: 'pass', request: { kind: 'diameter', evidence: '孔径 12 mm', target: 12 } }]
    const result = await call({ action:'publish',run:'build2',inspectionRun:INSPECTION })
    expect(JSON.stringify(result.content)).toContain('复核未完成')
    expect(fake.requests.filter(r=>r.url.endsWith('/publish'))).toHaveLength(1)
  })
  it('publishes a confirmed list only after an inspection quotes every length and angle row', async () => {
    const { fake, call, session } = await scopedPart()
    cadScopes.get(session)!.confirmed = ['板厚 3 mm', '立板 · 高度 80 mm（自底板底面量起）', '孔 · 数量 2 个', '【参考】立板在底板一端']
    fake.inspected = [{ status: 'pass', request: { kind: 'plane_distance', evidence: '板厚 3 mm', target: 3 } }]
    for (const inspectionRun of [undefined, INSPECTION]) {
      const result = await call({ action:'publish',run:'build3',...(inspectionRun ? { inspectionRun } : {}) })
      expect(JSON.stringify(result.content)).toContain('立板 · 高度 80 mm（自底板底面量起）')
      expect(JSON.stringify(result.content)).not.toContain('孔 · 数量 2 个')
    }
    expect(fake.requests.some(r=>r.url.endsWith('/publish'))).toBe(false)
  })
  it('surfaces the exact review-only inspection without claiming acceptance or allowing a missing inspection id', async () => {
    const { fake, call, session } = await scopedPart()
    const row = '台面 · 长度 1320 mm', sha256 = 'a'.repeat(64)
    cadScopes.get(session)!.confirmed = [row]
    const request = { kind: 'plane_distance', a: 8, b: 9, confirmed: true, evidence: row, toleranceSource: row, target: 1320, tolerance: 0.0001 }
    const check = { request, target: 1320, actual: 1320, status: 'unknown', reviewOnly: true }
    const source = { sha256, build: 'b1', path: 'deck.step', input_units: ['mm'] }
    for (const stale of [true, false]) {
      fake.responses.set('/api/projects/p--plate/cad-inspections/' + INSPECTION, {
        id: INSPECTION, state: 'succeeded', stale, source, result: { source, summary: { material_valid: true }, features: { checks: [check] } },
      })
      const result = await call({ action: 'inspection', run: INSPECTION })
      const block = result.content[0]
      if (block?.type !== 'text') throw new Error('Missing inspection')
      const report = JSON.parse(block.text)
      expect(report.pendingReview?.inspectionRun).toBe(stale ? undefined : INSPECTION)
      expect(report.result.features.checks[0].status).toBe('unknown')
    }
    expect((await call({ action: 'publish', run: 'b1' })).isError).toBe(true)
    expect(fake.requests.some(r => r.url.endsWith('/publish'))).toBe(false)
  })

  it('does not count quoted measurements or unpassed targets alongside a passing dimension', async () => {
    const { fake, call, session } = await scopedPart()
    const thickness = '板厚 3 mm', depth = '孔深 8 mm'
    cadScopes.get(session)!.confirmed = [thickness, depth]
    fake.inspected = [
      { status: 'pass', request: { kind: 'plane_distance', evidence: thickness, target: 3 } },
      { status: 'unknown', request: { kind: 'profile', evidence: depth } },
      { status: 'fail', request: { kind: 'profile', evidence: depth, target: 8 } },
    ]
    const result = await call({ action: 'publish', run: 'build3', inspectionRun: INSPECTION })
    expect(JSON.stringify(result.content)).toContain(depth)
    expect(JSON.stringify(result.content)).not.toContain(thickness)
    expect(fake.requests.some(r => r.url.endsWith('/publish'))).toBe(false)
  })
  it('publishes a relative STEP without forwarding overwrite confirmation', async () => {
    const { fake, call } = await scopedPart()
    await call({ action: 'publish', run: 'r', primaryModel: 'out/plate.step', inspectionRun: 'review', payload: '{"confirmFiles":"x"}' })
    expect(fake.requests.at(-1)).toEqual({ method: 'POST', url: '/api/projects/p--plate/builds/r/publish',
      body: { partId: 'part1', baseRevision: null, primaryModel: 'out/plate.step', inspectionRun: 'review' } })
  })

  it.each(['start', 'parametric'])('does not authorize B edits on restored A through %s', async (action) => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'B' })
    Object.assign(cadScopes.get(session)!.target!, { revision: 'B' })
    fake.editorId = 'B'
    fake.cells[0]!.code = 'height = 35'
    expect((await call({ action: 'cells' })).isError).toBe(false)
    Object.assign(fake.target, { revision: 'restored-A' })
    cadScopes.set(session, { project: 'p', target: { ...fake.target } })
    fake.editorId = 'restored-A'
    fake.cells[0]!.code = 'height = 20'
    expect((await call({ action })).isError).toBe(false)
    const edit = (cell: string) => call({ action: 'edit_cell', cell, candidate: 'height = 36' })
    const insert = (after: string) => call({ action: 'insert_cell', after, candidate: 'z = 1' })
    for (const ref of ['Ax7k', 'feature0', '1']) {
      expect((await edit(ref)).isError).toBe(true)
      expect((await insert(ref)).isError).toBe(true)
    }
    expect(fake.requests.filter(r => r.method === 'POST' && r.url.includes('/agent/cells/'))).toEqual([])
    expect(fake.cells[0]!.code).toBe('height = 20')
    expect((await call({ action: 'cells' })).isError).toBe(false)
    expect((await edit('1')).isError).toBe(true)
    expect((await insert('feature0')).isError).toBe(true)
    expect((await edit('Ax7k')).isError).toBe(false)
    expect(fake.requests.at(-1)?.body).toMatchObject({ base: 'height = 20', baseRevision: 'restored-A', editorId: 'restored-A' })
  })

  it('advances only touched bases, including new cells, and preserves a simultaneous user edit', async () => {
    const { fake, call } = await scopedPart()
    fake.cells[0]!.code = 'x = 1\n\n'
    await call({ action: 'cells' })
    fake.cells[1]!.code = 'user = 9'
    const edit = (cell: string, candidate: string) => call({ action: 'edit_cell', cell, candidate })
    expect((await edit('Ax7k', 'x = 2')).isError).toBe(false)
    expect(fake.requests.at(-1)?.body).toMatchObject({ base: 'x = 1\n\n' })
    expect((await edit('Ax7k', 'x = 3')).isError).toBe(false)
    expect(fake.requests.at(-1)?.body).toMatchObject({ base: 'x = 2' })
    expect((await call({ action: 'insert_cell', after: 'Ax7k', candidate: 'z = 1' })).isError).toBe(false)
    const added = fake.cells.at(-1)!.id
    expect((await edit(added, 'z = 2')).isError).toBe(false)
    expect(fake.requests.at(-1)?.body).toMatchObject({ base: 'z = 1' })
    expect((await edit('x', 'user = 0')).isError).toBe(true)
    expect(fake.requests.at(-1)?.body).toMatchObject({ base: 'x=1' })
    expect(fake.cells[1]!.code).toBe('user = 9')
    expect(fake.requests.filter(r => r.url.endsWith('/agent/cells'))).toHaveLength(1)
  })

  it('drops a closed editor for source publication and never revives its cells on restart', async () => {
    const { fake, call } = await scopedPart()
    await call({ action: 'cells' })
    const path = '/api/projects/p--plate/parametric'
    fake.responses.set(path, { running: false, currentRevision: null, editorId: fake.editorId })
    await call({ action: 'parametric' })
    expect((await call({ action: 'edit_cell', cell: 'Ax7k', candidate: 'x=2' })).isError).toBe(true)
    fake.responses.delete(path)
    fake.editorId = 'new'
    await call({ action: 'parametric' })
    expect((await call({ action: 'edit_cell', cell: 'Ax7k', candidate: 'x=2' })).isError).toBe(true)
    fake.responses.set(path, { running: false, currentRevision: null })
    await call({ action: 'parametric' })
    expect((await call({ action: 'publish_parametric' })).isError).toBe(false)
    expect(fake.requests.at(-1)?.body).toEqual({ partId: 'part1', baseRevision: null, requestId: 'part-call' })
  })

  it('keeps edits bound to the editor that supplied the cells until a fresh read', async () => {
    const { fake, call, session } = await scopedPart()
    Object.assign(fake.target, { revision: 'restored' })
    Object.assign(cadScopes.get(session)!.target!, { revision: 'restored' })
    expect((await call({ action: 'cells' })).isError).toBe(false)
    fake.editorId = 'editor-b'
    expect((await call({ action: 'edit_cell', cell: 'old', candidate: 'x=2' })).isError).toBe(true)
    expect(fake.requests.at(-1)?.body).toMatchObject({ editorId: 'editor-a', partId: 'part1', baseRevision: 'restored' })
    expect((await call({ action: 'cells' })).isError).toBe(false)
    await call({ action: 'run_cells' })
    expect(fake.requests.at(-1)?.body).toEqual({ editorId: 'editor-b', partId: 'part1', baseRevision: 'restored' })
    expect(fake.requests.some(r => r.url.endsWith('/parametric'))).toBe(false)
  })

  it('routes editor, simulation and assembly commands to the selected part', async () => {
    const { fake, call } = await scopedPart()
    await call({ action: 'thermal_inspect', source: 'a.step', payload: '{"units":"mm"}' })
    await call({ action: 'structural_start', source: 'a.step', payload: '{"case":{}}' })
    await call({ action: 'template', template: 'plate' })
    await call({ action: 'start' })
    await call({ action: 'cells' })
    await call({ action: 'insert_cell', candidate: 'x=1' })
    await call({ action: 'edit_cell', cell: 'Ax7k', candidate: 'x=2' })
    await call({ action: 'run_cells' })
    await call({ action: 'save_assembly', etag: 'old', payload: '{"version":1,"components":[]}' })
    expect(fake.requests.filter(r => r.method !== 'GET').map(r => [r.method, r.url, r.body])).toEqual([
      ['POST', '/api/projects/p--plate/thermal/inspections', { source: 'a.step', units: 'mm' }],
      ['POST', '/api/projects/p--plate/structural', { source: 'a.step', analysis: 'solid_static', case: {} }],
      ['POST', '/api/projects/p--plate/parametric/template', { template: 'plate' }],
      ['POST', '/api/projects/p--plate/parametric/start', {}],
      ['POST', '/api/projects/p--plate/parametric/agent/cells/insert', { partId: 'part1', baseRevision: null, editorId: 'editor-a', after: 'end', code: 'x=1', run: false }],
      ['POST', '/api/projects/p--plate/parametric/agent/cells/edit', { partId: 'part1', baseRevision: null, editorId: 'editor-a', cell: 'Ax7k', base: 'x=1', code: 'x=2', run: false }],
      ['POST', '/api/projects/p--plate/parametric/agent/cells/run', { partId: 'part1', baseRevision: null, editorId: 'editor-a' }],
      ['PUT', '/api/projects/p--plate/assembly', { partId: 'part1', baseRevision: null, references: [], etag: 'old', assembly: { version: 1, components: [] } }],
    ])
  })
})

describe('cad_workbench state and project selection', () => {
  it('reads the live viewport state for the only connected workbench', async () => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })

    const result = await run(ctx, { action: 'state' })

    expect(result.isError).toBe(false)
    expect(result.text).toContain('CAD workbench "Enclosure" (id project-a), part "default" (default)')
    expect(result.text).toContain('tab: model preview')
    expect(result.text).toContain('Model: demonstration geometry — loaded')
    expect(result.text).toContain('Meshes: 3 total, 1 hidden\n  - "底座" (id mesh-a)\n  - "螺栓 01" (id mesh-b) [hidden]\n  - "螺栓 01" (id mesh-c)\nSelection:')
    expect(result.text).toContain('Selection: "底座" (mesh-a)')
    expect(result.text).toContain('Options: ortho off, section 100%, explode 0, mode component')
    expect(result.text).toContain('Camera: position [1, 2, 3]')
    expect(fake.requests.map(request => `${request.method} ${request.url}`)).toEqual([
      'GET /api/dsh/viewports',
      'GET /api/projects/project-a/viewport/state?client=main',
    ])
  })

  it('shows selected STEP face measurements and candidate source in the workbench', async () => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })
    const cadFace = { index: 0, hint: { region: '缺口', radiusMm: 4.5, source: 'part.py', line: 22, axis: [0, 0, 1] } }
    const selection = { ...VIEWPORT_STATE.selection, cadFace }
    fake.stateBody = { connected: true, ageMs: 5, state: { ...VIEWPORT_STATE, selection } }
    const result = await run(ctx, { action: 'state' })
    expect(result.text).toContain('STEP face 0, "缺口", candidate "part.py":22, estimated radius 4.5 mm (verify in source), axis=[0,0,1]')
  })

  it('reads local parameters without relying on a single selected face', async () => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })
    const regionContext = { revision: 'rev', groups: [{ region: 'notch', line: 8, parameters: [{ name: 'R', value: 5, alsoUsedBy: ['base'] }] }] }
    const selection = { ...VIEWPORT_STATE.selection, regionContext }
    fake.stateBody = { connected: true, ageMs: 5, state: { ...VIEWPORT_STATE, selection } }
    const result = await run(ctx, { action: 'state' })
    expect(result.text).toContain('"name":"R","value":5,"alsoUsedBy":["base"]')
  })

  it('lists at most 200 parts and counts the rest', async () => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })
    const meshes = Array.from({ length: 205 }, (_, index) => ({ id: `m${index}`, name: `零件 ${index}`, visible: true, triangles: 1 }))
    fake.stateBody = { connected: true, ageMs: 5, state: { ...VIEWPORT_STATE, meshes } }

    const result = await run(ctx, { action: 'state' })

    expect(result.text).toContain('Meshes: 205 total, 0 hidden')
    expect(result.text).toContain('  - "零件 199" (id m199)\n  - …and 5 more\nSelection:')
    expect(result.text).not.toContain('(id m200)')
  })

  it('reads the calling session viewport and rejects an explicitly named foreign project', async () => {
    const fake = await fakeCAStudio()
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(ToolCastudio, { url: fake.url })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(SessionId('drawing-a'))
    fake.viewportsBody = [
      { ...VIEWPORT, client: 'drawing-b' },
      { ...VIEWPORT, client: 'drawing-a' },
      { ...VIEWPORT, client: 'drawing-b', id: 'foreign', name: 'Private assembly' },
    ]
    const read = (project: string) => executeModelToolFixture(ctx, {
      agent, signal: SIGNAL, callId: ToolCallId('read-' + project),
      name: 'cad_workbench', arguments: { action: 'state', project },
    })

    const own = await read('project-a')
    expect(own.isError).toBe(false)
    const foreign = await read('foreign')
    expect(foreign.isError).toBe(true)
    expect(JSON.stringify(foreign.content)).not.toContain('Private assembly')
    expect(fake.requests.map(({ method, url }) => [method, url])).toEqual([
      ['GET', '/api/dsh/viewports'],
      ['GET', '/api/projects/project-a/viewport/state?client=drawing-a'],
      ['GET', '/api/dsh/viewports'],
    ])
  })

  it('reports a lost viewport without returning its stale listed state', async () => {
    const fake = await fakeCAStudio()
    fake.stateBody = { connected: false, ageMs: 50, state: null }
    const { ctx } = await mount({ url: fake.url })
    const result = await run(ctx, { action: 'state' })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('project-a')
    expect(fake.requests.map(({ method }) => method)).toEqual(['GET', 'GET'])
  })

  it('fails clearly when no workbench is connected', async () => {
    const fake = await fakeCAStudio()
    fake.viewportsBody = []
    const { ctx } = await mount({ url: fake.url })

    const result = await run(ctx, { action: 'state' })

    expect(result.isError).toBe(true)
    expect(result.text).toContain('no CAD workbench is open')
    expect(result.text).toContain('CAD workbench tab')
  })

  it('requires project when several workbenches are connected and honors an explicit id', async () => {
    const fake = await fakeCAStudio()
    fake.viewportsBody = [
      VIEWPORT,
      { ...VIEWPORT, id: 'project-b', name: 'Bracket' },
    ]
    const { ctx } = await mount({ url: fake.url })

    const ambiguous = await run(ctx, { action: 'state' })
    expect(ambiguous.isError).toBe(true)
    expect(ambiguous.text).toContain('2 CAD workbenches are open')
    expect(ambiguous.text).toContain('"Enclosure" (id project-a)')
    expect(ambiguous.text).toContain('"Bracket" (id project-b)')

    const chosen = await run(ctx, { action: 'state', project: 'project-b' })
    expect(chosen.isError).toBe(false)
    expect(chosen.text).toContain('CAD workbench "Bracket" (id project-b)')

    const unknown = await run(ctx, { action: 'state', project: 'missing' })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain('no connected CAD workbench has id "missing"')
  })
})

describe('cad_workbench command mapping', () => {
  it('maps fit, options, workspace, and snapshot onto the service command shapes', async () => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })

    const fit = await run(ctx, { action: 'fit', view: 'top' })
    expect(fit.isError).toBe(false)
    expect(lastCommand(fake)).toEqual({ action: 'fit', view: 'top' })

    const options = await run(ctx, { action: 'options', options: { ortho: true, section: 40 } })
    expect(options.isError).toBe(false)
    expect(lastCommand(fake)).toEqual({ action: 'options', options: { ortho: true, section: 40 } })

    const workspace = await run(ctx, { action: 'workspace', workspace: 'parametric' })
    expect(workspace.isError).toBe(false)
    expect(lastCommand(fake)).toEqual({ action: 'workspace', workspace: 'parametric' })

    fake.commandBody = {
      ok: true,
      state: VIEWPORT_STATE,
      snapshot: {
        path: 'artifacts/viewport/viewport-20260101-000000-000.png',
        absolutePath: 'D:\\studio\\projects\\project-a\\workspace\\artifacts\\viewport\\viewport-20260101-000000-000.png',
        width: 800,
        height: 600,
        bytes: 1234,
      },
    }
    const snapshot = await run(ctx, { action: 'snapshot' })
    expect(snapshot.isError).toBe(false)
    expect(lastCommand(fake)).toEqual({ action: 'snapshot' })
    expect(snapshot.text).toContain('viewport-20260101-000000-000.png')
    expect(snapshot.text).toContain('800×600')
    expect(snapshot.text).toContain('read_image tool')
  })

  it('sends partSlug as the command part on every action and echoes the part the viewer shows', async () => {
    const fake = await fakeCAStudio()
    const housing = { ...VIEWPORT_STATE, part: { slug: 'housing', name: 'Housing' } }
    fake.viewportsBody = [{ ...VIEWPORT, state: housing }]
    fake.stateBody = { connected: true, ageMs: 5, state: housing }
    fake.commandBody = { ok: true, state: housing }
    const { ctx } = await mount({ url: fake.url })

    const state = await run(ctx, { action: 'state', partSlug: 'housing' })
    expect(state.text).toContain('CAD workbench "Enclosure" (id project-a), part "Housing" (housing)')

    const cases: [Record<string, unknown>, Record<string, unknown>][] = [
      [{ action: 'snapshot' }, { action: 'snapshot' }],
      [{ action: 'fit', view: 'top' }, { action: 'fit', view: 'top' }],
      [{ action: 'select', part: 'mesh-a' }, { action: 'select', meshId: 'mesh-a' }],
      [{ action: 'select_face', part: 'mesh-a', face: 1 }, { action: 'select_face', meshId: 'mesh-a', face: 1 }],
      [{ action: 'visible', part: 'mesh-a', visible: true }, { action: 'visible', meshId: 'mesh-a', visible: true }],
      [{ action: 'options', options: { grid: false } }, { action: 'options', options: { grid: false } }],
      [{ action: 'workspace', workspace: 'thermal' }, { action: 'workspace', workspace: 'thermal' }],
      [{ action: 'panel', panel: 'files', state: 'collapse' }, { action: 'panel', panel: 'files', state: 'collapse' }],
      [{ action: 'open', path: 'bracket.step' }, { action: 'open', path: 'bracket.step' }],
    ]
    for (const [args, command] of cases) {
      fake.commandBody = { ok: true, state: housing, ...(args.action === 'snapshot' ? { snapshot: { path: 'a.png', absolutePath: '/w/a.png', width: 1, height: 1, bytes: 1 } } : {}) }
      const result = await run(ctx, { ...args, partSlug: 'housing' })
      expect(result.isError, JSON.stringify(args)).toBe(false)
      expect(lastCommand(fake)).toEqual({ ...command, part: 'housing' })
      expect(result.text).toContain('part "Housing" (housing)')
    }
  })

  it('switches part with open and reports the part the viewer shows afterwards', async () => {
    const fake = await fakeCAStudio()
    fake.commandBody = { ok: true, state: { ...VIEWPORT_STATE, part: { slug: 'lid', name: 'Lid' } } }
    const { ctx } = await mount({ url: fake.url })

    const opened = await run(ctx, { action: 'open', path: 'lid.step', partSlug: 'lid' })

    expect(opened.isError).toBe(false)
    expect(lastCommand(fake)).toEqual({ action: 'open', path: 'lid.step', part: 'lid' })
    expect(opened.text).toContain('part "Lid" (lid)')
    expect(opened.text).toContain('open file applied')
  })

  it('names the part from the listed state when a command answers without state', async () => {
    const fake = await fakeCAStudio()
    fake.viewportsBody = [{ ...VIEWPORT, state: { ...VIEWPORT_STATE, part: { slug: 'housing', name: 'Housing' } } }]
    fake.commandBody = { ok: true, state: null }
    const { ctx } = await mount({ url: fake.url })

    const result = await run(ctx, { action: 'panel', panel: 'viewer', state: 'expand' })

    expect(result.text).toContain('part "Housing" (housing)')
    expect(result.text).toContain('did not report a new state')
  })

  it('resolves part ids and exact names before dispatching mesh commands', async () => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })

    const byId = await run(ctx, { action: 'select', part: 'mesh-b' })
    expect(byId.isError).toBe(false)
    expect(byId.text).toContain('Meshes: 3 total, 1 hidden\nSelection:')
    expect(lastCommand(fake)).toEqual({ action: 'select', meshId: 'mesh-b' })

    const byName = await run(ctx, { action: 'select', part: '底座' })
    expect(byName.isError).toBe(false)
    expect(lastCommand(fake)).toEqual({ action: 'select', meshId: 'mesh-a' })

    const face = await run(ctx, { action: 'select_face', part: '底座', face: 3 })
    expect(face.isError).toBe(false)
    expect(lastCommand(fake)).toEqual({ action: 'select_face', meshId: 'mesh-a', face: 3 })

    const visible = await run(ctx, { action: 'visible', part: 'mesh-c', visible: false })
    expect(visible.isError).toBe(false)
    expect(lastCommand(fake)).toEqual({ action: 'visible', meshId: 'mesh-c', visible: false })
  })

  it('rejects ambiguous and unknown part names with candidates', async () => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })

    const ambiguous = await run(ctx, { action: 'select', part: '螺栓 01' })
    expect(ambiguous.isError).toBe(true)
    expect(ambiguous.text).toContain('matches 2 parts')
    expect(ambiguous.text).toContain('mesh-b')
    expect(ambiguous.text).toContain('mesh-c')

    const unknown = await run(ctx, { action: 'select', part: '不存在的零件' })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain('no part has id or exact name')
    expect(unknown.text).toContain('底座')
    expect(fake.requests.filter(request => request.method === 'POST')).toHaveLength(0)
  })
})

describe('cad_workbench argument and failure handling', () => {
  it('rejects fields that do not belong to the action and missing required fields', async () => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })

    const cases: [Record<string, unknown>, string][] = [
      [{ action: 'fit', part: 'mesh-a' }, '"part" does not apply to action "fit"'],
      [{ action: 'snapshot', view: 'top' }, '"view" does not apply to action "snapshot"'],
      [{ action: 'state', bogus: 1 }, '"bogus" does not apply to action "state"'],
      [{ action: 'select' }, 'action "select" requires "part"'],
      [{ action: 'select_face', part: 'mesh-a' }, 'action "select_face" requires "face"'],
      [{ action: 'select_face', part: 'mesh-a', face: -1 }, '"face" must be a non-negative integer'],
      [{ action: 'visible', part: 'mesh-a' }, 'action "visible" requires "visible"'],
      [{ action: 'options', options: {} }, '"options" must set at least one display option'],
      [{ action: 'workspace' }, 'action "workspace" requires "workspace"'],
      [{ action: 'open' }, 'action "open" requires "path"'],
      [{ action: 'panel', panel: 'files' }, 'action "panel" requires "state"'],
      [{ action: 'open', path: 'a.step', part: 'mesh-a' }, '"part" does not apply to action "open"'],
    ]
    for (const [args, message] of cases) {
      const result = await run(ctx, args)
      expect(result.isError, JSON.stringify(args)).toBe(true)
      expect(result.text).toContain(message)
    }
    expect(fake.requests.filter(request => request.method === 'POST')).toHaveLength(0)
  })

  it('maps service error statuses onto model-facing failures', async () => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })

    for (const status of [409, 422, 504]) {
      fake.commandStatus = status
      fake.commandBody = { error: '服务端拒绝原因' }
      const result = await run(ctx, { action: 'fit' })
      expect(result.isError, `status ${status}`).toBe(true)
      expect(result.text).toContain(`HTTP ${status}`)
      expect(result.text).toContain('服务端拒绝原因')
    }
    fake.commandStatus = 200

    fake.viewportsStatus = 503
    const listing = await run(ctx, { action: 'state' })
    expect(listing.isError).toBe(true)
    expect(listing.text).toContain('HTTP 503')
  })

  it('explains a part mismatch when a command naming a part is refused with 409', async () => {
    const fake = await fakeCAStudio()
    fake.commandStatus = 409
    fake.commandBody = { error: '视口当前显示零件 default，不是 housing；请先用 open 切换零件' }
    const { ctx } = await mount({ url: fake.url })

    const mismatch = await run(ctx, { action: 'fit', partSlug: 'housing' })
    expect(mismatch.isError).toBe(true)
    expect(mismatch.text).toContain('HTTP 409')
    expect(mismatch.text).toContain('视口当前显示零件 default')
    expect(mismatch.text).toContain('call action "open" with partSlug "housing"')

    // A refused `open` is not a mismatch, and a command without partSlug names no part to explain.
    const open = await run(ctx, { action: 'open', path: 'a.step', partSlug: 'housing' })
    expect(open.text).toContain('HTTP 409')
    expect(open.text).not.toContain('partSlug "housing" to switch')
    const unnamed = await run(ctx, { action: 'fit' })
    expect(unnamed.text).not.toContain('partSlug')
  })

  it('reports an unreachable service and honors caller cancellation', async () => {
    const fake = await fakeCAStudio()
    const url = fake.url
    await fake.close()
    fakes.splice(fakes.indexOf(fake), 1)
    const { ctx } = await mount({ url })

    const down = await run(ctx, { action: 'state' })
    expect(down.isError).toBe(true)
    expect(down.text).toContain('cannot reach the CAStudio service')

    const abort = new AbortController()
    abort.abort()
    const cancelled = await run(ctx, { action: 'state' }, abort.signal)
    expect(cancelled.isError).toBe(true)
  })
})

describe('cad_workbench registration lifecycle', () => {
  it('unregisters the tool when the plugin fiber is disposed', async () => {
    const fake = await fakeCAStudio()
    const { ctx, fiber } = await mount({ url: fake.url })

    expect(ctx.tools.get('cad_workbench')).toBeDefined()
    const before = await run(ctx, { action: 'state' })
    expect(before.isError).toBe(false)

    await fiber.dispose()
    expect(ctx.tools.get('cad_workbench')).toBeUndefined()
    const after = await executeModelToolFixture(ctx, {
      callId: ToolCallId('call-after-dispose'),
      name: 'cad_workbench',
      arguments: { action: 'state' },
      signal: SIGNAL,
    })
    expect(after.isError).toBe(true)
  })

  it('rejects invalid timeout configuration at plugin load', async () => {
    const fake = await fakeCAStudio()
    await expect(mount({ url: fake.url, stateTimeoutMs: 0 })).rejects.toThrow(/stateTimeoutMs/)
    await expect(mount({ url: fake.url, commandTimeoutMs: -5 })).rejects.toThrow(/commandTimeoutMs/)
  })
})

describe('CAD workspace tool policy', () => {
  it('keeps commands and unknown tools closed while allowing session reads and scoped CAD tools', async () => {
    const { ctx, session } = await scopedPart()
    const check = (name: string, args = {}) => ctx.waterfall('tools/pre-execute', {
      agent: { session }, name, arguments: args,
    } as never, () => Promise.resolve({ kind: 'allow' } as const))
    for (const name of ['read', 'glob', 'grep', 'working_directory', 'job_list', 'job_output', 'get_goal', 'exit_plan_mode', 'catpart_export', 'catia_tools'])
      expect(await check(name)).toEqual({ kind: 'allow' })
    expect(await check('working_directory', { cd: '..' })).toMatchObject({ kind: 'deny' })
    for (const name of ['job_kill', 'unknown'])
      expect(await check(name)).toMatchObject({ kind: 'deny', reason: expect.not.stringContaining('action=build') })
    for (const name of ['edit', 'write', 'apply_patch', 'patch', 'shell', 'bash', 'pwsh']) {
      const decision = await check(name)
      expect(decision).toMatchObject({ kind: 'deny', reason: expect.stringContaining(name + ' did not run') })
      expect(decision).toMatchObject({ reason: expect.stringMatching(new RegExp([
        String.raw`action=files.*none exists.*action=build.*candidate only.*action=source.*expectedSourceHash`,
      ].join('.*'))) })
    }
  })

  it('routes a published notebook to its cells after a blocked file edit', async () => {
    const { ctx, session, fake } = await scopedPart()
    cadScopes.set(session, { project: 'p', target: { ...fake.target, revision: 'r1', primarySource: 'parametric/plate.py' } })
    const decision = await ctx.waterfall('tools/pre-execute', { agent: { session }, name: 'edit' } as never,
      () => Promise.resolve({ kind: 'allow' } as const))
    expect(decision).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/cad_part action=parametric.*action=cells.*action=edit_cell.*action=run_cells/) })
    expect(cadScopes.get(session)?.pending?.next).toContain('edit_cell')
  })

  it('keeps run_code blocked and explains how to reach cad_part outside the PTC-only preset', async () => {
    const { ctx, session } = await scopedPart()
    const decision = await ctx.waterfall('tools/pre-execute', { agent: { session }, name: 'run_code' } as never,
      () => Promise.resolve({ kind: 'allow' } as const))
    expect(decision).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/run_code did not run.*PTC.*switch.*standard native tools.*cad_part/) })
  })

  it('reports an offline project before looking for a viewport, even with an explicit project id', async () => {
    const { ctx, session, fake } = await scopedPart()
    cadScopes.set(session, { project: '', target: null })
    const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
    for (const args of [{ action: 'state' }, { action: 'state', project: 'p' }]) {
      const result = await executeModelToolFixture(ctx, {
        agent, name: 'cad_workbench', arguments: args, callId: ToolCallId('offline'), signal: SIGNAL,
      })
      expect(result.isError).toBe(true)
      expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('Restore the CAStudio connection') }])
    }
    expect(fake.requests).toHaveLength(0)
  })

  it('does not suggest a build or creation when the current scope prevents editing', async () => {
    const { ctx, session, fake } = await scopedPart()
    for (const [scope, reason] of [
      [{ target: null }, 'No write target'],
      [{ target: null, canCreate: true, intent: 'blocked' }, 'paused'],
      [{ target: fake.target, intent: 'read_only' }, 'read-only'],
      [{ target: fake.target, reviewing: true }, 'confirms the constraints'],
      [{ target: { ...fake.target, dirty: true } }, 'Unsaved draft'],
      [{ target: fake.target, creation: 'conflict' }, 'clear the selected write target'],
      [{ target: fake.target, pending: { stage: 'build', poll: 'status', next: 'Poll run b1.' } }, 'Poll run b1.'],
      [{ target: fake.target, unknownWrites: new Map([['model', { action: 'build', check: 'status', since: 1, next: 'Check builds.' }]]) }, 'Check builds.'],
    ] as const) {
      cadScopes.set(session, { project: 'p', ...scope })
      const decision = await ctx.waterfall('tools/pre-execute', { agent: { session }, name: 'write' } as never,
        () => Promise.resolve({ kind: 'allow' } as const))
      expect(decision).toMatchObject({ kind: 'deny', reason: expect.stringContaining(reason) })
      expect(decision).toMatchObject({ reason: expect.not.stringMatching(/action=(build|create)/) })
    }
  })
})

describe('cad_part create approval', () => {
  it.each(['approved', 'declined', 'custom', 'dirty', 'stale', 'conflict', 'replaced'])('requires scoped confirmation after a duplicate name (%s)', async (mode) => {
    const { ctx, fake, session, call } = await scopedPart()
    fake.unbound = true
    const row = { ...fake.target, currentRevision: 'r7', published: true }
    fake.responses.set('/api/projects/p/parts', [row])
    Object.assign(fake.target, { revision: 'r7' })
    const append = vi.fn()
    Object.assign(session, { append })
    cadScopes.set(session, { project: 'p', target: null, canCreate: true })
    const ask = vi.fn(async () => {
      expect(lastCommand(fake)).toBeUndefined()
      if (mode === 'dirty') fake.target.dirty = true
      if (mode === 'conflict') fake.failures.set('/api/projects/p/target', 409)
      if (mode === 'replaced') cadScopes.set(session, { project: 'other', target: null })
      return { answers: [{ id: 'cad-choose', selected: [mode === 'declined' ? '保持只读' : '确认选为修改目标'],
        ...(mode === 'custom' && { custom: 'no' }) }] }
    })
    ctx.provide('userQuestions', Object.assign(Object.create(null), { ask }))
    const duplicate = await call({ action: 'create', name: '  pLaTe ' })
    expect(duplicate.isError).toBe(true)
    expect(JSON.stringify(duplicate.content)).toContain('part1')
    expect(JSON.stringify(duplicate.content)).toContain('choose')
    expect(ask).not.toHaveBeenCalled()
    expect((await call({ action: 'choose', name: 'Plate' })).isError).toBe(true)
    if (mode === 'stale') row.currentRevision = 'r8'
    const choose = () => call({ action: 'choose', partId: 'part1' })
    const result = await choose()
    expect(result.isError).toBe(['stale', 'dirty', 'conflict', 'replaced'].includes(mode))
    expect((await choose()).isError).toBe(true)
    expect(ask).toHaveBeenCalledTimes(mode === 'stale' ? 0 : 1)
    if (mode !== 'stale') expect(ask).toHaveBeenCalledWith(expect.objectContaining({
      questions: [expect.objectContaining({ id: 'cad-choose', question: expect.stringContaining('"Plate" (p / plate, r7)') })],
    }))
    const writes = fake.requests.filter(r => r.method === 'POST')
    expect(writes).toEqual(['approved', 'dirty', 'conflict'].includes(mode) ? [{
      method: 'POST', url: '/api/projects/p/target',
      body: { sessionId: 'session1', partId: 'part1', part: 'plate', revision: 'r7', expectedVersion: null, confirmedName: 'Plate' },
    }] : [])
    if (mode === 'approved') {
      expect(append).toHaveBeenCalledWith('cad/created-target', { projectId: 'p', partId: 'part1', slug: 'plate', name: 'Plate' })
      expect(cadScopes.get(session)?.target?.revision).toBe('r7')
      expect((await call({ action: 'files' })).isError).toBe(false)
    } else {
      expect(append).not.toHaveBeenCalled()
      expect(cadScopes.get(session)?.target).toBeNull()
    }
  })

  it('reserves one confirmation across concurrent create and choose calls', async () => {
    const { ctx, fake, session, call } = await scopedPart()
    const parts = [{ ...fake.target, currentRevision: null }]
    fake.responses.set('/api/projects/p/parts', parts)
    cadScopes.set(session, { project: 'p', target: null, canCreate: true, parts })
    const ask = vi.fn(async () => ({ answers: [] }))
    ctx.provide('userQuestions', Object.assign(Object.create(null), { ask }))
    await Promise.all([call({ action: 'choose', partId: 'part1' }), call({ action: 'create', name: 'Other' })])
    expect(ask).toHaveBeenCalledTimes(1)
    expect(lastCommand(fake)).toBeUndefined()
    expect(cadScopes.get(session)).toMatchObject({ canCreate: false, target: null })
  })

  it('pages registered parts and keeps references, review, paused and read-only turns protected', async () => {
    const { ctx, fake, session, call } = await scopedPart()
    const ask = vi.fn()
    ctx.provide('userQuestions', Object.assign(Object.create(null), { ask }))
    fake.responses.set('/api/projects/p/parts', Array.from({ length: 21 }, (_, i) => ({
      id: 'p--a' + i, slug: 'a' + i, name: 'Plate ' + i, partId: 'id' + i, currentRevision: 'r1',
    })))
    for (const protection of [
      { references: [{ partId: 'id20', part: 'a20', revision: 'r0' }] },
      { reviewing: true, creationAnalysisId: 'analysis' }, { paused: true }, { intent: 'read_only' as const },
      { intent: 'blocked' as const }, { needsReview: () => true }, { canCreate: false },
    ]) {
      cadScopes.set(session, { project: 'p', target: null, canCreate: true, ...protection })
      const first = await call({ action: 'parts' })
      expect(JSON.stringify(first.content)).toContain('nextOffset')
      expect(JSON.stringify(first.content)).not.toContain('Plate 20')
      const last = await call({ action: 'parts', offset: 20 })
      expect(JSON.stringify(last.content)).toContain('Plate 20')
      expect(JSON.stringify(last.content)).not.toContain('choose')
      expect((await call({ action: 'choose', partId: 'id20' })).isError).toBe(true)
    }
    expect(ask).not.toHaveBeenCalled()
    expect(lastCommand(fake)).toBeUndefined()
  })

  it('directs denied edits to confirmation only for an eligible independent request', async () => {
    const { ctx, session, call, fake } = await scopedPart()
    cadScopes.set(session, { project: 'p', target: null, canCreate: true })
    const check = () => ctx.waterfall('tools/pre-execute', {
      agent: { session }, name: 'edit',
    } as never, () => Promise.resolve(undefined as never))
    expect(await check()).toMatchObject({ kind: 'deny', reason: expect.stringContaining('action=create') })
    const unavailable = await call({ action: 'create', name: 'L bracket' })
    expect(JSON.stringify(unavailable.content)).toContain('confirmation is unavailable')
    cadScopes.get(session)!.intent = 'read_only'
    expect(await check()).toMatchObject({ kind: 'deny', reason: expect.not.stringContaining('action=create') })
    expect((await call({ action: 'create', name: 'L bracket' })).isError).toBe(true)
    expect(fake.requests).toHaveLength(0)
  })

  it.each(['创建并继续', '保持只读', 'custom'])('requires an explicit selection (%s)', async (answer) => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })
    const events: unknown[] = []
    let prompts = 0
    ctx.provide('userQuestions', {
      async ask() {
        prompts++
        expect(fake.requests.map(r => r.url)).toEqual(['/api/projects/p/parts'])
        return { answers: [{ id: 'cad-create', selected: [answer === 'custom' ? '创建并继续' : answer],
          ...(answer === 'custom' ? { custom: '等等' } : {}) }] }
      },
    } as unknown as Context['userQuestions'])
    const session = { id: 'session1', header: { cwd: '' }, append: (type: string, data: unknown) => events.push({ type, data }) }
    cadScopes.set(session, { project: 'p', target: null, canCreate: true })
    const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
    const call = (action: string) => executeModelToolFixture(ctx, {
      agent, name: 'cad_part', callId: ToolCallId(action), arguments: { action, name: 'Plate' }, signal: SIGNAL,
    })
    const first = await call('create')
    expect(first.isError, JSON.stringify(first.content)).toBe(false)
    expect((await call('create')).isError).toBe(true)
    expect(prompts).toBe(1)
    if (answer === '创建并继续') {
      expect(events).toEqual([{ type: 'cad/created-target', data: { projectId: 'p', slug: 'plate', name: 'Plate', partId: 'part1' } }])
      expect(lastCommand(fake)).toEqual({ sessionId: 'session1', name: 'Plate' })
      expect((await call('files')).isError).toBe(false)
    } else {
      expect(events).toHaveLength(0)
      expect(fake.requests.map(r => r.method)).toEqual(['GET'])
      expect(cadScopes.get(session)?.target).toBeNull()
    }
  })

  it('asks in the interface language the user picked and keeps the model result Chinese', async () => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })
    // Object.create(null) stands in for the settings service; only describe() is read.
    ctx.provide('settings', Object.assign(Object.create(null), {
      describe: () => [{ ns: 'locale', value: { preference: 'en' } }],
    }))
    const asked: unknown[] = []
    ctx.provide('userQuestions', Object.assign(Object.create(null), {
      ask(request: { questions: unknown[] }) {
        asked.push(...request.questions)
        return Promise.resolve({ answers: [{ id: 'cad-create', selected: ['Keep read-only'] }] })
      },
    }))
    const events: unknown[] = []
    const session = { id: 'session1', header: { cwd: '' }, append: (type: string, data: unknown) => events.push({ type, data }) }
    cadScopes.set(session, { project: 'p', target: null, canCreate: true })
    const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
    const result = await executeModelToolFixture(ctx, {
      agent, name: 'cad_part', callId: ToolCallId('create'), arguments: { action: 'create', name: 'flange' }, signal: SIGNAL,
    })
    expect(asked).toEqual([{
      id: 'cad-create', header: 'New part',
      question: 'Create "flange" as the modeling target? Existing parts stay unchanged.',
      options: [{ label: 'Create and continue' }, { label: 'Keep read-only' }],
    }])
    expect(JSON.stringify(result.content)).toContain('未获创建许可')
    expect(fake.requests.map(r => r.method)).toEqual(['GET'])
    expect(events).toHaveLength(0)
  })
})
