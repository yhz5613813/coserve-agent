import type { ModelsOperations } from './operations.ts'
import type { ProbeTarget } from './ModelListEditor.tsx'
import type { DeepSeekModelDraft } from './DeepSeekModelsEditor.tsx'

export function advertisedEfforts(advertised: readonly string[] | undefined, allowed: readonly string[] = []) {
  const supported = allowed.filter(level => advertised?.includes(level))
  return supported.some(level => level !== 'off')
    ? { reasoningEfforts: Object.fromEntries(supported.map(level => [level, level === 'off' ? null : level])) }
    : {}
}

/** Fill missing capabilities of newly entered IDs only. The saved user overrides always win. */
export async function detectCapabilities(operations: ModelsOperations, probe: ProbeTarget,
  rows: DeepSeekModelDraft[], previous: readonly DeepSeekModelDraft[], levels: readonly string[] = []) {
  const { settingsNs, ...request } = probe
  const direct = settingsNs === 'llm-deepseek'
  const field = direct ? 'inputModalities' : 'input'
  const existing = new Set(previous.map(row => row['id']))
  const added = rows.filter(row => !existing.has(row['id']) && (row[field] === undefined || row['contextWindow'] === undefined || row['maxTokens'] === undefined
    || (levels.length > 0 && row['reasoningEfforts'] !== false)))
  if (!added.length || !probe.baseURL) return rows
  // The direct adapter uses Messages. Only a newly typed credential may accompany a custom endpoint.
  const target = direct ? { baseURL: probe.baseURL, api: 'anthropic-messages', ...(probe.apiKey ? { apiKey: probe.apiKey } : {}) } : request
  const listing = await operations.discoverModels('llm-pi-ai', target)
  const metadata = new Map(listing.kind === 'found' ? listing.models.map(model => [model.id, model]) : [])
  const unknown = added.filter(row => row[field] === undefined && !metadata.get(String(row['id']))?.inputModalities)
    .map(row => String(row['id']))
  const checked = unknown.length ? await operations.discoverModels('llm-pi-ai', { ...target, imageCheck: unknown }) : undefined
  const images = new Map(checked?.kind === 'found' ? checked.models.map(model => [model.id, model.inputModalities]) : [])
  return rows.map((row) => {
    if (existing.has(row['id'])) return row
    const id = String(row['id']), info = metadata.get(id)
    const input = info?.inputModalities ?? images.get(id)
    return {
      ...row,
      ...row['reasoningEfforts'] !== false ? advertisedEfforts(info?.reasoningLevels, levels) : {},
      ...(row[field] === undefined && input ? { [field]: [...input] } : {}),
      ...(row['maxTokens'] === undefined && info?.maxTokens ? { maxTokens: info.maxTokens } : {}),
      ...(row['contextWindow'] === undefined && info?.contextWindow ? { contextWindow: info.contextWindow } : {}),
    }
  })
}
