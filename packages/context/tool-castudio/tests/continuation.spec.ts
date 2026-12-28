import { expect, it } from 'vitest'
import { ToolCallId, type ImageBlock } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { deliveryHandoff, observeCadResult } from '../src/continuation.ts'

const photo: ImageBlock['attachment'] = {
  attachmentId: ('sha256:' + 'a'.repeat(64)) as ImageBlock['attachment']['attachmentId'],
  width: 101, height: 80, bytes: 500, mediaType: 'image/png',
}

type Scope = Parameters<typeof observeCadResult>[0]

function settle(scope: Scope, args: { action: string; run?: string; intent?: string; endStage?: string },
  job: object, signal = new AbortController().signal) {
  const callId = ToolCallId(args.action)
  observeCadResult(scope, {
    name: 'cad_part', callId, rootCallId: callId, token: Symbol() as ToolExecutionToken, arguments: args, signal,
  }, { isError: false, content: [], value: { result: JSON.stringify(job) } })
}

it('keeps an abort through matching polls while recording progress for explicit resume', () => {
  const scope: Scope = { project: 'p', target: null, intent: 'work', simulationInput: { build: 'b1', published: false } }
  settle(scope, { action: 'build' }, { id: 'b1', state: 'running' })
  const status = { action: 'status', run: 'b1' }
  settle(scope, status, {}, AbortSignal.abort())
  settle(scope, status, { id: 'b1', state: 'running' })
  expect(scope.paused).toBe(true)
  expect(scope.pending?.run).toBe('b1')
  settle(scope, status, { id: 'b1', state: 'succeeded' })
  expect(scope.paused).toBe(true)
  settle(scope, { action: 'task', intent: 'work' }, {})
  expect(scope.paused).toBeFalsy()
  expect(scope.pending?.build).toBe('b1')
})

it.each([
  ['b1', { state: 'failed' }],
  ['b1', { state: 'succeeded', stale: true }],
  ['b1', { state: 'succeeded', staleInputs: ['source'] }],
  ['b2', { state: 'succeeded' }],
] as const)('keeps the inspect limit open for %s with %j', (run, job) => {
  const scope: Scope = { project: 'p', target: null, intent: 'work', endStage: 'inspect',
    simulationInput: { build: 'b1', published: false, succeeded: true } }
  settle(scope, { action: 'inspect', run }, { id: 'i1', ...job })
  settle(scope, { action: 'task', intent: 'work', endStage: 'inspect' }, {})
  expect(scope.pending).toMatchObject({ stage: '检查候选模型', build: 'b1' })
})

it('offers a view of a unique current STEP, never an assumed or stale file', () => {
  const scope: Parameters<typeof deliveryHandoff>[0] = {
    project: 'p', target: { id: 'p--a', name: 'Part', partId: 'a', slug: 'a', revision: 'r2', dirty: false },
    referenceImages: [photo], simulationInput: { build: 'b7', published: false },
  }
  const step = { path: 'out/曲面支撑.STP', hash: 'a'.repeat(64) }
  const pending = { stage: '核对', next: '', poll: 'status', run: 'b7' }
  const status = (artifacts: typeof step[], baseRevision = 'r2') => JSON.stringify({ id: 'b7', state: 'succeeded', artifacts, baseRevision })
  const check = (s: string) => deliveryHandoff(scope, pending, s)
  expect(check(status([step]))).toContain(JSON.stringify({ action: 'candidate_views', run: 'b7', stepPath: step.path }))
  expect(check(status([step, { ...step, path: 'out/b.step' }]))).toContain('多个 STEP')
  for (const s of [status([step], 'r1'), status([{ ...step, path: '../bad.step' }]), status([{ ...step, hash: '' }]), status([])])
    expect(check(s)).not.toContain('candidate_views')
  scope.intent = 'work'
  expect(check(status([step]))).toContain('candidate_views')
  delete scope.referenceImages
  scope.previousImages = [photo]
  expect(check(status([step]))).toBeUndefined()
})

it.each(['previousImages', 'referenceImages', 'confirmedImages'] as const)('scopes visual reminders for %s', (source) => {
  const scope: Parameters<typeof observeCadResult>[0] = { project: 'p', target: null, intent: 'work', [source]: [photo] }
  if (source === 'confirmedImages') scope.confirmed = ['附图1 左孔 · 直径 8 mm']
  for (const [action, id] of [['build', 'b1'], ['inspect', 'i1']] as const) {
    const callId = ToolCallId(action)
    observeCadResult(scope, {
      name: 'cad_part', callId, rootCallId: callId, token: Symbol() as ToolExecutionToken,
      arguments: action === 'build' ? { action } : { action, run: 'b1' }, signal: new AbortController().signal,
    }, { isError: false, content: [], value: { result: JSON.stringify({ id, state: 'succeeded' }) } })
    expect(scope.pending?.next).toContain(id)
    if (source === 'referenceImages') expect(scope.pending?.next).toContain('reference_image 和 candidate_views')
    else expect(scope.pending?.next).not.toMatch(/reference_image|candidate_views/)
  }
  expect(scope[source]).toEqual([photo])
})
