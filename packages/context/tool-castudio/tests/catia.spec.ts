import { Context } from '@deepseek-ai/cordis'
import { cadScopes } from '@deepseek-ai/dsh-castudio-context'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolCastudio from '@deepseek-ai/dsh-tool-castudio'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { afterEach, expect, it, vi } from 'vitest'

const stepPath = 'shaft.step'
const path = 'exports/CATPart/100/shaft.CATPart'
const create = { action: 'create', method: 'history', stepPath }
const actions = { action: 'actions', stepPath }
const provider = 'coserve-catia'
const parameters = { historyEdgeTolerance: 0.0001 }
const contexts: Context[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

async function fixture() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  const owner = await ctx.plugin(ToolCastudio, { url: 'http://127.0.0.1:4317' })
  const session = { id: 's', header: { cwd: '' } }
  const agent = { session } as NonNullable<Parameters<typeof executeModelToolFixture>[1]['agent']>
  const target = { id: 'p--shaft', partId: 'shaft', name: 'Shaft', slug: 'shaft', revision: 'r1', dirty: false, relationVersion: 1 }
  const live = { ...target }
  cadScopes.set(session, { project: 'p', target })
  const scope = cadScopes.get(session)!
  const row = { provider, source: true, format: 'CATPart', token: 'private-token', id: 'history',
    fields: [{ name: 'historyEdgeTolerance', initial: 0.0001 }] }
  const writes: object[] = []
  const save = vi.fn(() => Response.json({ path, method: 'history', historyWarning: 'snapshot unavailable' }, { status: 201 }))
  const interactive = vi.fn((_body: object) => Response.json({ windowId: 'w1' }))
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    switch (new URL(String(url)).pathname) {
      case '/api/native-plugins/coserve-catia':
        expect(init?.method).toBe('GET')
        return Response.json({ installed: true, enabled: true, version: '1', selected: { path: 'private' } })
      case '/api/projects/p/catia-tools':
        expect(init?.method).toBe('POST')
        return interactive(JSON.parse(String(init?.body)))
      case '/api/projects/p/target': return Response.json(live)
      case '/api/projects/p--shaft/native-export/catia-actions':
        return Response.json({ offers: [row, { ...row, id: 'rebuild-net' }, { ...row, provider: 'other', id: 'foreign' },
          { ...row, source: false, id: 'skeleton' }], warnings: ['check dimensions'] })
      case '/api/projects/p--shaft/native-export':
        writes.push(JSON.parse(String(init?.body)))
        return save()
      default: throw new Error('Unexpected request ' + url)
    }
  })
  const tool = (name: string) => async (args: Record<string, unknown>, fail = false) => {
    const result = await executeModelToolFixture(ctx, { agent, name, callId: ToolCallId('call'),
      arguments: args, signal: new AbortController().signal })
    const first = result.content[0]
    if (first?.type !== 'text') throw new Error('Missing tool feedback')
    expect(result.isError, first.text).toBe(fail)
    return first.text
  }
  return { ctx, owner, scope, live, call: tool('catpart_export'), visible: tool('catia_tools'), interactive, save, writes }
}

it('blocks native and visible writes when the selected part is a read-only reference', async () => {
  const { scope, call, visible } = await fixture()
  scope.references = [{ part: 'shaft', partId: 'shaft', revision: 'old' }]
  expect(await call(create, true)).toContain('remove that @ reference')
  expect(await visible({ action: 'create' }, true)).toContain('remove that @ reference')
  expect(fetch).not.toHaveBeenCalled()
})

it('checks plugin metadata without touching a CATIA instance or requiring a selected part', async () => {
  const { ctx, owner, scope, call, writes } = await fixture()
  scope.target = null
  expect(JSON.parse(await call({ action: 'status' }))).toEqual({ installed: true, enabled: true, version: '1' })
  for (const action of ['inspect', 'locate', 'rebuild']) await call({ action }, true)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(await call(actions, true)).toContain('写入目标')
  expect(writes).toEqual([])
  await owner.dispose()
  expect(ctx.tools.get('catpart_export')).toBeUndefined()
  expect(ctx.tools.get('catia_tools')).toBeUndefined()
})

it('uses only the offered operation and parameters once and reports the saved project copy', async () => {
  const { call, writes } = await fixture()
  expect(await call(create, true)).toContain('action=actions')
  const menu = await call(actions)
  expect(menu).not.toMatch(/private-token|foreign|skeleton|rebuild-net/)
  expect(JSON.parse(menu).operations).toEqual([{ ...create, parameters }])
  await call({ ...create, method: 'foreign' }, true)
  await call({ ...create, method: 'rebuild-net' }, true)
  await call({ ...create, stepPath: 'other.step' }, true)
  expect(JSON.parse(await call(create))).toMatchObject({ path, method: 'history', historyWarning: 'snapshot unavailable' })
  await call(create, true)
  expect(writes).toEqual([{ path: stepPath, provider, action: 'history', parameters, token: 'private-token',
    chatTarget: { sessionId: 's', partId: 'shaft', baseRevision: 'r1', version: 1 } }])
})

it('requires a clean and unchanged target, a fresh menu and permission for silent export', async () => {
  const { call, writes, live, scope } = await fixture()
  await call(actions)
  live.dirty = true
  await call(create, true)
  live.dirty = false
  live.relationVersion++
  await call(create, true)
  await call(actions)
  scope.intent = 'read_only'
  await call(create, true)
  scope.intent = 'work'
  scope.reviewing = true
  await call(create, true)
  scope.reviewing = false
  scope.endStage = 'no_publish'
  await call(create, true)
  delete scope.endStage
  await call({ action: 'rebuild', method: 'rebuild-net', stepPath }, true)
  expect(writes).toEqual([])
})

it('does not repeat a create after losing its response even if the model requests another menu', async () => {
  const { call, save, writes } = await fixture()
  await call(actions)
  save.mockImplementationOnce(() => { throw new Error('Disconnected') })
  expect(await call(create, true)).toContain('勿重复提交')
  await call(actions)
  expect(await call(create, true)).toContain('勿重复提交')
  expect(writes).toHaveLength(1)
})

const windowId = 'w1'
const pad = { action: 'pad', windowId, shape: 'rectangle', width: 30, height: 20, depth: 10 }
const pocket = { action: 'pocket', windowId, shape: 'circle', radius: 3, depth: 4, x: -1, y: 2, z: 10 }
const adjust = { action: 'adjust', windowId, featureId: 1, expectedDepth: 10, depth: 12 }

it('models in a separate visible instance with no project target, detaches and forgets the window', async () => {
  const { scope, visible, interactive, writes } = await fixture()
  scope.target = null
  interactive.mockImplementationOnce(() => Response.json({ connected: false }))
  expect(JSON.parse(await visible({ action: 'status' }))).toEqual({ connected: false })
  const sequence = [{ action: 'create' }, pad, pocket, { action: 'inspect', windowId }, adjust,
    { action: 'fit', windowId }, { action: 'release', windowId }]
  for (const args of sequence) expect(JSON.parse(await visible(args))).toEqual({ windowId })
  expect(await visible(pad, true)).toContain('status')
  expect(interactive.mock.calls.map(([body]) => body)).toEqual([{ sessionId: 's', action: 'status' },
    ...sequence.map(args => ({ sessionId: 's', ...args }))])
  expect(fetch).toHaveBeenCalledTimes(8)
  expect(writes).toEqual([])
})

const profile = [[0, 0], [10, 0], [10, 5, 5, 7], [0, 5]]
const sketch = { action: 'pad', windowId, shape: 'profile', plane: 'YZ', profile, depth: 3 }
const shaft = { action: 'shaft', windowId, profile, angle: 360 }
const hole = { action: 'hole', windowId, x: 0, y: -1, z: 2, diameter: 3 }
const savePart = { action: 'save', windowId, name: '零件 ٢_A-1' }

it('routes surface, edge and product requests by their respective window IDs', async () => {
  const { visible, interactive } = await fixture()
  const product = 'product-window'
  interactive.mockImplementationOnce(() => Response.json({ connected: true, windows: [{ windowId, kind: 'part' }, { windowId: product, kind: 'product' }] }))
  await visible({ action: 'status' })
  const points = [[0, 0, 0], [2, 3, 0], [5, 0, 0]]
  const commands = [
    { action: 'create_parameter', windowId, name: 'Thickness', unit: 'mm', value: 10 },
    { action: 'bind_parameter', windowId, parameterId: 1, featureId: 1, dimension: 'depth', expectedValue: 12 },
    { action: 'set_parameter', windowId, parameterId: 1, expectedValue: 10, value: 11 },
    { action: 'mirror', windowId, plane: 'YZ' },
    { action: 'rect_pattern', windowId, featureId: 2, axis: 'X', count: 3, spacing: 10, secondCount: 2, secondSpacing: 6 },
    { action: 'circular_pattern', windowId, featureId: 2, count: 6, angle: 60 },
    { action: 'adjust', windowId, featureId: 2, expectedRadius: 5, radius: 7 },
    { action: 'adjust', windowId, featureId: 3, expectedSpacing: 10, spacing: 12 },
    { action: 'surface_revolve', windowId, points, axis: 'X', angle: 90 },
    { action: 'surface_fill', windowId, points },
    { action: 'surface_offset', windowId, surfaceId: 1, distance: -3 },
    { action: 'surface_join', windowId, surfaceId: 2, otherSurfaceId: 3 },
    { action: 'surface_split', windowId, surfaceId: 2, plane: 'XY', offset: 0, side: -1 },
    { action: 'constrain', windowId: product, componentId: 1, constraintType: 'fix' },
    { action: 'constrain', windowId: product, componentId: 1, otherComponentId: 2, constraintType: 'offset', plane: 'XY', otherPlane: 'XY', distance: 10 },
    { action: 'edit_constraint', windowId: product, constraintId: 2, expectedDistance: 10, distance: 20 },
    { action: 'remove_constraint', windowId: product, constraintId: 2, constraintType: 'offset', expectedDistance: 20 },
    { action: 'surface_loft', windowId, sections: [points, points.map(([x, y]) => [x, y, 10])] },
    { action: 'surface_extrude', windowId, points, direction: [0, 0, 1], depth: 5 },
    { action: 'surface_move', windowId, surfaceId: 1, sectionIndex: 1, pointIndex: 2, expectedPoint: points[1], point: [2, 4, 0] },
    { action: 'fillet', windowId, edgeSet: 'recent', edgeIds: [2, 3], radius: 2 },
    { action: 'chamfer', windowId, edgeSet: 'fresh', edgeIds: [3], distance: 1 },
    { action: 'insert_component', windowId: product, partPath: 'exports/CATPart/interactive-abcd12/A.CATPart', position: [0, 0, 0], rotation: [0, 0, 90] },
    { action: 'save', name: 'Assembly', windowId: product },
  ]
  for (const args of commands) {
    interactive.mockImplementationOnce(() => Response.json({ windowId: args.windowId, path: 'exports/CATProduct/interactive-test/Assembly.CATProduct' }))
    await visible(args)
    expect(interactive).toHaveBeenLastCalledWith({ ...args, sessionId: 's' })
  }
  await visible({ action: 'release', windowId })
  await visible(pad, true)
  interactive.mockImplementationOnce(() => Response.json({ windowId: product }))
  await visible({ action: 'inspect', windowId: product })
})

it('forwards numeric profile rows, sketch axes, native features, single-dimension changes and views', async () => {
  const { visible, interactive, scope } = await fixture()
  scope.target = null
  const polygon = Array.from({ length: 128 }, (_, i) => [Math.cos(i * Math.PI / 64), Math.sin(i * Math.PI / 64)])
  const sequence = [
    { action: 'status' }, sketch, { ...sketch, action: 'pocket', plane: 'ZX', x: -2, y: 5, z: 0 },
    { ...sketch, plane: 'XY', profile: polygon }, { ...pad, plane: 'ZX' }, { ...pocket, plane: 'YZ' },
    shaft, hole, { ...hole, depth: 4 }, { action: 'adjust', windowId, featureId: 2, expectedAngle: 360, angle: 0.5 },
    { action: 'adjust', windowId, featureId: 3, expectedDiameter: 3, diameter: 4 },
    ...['front', 'back', 'left', 'right', 'top', 'bottom', 'isometric'].map(view => ({ action: 'view', windowId, view })),
  ]
  for (const args of sequence) await visible(args)
  expect(interactive.mock.calls.map(([body]) => body)).toEqual(sequence.map(args => ({ sessionId: 's', ...args })))
})

it('blocks malformed profiles, incompatible feature parameters and mixed adjustment pairs before dispatch', async () => {
  const { visible, interactive } = await fixture()
  await visible({ action: 'status' })
  for (const rows of [JSON.stringify(profile), [[0, 0], [1, 1]], Array(129).fill([1, 2]), [...profile, [0, 0]],
    [[0, 0], [2, 3, 1], [3, 4]], [[0, 0], [2, '3'], [3, 4]], [[0, 0], [1], [3, 4]]])
    await visible({ ...sketch, profile: rows }, true)
  for (const args of [
    { ...sketch, width: 1 }, { ...pad, profile }, { ...pad, plane: 'XZ' }, { ...shaft, plane: 'XY' },
    { ...shaft, x: 0 }, { ...shaft, shape: 'profile' }, { ...shaft, angle: 0 }, { ...shaft, angle: 361 },
    { action: 'shaft', windowId, profile }, { action: 'shaft', windowId, angle: 90 },
    { ...shaft, profile: [[0, 0], [1, -1], [2, 0]] }, { ...shaft, profile: [[0, 0], [1, 1, 2, -1], [3, 0]] },
    { ...hole, diameter: 0 }, { ...hole, depth: 0 }, { ...hole, plane: 'XY' }, { action: 'hole', windowId, x: 0, z: 0, diameter: 3 },
    { action: 'hole', windowId, x: 0, y: 1, z: 0 }, { ...adjust, diameter: 4 }, { ...adjust, expectedAngle: 90, angle: 60 },
    { action: 'adjust', windowId, featureId: 1, expectedAngle: 361, angle: 90 },
    { action: 'adjust', windowId, featureId: 1, expectedDiameter: 1, angle: 90 },
    { action: 'adjust', windowId, featureId: 1, expectedDiameter: 1 }, { action: 'adjust', windowId, featureId: 1 },
    { action: 'view', windowId }, { action: 'view', windowId, view: 'side' },
  ]) await visible(args, true)
  expect(interactive).toHaveBeenCalledTimes(1)
})

it('saves only simple stems and reports uncertain saves without issuing a second request', async () => {
  const { visible, interactive } = await fixture()
  await visible({ action: 'status' })
  for (const name of ['', ' name', 'name ', 'a/b', 'a\\b', 'name.CATPart', 'a:b', 'a\nb', 'x'.repeat(61)])
    await visible({ ...savePart, name }, true)
  await visible({ action: 'save', windowId }, true)
  expect(interactive).toHaveBeenCalledTimes(1)
  for (const name of [savePart.name, 'A', '轴'.repeat(60)]) {
    const path = 'parts/' + name + '.CATPart'
    interactive.mockImplementationOnce(() => Response.json({ windowId, path }))
    expect(JSON.parse(await visible({ ...savePart, name }))).toEqual({ windowId, path })
    expect(interactive).toHaveBeenLastCalledWith({ sessionId: 's', ...savePart, name })
  }
  expect(await visible(savePart, true)).toContain('勿重复保存')
  expect(interactive).toHaveBeenCalledTimes(5)
})

it('rejects invalid geometry, unexpected arguments and stale or missing window IDs before dispatch', async () => {
  const { visible, interactive } = await fixture()
  await visible(pad, true)
  await visible({ action: 'status' })
  for (const action of ['pad', 'pocket', 'shaft', 'hole', 'inspect', 'view', 'fit', 'adjust', 'save', 'release'])
    expect(await visible({ action }, true)).toContain('windowId')
  for (const args of [{ ...pad, windowId: 'other' }, { ...pad, width: 0 }, { ...pad, height: -1 }, { ...pad, radius: 2 },
    { ...pocket, radius: 0 }, { ...pocket, depth: -1 }, { ...adjust, expectedDepth: 0 }, { ...adjust, featureId: 1.5 },
    { ...adjust, featureId: 0 }, { action: 'adjust', windowId, featureId: 1, depth: 5 }, { action: 'create', windowId },
    { action: 'create', stepPath }, { action: 'inspect', windowId, sessionId: 'other' }]) await visible(args, true)
  expect(interactive).toHaveBeenCalledTimes(1)
})

it('keeps inspection available while CAD writes are paused or pending', async () => {
  const { scope, visible, interactive } = await fixture()
  scope.intent = 'read_only'
  await visible({ action: 'status' })
  await visible({ action: 'inspect', windowId })
  for (const args of [{ action: 'create' }, pad, pocket, shaft, hole, adjust, savePart,
    { action: 'remove_constraint', windowId, constraintId: 1, constraintType: 'fix' },
    { action: 'create_parameter', windowId, name: 'Height', unit: 'mm', value: 12 },
    { action: 'surface_offset', windowId, surfaceId: 1, distance: 2 },
    { action: 'view', windowId, view: 'top' }, { action: 'release', windowId }, { action: 'fit', windowId }])
    await visible(args, true)
  scope.intent = 'work'
  scope.pending = { stage: '构建', poll: 'status', next: '等待' }
  await visible(pad, true)
  scope.pending = { stage: '核对参数化修改', next: '核对单元' }
  expect(await visible(pad, true)).toContain('核对单元')
  delete scope.pending
  scope.paused = true
  await visible(pad, true)
  expect(interactive).toHaveBeenCalledTimes(2)
})

it('guides recovery for lost, refused and mismatched responses without another write', async () => {
  const { visible, interactive } = await fixture()
  await visible({ action: 'status' })
  interactive.mockImplementationOnce(() => { throw new Error('Disconnected') })
  expect(await visible(pad, true)).toContain('勿重复提交')
  interactive.mockImplementationOnce(() => Response.json({ error: 'Depth changed' }, { status: 409 }))
  expect(await visible(adjust, true)).toMatch(/inspect.*Depth changed/)
  interactive.mockImplementationOnce(() => Response.json({ windowId: 'other' }))
  expect(await visible({ action: 'inspect', windowId }, true)).toContain('不匹配')
  expect(interactive).toHaveBeenCalledTimes(4)
})
