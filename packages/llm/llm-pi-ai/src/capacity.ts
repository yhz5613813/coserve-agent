/** Resolve missing limits of custom models from the configured gateway without generating a reply. */
import type { Api, Model } from '@earendil-works/pi-ai'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { deadline } from '@deepseek-ai/dsh-timeout'
import type { ResolvedPiAiProviderProfile } from './config.ts'
import { discoverModels } from './discovery.ts'

type Limits = Partial<Pick<Model<Api>, 'contextWindow' | 'maxTokens'>>
type Listing = ReadonlyMap<string, Limits>
type Entry = { expires: number; result: Promise<Listing> }

/** A caller can leave a shared lookup without cancelling the other callers. */
async function waitFor<T>(result: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return result
  const stopped = Promise.withResolvers<never>()
  const abort = () => { stopped.reject(new LlmError('model capacity lookup aborted', 'ABORTED')) }
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([result, stopped.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** One shared, expiring listing per route in this configuration snapshot. */
export class CapacityCache {
  private readonly routes = new Map<ResolvedPiAiProviderProfile, Entry>()

  private async read(
    profile: ResolvedPiAiProviderProfile,
    model: Model<Api>,
    resolveApiKey: () => Promise<string | undefined>,
    lifetime?: AbortSignal,
  ): Promise<Listing> {
    using budget = deadline(lifetime, profile.capacityLookupMs, 'CAPACITY_LOOKUP_TIMEOUT')
    const limits = new Map<string, Limits>()
    try {
      const listing = await waitFor(discoverModels(
        { baseURL: model.baseUrl, api: model.api, signal: budget.signal },
        () => ({ headers: profile.headers, resolveApiKey }),
      ), budget.signal)
      for (const row of listing) {
        const fields = profile.automaticCapacities.get(row.id)
        if (!fields) continue
        const previous = limits.get(row.id)
        const merged = { ...previous }
        if (fields.context && row.contextWindow) {
          merged.contextWindow = Math.min(previous?.contextWindow ?? row.contextWindow, row.contextWindow)
        }
        if (fields.output && row.maxTokens) merged.maxTokens = Math.min(previous?.maxTokens ?? row.maxTokens, row.maxTokens)
        limits.set(row.id, merged)
      }
    } catch (error) {
      // Listing is optional. Inference still performs its own credential and transport checks.
      if (!(error instanceof LlmError || error instanceof TypeError || budget.signal.aborted)) throw error
    }
    return limits
  }

  /**
   * Compute the descriptor used for both budgeting and dispatch. No configuration is written.
   * @param profile - captured provider configuration.
   * @param model - catalog descriptor with configured values and local defaults.
   * @param resolveApiKey - credential lookup for that same profile.
   * @param signal - cancellation for one caller.
   * @param lifetime - adapter disposal signal for the shared request.
   * @returns the original descriptor or a copy with the missing capacities supplied.
   */
  async resolve(
    profile: ResolvedPiAiProviderProfile, model: Model<Api>, resolveApiKey: () => Promise<string | undefined>,
    signal?: AbortSignal, lifetime?: AbortSignal,
  ): Promise<Model<Api>> {
    if (!profile.automaticCapacities.has(model.id) || !profile.capacityLookupMs
      || !['openai-completions', 'openai-responses', 'anthropic-messages'].includes(model.api)) return model
    if (signal?.aborted || lifetime?.aborted) throw new LlmError('model capacity lookup aborted', 'ABORTED')
    let entry = this.routes.get(profile)
    if (!entry || Date.now() >= entry.expires) {
      entry = { expires: Infinity, result: this.read(profile, model, resolveApiKey, lifetime) }
      this.routes.set(profile, entry)
      const pending = entry
      void pending.result.then(
        () => { pending.expires = Date.now() + profile.capacityCacheMs },
        () => { this.routes.delete(profile) },
      )
    }
    const limits = (await waitFor(entry.result, signal)).get(model.id)
    return limits ? { ...model, ...limits } : model
  }
}
