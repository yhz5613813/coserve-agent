import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'

/** The editor speaks JSON over a WebSocket. Chromium cannot upgrade a custom protocol request.
 * Keep the socket in the main process and carry its messages over a per-frame response stream.
 */
export function editorSockets(origin: string) {
  const sockets = new Map<string, { path: string; socket: WebSocket }>()
  async function handle(request: Request, path: string): Promise<Response> {
    if (!/^\/pm\/[a-z0-9-]{1,80}\/ws$/.test(path) || request.headers.get('x-cad-editor') !== '1') {
      return new Response(null, { status: 403 })
    }
    const key = request.headers.get('x-cad-session')
    if (key) {
      const entry = sockets.get(key)
      if (!entry || entry.path !== path) return new Response(null, { status: 404 })
      if (request.method === 'DELETE') entry.socket.terminate()
      else if (request.method === 'POST') {
        const message = await request.text()
        if (entry.socket.readyState !== WebSocket.OPEN) return new Response(null, { status: 409 })
        entry.socket.send(message)
      } else return new Response(null, { status: 405 })
      return new Response(null, { status: 204 })
    }
    if (request.method !== 'GET') return new Response(null, { status: 405 })
    request.signal.throwIfAborted()
    const target = new URL(path, origin)
    target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(target, { origin, agent: false, handshakeTimeout: 15_000 })
    const id = randomUUID()
    sockets.set(id, { path, socket })
    const stop = () => socket.terminate()
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        request.signal.addEventListener('abort', stop, { once: true })
        socket.once('open', () => controller.enqueue(encoder.encode(id + '\n')))
        socket.on('message', data => {
          if (socket.readyState === WebSocket.OPEN) controller.enqueue(encoder.encode(JSON.stringify(data.toString()) + '\n'))
        })
        socket.once('error', stop)
        socket.once('close', () => {
          request.signal.removeEventListener('abort', stop)
          if (sockets.delete(id)) controller.close()
        })
      },
      cancel() { sockets.delete(id); stop() },
    })
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } })
  }
  return { handle, dispose() { for (const entry of sockets.values()) entry.socket.terminate() } }
}
