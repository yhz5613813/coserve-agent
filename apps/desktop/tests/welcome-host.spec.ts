/** Native onboarding reuses authenticated Web RPC and never reads credential values. */
import { describe, expect, it, vi } from 'vitest'
import { connectDesktopWelcome } from '../src/welcome-backend.ts'

function transport(preference?: string) {
  const keys = new Map<string, string>()
  const providers: Record<string, { apiKeyEnv: string }> = {}
  const directory = { ns: 'llm-pi-ai', revision: 0, value: { providers, profiles: { example: { apiKeyEnv: 'EXAMPLE_API_KEY' } } } }
  const namespaces = [
    { ns: 'llm-deepseek', value: { apiKeyEnv: 'CUSTOM_DEEPSEEK_KEY' } },
    directory,
    { ns: 'locale', value: preference === undefined ? {} : { preference } },
  ]
  const send = vi.fn<NonNullable<Parameters<typeof connectDesktopWelcome>[2]>>(async (_input, init) => {
    const { rpcId, method, payload } = JSON.parse(init!.body as string) as {
      rpcId: string
      method: string
      payload: { args: { ref: string; value: string; refs: string[]; expectedRevision: number; ns: string; ops: [{ path: [string, string]; value: { apiKeyEnv: string } }] } }
    }
    let value: unknown
    if (method === 'account/getState') value = { links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' }, status: 'signed-out', attempt: null }
    else if (method === 'settings/describe') value = { namespaces }
    else if (method === 'settings/mutate') {
      const args = payload.args
      expect(args.ns).toBe('llm-pi-ai')
      expect(args.expectedRevision).toBe(directory.revision)
      const [op] = args.ops
      expect(op.path[0]).toBe('providers')
      providers[op.path[1]] = op.value
      directory.revision++
      value = directory
    } else if (method === 'llm/listConfigurableProviders') value = [
      { settingsNs: 'llm-pi-ai', settingsPath: ['profiles', 'example'] },
      ...Object.keys(providers).map(id => ({ settingsNs: 'llm-pi-ai', settingsPath: ['providers', id] })),
    ]
    else if (method === 'productAnalytics/enabled') value = true
    else if (method === 'productAnalytics/report') value = undefined
    else if (method === 'llm/discoverModels') value = [{ id: 'chat' }]
    else if (method === 'credentials/set') keys.set(payload.args.ref, payload.args.value)
    else value = Object.fromEntries(payload.args.refs.map(ref => [ref, { configured: keys.has(ref), writable: true }]))
    return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
  })
  return { send, keys, namespaces, providers }
}

const url = 'http://127.0.0.1:19387/'
const cookie = 'dsh-auth-fixture=signed'
const profile = { api: 'openai-completions', baseURL: 'https://gateway.test/v1', model: 'chat' } as const

describe('desktop welcome Web operations', () => {
  it.each(['openai-completions', 'openai-responses', 'anthropic-messages'] as const)('writes %s without replacing a legacy key', async api => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.analyticsEnabled()).toBe(true)
    host.keys.set('CUSTOM_DEEPSEEK_KEY', 'existing')
    expect(await backend.read()).toMatchObject({ hasApiKey: true })
    expect(await backend.save('sk-example', { ...profile, api })).toEqual({ ok: true })
    const ref = 'CUSTOM_' + api.toUpperCase().replaceAll('-', '_') + '_API_KEY'
    expect(host.keys.get('CUSTOM_DEEPSEEK_KEY')).toBe('existing')
    expect(host.keys.get(ref)).toBe('sk-example')
    expect(host.providers['custom-' + api]).toEqual({ api, apiKeyEnv: ref, baseURL: profile.baseURL, models: [{ id: 'chat' }] })
    for (const [, init] of host.send.mock.calls) {
      const rpc = JSON.parse(String(init?.body))
      if (rpc.method !== 'credentials/set') expect(init?.body).not.toContain('sk-example')
    }
    expect(await backend.read()).toEqual({ loggedIn: false, hasApiKey: true, writable: true, localePreference: null })
    for (const [input, init] of host.send.mock.calls) {
      expect(input).toMatch(/^http:\/\/127\.0\.0\.1:19387\/api\//u)
      expect(init).toMatchObject({ redirect: 'error', headers: { cookie } })
      expect(init).not.toHaveProperty('credentials')
    }
  })

  it('keeps native setup open when the saved key cannot complete a chat', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, async (input, init) => {
      const { rpcId, payload } = JSON.parse(String(init?.body))
      if (payload.args.request?.chatCheck) {
        expect(payload.args.request).toEqual({ provider: 'custom-openai-completions', chatCheck: true })
        expect(host.keys.get('CUSTOM_OPENAI_COMPLETIONS_API_KEY')).toBe('test')
        return Response.json({ type: 'server-response', rpcId, result: { ok: false } })
      }
      return host.send(input, init)
    })
    expect(await backend.save('test', profile)).toEqual({ ok: false, saved: true })
    expect(await backend.save('test', profile)).toEqual({ ok: false, saved: true })
    expect(Object.keys(host.providers)).toEqual(['custom-openai-completions'])
    expect(host.send.mock.calls.filter(([url]) => url.includes('/settings/mutate'))).toHaveLength(1)
    expect(host.keys.get('CUSTOM_OPENAI_COMPLETIONS_API_KEY')).toBe('test')
  })

  it('reads the explicit language preference and recognizes another provider key', async () => {
    const host = transport('zh')
    host.keys.set('EXAMPLE_API_KEY', 'sk-other')
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.read()).toMatchObject({ localePreference: 'zh', hasApiKey: true })
    host.keys.clear()
    expect(await backend.read()).toMatchObject({ hasApiKey: false })
    expect(host.send.mock.calls.every(([, init]) => !(init?.body as string | undefined)?.includes('credentials/set'))).toBe(true)
  })

  it('chooses another reference when an old key has no provider row', async () => {
    const host = transport()
    host.keys.set('CUSTOM_OPENAI_COMPLETIONS_API_KEY', 'old')
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.save('new', profile)).toEqual({ ok: true })
    expect(host.keys.get('CUSTOM_OPENAI_COMPLETIONS_API_KEY')).toBe('old')
    expect(host.keys.get(Object.values(host.providers)[0]!.apiKeyEnv)).toBe('new')
  })

  it('avoids existing provider and credential names', async () => {
    const host = transport()
    host.providers['custom-openai-completions'] = { apiKeyEnv: 'OLD_KEY' }
    host.keys.set('OLD_KEY', 'old')
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.save('new', profile)).toEqual({ ok: true })
    expect(host.keys.get('OLD_KEY')).toBe('old')
    expect(host.providers['custom-openai-completions']).toEqual({ apiKeyEnv: 'OLD_KEY' })
    expect(Object.keys(host.providers)).toHaveLength(2)
  })

  it('reads language without querying account or model providers', async () => {
    const host = transport('zh')
    const backend = connectDesktopWelcome(url, cookie, host.send)
    host.send.mockClear()
    expect(await backend.readLocalePreference()).toBe('zh')
    expect(host.send).toHaveBeenCalledOnce()
    expect(host.send.mock.calls[0]![0]).toContain('/api/settings/describe')
  })

  it('allows profiles without the official provider and retains custom key detection', async () => {
    const host = transport()
    host.namespaces.splice(0, 1)
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.read()).toMatchObject({ hasApiKey: false, writable: false })
    host.keys.set('EXAMPLE_API_KEY', 'custom-key')
    expect(await backend.read()).toMatchObject({ hasApiKey: true, writable: false })
    expect(await backend.save('another', profile)).toEqual({ ok: true })
    expect(host.keys.has('undefined')).toBe(false)
  })

  it.each(['', 'bad key', 'key\n'])('rejects malformed keys without contacting a provider: %s', async (value) => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    host.send.mockClear()
    expect(await backend.save(value, profile)).toEqual({ ok: false })
    expect(host.send).not.toHaveBeenCalled()
  })

  it('keeps provider diagnostics out of failures and rejects unmatched RPC envelopes', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    host.send.mockRejectedValueOnce(new Error('private credential sk-must-not-leak'))
    expect(await backend.save('sk-example', profile)).toEqual({ ok: false })
    host.send.mockResolvedValueOnce(Response.json({ type: 'server-response', rpcId: 'other', result: { ok: true } }))
    await expect(backend.read()).rejects.toThrow('Web RPC failed')
  })

  it('submits native analytics through authenticated RPC with a bounded request', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    const event = { eventName: 'desktop_app_launch' as const, timestamp: 100, attributes: {} }
    await backend.report(event)
    const [input, init] = host.send.mock.calls.at(-1)!
    expect(input).toBe('http://127.0.0.1:19387/api/productAnalytics/report')
    expect(init?.headers).toMatchObject({ cookie })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(init!.body as string)).toMatchObject({ payload: { args: { event } } })
  })
})
