import { describe, expect, it } from 'vitest'
import { cadResult, cadResultsDefinition } from '../src/client/turn-results.ts'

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
function results(events: Event[]): State['results'] {
  const begin = event('turn/start', { turn: 3 })
  let state: State = cadResultsDefinition.start({} as never, { event: begin, id: '3', role: 'start' } as never, undefined as never)
  for (const row of events) state = cadResultsDefinition.update({ state } as never, { event: row, id: '3', role: 'update' } as never)
  return state.results
}

describe('cadResultsDefinition', () => {
  const crop = { action: 'reference_image', imageSource: 'confirmed', imageIndex: 2, region: [10, 15, 40, 30] }
  const camera = { position: [0, 0, 50], target: [0, 0, 0], up: [0, 1, 0], height: 10 }
  const model = { action: 'candidate_views', viewSet: 'detail', stepPath: 'model.step', camera: JSON.stringify(camera) }
  const report = { viewSet: 'detail', stepPath: model.stepPath, camera, views: { order: 'single', layout: ['detail'] } }
  const image = { attachmentId: 'inline-image', mediaType: 'image/png', access: 'inline-only', width: 200, height: 150 }
  const photographed = (callId: string, data: object, overrides = {}, turn = 3) =>
    event('tool/result', { turn, message: { role: 'tool', source: { callId }, content: [
      { type: 'text', text: JSON.stringify(data) }, { type: 'image', attachment: image },
    ], ...overrides } })

  it('identifies each close-up independently by its call even when results arrive in reverse order', () => {
    const perspective = { position: camera.position, target: camera.target, up: camera.up, viewAngle: 45 }
    const rows = results([
      call('crop', crop), call('build', { ...model, run: 'r1' }), call('saved', { ...model, camera: JSON.stringify(perspective) }),
      photographed('saved', { ...report, revision: 'v2', camera: perspective }),
      photographed('build', { ...report, run: 'r1' }), photographed('crop', crop),
    ])
    expect(rows).toEqual([
      { kind: 'detail', request: 'saved', image, origin: { source: 'published', version: 'v2', perspective: true } },
      { kind: 'detail', request: 'build', image, origin: { source: 'candidate', version: 'r1', perspective: false } },
      { kind: 'detail', request: 'crop', image, origin: { source: 'confirmed', index: 2 } },
    ])
  })

  it('keeps previous and current crops distinct at the same index and rejects a mismatched source', () => {
    const previous = { ...crop, imageSource: 'previous' }
    const current = { ...crop, imageSource: 'current' }
    expect(results([
      call('old', previous), call('new', current), call('wrong', previous),
      photographed('wrong', current), photographed('new', current), photographed('old', previous),
    ])).toEqual([
      { kind: 'detail', request: 'new', image, origin: { source: 'current', index: 2 } },
      { kind: 'detail', request: 'old', image, origin: { source: 'previous', index: 2 } },
    ])
  })

  it('keeps a lone crop without borrowing another turn, failed view, whole image or misleading metadata', () => {
    const current = { ...crop, imageSource: 'current' }
    expect(results([
      call('a', current), photographed('a', current, {}, 4), photographed('a', crop),
      photographed('a', current, { role: 'user' }), photographed('a', current, { isError: true }),
      result('a', JSON.stringify(current)), call('whole', { ...current, region: undefined }), photographed('whole', current),
      call('b', model), photographed('b', { ...report, run: 'other' }), photographed('b', { ...report, revision: 'rev', views: null }),
      call('p', { ...model, viewSet: 'primary' }), photographed('p', { ...report, revision: 'rev' }),
      call('valid', current), photographed('valid', current),
    ])).toEqual([{ kind: 'detail', request: 'valid', image, origin: { source: 'current', index: 2 } }])
    expect(results([photographed('valid', current)])).toEqual([])
  })

  it('retains each successful reference with its own image or text-only fallback alongside publications', () => {
    const image = { attachmentId: 'test-view', mediaType: 'image/png', width: 1600, height: 1200 }
    const args = { action: 'reference_file', attachmentIndex: 1 }
    const text = JSON.stringify({ format: 'STEP', geometry: { topology: { face_count: 20 },
      inferences: { bore_candidate_groups: [0] } } })
    expect(results([
      call('a', args, 'studio__cad_part'), call('b', { ...args, attachmentIndex: 2 }),
      call('c', args), result('c', 'failed', true),
      event('tool/result', { turn: 3, step: 1, message: { role: 'tool', source: { callId: 'a' },
        content: [{ type: 'text', text }, { type: 'image', attachment: image }] } }),
      result('b', '{"geometry":'), call('p', { action: 'publish', run: 'r' }), result('p', '{}'),
    ])).toEqual([
      { kind: 'reference', request: 'a', index: 1, report: { format: 'STEP', faces: 20, warnings: [], truncated: false, viewWarning: false }, image },
      { kind: 'reference', request: 'b', index: 2, report: null },
      { kind: 'revision', request: 'r' },
    ])
  })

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
