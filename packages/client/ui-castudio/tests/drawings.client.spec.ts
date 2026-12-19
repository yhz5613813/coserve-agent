// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CadDrawingRoom, drawingKey, type CadDrawing } from '../src/client/drawings.ts'
import type { CadResult } from '../src/client/turn-results.ts'

const origin = 'http://127.0.0.1:4317'
const first: CadResult = { kind: 'revision', request: 'one' }, second: CadResult = { kind: 'revision', request: 'two' }
const drawing = (version: number): CadDrawing => ({ part: { slug: 'default', name: 'PLATE' }, file: 'a.step', size: null, images: [], notes: [], loose: [], version })
let room: CadDrawingRoom

it('separates identical requests in different conversations', () => {
  expect(drawingKey('root',{...first,cacheScope:'A'},false)).not.toBe(drawingKey('root',{...first,cacheScope:'B'},false))
})
it('releases the queue when a ready renderer stops responding', async () => {
  room.draw('root',first,false)
  const renderer = await frame()
  renderer.say({type:'castudio:drawing-ready'})
  await vi.advanceTimersByTimeAsync(90001)
  expect(room.state.getSnapshot().rows[drawingKey('root', first, false)]).toEqual({error:'timeout'})
  expect(renderer.element.isConnected).toBe(false)
})

beforeEach(() => { vi.useFakeTimers(); room = new CadDrawingRoom(async id => `${origin}/?project=${id}`) })
afterEach(() => { room.dispose(); vi.useRealTimers() })

/** Waits for the frame and returns it with the requests posted to it. */
async function frame() {
  await vi.advanceTimersByTimeAsync(0)
  const element = document.querySelector('iframe')!
  const post = vi.spyOn(element.contentWindow!, 'postMessage').mockImplementation(() => {})
  const say = (data: object, from = origin) => { window.dispatchEvent(new MessageEvent('message', { data, origin: from, source: element.contentWindow })) }
  return { element, post, say, asked: () => post.mock.calls.map(([message]) => message as { id: number; source: CadResult }) }
}

it('draws one result at a time in a hidden frame and keeps the pictures', async () => {
  room.draw('root', first, false); room.draw('root', second, false); room.draw('root', first, false)
  const { element, say, asked } = await frame()
  expect(element.src).toBe(`${origin}/?project=root&view=drawings`)
  expect(element.style.visibility).toBe('hidden')
  say({ type: 'castudio:drawing-ready' })
  expect(asked().map(row => row.source)).toEqual([first])
  say({ type: 'castudio:drawn', id: asked()[0]!.id, drawing: drawing(4) })
  await vi.advanceTimersByTimeAsync(0)
  expect(asked().map(row => row.source)).toEqual([first, second])
  say({ type: 'castudio:drawn', id: asked()[1]!.id, error: '没有模型' })
  expect(room.state.getSnapshot().rows[drawingKey('root', first, false)]?.drawing?.version).toBe(4)
  expect(room.state.getSnapshot().rows[drawingKey('root', second, false)]?.error).toBe('没有模型')
  room.draw('root', first, false)
  expect(asked()).toHaveLength(2)
})

it('ignores messages of another origin', async () => {
  room.draw('root', first, false)
  const { say, asked } = await frame()
  say({ type: 'castudio:drawing-ready' }, 'http://evil.test')
  expect(asked()).toEqual([])
})

it('fails a drawing whose frame never becomes ready, draws again on request and closes when idle', async () => {
  room.draw('root', first, false)
  await frame()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(room.state.getSnapshot().rows[drawingKey('root', first, false)]?.error).toBe('timeout')
  expect(document.querySelector('iframe')).toBeNull()
  room.retry('root', first, false)
  const { say, asked } = await frame()
  say({ type: 'castudio:drawing-ready' })
  say({ type: 'castudio:drawn', id: asked()[0]!.id, drawing: drawing(1) })
  expect(document.querySelector('iframe')).not.toBeNull()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(document.querySelector('iframe')).toBeNull()
})
