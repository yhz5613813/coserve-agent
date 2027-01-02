import { afterEach, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'
import { textEvents } from './mock-server.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function startStream(model = 'model', history = 0, contentType = 'text/event-stream; charset=utf-8', stallHeaders?: { timeoutMs: number }) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const ready = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
  const cancel = vi.fn()
  const response = new ReadableStream<Uint8Array>({
    pull(controller) { ready.resolve(controller) },
    cancel,
  }, { highWaterMark: 0 })
  const started = Promise.withResolvers<AbortSignal>()
  vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init: RequestInit) => {
    if (stallHeaders) {
      const signal = init.signal!
      started.resolve(signal)
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(signal.reason instanceof Error ? signal.reason : new Error('Request aborted'))
        }, { once: true })
      })
    }
    return new Response(response, { headers: contentType ? { 'content-type': contentType } : {} })
  }))
  const caller = new AbortController()
  const adapter = new PiAiAdapter({
    profiles: () => resolveProfiles({
      gateway: {
        api: 'openai-completions', baseURL: 'https://gateway.invalid/v1', streamIdleTimeoutMs: 300_000,
        ...stallHeaders,
        models: [{ id: model, contextWindow: 131072, maxTokens: 1024 }],
      },
    }),
    resolveApiKey: async () => 'fixture',
    auth: memoryAuth(),
  })
  async function drain() {
    const chunks = []
    const messages = Array.from({ length: history }, (_, i) => createUserMessage({
      content: [{ type: 'text', text: String(i) + ' Move the selected bracket. '.repeat(100) }],
      source: { kind: 'model', provider: 'gateway', model },
    }))
    for await (const chunk of adapter.stream({ provider: 'gateway', model, messages, signal: caller.signal })) chunks.push(chunk)
    return chunks
  }
  return { started: started.promise, ready: ready.promise, result: drain(), cancel, caller }
}

it.each([30_000, 600_000])('bounds silence before headers with SDK timeout %i and one request', async (timeoutMs) => {
  const { result, started } = startStream('model', 64, undefined, { timeoutMs })
  const signal = await started
  const outcome = result.catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(Math.min(timeoutMs, 300_000) - 1)
  expect(signal.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(signal.aborted).toBe(true)
  if (timeoutMs < 300_000) {
    expect((await result).at(-1)).toMatchObject({ type: 'finish', reason: { failure: { code: 'TIMEOUT' } } })
  } else {
    expect(await outcome).toMatchObject({ code: 'TIMEOUT' })
  }
  expect(fetch).toHaveBeenCalledOnce()
})

it('cancels a pending body read immediately even when fetch ignores the caller signal', async () => {
  const { ready, result, caller, cancel } = startStream()
  await ready
  caller.abort()
  await vi.advanceTimersByTimeAsync(0)
  expect(cancel).toHaveBeenCalledOnce()
  expect((await result).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
})

it.each([
  ['model', 0, undefined],
  ['Muse-Glimmer-1.5-30B-oQ4e', 64, undefined],
  ['model', 64, ''],
  ['model', 64, 'application/octet-stream'],
] as const)(
  'keeps %s live through SSE heartbeats and split frames (history %i, MIME %s)', async (model, history, contentType) => {
    const { ready, result } = startStream(model, history, contentType)
    const body = await ready
    const completed = expect(result).resolves.toContainEqual({ type: 'text-delta', index: 0, text: 'hello' })
    for (const part of [': heartbeat\n\n', 'data: ', textEvents.join('\n\ndata: ') + '\n\n']) {
      await vi.advanceTimersByTimeAsync(200_000)
      body.enqueue(Buffer.from(part))
    }
    body.close()
    await completed
  })

it('still expires a silent provider one idle interval after the last nonempty bytes', async () => {
  const { ready, result, cancel } = startStream()
  const body = await ready
  const expired = expect(result).rejects.toMatchObject({ code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 300000ms' })
  await vi.advanceTimersByTimeAsync(200_000)
  body.enqueue(Buffer.from(': ping\n\n'))
  await vi.advanceTimersByTimeAsync(200_000)
  body.enqueue(new Uint8Array())
  await vi.advanceTimersByTimeAsync(99_999)
  expect(cancel).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await expired
  expect(cancel).toHaveBeenCalledOnce()
})
