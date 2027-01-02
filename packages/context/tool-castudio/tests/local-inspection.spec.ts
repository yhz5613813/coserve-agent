import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { cadScopes } from '@deepseek-ai/dsh-castudio-context'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as ToolCastudio from '@deepseek-ai/dsh-tool-castudio'

const run = '00000000-0000-4000-8000-000000000001'
const sourceHash = 'a'.repeat(64)
const baselineHash = 'b'.repeat(64)
const inspect = { action: 'inspect', stepPath: 'new.step', sourceHash }
const previous = { baselineStepPath: 'old.step', baselineHash: 'sha256:' + baselineHash }
const target = { id: 'p--plate', partId: 'part1', slug: 'plate', name: 'Plate', revision: null, dirty: false, draftWindows: [] }
let ctx: Context

afterEach(async () => {
  vi.unstubAllGlobals()
  await ctx.fiber.dispose()
})

async function fixture() {
  ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(ToolCastudio, { url: 'http://127.0.0.1:3000' })
  const session = { id: 'local', header: { cwd: '' } }
  cadScopes.set(session, { project: 'p', target: { ...target } })
  const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
  const posts: unknown[] = []
  const service = { reply: {} as object, accepted: undefined as object | undefined, reads: [] as string[] }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (new URL(url).pathname.endsWith('/target')) return Response.json(target)
    if (init.method === 'POST') {
      posts.push(JSON.parse(String(init.body)))
      if (service.accepted) return Response.json(service.accepted, { status: 202 })
    } else service.reads.push(url)
    return Response.json(service.reply)
  })
  const call = (args: Record<string, unknown>) => executeModelToolFixture(ctx, {
    agent, name: 'cad_part', callId: ToolCallId('inspect-local'), arguments: args, signal: new AbortController().signal,
  })
  return { call, posts, service, session }
}

it('returns a settled inspection immediately and pages the same evidence without repeating the job', async () => {
  const { call, posts, service } = await fixture()
  const source = { path: 'new.step', sha256: sourceHash, input_units: ['mm'] }
  const faces = Array.from({ length: 1264 }, (_, face) => ({ face, anchor: 'plane:'.repeat(35) }))
  const checks = [{ request: { role: 'protected', target: 10 }, status: 'fail' }]
  const summary = { material_valid: true, solid_count: 168, bodies: faces.slice(0, 168) }
  service.accepted = { id: run, state: 'queued', source }
  const job = { id: run, state: 'succeeded', source, stale: false, result: { source, summary, features: { faces, checks } } }
  service.reply = job
  async function read(args: Record<string, unknown>) {
    const [block] = (await call(args)).content
    if (block?.type !== 'text') throw new Error('Missing inspection result')
    expect(block.text.length).toBeLessThan(12000)
    return JSON.parse(block.text)
  }
  const first = await read(inspect)
  expect(service.reads[0]).toMatch(new RegExp('/cad-inspections/' + run + '[?]waitMs=8000$'))
  expect(first).toMatchObject({ id: run, state: 'succeeded', source, stale: false,
    localReview: { protected: [{ index: 0, status: 'fail' }] }, result: { features: { checks } },
    catalogPages: { faces: { total: 1264, nextOffset: 8 }, bodies: { total: 168, nextOffset: 8 } } })
  const middle = await read({ action: 'inspection', run, catalog: 'faces', offset: 600 })
  expect(middle.result.features.faces).toEqual(faces.slice(600, 632))
  expect(middle.catalogPages.faces.nextOffset).toBe(632)
  job.stale = true
  const last = await read({ action: 'inspection', run, catalog: 'bodies', offset: 164 })
  expect(last.result.summary.bodies).toEqual(summary.bodies.slice(164))
  expect(last.catalogPages.bodies.nextOffset).toBeUndefined()
  expect(last.localReview.protected[0].status).toBe('unknown')
  expect(posts).toHaveLength(1)
})

it('filters the entire cylinder catalog before paging and keeps original IDs and verdicts', async () => {
  const { call, posts, service } = await fixture()
  const cylinder = { diameterMm: 8, axis: 'z' }
  const query = { action: 'inspection', run, catalog: 'faces', cylinder }
  const face = { surface: 'GeomAbs_Cylinder', radius_mm: 4, axis: [0, 0, -1] }
  const hits = Array.from({ length: 33 }, (_, i) => ({ ...face, face: 100 + i }))
  const faces = [{ ...face, face: 0, surface: 'GeomAbs_Sphere' }, { ...face, face: 1, radius_mm: 8 },
    { ...face, face: 2, axis: [1, 0, 0] }, { ...face, face: 3, axis: undefined }, ...hits]
  const checks = [{ request: { role: 'target', target: 8 }, status: 'fail' }]
  const source = { path: 'new.step', sha256: sourceHash, input_units: ['mm'] }
  service.reply = { id: run, state: 'succeeded', source, stale: false,
    result: { source, summary: { material_valid: true }, features: { faces, checks } } }
  async function read(args: Record<string, unknown>) {
    const [block] = (await call(args)).content
    if (block?.type !== 'text') throw new Error('Missing inspection result')
    return JSON.parse(block.text)
  }
  const page = await read({ ...inspect, catalog: 'faces', cylinder })
  expect(page.result.features).toEqual({ faces: hits.slice(0, 32), checks })
  expect(page.catalogPages.faces).toEqual({ total: 33, unfilteredTotal: 37, offset: 0, nextOffset: 32, cylinder })
  expect((await read({ ...query, offset: 32 })).result.features.faces).toEqual(hits.slice(32))
  expect((await read({ ...query, cylinder: { axis: 'y' } })).result.features.faces).toEqual([])
  expect((await read({ ...query, cylinder: { diameterMm: 16 } })).result.features.faces).toEqual([faces[1]])
  for (const invalid of [{ cylinder: {} }, { cylinder: { diameterMm: 0 } }, { cylinder, catalog: 'bodies' }])
    expect((await call({ ...inspect, catalog: 'faces', ...invalid })).isError).toBe(true)
  expect(posts).toHaveLength(1)
})

it('restores only current host-issued rows before validating and submitting inspection checks', async () => {
  const { call, session, service, posts } = await fixture()
  const scope = cadScopes.get(session)!
  const row = '定位孔 · 直径 6 mm ±0.1 mm【轴过点 60,20,0】'
  scope.confirmed = ['【参考】位置', row, '安装孔 · 直径 6 mm']
  const source = { path: 'new.step', sha256: sourceHash, input_units: ['mm'] }
  service.reply = { id: run, state: 'succeeded', source, stale: false,
    result: { source, summary: { material_valid: true }, features: { faces: [], checks: [] } } }
  const [block] = (await call({ action: 'inspection', run })).content
  if (block?.type !== 'text') throw new Error('Missing inspection result')
  const refs = JSON.parse(block.text).requirementRefs
  expect(refs).toEqual([2, 3].map(rowNumber => ({ rowNumber, requirementRef: expect.any(String) })))
  const requirementRef = refs[0].requirementRef
  const current = service.reply
  service.reply = { ...current, stale: true, requirementRefs: refs }
  const [stale] = (await call({ action: 'inspection', run })).content
  if (stale?.type !== 'text') throw new Error('Missing stale inspection result')
  expect(JSON.parse(stale.text).requirementRefs).toBeUndefined()
  service.reply = current
  const check = { kind: 'diameter', a: 7, target: 6 }
  const submit = (fields: object) => call({ ...inspect, checks: JSON.stringify([{ ...check, ...fields }]) })
  expect((await submit({ requirementRef, binding: 'located', evidence: 'other' })).isError).toBe(false)
  expect((await submit({ requirement: row })).isError).toBe(false)
  expect(posts[0]).toEqual(posts[1])
  expect(posts[0]).toMatchObject({ checks: [{ ...check, evidence: row, toleranceSource: row, tolerance: 0.1, confirmed: true }] })
  for (const invalid of [{ requirementRef: 2 }, { requirementRef: '2' }, { requirementRef: requirementRef + 'x' },
    { requirementRef, requirement: row }, { requirementRef, target: 7 }, { requirementRef, kind: 'radius' }])
    expect((await submit(invalid)).isError).toBe(true)
  scope.confirmed[2] = '另一孔 · 直径 6 mm'
  expect((await submit({ requirementRef })).isError).toBe(true)
  delete scope.confirmed
  expect((await submit({ requirementRef })).isError).toBe(true)
  expect(posts).toHaveLength(2)
})

it('accepts a face page on the first inspect, without forcing another job', async () => {
  const { call, posts, service } = await fixture()
  const source = { path: 'new.step', sha256: sourceHash }
  const faces = Array.from({ length: 48 }, (_, face) => ({ face }))
  service.reply = { id: run, state: 'succeeded', source, stale: false, result: { source, summary: { material_valid: false }, features: { faces } } }
  const [block] = (await call({ ...inspect, catalog: 'faces', offset: 0 })).content
  if (block?.type !== 'text' || block.text.startsWith('Error')) throw new Error(JSON.stringify(block))
  expect(JSON.parse(block.text).result.features.faces).toEqual(faces.slice(0, 32))
  expect(posts).toHaveLength(1)
})

it('retains the accepted id when the optional read returns a different STEP or run', async () => {
  const { call, posts, service } = await fixture()
  const source = { path: 'new.step', sha256: sourceHash }
  service.accepted = { id: run, state: 'queued', source }
  service.reply = { id: run, state: 'running', source: { ...source, sha256: baselineHash } }
  const [block] = (await call(inspect)).content
  if (block?.type !== 'text') throw new Error('Missing inspection receipt')
  expect(JSON.parse(block.text)).toMatchObject({ ...service.accepted, next: expect.stringContaining('Do not resubmit') })
  expect(posts).toHaveLength(1)
})

it.each(['settled', 'polled', 'stale', 'wrong-path', 'wrong-build', 'explicit'] as const)(
  'reuses a verified face catalog only on this turn and candidate (%s)', async mode => {
    const { call, posts, service, session } = await fixture()
    const scope = cadScopes.get(session)!
    scope.simulationInput = { build: 'b1', published: false, succeeded: true }
    const source = { path: 'new.step', build: 'b1', sha256: sourceHash, input_units: ['mm'] }
    const complete = { id: run, state: 'succeeded', source, stale: mode === 'stale',
      result: { source, summary: { material_valid: true }, features: { faces: [{ face: 0 }], checks: [] } } }
    service.reply = mode === 'polled' ? { id: run, state: 'running', source } : complete
    const query = { action: 'inspect', run: 'b1', stepPath: 'new.step' }
    expect((await call(query)).isError).toBe(false)
    if (mode === 'polled') {
      service.reply = complete
      expect((await call({ action: 'inspection', run })).isError).toBe(false)
    }
    service.reply = { id: run, state: 'queued', source }
    const checks = JSON.stringify([{ kind: 'plane_distance', a: 0, b: 1 }])
    await call({ ...query, checks, ...(mode === 'wrong-path' && { stepPath: 'other.step' }),
      ...(mode === 'wrong-build' && { run: 'b2' }), ...(mode === 'explicit' && { sourceHash: baselineHash }) })
    expect(posts).toHaveLength(2)
    expect((posts.at(-1) as { expected_source_hash?: string }).expected_source_hash).toBe(
      mode === 'explicit' ? baselineHash : mode === 'settled' || mode === 'polled' ? sourceHash : undefined)
  })

it('keeps ordinary inspection unchanged', async () => {
  const { call, posts, service } = await fixture()
  service.reply = { id: run, state: 'queued' }
  expect((await call(inspect)).isError).toBe(false)
  expect(posts[0]).toEqual({ source: { path: 'new.step' }, expected_source_hash: sourceHash, checks: [] })
})

it.each([{}, { baselineRun: run }, { baselineRevision: run }])('pins a baseline with selectors %j', async selector => {
  const { call, posts, service } = await fixture()
  const checks = [{ role: 'protected', kind: 'radius', a: 1 }]
  service.reply = { id: run, state: 'queued', baseline: { sha256: baselineHash } }
  const result = await call({ ...inspect, ...previous, ...selector, checks: JSON.stringify(checks) })
  expect(result.isError, JSON.stringify(result.content)).toBe(false)
  expect(posts.at(-1)).toEqual({ source: { path: 'new.step' }, expected_source_hash: sourceHash, checks,
    baseline: { path: 'old.step', build: selector.baselineRun, revision: selector.baselineRevision }, expected_baseline_hash: baselineHash })
})

it('rejects incomplete or ambiguous references and a mismatched snapshot', async () => {
  const { call, posts, service } = await fixture()
  for (const patch of [{ baselineHash: '' }, { baselineStepPath: '../other.step' }, { baselineStepPath: 'parts/a.step' },
    { baselineRun: run, baselineRevision: run }, { checks: '[{"role":"ignore"}]' }])
    expect((await call({ ...inspect, ...previous, ...patch })).isError).toBe(true)
  expect(posts).toEqual([])
  service.reply = { id: run, state: 'queued', baseline: { sha256: sourceHash } }
  expect((await call({ ...inspect, ...previous })).isError).toBe(true)
})

it('separates judged checks from measurements and never verifies assembly alignment or stale differences', async () => {
  const { call, service } = await fixture()
  const summary = { material_valid: true, solid_count: 2 }
  const source = { sha256: sourceHash, input_units: ['mm'] }
  const baseline = { sha256: baselineHash, input_units: ['mm'], summary }
  const comparison = { status: 'succeeded', boolean_valid: true, volume_balance_valid: true,
    missing_volume_mm3: 0, missing_bbox_mm: null, excess_volume_mm3: 1, excess_bbox_mm: { min: [2, 0, 0], max: [3, 1, 1], size: [1, 1, 1] } }
  const checks = [{ request: { role: 'target', target: 6 }, status: 'pass' },
    { request: { role: 'protected', depths: [1, 3] }, status: 'fail' }, { request: { role: 'protected' }, status: 'unknown' }]
  const job = { id: run, source, baseline, state: 'succeeded', stale: false,
    result: { source, baseline, summary, comparison, features: { checks } } }
  async function poll() {
    service.reply = job
    const [block] = (await call({ action: 'inspection', run })).content
    if (block?.type !== 'text') throw new Error('No inspection result')
    return JSON.parse(block.text).localReview
  }
  expect(await poll()).toMatchObject({ target: [{ index: 0, status: 'pass' }],
    protected: [{ index: 1, status: 'fail' }, { index: 2, status: 'unknown' }],
    scope: expect.stringContaining('unverified'), material: { excess_mm3: 1, excess_bbox_mm: comparison.excess_bbox_mm } })
  baseline.input_units = ['inch']
  expect((await poll()).material).toContain('Unverified')
  baseline.input_units = ['mm']
  comparison.status = 'failed'
  expect((await poll()).material).toContain('Unverified')
  comparison.status = 'succeeded'
  job.stale = true
  expect(await poll()).toMatchObject({ target: [{ index: 0, status: 'unknown' }], material: expect.stringContaining('Unverified') })
})

it('keeps raw verdicts separate from unusable current geometry and a failed material comparison', async () => {
  const { call, service } = await fixture()
  const source = { sha256: sourceHash, input_units: ['mm'] }
  const summary = { material_valid: true, solid_count: 1 }
  const baseline = { sha256: baselineHash, input_units: ['mm'], summary }
  const checks = [{ request: { role: 'protected', target: 8 }, status: 'pass' }]
  const job = { id: run, state: 'succeeded', source, baseline, stale: false, staleInputs: [] as string[],
    result: { source, baseline, summary, features: { checks }, comparison: { status: 'failed' } } }
  service.reply = job
  async function review() {
    const [block] = (await call({ action: 'inspection', run })).content
    if (block?.type !== 'text') throw new Error('No inspection result')
    const value = JSON.parse(block.text)
    expect(value.result).toEqual(job.result)
    return value.localReview
  }
  expect(await review()).toMatchObject({ protected: [{ status: 'pass' }], material: expect.stringContaining('Unverified') })
  source.input_units.push('inch')
  expect(await review()).toMatchObject({ currentMeasurementsUsable: false, protected: [{ status: 'unknown' }] })
  source.input_units = ['mm']
  summary.material_valid = false
  expect((await review()).protected[0].status).toBe('unknown')
  summary.material_valid = true
  job.staleInputs = ['source']
  expect((await review()).protected[0].status).toBe('unknown')
})
