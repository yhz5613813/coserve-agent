/**
 * Carry the model providers added under the retired Claude Agent SDK engine (`agent-claude-sdk` `providers` in the
 * profile patch) over to the DSH pi-ai routes (`llm-pi-ai` `providers`), so a user who added them there does not add
 * them again. Route ids and key references stay the same, so the stored keys and the default model keep working.
 */

import { existsSync, writeFileSync } from 'node:fs'

/** One provider as the retired engine stored it. */
interface EngineProvider {
  name?: string
  baseURL?: string
  format?: string
  credentialEnv?: string
  models?: { id?: string; name?: string; maxOutputTokens?: number; input?: string[] }[]
}

/** The settings writes this migration needs. */
export interface ProviderSettings {
  mutate(ns: string, ops: readonly { op: 'set'; path: string[]; value: unknown }[]): Promise<void>
}

/**
 * Translate one retired-engine provider into a pi-ai route profile. The context window is left to the route default,
 * because the retired engine stored 128000 for every model whose endpoint disclosed none.
 * @param provider - the stored provider.
 * @returns the pi-ai profile, or `undefined` when the provider lacks an address or models.
 */
export function piAiProfile(provider: EngineProvider): Record<string, unknown> | undefined {
  const models = (provider.models ?? []).filter(model => typeof model.id === 'string' && model.id.length > 0)
  if (typeof provider.baseURL !== 'string' || provider.baseURL.length === 0 || models.length === 0) return undefined
  const anthropic = provider.format === 'anthropic-messages'
  return {
    ...typeof provider.name === 'string' && provider.name.length > 0 ? { displayName: provider.name } : {},
    ...typeof provider.credentialEnv === 'string' ? { apiKeyEnv: provider.credentialEnv } : {},
    api: anthropic ? 'anthropic-messages' : 'openai-completions',
    // The Anthropic SDK appends /v1/messages itself.
    baseURL: anthropic ? provider.baseURL.replace(/\/+$/u, '').replace(/\/v1$/u, '') : provider.baseURL,
    models: models.map(model => ({
      id: model.id,
      ...typeof model.name === 'string' && model.name.length > 0 ? { name: model.name } : {},
      ...typeof model.maxOutputTokens === 'number' ? { maxTokens: model.maxOutputTokens } : {},
      ...Array.isArray(model.input) ? { input: model.input.filter(type => type === 'text' || type === 'image') } : {},
    })),
  }
}

/**
 * Copy every retired-engine provider whose id has no pi-ai route yet, once per COSERVE_HOME.
 * @param patches - the profile's own patch entries.
 * @param settings - the Host's settings service.
 * @param marker - a file whose presence records that the copy ran; a provider deleted afterwards stays deleted.
 * @returns the route ids added.
 */
export async function adoptEngineProviders(
  patches: readonly { id?: string; config?: unknown }[], settings: ProviderSettings, marker: string,
): Promise<string[]> {
  if (existsSync(marker)) return []
  const config = (id: string) => patches.filter(entry => entry.id === id).map(entry => entry.config as { providers?: Record<string, unknown> } | undefined)
  const engine = Object.assign({}, ...config('agent-claude-sdk').map(value => value?.providers ?? {})) as Record<string, EngineProvider>
  const existing = new Set(config('llm-pi-ai').flatMap(value => Object.keys(value?.providers ?? {})))
  const added: string[] = []
  for (const [id, provider] of Object.entries(engine)) {
    if (existing.has(id)) continue
    const profile = piAiProfile(provider)
    if (profile === undefined) continue
    await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', id], value: profile }])
    added.push(id)
  }
  writeFileSync(marker, added.join('\n') + '\n')
  return added
}
