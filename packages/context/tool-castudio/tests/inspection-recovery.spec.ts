import { expect, it } from 'vitest'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { observeCadResult, progressHandoff, writeRecovery } from '../src/continuation.ts'

type Scope = Parameters<typeof observeCadResult>[0]
const source = { path: 'a.step', build: 'b1', sha256: 'a'.repeat(64) }
const baseline = { path: 'old.step', revision: 'r1', sha256: 'b'.repeat(64) }
const args = { action: 'inspect', run: source.build, stepPath: source.path, sourceHash: 'sha256:' + source.sha256,
  baselineStepPath: baseline.path, baselineRevision: baseline.revision, baselineHash: baseline.sha256 }
const poll = { action: 'inspection', run: 'i1' }

function settle(scope: Scope, input: { action: string; run: string; stepPath?: string }, job?: object) {
  const id = ToolCallId(input.action)
  observeCadResult(scope, {
    name: 'cad_part', callId: id, rootCallId: id, token: Symbol() as ToolExecutionToken,
    arguments: input, signal: new AbortController().signal,
  }, job ? { isError: false, content: [], value: { result: JSON.stringify(job) } }
    : { isError: true, content: [], error: { message: 'lost response' } }, input.action === 'inspect' ? writeRecovery('inspect', input.run) : 'read')
}

it('recovers a lost submission only from the same snapshots and carries the build through subsequent polls', () => {
  const scope: Scope = { project: 'p', target: null, intent: 'work' }
  settle(scope, args)
  const running = { id: 'i1', state: 'running', createdAt: new Date().toISOString(), source, baseline }
  for (const change of [{ id: 'other' }, { state: undefined }, { createdAt: new Date(0).toISOString() }, { source: { ...source, build: 'b2' } },
    { source: { ...source, path: 'b.step' } }, { source: { ...source, sha256: baseline.sha256 } },
    { baseline: undefined }, { baseline: { ...baseline, revision: 'r2' } }, { baseline: { ...baseline, sha256: source.sha256 } }]) {
    settle(scope, poll, { ...running, ...change })
    expect(scope.unknownWrites?.has('inspect')).toBe(true)
  }
  settle(scope, poll, running)
  expect(scope.unknownWrites?.size).toBe(0)
  expect(scope.pending).toMatchObject({ poll: 'inspection', run: 'i1', build: 'b1' })
  const result = { source, baseline, features: { checks: [{ request: { target: 8 }, status: 'pass' }] } }
  const completed = { ...running, state: 'succeeded', result, localReview: { material: 'Unverified' } }
  for (const change of [{ id: 'other' }, { result: { ...result, source: baseline } }, { result: { ...result, baseline: source } }]) {
    const wrong = { ...completed, ...change }
    expect(() => progressHandoff(scope.pending!, JSON.stringify(wrong))).toThrow('Unverified inspection')
    settle(scope, poll, wrong)
    expect(scope.pending?.run).toBe('i1')
  }
  settle(scope, poll, completed)
  expect(scope.pending?.next).toContain('材料差分未验证')
  expect(scope.pending?.next).not.toContain('inspectionRun=')
})

it('does not track a submission that snapped the wrong source digest', () => {
  const scope: Scope = { project: 'p', target: null, intent: 'work' }
  settle(scope, args, { id: 'i1', state: 'queued', source: { ...source, sha256: baseline.sha256 }, baseline })
  expect(scope.pending).toBeUndefined()
  expect(scope.unknownWrites?.has('inspect')).toBe(true)
})

it('pins the actual snapshot even when an ordinary inspection requested no source hash', () => {
  const scope: Scope = { project: 'p', target: null, intent: 'work' }
  const job = { id: 'i1', state: 'queued', source }
  settle(scope, { action: 'inspect', run: 'b1', stepPath: source.path }, job)
  expect(() => progressHandoff(scope.pending!, JSON.stringify({ ...job, source: { ...source, sha256: baseline.sha256 } }))).toThrow()
  settle(scope, poll, { ...job, state: 'succeeded', result: { source }, localReview: { currentMeasurementsUsable: false } })
  expect(scope.pending?.next).toContain('当前几何或单位未验证')
})
