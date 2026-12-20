import { lookup } from 'node:dns/promises'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Agent, Dispatcher1Wrapper } from 'undici'
import { proxyRouteFor } from '@deepseek-ai/dsh-http-proxy'
import { LlmError } from '@deepseek-ai/dsh-llm'

/** Loopback, private-use (RFC 1918, unique-local), link-local and shared-address (RFC 6598) ranges: they stay inside one site or VPN. */
const PRIVATE = new BlockList()
for (const [network, prefix] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10]] as const) PRIVATE.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) PRIVATE.addSubnet(network, prefix, 'ipv6')

function requirePrivate(address: string, family: number): void {
  if (!PRIVATE.check(address, family === 4 ? 'ipv4' : 'ipv6')) {
    throw new LlmError('Use HTTPS for public model endpoints. Plain HTTP is limited to loopback and private networks.', 'INVALID_REQUEST')
  }
}

// Pass the checked answers directly to the socket. Resolving a second time would allow a different destination.
const privateLookup: LookupFunction = (host, options, done) => {
  void lookup(host, { ...options, all: true }).then(addresses => {
    for (const entry of addresses) requirePrivate(entry.address, entry.family)
    const first = addresses[0]
    if (!first) throw new Error('No addresses for model endpoint')
    return addresses
  }).then(addresses => {
    if (options.all) done(null, addresses)
    else done(null, addresses[0]!.address, addresses[0]!.family)
  }, error => done(error, '', 0))
}
// Node 24 fetch uses the v1 dispatcher contract even when the installed Agent is v2.
const privateAgent = new Dispatcher1Wrapper(new Agent({ connect: { lookup: privateLookup } }))

/** Validate literals before reading credentials. Hostnames are checked on the connection itself. */
export function checkModelEndpoint(endpoint: string | URL): void {
  const url = new URL(endpoint)
  if (url.protocol === 'https:') return
  if (url.protocol !== 'http:') throw new LlmError('Model endpoints require HTTP or HTTPS', 'INVALID_REQUEST')
  const host = url.hostname.replace(/^\[|\]$/gu, '')
  const family = isIP(host)
  if (family) requirePrivate(host, family)
  if (proxyRouteFor(url).proxied) {
    throw new LlmError('Plain HTTP model requests require a direct private connection. Use HTTPS or configure an approved proxy exception.', 'INVALID_REQUEST')
  }
}

/** Keep HTTPS on the shared proxy policy and prevent redirects from forwarding credentials to another endpoint. */
export const modelFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  checkModelEndpoint(url)
  const options = { ...init, redirect: 'error' as const, ...url.protocol === 'http:' ? { dispatcher: privateAgent } : {} }
  return fetch(input, options)
}

/** Identify transport failures without echoing URLs, proxy credentials or request headers. */
export function networkFault(error: unknown): { code: string; message: string } | undefined {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof AggregateError) {
      for (const nested of cause.errors) {
        const fault = networkFault(nested)
        if (fault) return fault
      }
    }
    if (cause instanceof LlmError && cause.code === 'INVALID_REQUEST') return { code: cause.code, message: cause.message }
    const code = 'code' in cause ? String(cause.code) : ''
    if (/Proxy response \(407\)/i.test(cause.message)) return { code: 'PROXY_AUTH', message: 'proxy authentication required (407)' }
    if (/Proxy response \(403\)/i.test(cause.message)) return { code: 'FORBIDDEN', message: 'proxy denied the connection (403)' }
    if (/CERT_|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(code)) {
      return { code: 'TLS_CERTIFICATE', message: 'TLS certificate verification failed, check the certificate and trusted roots' }
    }
    if (cause.name === 'TimeoutError' || /TIMEOUT|ETIMEDOUT/.test(code)) return { code: 'TIMEOUT', message: 'connection timed out' }
  }
  return undefined
}
