import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { cadScopes } from '@deepseek-ai/dsh-castudio-context'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as ToolCastudio from '@deepseek-ai/dsh-tool-castudio'
import type { Config } from '@deepseek-ai/dsh-tool-castudio'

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
  reviewChecks = ['unknown']
  reviewRevision = ''
  jobState = 'succeeded'
  /** Confirmed rows the inspection read by `GET cad-inspections/:id` quotes. */
  inspected: string[] = []
  kernelStates = ['ready']
  files: { path: string }[] = []
  target = { id: 'p--plate', partId: 'part1', slug: 'plate', name: 'Plate', revision: null, dirty: false, draftWindows: [] as string[] }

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
        if (req.method === 'GET' && req.url === '/api/dsh/viewports') {
          json(this.viewportsStatus, this.viewportsBody)
          return
        }
        // The tool names the CAD instance in the query string; routing only looks at the path.
        const pathname = (req.url ?? '').split('?')[0] ?? ''
        if (pathname === '/api/projects/p/target/new') {  json(201, this.target); return }
        if (pathname === '/api/projects/p/target') {  json(200, this.target); return }
        if (pathname === '/api/projects/p/parts/hub/reference') {  json(200, { formats: ['hub.step'] }); return }
        if (pathname === '/api/optimizations/driver') {  json(200, { available: true }); return }
        if (this.reviewRevision && pathname === '/api/projects/p--plate/parametric/publish')
        {  json(202, { id: 'job', state: 'running' }); return }
        if (this.reviewRevision && pathname === '/api/projects/p--plate/parametric')
        {  json(200, { job: { id: 'job', state: this.jobState, revision: this.reviewRevision } }); return }
        if (this.reviewRevision && pathname === '/api/projects/p--plate/constraint-review') {
          Object.assign(this.target, { revision: this.reviewRevision, primarySource: 'body.py' })
          json(200, { revision: this.reviewRevision, accepted: false, checks: this.reviewChecks.map((status,i) => ({ status,title:'D'+i,actual:'10 mm' })), references: [] }); return
        }
        if (pathname === '/api/projects/p--plate/parametric') {  json(200, { kernel: { state: this.kernelStates.shift() } }); return }
        if (pathname === '/api/projects/p--plate/files') {  json(200, this.files); return }
        if (req.method === 'GET' && pathname.startsWith('/api/projects/p--plate/cad-inspections/'))
        {  json(200, { result: { features: { checks: this.inspected.map(evidence => ({ request: { evidence } })) } } }); return }
        if (pathname === '/api/projects/p--plate/parameters') {  json(200, { hash: 'params' }); return }
        if (pathname.startsWith('/api/projects/p--plate/')) {  json(200, { id: 'run1' }); return }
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
  const session = { id: 'session1', header: { cwd: '' } }
  cadScopes.set(session, { project: 'p', target: { ...fake.target, dirty: initialDirty } })
  const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
  const call = (args: Record<string, unknown>) => executeModelToolFixture(ctx, {
    agent, name: 'cad_part', callId: ToolCallId('part-call'), arguments: args, signal: SIGNAL,
  })
  return { fake, call, session }
}

describe('cad_part selected target', () => {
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
      for (const command of ['shell', 'write', 'bash', 'pwsh', 'read_image'])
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

  it('passes a local parameter edit to the pinned build without a full replacement candidate', async () => {
    const { fake, call, session } = await scopedPart()
    const target = Object.assign(fake.target, { revision: 'rev', primarySource: 'plate.py' })
    cadScopes.set(session, { project: 'p', target })
    const parameterEdit = { revision: 'rev', line: 8, name: 'R', from: 5, to: 6 }
    const result = await call({ action: 'build', expectedSource: 'old', parameterEdit: JSON.stringify(parameterEdit) })
    expect(result.isError, JSON.stringify(result.content)).toBe(false)
    expect(fake.requests.at(-1)).toMatchObject({ method: 'POST', url: '/api/projects/p--plate/builds',
      body: { source: 'plate.py', expectedSource: 'old', parameterEdit, baseRevision: 'rev' } })
  })

  it('builds the only existing entry before first publication with saved source and parameters', async () => {
    const { fake, call } = await scopedPart()
    fake.files = [{ path: 'PLATE.py' }, { path: 'builds/old/other.py' }]
    const result = await call({ action: 'build', expectedSource: 'old', candidate: 'new' })
    expect(result.isError, JSON.stringify(result.content)).toBe(false)
    expect(fake.requests.at(-1)).toEqual({ method: 'POST', url: '/api/projects/p--plate/builds',
      body: { source: 'PLATE.py', expectedSource: 'old', expectedParameters: 'params', candidate: 'new', partId: 'part1', baseRevision: null } })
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
    fake.inspected = rows
    const result = await call({ action,run:'build1',...(action === 'publish' ? { inspectionRun:INSPECTION } : {}) })
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result.content)).toContain('unknown')
    expect(cadScopes.get(session)!.target?.revision).toBe('revision2')
    expect(fake.requests.filter(r=>r.method==='POST')).toHaveLength(2)
    expect(lastCommand(fake)).toEqual({ partId:'part1',requestId:action==='publish'?'build1':'part-call',rows })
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
    fake.inspected = ['孔径 12 mm']
    const result = await call({ action:'publish',run:'build2',inspectionRun:INSPECTION })
    expect(JSON.stringify(result.content)).toContain('复核未完成')
    expect(fake.requests.filter(r=>r.url.endsWith('/publish'))).toHaveLength(1)
  })
  it('publishes a confirmed list only after an inspection quotes every length and angle row', async () => {
    const { fake, call, session } = await scopedPart()
    cadScopes.get(session)!.confirmed = ['板厚 3 mm', '立板 · 高度 80 mm（自底板底面量起）', '孔 · 数量 2 个', '【参考】立板在底板一端']
    fake.inspected = ['板厚 3 mm']
    for (const inspectionRun of [undefined, INSPECTION]) {
      const result = await call({ action:'publish',run:'build3',...(inspectionRun ? { inspectionRun } : {}) })
      expect(JSON.stringify(result.content)).toContain('立板 · 高度 80 mm（自底板底面量起）')
      expect(JSON.stringify(result.content)).not.toContain('孔 · 数量 2 个')
    }
    expect(fake.requests.some(r=>r.url.endsWith('/publish'))).toBe(false)
  })
  it('publishes a relative STEP without forwarding overwrite confirmation', async () => {
    const { fake, call } = await scopedPart()
    await call({ action: 'publish', run: 'r', primaryModel: 'out/plate.step', inspectionRun: 'review', payload: '{"confirmFiles":"x"}' })
    expect(fake.requests.at(-1)).toEqual({ method: 'POST', url: '/api/projects/p--plate/builds/r/publish',
      body: { partId: 'part1', baseRevision: null, primaryModel: 'out/plate.step', inspectionRun: 'review' } })
  })

  it('routes editor, simulation and assembly commands to the selected part', async () => {
    const { fake, call } = await scopedPart()
    await call({ action: 'template', template: 'plate' })
    await call({ action: 'start' })
    await call({ action: 'insert_cell', candidate: 'x=1' })
    await call({ action: 'edit_cell', cell: 'Ax7k', candidate: 'x=2' })
    await call({ action: 'run_cells' })
    await call({ action: 'thermal_inspect', source: 'a.step', payload: '{"units":"mm"}' })
    await call({ action: 'structural_start', source: 'a.step', payload: '{"case":{}}' })
    await call({ action: 'save_assembly', etag: 'old', payload: '{"version":1,"components":[]}' })
    expect(fake.requests.filter(r => r.method !== 'GET').map(r => [r.method, r.url, r.body])).toEqual([
      ['POST', '/api/projects/p--plate/parametric/template', { template: 'plate' }],
      ['POST', '/api/projects/p--plate/parametric/start', {}],
      ['POST', '/api/projects/p--plate/parametric/agent/cells/insert', { after: 'end', code: 'x=1', run: false }],
      ['POST', '/api/projects/p--plate/parametric/agent/cells/edit', { cell: 'Ax7k', code: 'x=2', run: false }],
      ['POST', '/api/projects/p--plate/parametric/agent/cells/run', {}],
      ['POST', '/api/projects/p--plate/thermal/inspections', { source: 'a.step', units: 'mm' }],
      ['POST', '/api/projects/p--plate/structural', { source: 'a.step', analysis: 'solid_static', case: {} }],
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

describe('cad_part create approval', () => {
  it.each(['创建并继续', '保持只读', 'custom'])('requires an explicit selection (%s)', async (answer) => {
    const fake = await fakeCAStudio()
    const { ctx } = await mount({ url: fake.url })
    const events: unknown[] = []
    let prompts = 0
    ctx.provide('userQuestions', {
      async ask() {
        prompts++
        expect(fake.requests).toHaveLength(0)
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
      expect(fake.requests).toHaveLength(0)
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
    expect(fake.requests).toHaveLength(0)
    expect(events).toHaveLength(0)
  })
})
