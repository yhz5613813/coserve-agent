import { describe, expect, it } from 'vitest'
import { cadResult, cadResultsDefinition, type CadResult } from '../src/client/turn-results.ts'

describe('cadResult', () => {
  it('names publications by the id CAStudio records for them', () => {
    expect(cadResult({ action: 'publish', run: 'run-1' }, 'call-1', '{}')).toEqual({ kind: 'revision', request: 'run-1' })
    expect(cadResult({ action: 'publish_parametric' }, 'call-1', '{}')).toEqual({ kind: 'revision', request: 'call-1' })
  })

  it('shows an analysis only once it succeeded and an inspection only with checks', () => {
    expect(cadResult({ action: 'structural_status', run: 's' }, 'c', '{"state": "running"}')).toBeNull()
    expect(cadResult({ action: 'structural_status', run: 's' }, 'c', '{"state": "succeeded"}')).toEqual({ kind: 'structural', request: 's' })
    expect(cadResult({ action: 'inspection', run: 'i' }, 'c', '{"state":"succeeded","checks":[]}')).toBeNull()
    expect(cadResult({ action: 'inspection', run: 'i' }, 'c', '{"state":"succeeded","checks":[{"status":"pass"')).toEqual({ kind: 'check', request: 'i' })
    expect(cadResult({ action: 'build' }, 'c', '{"state":"succeeded"}')).toBeNull()
  })
})

type Definition = typeof cadResultsDefinition
type Event = Parameters<Definition['match']>[0]
type State = ReturnType<Definition['start']>
const event = (type: string, data: object) => ({ type, seq: 1, time: 0, surfaces: ['append'], data }) as never as Event
const call = (callId: string, args: object | string, name = 'cad_part') =>
  event('tool/call', { turn: 3, step: 1, callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) })
const result = (callId: string, text: string, isError = false) =>
  event('tool/result', { turn: 3, step: 1, message: { role: 'tool', isError, source: { callId }, content: [{ type: 'text', text }] } })

/** Runs the events of one Turn through the Definition. */
function results(events: Event[]): readonly CadResult[] {
  const begin = event('turn/start', { turn: 3 })
  let state: State = cadResultsDefinition.start({} as never, { event: begin, id: '3', role: 'start' } as never, undefined as never)
  for (const row of events) state = cadResultsDefinition.update({ state } as never, { event: row, id: '3', role: 'update' } as never)
  return state.results
}

describe('cadResultsDefinition', () => {
  it('recovers published builds from status without duplicating a publish or promoting an unpublished candidate', () => {
    const status = call('s', { action: 'status', run: 'r' })
    const done = result('s', '{"id":"r","state":"succeeded","publishedRevision":"v2"}')
    expect(results([status, done])).toEqual([{ kind: 'revision', request: 'r' }])
    expect(results([call('p', { action: 'publish', run: 'r' }), result('p', '{}'), status, done])).toHaveLength(1)
    expect(results([status, result('s', '{"id":"r","state":"succeeded"}')])).toEqual([])
    expect(results([status, result('s', '{"id":"r","log":"publishedRevision"')])).toEqual([])
  })
  it('keeps the last publication of a Turn and remembers its first one', () => {
    expect(results([
      call('a', { action: 'publish', run: 'r1' }), result('a', '{}'),
      call('b', { action: 'publish', run: 'r2' }), result('b', '{}'),
      call('c', { action: 'publish', run: 'r3' }), result('c', '{}'),
    ])).toEqual([{ kind: 'revision', request: 'r3', since: 'r1' }])
  })

  it('ignores failed calls, other tools and unreadable arguments', () => {
    expect(results([
      call('a', { action: 'publish', run: 'r1' }), result('a', 'stale', true),
      call('b', { action: 'publish', run: 'r2' }, 'bash'), result('b', '{}'),
      call('c', '{"action":'), result('c', '{}'), result('unknown', '{}'),
    ])).toEqual([])
  })
})
