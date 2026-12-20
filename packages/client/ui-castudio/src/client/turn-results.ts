/**
 * Turn-scoped CAD results read from successful `cad_part` calls: the last published model, the last geometry check with
 * checks and the last finished structural run. Client-only; the records themselves stay with CAStudio.
 */
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'

/** One result to draw. `request` identifies the publication, check or run; `since` is the turn's first publication. */
export interface CadResult {
  readonly cacheScope?: string
  readonly kind: 'revision' | 'check' | 'structural'
  readonly request: string
  readonly since?: string
  readonly requirements?: { partId: string; rows: string[]; images?: import('./constraint-review.ts').DrawingAttachment[] }[]
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap {
    /** CAD models published and analyses finished in this Turn. */
    cadResults: readonly CadResult[]
  }
}

interface Call { readonly action: string; readonly run?: string }
interface CadResultsState {
  readonly turn: number
  readonly calls: ReadonlyMap<string, Call>
  readonly results: readonly CadResult[]
}

/** The action and run of one CAD tool call, or null for other tools and unreadable arguments. */
function cadCall(name: string, raw: string): Call | null {
  if (!/(^|__)cad_part$/.test(name)) return null
  let args: unknown
  try { args = JSON.parse(raw) }
  catch { return null /* arguments the tool itself rejected */ }
  if (typeof args !== 'object' || args === null || !('action' in args) || typeof args.action !== 'string') return null
  return { action: args.action, ...('run' in args && typeof args.run === 'string' ? { run: args.run } : {}) }
}

/**
 * What one successful call adds. A long tool result can be stored shortened, so its state is matched as text, not parsed.
 * @param call - the recorded action and run.
 * @param callId - the call id, which CAStudio records as the request of a parametric publication.
 * @param text - the stored result text.
 * @returns the result, or null for actions that produce nothing to show yet.
 */
export function cadResult(call: Call, callId: string, text: string): CadResult | null {
  if (call.action === 'publish_parametric') return { kind: 'revision', request: callId }
  if (call.run === undefined) return null
  if (call.action === 'publish') return { kind: 'revision', request: call.run }
  // A resumed conversation can receive the published run through status alone.
  // A successful candidate without a publication is not a finished part.
  if (call.action === 'status') {
    let run: unknown
    try { run = JSON.parse(text) } catch { return null }
    if (run && typeof run === 'object' && 'state' in run && run.state === 'succeeded'
      && 'publishedRevision' in run && typeof run.publishedRevision === 'string' && run.publishedRevision
      && 'id' in run && run.id === call.run) return { kind: 'revision', request: call.run }
    return null
  }
  if (!/"state"\s*:\s*"succeeded"/.test(text)) return null
  if (call.action === 'structural_status') return { kind: 'structural', request: call.run }
  return call.action === 'inspection' && /"checks"\s*:\s*\[\s*\{/.test(text) ? { kind: 'check', request: call.run } : null
}

/** Keep one result of each kind, in first-seen order; later publications extend the turn's comparison. */
function add(results: readonly CadResult[], next: CadResult): readonly CadResult[] {
  const old = results.find(row => row.kind === next.kind)
  if (old === undefined) return [...results, next]
  if (old.request === next.request) return results
  const merged = next.kind === 'revision' ? { ...next, since: old.since ?? old.request } : next
  return results.map(row => row === old ? merged : row)
}

/** Turn-local accumulator of CAD results; it publishes no view Node. */
export const cadResultsDefinition: ConversationNodeDefinition<CadResultsState> = {
  kind: 'cadResults',
  match: (event) => {
    if (event.type === 'turn/start') return { id: String(event.data.turn), role: 'start' }
    if (event.type === 'tool/call' || (event.type === 'tool/result' && isAppendSurfaceEvent(event))) {
      return { id: String(event.data.turn), role: 'update' }
    }
    return null
  },
  start: (_context, match) => {
    if (match.event.type !== 'turn/start') throw new Error('cadResults start requires turn/start')
    return { turn: match.event.data.turn, calls: new Map(), results: [] }
  },
  update: (context, match) => {
    const { event } = match
    if (event.type === 'tool/call') {
      const call = cadCall(event.data.name, event.data.arguments)
      return call === null ? context.state : { ...context.state, calls: new Map(context.state.calls).set(String(event.data.callId), call) }
    }
    if (event.type !== 'tool/result' || event.data.message.isError === true) return context.state
    const callId = String(event.data.message.source.callId)
    const call = context.state.calls.get(callId)
    if (call === undefined) return context.state
    const text = event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
    const next = cadResult(call, callId, text)
    return next === null ? context.state : { ...context.state, results: add(context.state.results, next) }
  },
  buildLocationData: (context, scope, previous) => {
    if (scope !== 'turn' || context.state === undefined) return null
    if (previous?.kind === 'turn' && previous.turn === context.state.turn && previous.key === 'cadResults'
      && previous.value === context.state.results) return previous
    return { kind: 'turn', turn: context.state.turn, key: 'cadResults', value: context.state.results }
  },
}
