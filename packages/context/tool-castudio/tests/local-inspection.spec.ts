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
  const service = { reply: {} as object }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (new URL(url).pathname.endsWith('/target')) return Response.json(target)
    if (init.method === 'POST') posts.push(JSON.parse(String(init.body)))
    return Response.json(service.reply)
  })
  const call = (args: Record<string, unknown>) => executeModelToolFixture(ctx, {
    agent, name: 'cad_part', callId: ToolCallId('inspect-local'), arguments: args, signal: new AbortController().signal,
  })
  return { call, posts, service }
}

it('keeps ordinary inspection unchanged', async () => {
  const { call, posts, service } = await fixture()
  service.reply = { id: run, state: 'queued' }
  expect((await call(inspect)).isError).toBe(false)
  expect(posts[0]).toEqual({ source: { path: 'new.step' }, expected_source_hash: sourceHash, checks: [] })
})

it.each([{}, { baselineRun: run }, { baselineRevision: run }])('pins a baseline with selectors %j', async (selector) => {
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
    missing_volume_mm3: 0, missing_bbox_mm: null, excess_volume_mm3: 1,
    excess_bbox_mm: { min: [2, 0, 0], max: [3, 1, 1], size: [1, 1, 1] } }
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
