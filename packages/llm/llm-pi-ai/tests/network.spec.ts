import { describe, expect, it, vi } from 'vitest'
import { checkModelEndpoint, modelFetch, networkFault } from '../src/network.ts'
import { discoverModels } from '../src/discovery.ts'

const lookup = vi.hoisted(() => vi.fn())
vi.mock('node:dns/promises', () => ({ lookup }))

describe('model transport', () => {
  it.each(['127.0.0.1', '[::1]', '10.0.0.8', '192.168.1.2', '172.31.0.1', '[::ffff:10.2.3.4]', '[fd00::5]'])(
    'allows private HTTP at %s', host => {
      expect(() => checkModelEndpoint(`http://${host}:8000/v1`)).not.toThrow()
    },
  )

  it('rejects mixed public and private DNS answers on HTTP only', async () => {
    lookup.mockResolvedValueOnce([{ address: '10.1.1.1', family: 4 }, { address: '203.0.113.2', family: 4 }])
    await expect(modelFetch('http://gateway.test')).rejects.toMatchObject({ cause: { message: expect.stringContaining('Use HTTPS') } })
    expect(() => checkModelEndpoint('https://gateway.test')).not.toThrow()
  })

  it('blocks public plaintext listing and image checks before reading stored credentials', async () => {
    const credentials = vi.fn()
    for (const options of [{}, { imageCheck: ['vision'] }]) {
      await expect(discoverModels({ baseURL: 'http://203.0.113.8/v1', ...options }, credentials)).rejects.toThrow('Use HTTPS')
    }
    expect(credentials).not.toHaveBeenCalled()
  })

  it('recognizes tunnel, timeout and certificate failures under a fetch error', () => {
    expect(networkFault(new Error('fetch failed', { cause: new Error('Proxy response (407) !== 200 when HTTP Tunneling') }))?.code).toBe('PROXY_AUTH')
    expect(networkFault(Object.assign(new Error(), { code: 'CERT_HAS_EXPIRED' }))?.code).toBe('TLS_CERTIFICATE')
    expect(networkFault(Object.assign(new Error(), { code: 'UND_ERR_CONNECT_TIMEOUT' }))?.code).toBe('TIMEOUT')
    expect(networkFault(new AggregateError([Object.assign(new Error(), { code: 'ETIMEDOUT' })]))?.code).toBe('TIMEOUT')
  })
})
