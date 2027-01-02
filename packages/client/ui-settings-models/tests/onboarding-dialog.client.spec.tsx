// @vitest-environment jsdom
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
/** First-run standard API prompt behavior over the shared Models join. */
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { allowAllAccess, bindSnapshotSelector, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { DeepSeekOnboardingDialog } from '../src/client/DeepSeekOnboardingDialog.tsx'
import type { DeepSeekOnboardingDialogProps } from '../src/client/DeepSeekOnboardingDialog.tsx'
import { SettingsDescribeMirror } from '@deepseek-ai/dsh-client-ui-settings/src/client/settings-mirror.ts'
import { ModelsSettingsStore } from '../src/client/store.ts'
import { createModelsOperations } from '../src/client/operations.ts'
import { en } from '../src/client/locales.ts'
import { settingsSchema } from './settings-schema.client.ts'

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

afterEach(() => {
  cleanup()
  document.getElementById('root')?.remove()
})

/** Credentials answers over the Remote carrier, which has no envelope. */
function remoteOk<T>(value: T) {
  return { ok: true as const, value }
}
function remoteFail(message: string) {
  return { ok: false as const, error: new RemoteError('gateway/internal', message, {}) }
}

const DeepSeekConfig = Schema.object({
  apiKeyEnv: Schema.string().role('credential-ref'),
  baseURL: Schema.string().pattern(/^https:\/\//),
  reasoningEffort: Schema.union(['off', 'low', 'high', 'max']),
  defaultContextWindow: Schema.number().step(1).min(1),
  models: Schema.array(Schema.object({
    id: Schema.string().required(),
    name: Schema.string(),
    description: Schema.string(),
    contextWindow: Schema.number().step(1).min(1),
  })),
})

type AttentionSnapshot = Parameters<Parameters<DeepSeekOnboardingDialogProps['useSessionStatus']>[0]>[0]
const noAttention: AttentionSnapshot = new Map()
const useSessionStatus: DeepSeekOnboardingDialogProps['useSessionStatus'] = selector => selector(noAttention)

function deepSeekNamespace(apiKeyEnv: string | null): SettingsNamespaceView {
  const value = apiKeyEnv === null ? {} : { apiKeyEnv }
  return {
    ns: 'llm-deepseek',
    schema: JSON.parse(JSON.stringify(DeepSeekConfig.toJSON())) as JsonValue,
    value,
    base: value,
    user: {},
    autoGenerate: true, applies: 'live',
    secrets: [],
    revision: 0,
  }
}

function standardNamespace(protocols: string[]): SettingsNamespaceView {
  const schema = Schema.object({ providers: Schema.dict(Schema.object({ api: Schema.union(protocols) })) })
  const value = { providers: {} }
  return { ns: 'llm-pi-ai', revision: 3, value, base: value, user: {}, secrets: [], applies: 'live',
    autoGenerate: true, schema: JSON.parse(JSON.stringify(schema.toJSON())) as JsonValue }
}

function harness(options: {
  provider?: boolean
  protocols?: string[]
  providerSettingsNs?: string
  providerActive?: boolean
  settingsNamespace?: boolean
  apiKeyEnv?: string | null
  configured?: () => boolean
  credential?: { source?: string; writable: boolean }
  occupiedRef?: string
  describeFailure?: string
  settingsWritable?: boolean
  providersFailure?: string
  setFailure?: string
} = {}) {
  if (document.getElementById('root') === null) {
    const appRoot = document.createElement('div')
    appRoot.id = 'root'
    document.body.append(appRoot)
  }
  let fileConfigured = false
  const configured = options.configured ?? (() => fileConfigured)
  const apiKeyEnv = options.apiKeyEnv === undefined ? 'DEEPSEEK_API_KEY' : options.apiKeyEnv
  const pi = standardNamespace(options.protocols ?? ['deepseek', 'anthropic-messages', 'openai-responses', 'openai-completions'])
  const mutate = vi.fn(() => Promise.resolve(remoteOk(pi)))
  const set = vi.fn((_ref: string, _value: string) => {
    if (options.setFailure !== undefined) return Promise.resolve(remoteFail(options.setFailure))
    fileConfigured = true
    return Promise.resolve(remoteOk(undefined))
  })
  const face = {
    llm: {
      listProviders: () => {
        if (options.providersFailure !== undefined) return Promise.resolve(remoteFail(options.providersFailure))
        return Promise.resolve(remoteOk(
          options.provider === false || options.providerActive === false
            ? []
            : [{ id: 'deepseek-official', name: 'DeepSeek' }],
        ))
      },
      listConfigurableProviders: () => Promise.resolve(remoteOk(
        options.provider === false
          ? []
          : [{
            provider: 'deepseek-official',
            displayName: 'DeepSeek',
            settingsNs: options.providerSettingsNs ?? 'llm-deepseek',
            settingsPath: [],
          }],
      )),
      discoverModels: () => Promise.resolve(remoteOk([{ id: 'test-chat' }])),
    },
    settings: {
      describe: () => Promise.resolve(remoteOk({
        writable: options.settingsWritable ?? true,
        hasDocument: false,
        namespaces: options.settingsNamespace === false ? [] : [...options.provider === false ? [] : [deepSeekNamespace(apiKeyEnv)], pi],
      })),
      mutate,
    },
    credentials: {
      describe: (refs: string[]) => options.describeFailure === undefined
        ? Promise.resolve(remoteOk({
          ...Object.fromEntries(refs.map(ref => [ref, { configured: ref === options.occupiedRef, writable: true }])),
          DEEPSEEK_API_KEY: {
            configured: configured(),
            ...configured() && options.credential?.source !== undefined
              ? { source: options.credential.source }
              : {},
            writable: options.credential?.writable ?? true,
          },
        }))
        : Promise.resolve(remoteFail(options.describeFailure)),
      set,
    },
  }
  // The page plugin's context, scripted down to the namespaces it reaches.
  const ctx = { remote: { ...face, session: { initializeDefaultModel: async () => ({ ok: true, value: undefined }) } } } as never
  const operations = createModelsOperations(ctx)
  const controller = new ModelsSettingsStore(ctx, settingsSchema, new SettingsDescribeMirror(ctx))
  const openSection = vi.fn()
  const complete = vi.fn()
  const unusedHook = (() => { throw new Error('unused standard hook') }) as never
  const props: DeepSeekOnboardingDialogProps = {
    automatic: true,
    stepId: 'deepseek-official',
    complete,
    openSection,
    renderSlot: (_name, _props, options) => options?.fallback,
    useSessions: unusedHook,
    useSessionStatus,
    usePanelInfo, useSessionRetainInfo: () => undefined, useResource,
    useWorkspaces: unusedHook,
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    controller,
    useModels: bindSnapshotSelector(controller.store),
    operations,
    schema: settingsSchema,
    t: key => en[key],
  }
  return {
    controller, complete, openSection, props, mutate, set,
    configure: () => { fileConfigured = true },
  }
}

function fillProfile() {
  fireEvent.change(screen.getByLabelText(en.baseUrl), { target: { value: 'https://gateway.test/v1' } })
  fireEvent.click(screen.getByRole('button', { name: en.addModel }))
  fireEvent.change(screen.getByLabelText(en.modelId + ' 1'), { target: { value: 'test-chat' } })
}

it.each(['openai-completions', 'openai-responses', 'anthropic-messages'])('stores %s separately from the legacy credential', async api => {
  const h = harness({ provider: api !== 'openai-responses' })
  render(<DeepSeekOnboardingDialog {...h.props} />)
  const select = await screen.findByRole<HTMLSelectElement>('combobox', { name: en.customApi })
  expect([...select.options].map(o => o.text)).toEqual(['OpenAI Chat Completions', 'OpenAI Responses', 'Anthropic Messages'])
  expect(select.value).toBe('openai-completions')
  fireEvent.change(select, { target: { value: api } })
  fillProfile()
  fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'test-key' } })
  fireEvent.click(screen.getByRole('button', { name: en.onboardingSave }))
  await waitFor(() => { expect(h.complete).toHaveBeenCalled() })
  const ref = 'CUSTOM_' + api.toUpperCase().replaceAll('-', '_') + '_API_KEY'
  expect(h.set).toHaveBeenCalledExactlyOnceWith(ref, 'test-key')
  expect(h.mutate).toHaveBeenCalledExactlyOnceWith('llm-pi-ai', [{
    op: 'set', path: ['providers', 'custom-' + api],
    value: expect.objectContaining({ api, apiKeyEnv: ref, baseURL: 'https://gateway.test/v1' }),
  }], 3)
  expect(JSON.stringify(h.mutate.mock.calls)).not.toContain('test-key')
})

it('uses only supported protocols and protects a legacy custom credential reference', async () => {
  const h = harness({ protocols: ['deepseek', 'anthropic-messages'], apiKeyEnv: 'CUSTOM_ANTHROPIC_MESSAGES_API_KEY' })
  render(<DeepSeekOnboardingDialog {...h.props} />)
  const select = await screen.findByRole<HTMLSelectElement>('combobox', { name: en.customApi })
  expect([...select.options].map(o => o.value)).toEqual(['anthropic-messages'])
  expect(screen.getByText(en.customRouteTaken)).toBeTruthy()
  expect(h.mutate).not.toHaveBeenCalled()
  expect(h.set).not.toHaveBeenCalled()
})

it('keeps an unlisted credential intact and accepts a different route name', async () => {
  const h = harness({ occupiedRef: 'CUSTOM_OPENAI_COMPLETIONS_API_KEY' })
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await screen.findByRole('dialog')
  fillProfile()
  fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'new-key' } })
  fireEvent.click(screen.getByRole('button', { name: en.onboardingSave }))
  expect(await screen.findByText(en.customRouteTaken)).toBeTruthy()
  expect(h.mutate).not.toHaveBeenCalled()
  expect(h.set).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText(en.customRoute), { target: { value: 'fresh' } })
  fireEvent.click(screen.getByRole('button', { name: en.onboardingSave }))
  await waitFor(() => { expect(h.set).toHaveBeenCalledWith('FRESH_API_KEY', 'new-key') })
})

describe('DeepSeekOnboardingDialog', () => {
  it('renders when the shell root is absent', async () => {
    const h = harness()
    document.getElementById('root')!.remove()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    expect(await screen.findByRole('dialog', { name: en.onboardingTitle })).toBeTruthy()
  })

  it('loads the standard connection modal, inerts the product, and focuses the endpoint', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    expect(await screen.findByRole('dialog', { name: en.onboardingTitle })).toBeTruthy()
    expect(document.getElementById('root')?.inert).toBe(true)
    expect(screen.queryByRole('option', { name: /DeepSeek/i })).toBeNull()
    const key = screen.getByLabelText<HTMLInputElement>(en.baseUrl)
    await waitFor(() => { expect(document.activeElement).toBe(key) })
    expect(screen.queryByText(en.customized)).toBeNull()
  })

  it('cannot be dismissed implicitly and restores the previous inert state', async () => {
    const h = harness()
    const appRoot = document.getElementById('root')!
    appRoot.inert = true
    const view = render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')

    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(document.querySelector('[class*="mask"]')!)
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(h.complete).not.toHaveBeenCalled()

    view.unmount()
    expect(appRoot.inert).toBe(true)
  })

  it('rejects whitespace keys before Save and continue is available', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    const save = screen.getByRole<HTMLButtonElement>('button', { name: en.onboardingSave })
    expect(save.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: '   ' } })
    expect(save.disabled).toBe(true)
    expect(screen.getByText(en.keyBlankNew)).toBeTruthy()
    expect(h.set).not.toHaveBeenCalled()
  })

  it('keeps the modal open and reports a refused credential write', async () => {
    for (const [options, message] of [
      [{ setFailure: 'credential was rejected' }, 'credential was rejected'],
    ] as const) {
      const h = harness(options)
      const view = render(<DeepSeekOnboardingDialog {...h.props} />)
      await screen.findByRole('dialog')
      fillProfile()
      fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-live' } })
      fireEvent.click(screen.getByRole('button', { name: en.onboardingSave }))
      expect(await screen.findByText(message)).toBeTruthy()
      expect(screen.getByRole('dialog')).toBeTruthy()
      expect(screen.getByRole<HTMLButtonElement>('button', { name: en.onboardingSave }).disabled).toBe(false)
      expect(h.complete).not.toHaveBeenCalled()
      expect(h.mutate).toHaveBeenCalledOnce()
      fireEvent.click(screen.getByRole('button', { name: en.onboardingSave }))
      await waitFor(() => { expect(h.set).toHaveBeenCalledTimes(2) })
      expect(h.mutate).toHaveBeenCalledOnce()
      view.unmount()
    }
  })

  it('allows configure-later dismissal without opening settings', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: en.onboardingLater }))
    expect(h.complete).toHaveBeenCalledOnce()
    expect(h.openSection).not.toHaveBeenCalled()
    expect(h.set).not.toHaveBeenCalled()
    expect(h.mutate).not.toHaveBeenCalled()
  })

  it('does not block the product when standard setup is unavailable', async () => {
    for (const h of [
      harness({ describeFailure: 'credentials service is absent' }),
      harness({ protocols: ['deepseek'] }),
      harness({ settingsWritable: false }),
      harness({ providersFailure: 'the provider directory is unavailable' }),
      harness({ settingsNamespace: false }),
      harness({ apiKeyEnv: null }),
    ]) {
      const view = render(<DeepSeekOnboardingDialog {...h.props} />)
      await act(async () => { await h.controller.load() })
      expect(screen.queryByRole('dialog')).toBeNull()
      await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
      expect(h.openSection).not.toHaveBeenCalled()
      view.unmount()
    }
  })

  it('skips automatic setup with a usable legacy key', async () => {
    for (const h of [
      harness({ configured: () => true, credential: { source: 'file', writable: true } }),
      harness({ configured: () => true, credential: { source: 'env', writable: false } }),
    ]) {
      const view = render(<DeepSeekOnboardingDialog {...h.props} />)
      await act(async () => { await h.controller.load() })
      expect(screen.queryByRole('dialog')).toBeNull()
      await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
      view.unmount()
    }
  })

  it('closes when an external credential invalidation refreshes the shared join', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    h.configure()
    await act(async () => { await h.controller.load() })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(h.complete).toHaveBeenCalledOnce()
  })
})

it('offers account choice before reusing the existing API key editor', async () => {
  const h = harness()
  h.props.renderSlot = (_name, owner: unknown) => <button onClick={(owner as { useApiKey: () => void }).useApiKey}>Choose API key</button>
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await waitFor(() => { expect(screen.getByRole('button', { name: 'Choose API key' })).toBeTruthy() })
  fireEvent.click(screen.getByRole('button', { name: 'Choose API key' }))
  expect(screen.getByRole('dialog')).toBeTruthy()
  expect(h.complete).not.toHaveBeenCalled()
})
it('explicit account-menu setup reuses the editor without another login choice', async () => {
  const h = harness({ configured: () => true })
  h.props.explicit = true
  const choice = vi.fn()
  h.props.renderSlot = (_name, _owner, options) => { choice(); return options?.fallback }
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await waitFor(() => { expect(screen.getByRole('dialog')).toBeTruthy() })
  expect(choice).not.toHaveBeenCalled()
  expect(h.complete).not.toHaveBeenCalled()
})

it('keeps explicit API key setup available when automatic onboarding is disabled', async () => {
  const h = harness()
  h.props.automatic = false
  h.props.explicit = true
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await waitFor(() => { expect(screen.getByRole('dialog')).toBeTruthy() })
  expect(h.complete).not.toHaveBeenCalled()
})
