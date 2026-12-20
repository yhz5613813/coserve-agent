import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { WebSocket, WebSocketServer } from 'ws'
import { expect, it } from 'vitest'
import { editorSockets } from '../src/castudio-socket.ts'
import { forwardCAStudioFrame } from '../src/castudio-transport.ts'

it('carries editor commands and replies through the desktop scheme and releases the worker socket', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test port')
  const origin = `http://127.0.0.1:${address.port}`
  const bridge = editorSockets(origin)
  const connected = once(server, 'connection')
  server.on('connection', socket => socket.on('message', data => socket.send(data.toString())))
  try {
    const script = await readFile(new URL('../../../castudio/resources/castudio-runtime/castudio_runtime/editor/webui/desktop-socket.js', import.meta.url), 'utf8')
    const window = { WebSocket }
    const location = new URL('coserve-cad://studio/pm/sample/')
    const fetch = (target: URL, init: RequestInit) => forwardCAStudioFrame(origin, new Request(target, init), bridge.handle)
    runInNewContext(script, { window, location, URL, fetch, AbortController, TextDecoderStream })
    const client = new window.WebSocket('ws://studio/pm/sample/ws')
    const received = Promise.withResolvers<void>()
    const messages: string[] = []
    client.onopen = () => { client.send('图纸'); client.send('one\ntwo') }
    client.onmessage = event => {
      messages.push(String(event.data))
      if (messages.length === 2) received.resolve()
    }
    const [socket, request] = await connected
    expect(request.url).toBe('/pm/sample/ws')
    expect(request.headers.origin).toBe(origin)
    await received.promise
    expect(messages).toEqual(['图纸', 'one\ntwo'])
    const closed = once(socket, 'close')
    client.close()
    await closed
    expect((await fetch(new URL('coserve-cad://studio/api/private'), { headers: { 'x-cad-editor': '1' } })).status).toBe(403)
  } finally {
    bridge.dispose()
    for (const socket of server.clients) socket.terminate()
    server.close()
  }
})
