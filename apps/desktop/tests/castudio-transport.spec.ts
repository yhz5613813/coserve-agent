import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { gzipSync } from 'node:zlib'
import { caStudioApiUrl, caStudioOrigin, caStudioProjectId, consumeCAStudioEvents, forwardCAStudioFrame, requestCAStudio } from '../src/castudio-transport.ts'
import type { CAStudioEvent } from '../src/castudio-protocol.ts'

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  })))
})

describe('CAStudio local transport', () => {
  it('keeps the frame on the studio authority and rejects foreign origins before forwarding', async () => {
    for (const request of [
      new Request('coserve-cad://foreign/api/projects'),
      new Request('coserve-cad://studio//foreign/api/projects'),
      new Request('coserve-cad://studio/api/projects', { headers: { origin: 'https://other.example' } }),
    ]) {
      expect((await forwardCAStudioFrame('http://127.0.0.1:1', request)).status).toBe(403)
    }
  })

  it('passes decoded resources and bodyless responses to Chromium without stale headers', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/204' || req.url === '/304') return res.writeHead(Number(req.url.slice(1))).end()
      const data = gzipSync('workbench')
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': data.length, 'set-cookie': 'private=1' })
      res.end(data)
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Missing test port')
    const frame = (path: string) => forwardCAStudioFrame(`http://127.0.0.1:${address.port}`, new Request('coserve-cad://studio/' + path))
    const asset = await frame('app.js')
    expect(await asset.text()).toBe('workbench')
    for (const key of ['content-encoding', 'content-length', 'set-cookie']) expect(asset.headers.has(key)).toBe(false)
    for (const status of [204, 304]) {
      const response = await frame(String(status))
      expect(response.status).toBe(status)
      expect(response.body).toBeNull()
    }
  })

  it('forwards frame uploads, preserves event cursors and cancels live streams', async () => {
    const closed = Promise.withResolvers<undefined>()
    const server = createServer(async (req, res) => {
      if (req.url === '/api/events') {
        res.on('close', () => closed.resolve(undefined))
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${req.headers['last-event-id']}\n\n`)
        return
      }
      const parts: Buffer[] = []
      for await (const part of req) parts.push(Buffer.from(part))
      res.end(JSON.stringify([req.method, req.url, req.headers.origin, req.headers.cookie, Buffer.concat(parts).toString()]))
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Missing test port')
    const origin = `http://127.0.0.1:${address.port}`
    const frame = 'coserve-cad://studio'
    const upload = await forwardCAStudioFrame(origin, new Request(frame + '/api/files?id=42', {
      method: 'POST', body: '图纸', headers: { origin: frame, cookie: 'private=1' },
    }))
    expect(await upload.json()).toEqual(['POST', '/api/files?id=42', origin, null, '图纸'])
    const controller = new AbortController()
    const events = await forwardCAStudioFrame(origin, new Request(frame + '/api/events', {
      signal: controller.signal, headers: { 'last-event-id': '42' },
    }))
    const reader = events.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: 42\n\n')
    controller.abort()
    await closed.promise
  })

  it('keeps renderer API paths on the configured loopback service', () => {
    const origin = caStudioOrigin('http://127.0.0.1:4317')
    expect(caStudioApiUrl(origin, '/api/projects/p/file?path=model.py').href).toBe(`${origin}/api/projects/p/file?path=model.py`)
    for (const value of ['https://example.com', 'http://127.0.0.1:4317/api', 'http://user@127.0.0.1:4317', 'file:///C:/']) {
      expect(() => caStudioOrigin(value)).toThrow()
    }
    for (const value of ['https://example.com/api/status', '//example.com/api/status', '/api/../outside', '/api/../../', '/api/\\outside']) {
      expect(() => caStudioApiUrl(origin, value)).toThrow()
    }
    expect(caStudioProjectId('design-123')).toBe('design-123')
    expect(() => caStudioProjectId('../design')).toThrow()
  })

  it('only sends native settings authorization to the two fixed POST endpoints', async () => {
    const received: (string | string[] | undefined)[] = []
    const server = createServer((request,response)=>{
      received.push(request.headers['x-studio-settings'])
      response.end()
    })
    servers.push(server)
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test port')
    const origin = 'http://127.0.0.1:'+address.port
    for (const action of ['detect','show-paths','browse','show-paths/extra']) {
      await requestCAStudio(origin,'/api/native-plugins/example/'+action+'?locale=zh','POST',{},'private')
    }
    expect(received).toEqual(['private','private',undefined,undefined])
  })

  it('preserves request bodies and reports real server failures without retrying mutations', async () => {
    const requests: string[] = []
    const server = createServer(async (request, response) => {
      const parts: Buffer[] = []
      for await (const part of request) parts.push(Buffer.from(part))
      requests.push(`${request.method} ${request.url} ${Buffer.concat(parts).toString()}`)
      response.setHeader('content-type', 'application/json')
      if (request.url === '/api/unavailable') {
        response.writeHead(503).end('offline')
        return
      }
      if (request.url === '/api/projects/p/prompt') {
        response.statusCode = 409
        response.end(JSON.stringify({ error: '项目正在执行' }))
      } else response.end(JSON.stringify({ ok: true }))
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Missing test port')
    const origin = `http://127.0.0.1:${address.port}`
    await expect(requestCAStudio(origin, '/api/settings', 'PUT', { model: 'test' })).resolves.toEqual({ ok: true })
    await expect(requestCAStudio(origin, '/api/projects/p/prompt', 'POST', { text: '设计支架' })).rejects.toThrow('409: 项目正在执行')
    expect(requests).toEqual(['PUT /api/settings {"model":"test"}', 'POST /api/projects/p/prompt {"text":"设计支架"}'])
    await expect(requestCAStudio(origin, '/api/unavailable')).rejects.toThrow('CAStudio HTTP 503')
  })

  it('decodes partial UTF-8 SSE frames in order and ignores heartbeats', async () => {
    const encoder = new TextEncoder()
    const bytes = encoder.encode(': connected\r\n\r\nid: 42\r\ndata: {"id":42,"type":"delta","data":{"text":"你好"}}\r\n\r\nid: 43\ndata: {"id":43,"type":"run_end","data":{}}\n\n')
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
      controller.close()
    } })
    const events: CAStudioEvent[] = []
    await consumeCAStudioEvents(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), event => events.push(event))
    expect(events).toEqual([
      { id: 42, type: 'delta', data: { text: '你好' } },
      { id: 43, type: 'run_end', data: {} },
    ])
  })

  it('does not accept an error page or malformed envelope as a connected project', async () => {
    await expect(consumeCAStudioEvents(new Response('not found', { status: 404 }), () => {})).rejects.toThrow('404')
    const response = new Response('data: {"id":"wrong","type":"delta","data":{}}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    await expect(consumeCAStudioEvents(response, () => {})).rejects.toThrow('Invalid CAStudio event')
  })
})
