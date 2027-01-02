import { Context } from '@deepseek-ai/cordis'
import { cadScopes } from '@deepseek-ai/dsh-castudio-context'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolCastudio from '@deepseek-ai/dsh-tool-castudio'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { candidateChecks, connectionNotice, repeatedChange } from '../src/change-evidence.ts'

it('distinguishes measured seating area from a point, zero distance or an unresolved contact', () => {
  const check = (contactPatch?: object) => candidateChecks({ body_count: 2, coverage: { complete: true },
    interfaceSamples: [{ pair: [1, 2], status: 'touching', contactPatch }] }).join('')
  expect(check({ kind: 'face', areaMm2: 12 })).toContain('面接触 12 mm²')
  expect(check({ kind: 'point', areaMm2: null })).toContain('点接触，未证实面贴合')
  for (const patch of [undefined, { kind: 'face', areaMm2: 0 }, { kind: 'unknown', areaMm2: null }])
    expect(check(patch)).toContain('未证实面贴合')
})

it('does not substitute an unrelated measured pair for a missing target', () => {
  const report = { body_count: 4, coverage: { complete: true }, changes: { status: 'measured', after_only: { count: 1, samples: [{ index: 4 }] } },
    interfaceSamples: [{ pair: [1, 2], status: 'overlap', intersection_mm3: 3 }] }
  const cues = candidateChecks(report).join('')
  expect(cues).toContain('接口覆盖不足')
  expect(cues).not.toContain('[[1,2]]')
  expect(candidateChecks(report, { sourceHash: 'stale', bounds: [0, 0, 0, 2, 2, 2] }).join('')).toContain('选区未定位')
})

it.each(['unknown', 'measured'])('keeps both nested interfaces ahead of unrelated neighbors with %s changes', status => {
  const nested = (pair: number[], radiiMm: number[], axialOverlapMm = 5) => ({
    pair, status: 'overlap', intersection_mm3: 10, coaxialOverlap: { radiiMm, axialOverlapMm },
  })
  const changes = status === 'unknown' ? { status } : { status, after_only: { count: 3, samples: [{ index: 1 }, { index: 3 }, { index: 5 }] } }
  const samples = status === 'unknown' ? [{ pair: [7, 8], status: 'separated', kind: 'gap', distance_mm: 2 }]
    : [{ pair: [1, 8], status: 'separated', kind: 'lostContact', distance_mm: 2 }]
  const cues = candidateChecks({ body_count: 10, changes, connections: { samples }, coverage: { complete: true },
    interfaceSamples: [nested([1, 2], [1, 2], 6), nested([3, 4], [2, 1]), nested([5, 6], [1, 2]), nested([9, 10], [1, 2])] }).join('')
  expect(cues).toContain('同轴重合 5 mm')
  expect(cues).toContain('pairs=[[3,4],[5,6]]')
  expect(cues).not.toContain('[[7,8]]')
  if (status === 'unknown') expect(cues).toContain('跨版变化未知')
  else expect(cues).toContain('旧接口疑似脱开，核对本版 pairs=[[1,8]]')
})

it('shows new interface risks without treating every clearance as a defect', () => {
  const samples = [{ kind: 'lostContact', pair: [2, 4] }, { kind: 'gap', pair: [3, 5] }, { kind: 'newOverlap', pair: [5, 6] }]
  expect(connectionNotice({ samples }, false)).toContain('2 / 4 脱开, 5 / 6 新增相交')
  expect(connectionNotice({ samples: [samples[1]] }, true)).toBe('')
})

it('registers a complete review through cad_part without granting approval or guessing missing values', async () => {
  const ctx = new Context()
  const target = { id: 'p--part', partId: 'one', name: 'test', slug: 'part', revision: 'r1', dirty: false }
  const session = { id: 'chat1', header: { cwd: '' } }
  const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
  const scope = { project: 'p', target, reviewing: true, reviewProposal: { analysisId: 'a', rows: ['盖板 · 用户要求贯通'], images: [{ attachmentId: 'photo' }] } }
  cadScopes.set(session, scope as Parameters<typeof cadScopes.set>[1])
  const stub = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(target))
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(ToolCastudio, { url: 'http://127.0.0.1:4317' })
    const call = (constraints: object[]) => executeModelToolFixture(ctx, { agent, name: 'cad_part', callId: ToolCallId('review'),
      arguments: { action: 'propose_constraints', constraints }, signal: new AbortController().signal })
    const dimension = { kind: 'numeric', subject: '底板', attribute: '厚度', unit: 'mm' }
    const visual = { kind: 'reference', subject: '支架', attribute: '斜接底板', imageIndex: 1 }
    const result = await call([{ ...dimension, value: 8, tolerance: 0.1 }, { kind: 'keep', index: 1 },
      { ...visual, region: [5, 10, 30, 40] }, { kind: 'requirement', subject: '按钮', attribute: '位于左侧' }])
    expect(result.isError).not.toBeTruthy()
    expect(result.concludesTurn).toBe(true)
    expect(JSON.parse(result.content.map(b => b.type === 'text' ? b.text : '').join(''))).toEqual({
      analysisId: 'a', projectId: 'p', partId: 'one', revision: 'r1',
      proposedConstraints: ['底板 · 厚度 8 mm ±0.1 mm', '盖板 · 用户要求贯通', '【参考】支架 · 斜接底板【附图1 左上起 X5% Y10% W30% H40%】', '按钮 · 用户要求位于左侧'],
    })
    expect(scope.reviewing).toBe(true)
    const missing = await call([{ kind: 'keep' }])
    expect(missing.isError).toBe(true)
    expect(missing.concludesTurn).not.toBeTruthy()
    expect(missing.content[0]).toMatchObject({ text: expect.stringContaining('original 1-based index (1–1)') })
    const retained = await call([{ kind: 'keep', index: 1 }])
    expect(retained.content[0]).toMatchObject({ text: expect.stringContaining('盖板 · 用户要求贯通') })
    const proposed = { kind: 'requirement', subject: '盖板', attribute: '模型建议增加加强筋' }
    expect((await call([proposed])).content[0]).toMatchObject({ text: expect.stringContaining('Use reference') })
    expect((await call([{ ...proposed, kind: 'reference' }])).content[0]).toMatchObject({ text: expect.stringContaining('【参考】盖板 · 模型建议增加加强筋') })
    expect((await call([{ ...proposed, attribute: '允许先估算未标尺寸' }])).content[0]).toMatchObject({ text: expect.stringContaining('用户要求允许先估算未标尺寸') })
    const estimate = await call([{ ...dimension, value: 180, attribute: '厚度初估180mm' }])
    expect(estimate.content[0]).toMatchObject({ text: expect.stringContaining('厚度初估 180 mm') })
    // With the user's messages at hand, a requirement must quote them. The interpretation stays visible beside the quote.
    Object.assign(scope, { userWords: ['管顶和大梁齐平，盖板要贯通。'] })
    const level = { kind: 'requirement', subject: '长吊柱管顶', attribute: '与大梁顶面齐平，短角柱除外' }
    expect((await call([level])).content[0]).toMatchObject({ text: expect.stringContaining('quote') })
    expect((await call([visual])).isError).not.toBeTruthy()
    // One correction per turn. After that the row stays, but no longer claims to be the user's requirement.
    const invented = (await call([level, visual, { ...level, quote: '斜撑朝向一致' }]))
    expect(invented.isError).not.toBeTruthy()
    expect(JSON.stringify(invented.content).match(/【参考】长吊柱管顶 · 与大梁顶面齐平/g)).toHaveLength(2)
    expect(scope).not.toHaveProperty('paused', true)
    expect((await call([{ ...level, quote: '管顶和大梁齐平' }])).content[0]).toMatchObject({
      text: expect.stringContaining('长吊柱管顶 · 用户要求与大梁顶面齐平，短角柱除外（原话“管顶和大梁齐平”）') })
    expect((await call([{ kind: 'requirement', subject: '盖板', attribute: '要贯通', quote: '盖板要贯通' }])).content[0]).toMatchObject({
      text: expect.stringContaining('盖板 · 用户要求要贯通\"') })
    Object.assign(scope, { userWords: undefined })
    for (const bad of [dimension, { ...dimension, value: '8' }, { ...dimension, value: 8, unit: undefined },
      { ...visual, value: 2 }, { ...visual, imageIndex: 2 }, { ...visual, region: [80, 10, 30, 20] },
      { ...visual, attribute: '是否斜接？' }, { kind: 'keep', index: 2 },
      { kind: 'requirement', subject: '底板', attribute: '厚度 8 mm' }])
      expect(await call([visual, bad])).toMatchObject({ isError: true })
    const valid = await call([{ ...dimension, value: 0, comparison: '≥' }, { ...visual, imageIndex: undefined },
      visual, { ...dimension, attribute: '数量', value: 3, unit: 'count' }])
    expect(valid.content).toEqual([{ type: 'text', text: expect.stringContaining('底板 · 厚度 ≥ 0 mm') }])
    expect(valid.content[0]).toMatchObject({ text: expect.stringContaining('【附图1 左上起 X0% Y0% W100% H100%】') })
    expect((await call([])).isError).not.toBeTruthy()
    scope.reviewing = false
    expect((await call([visual])).isError).toBeTruthy()
  } finally {
    stub.mockRestore()
    await ctx.fiber.dispose()
  }
})

it.each([
  { args: { action: 'build', source: 'body.py', template: 'blank', sourceHash: 'a'.repeat(64) }, hint: 'complete Python in candidate' },
  { args: { action: 'build', source: 'body.py', sourceHash: 'a'.repeat(64) }, hint: 'Never reuse a STEP hash' },
  { args: { action: 'build', template: 'blank', candidate: 'size = 8' }, hint: '约束分析阶段只读', reviewing: true },
  { args: { action: 'build', candidate: 'size = 8' }, hint: '仅供查询', readOnly: true },
  { args: { action: 'propose_constraints', constraints: [{ kind: 'keep' }] }, hint: 'No prior rows', reviewing: true },
  { args: { action: 'propose_constraints', constraints: [], region: [10,10,20,30] }, hint: 'inside the corresponding reference row', reviewing: true },
  { args: { action: 'propose_constraints', constraints: [{ kind: 'requirement', subject: 'pad', attribute: 'flat', region: [0,0,10,10] }] },
    hint: 'Only reference takes imageIndex and region', reviewing: true },
])('narrows a repeated invalid request without writing or inferring intent ($hint)', async ({ args, hint, reviewing, readOnly }) => {
  const ctx = new Context()
  const session = { id: 'chat1', header: { cwd: '' } }
  const target = { id: 'p--part', partId: 'one', name: 'test', slug: 'part', revision: null, dirty: false }
  const restore = vi.fn(), restrict = vi.fn(() => restore)
  let release: (owner: object, event: { type: string }) => void
  const on = (_: string, hook: typeof release) => { release = hook; return vi.fn() }
  const agent = Object.assign({ session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>, {
    ctx: { tools: { restrict }, on },
  })
  cadScopes.set(session, { project: 'p', target, ...(readOnly && { intent: 'read_only' }),
    ...(reviewing && { reviewing, reviewProposal: { analysisId: 'analysis', rows: [], images: [] } }) })
  const stub = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(target))
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(ToolCastudio, { url: 'http://127.0.0.1:4317' })
    const call = () => executeModelToolFixture(ctx, { agent,
      name: 'cad_part', callId: ToolCallId('invalid'), arguments: args, signal: new AbortController().signal })
    expect((await call()).content[0]).toMatchObject({ text: expect.stringContaining(hint) })
    expect(restrict).not.toHaveBeenCalled()
    if (hint === 'No prior rows') {
      const success = await executeModelToolFixture(ctx, { agent, name: 'cad_part', callId: ToolCallId('valid'),
        arguments: { action: 'propose_constraints', constraints: [] }, signal: new AbortController().signal })
      expect(success.isError).toBeFalsy()
      expect((await call()).content[0]).toMatchObject({ text: expect.stringContaining(hint) })
      expect(restrict).not.toHaveBeenCalled()
    }
    expect((await call()).content[0]).toMatchObject({ text: expect.stringContaining('重复核对失败，已暂停') })
    expect(restrict).toHaveBeenCalledWith({ deny: ['cad_part'] })
    release!(session, { type: 'step/start' })
    expect(restore).toHaveBeenCalledOnce()
    expect(stub.mock.calls.every(([url]) => String(url).includes('/target?'))).toBe(true)
  } finally {
    stub.mockRestore()
    await ctx.fiber.dispose()
  }
})

it('pauses a repeated rejected check on the same datum and releases the next step mask', async () => {
  const ctx = new Context()
  const target = { id: 'p--part', partId: 'one', name: 'test', slug: 'part', revision: 'r1', dirty: false }
  const session = { id: 'chat1', header: { cwd: '' } }
  const requirement = '支架中心距（Y 轴） · 间距 36 mm'
  const restore = vi.fn(), restrict = vi.fn(() => restore)
  let nextEvent: (owner: object, event: {type: string}) => void
  const on = (_: string, hook: typeof nextEvent) => { nextEvent = hook; return vi.fn() }
  const agent = { session, ctx: { tools: { restrict }, on } } as unknown as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
  cadScopes.set(session, { project:'p', target, confirmed:[requirement] })
  const stub = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(target))
  try {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(ToolCastudio, { url: 'http://127.0.0.1:4317' })
    const call = (run: string) => executeModelToolFixture(ctx, { agent, name: 'cad_part', callId: ToolCallId('measure'),
      arguments: { action: 'inspect', run, stepPath: 'cad.step', checks: JSON.stringify([
        { kind: 'axis_distance', a: 4, b: 5, target: 36, requirement }]) }, signal: new AbortController().signal })
    expect((await call('b1')).isError).toBe(true)
    expect((await call('b2')).isError).toBe(true)
    expect(restrict).not.toHaveBeenCalled()
    expect((await call('b2')).content[0]).toMatchObject({ text: expect.stringContaining('重复核对失败，已暂停') })
    expect(restrict).toHaveBeenCalledWith({ deny: ['cad_part'] })
    nextEvent!({}, { type:'step/start' })
    expect(restore).not.toHaveBeenCalled()
    nextEvent!(session, { type:'turn/end' })
    expect(restore).toHaveBeenCalledOnce()
    expect(stub.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  } finally {
    stub.mockRestore()
    await ctx.fiber.dispose()
  }
})

it('measures the picked body family ahead of a touching rail even in a truncated report', () => {
  const rail = { center: [15, 0, -1], size: [40, 4, 2] }
  const posts = [0, 12, 24].map(x => ({ center: [x, 0, 10], size: [4, 4, 20] }))
  const samples = [rail, { ...rail, center: [15, 25, -1] }, ...posts]
  const changes = { status: 'measured', before_only: { count: 35, samples } }
  const report = { baseline: { sha256: 'sample' }, changes }
  expect(repeatedChange(report, { sourceHash: 'sample', bounds: [-2, -2, 0, 2, 2, 20] })).toEqual({ kind: 'solids', outside: 2 })
  expect(repeatedChange(report, { sourceHash: 'other', bounds: [-2, -2, 0, 2, 2, 20] })).toBeUndefined()
})

it.each(['single', 'decline', 'approve', 'revoked', 'unselected', 'same-axis', 'sampled'] as const)(
  'prevents an unreviewed expansion even on direct publication (%s)', async mode => {
    const ctx = new Context()
    const target = { id: 'p--part', partId: 'one', name: 'test', slug: 'part', revision: 'r1', dirty: false }
    const session = { id: 'chat1', header: { cwd: '' } }
    const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
    const sourceHash = 'a'.repeat(64), sha256 = 'b'.repeat(64)
    const stepPath = 'model.step', run = 'r2'
    const editRegion = { partId: 'one', revision: 'r1', sourceHash, bounds: [0, 0, 0, 12, 0, 20] }
    cadScopes.set(session, { project: 'p', target, ...(mode !== 'unselected' && { editRegion }) })
    const before = { center: [6, 4, 10], size: [12, 8, 20] }
    const hole = { center: [6, 4, 10], axis: [0, 1, 0], span_mm: 8, radius_mm: 1, inward: true }
    const holes = [hole, { ...hole, center: [6, 90, 10] }]
    const solids = [before, { ...before, center: [60, 4, 10] }]
    const one = mode === 'single' || mode === 'same-axis'
    let published = 0, questions = 0, measurements = 0
    const stub = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const route = new URL(String(url)).pathname
      if (route === '/api/projects/p/target') return Response.json(target)
      if (route === '/api/projects/p--part/builds/r2') return Response.json({
        id: run, state: 'succeeded', baseRevision: 'r1', artifacts: [{ path: stepPath, hash: sha256 }],
      })
      if (route === '/api/projects/p--part/change-evidence') {
        measurements++
        return Response.json({ run, stepPath, revision: 'r1', sha256, baseline: { sha256: sourceHash },
          contacts: [], body_count: one ? 1 : 2, changes: { status: 'measured', before_count: one ? 1 : 2,
            before_only: one ? { count: 1, samples: [before] } : { count: mode === 'sampled' ? 35 : 2, samples: solids },
            cylinders_removed: mode === 'same-axis' ? { count: 2, samples: holes } : { count: 0, samples: [] } } })
      }
      if (route === '/api/projects/p--part/builds/r2/publish') {
        published++
        return Response.json({ revision: 'r2', primarySource: 'design.py', path: 'builds/r2' })
      }
      throw new Error('Unexpected test request ' + route)
    })
    try {
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolExecutor)
      await ctx.plugin(ToolCastudio, { url: 'http://127.0.0.1:4317' })
      ctx.provide('userQuestions', Object.assign(Object.create(null), { ask: async () => {
        questions++
        if (mode === 'revoked') cadScopes.set(session, { project: 'p', target: null })
        return { answers: [{ id: 'cad-scope', selected: [mode === 'approve' || mode === 'revoked' ? '这些一起改' : '只改我选的地方'] }] }
      } }))
      const call = () => executeModelToolFixture(ctx, { agent, name: 'cad_part', callId: ToolCallId('p'),
        arguments: { action: 'publish', run }, signal: new AbortController().signal })
      const result = await call()
      const allowed = ['approve', 'single', 'unselected'].includes(mode)
      expect(!!result.isError).toBe(!allowed)
      if (mode === 'decline') expect((await call()).isError).toBeTruthy()
      expect(measurements).toBe(1)
      expect(questions).toBe(mode === 'unselected' || mode === 'single' ? 0 : 1)
      expect(published).toBe(allowed ? 1 : 0)
    } finally {
      stub.mockRestore()
      await ctx.fiber.dispose()
    }
  })
