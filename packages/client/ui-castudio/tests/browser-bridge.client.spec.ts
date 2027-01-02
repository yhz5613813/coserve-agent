import { expect, it, onTestFinished, vi } from 'vitest'
import { createBrowserBridge } from '../src/client/browser-bridge.ts'

it('drops queued messages and errors after an event stream is replaced or closed', async () => {
  const sources: Source[] = []
  class Source {
    static CLOSED = 2
    readyState = 1
    onmessage?: (event: { data: string }) => void
    onerror?: () => void
    constructor() { sources.push(this) }
    close() { this.readyState = Source.CLOSED }
  }
  vi.stubGlobal('EventSource', Source)
  onTestFinished(() => { vi.unstubAllGlobals() })
  const bridge = createBrowserBridge(new URL('https://example.test/'))
  const receive = vi.fn()
  bridge.onEvent(receive)
  await bridge.subscribe('old', 'tab')
  await bridge.subscribe('new', 'tab')
  const event = { data: '{"id":1,"type":"changed"}' }
  sources[0]!.onmessage!(event)
  sources[0]!.onerror!()
  expect(receive).not.toHaveBeenCalled()
  sources[1]!.onmessage!(event)
  await bridge.unsubscribe('tab')
  sources[1]!.onmessage!(event)
  sources[1]!.onerror!()
  expect(receive).toHaveBeenCalledOnce()
})
