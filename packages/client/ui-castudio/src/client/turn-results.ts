/**
 * Turn-scoped CAD results read from successful `cad_part` calls: the last published model, the last geometry check with
 * checks and the last finished structural run. Client-only; the records themselves stay with CAStudio.
 */
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { DrawingAttachment } from './constraint-review.ts'

/** One result to draw. `request` identifies the publication, check or run; `since` is the turn's first publication. */
export interface CadResult {
  readonly cacheScope?: string
  readonly kind: 'revision' | 'check' | 'structural'
  readonly request: string
  readonly since?: string
  readonly requirements?: { partId: string; rows: string[]; images?: import('./constraint-review.ts').DrawingAttachment[] }[]
}

/** Read-only results already carry their gallery image. They never request a workbench drawing. */
export interface ReferenceResult {
  kind: 'reference'
  request: string
  index: number
  report: ReturnType<typeof referenceReport>
  image: DrawingAttachment | undefined
}

type CropSource = { source: 'current' | 'previous' | 'confirmed'; index: number }
type DetailSource =
  | CropSource
  | { source: 'candidate' | 'published'; version: string; perspective: boolean }

export interface DetailResult {
  kind: 'detail'
  request: string
  image: DrawingAttachment
  origin: DetailSource
}

type TurnResult = CadResult | ReferenceResult | DetailResult

/** Native labels are file-authored. Keep them on one line and omit redacted paths and directional overrides. */
function nativeLabel(name: unknown): string {
  if (typeof name !== 'string' || name === '[redacted]' || /[\\/]/.test(name)) return ''
  return name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim()
}

/** Only present measured values and reported counts. Inferred features stay out of the measurements. */
export function referenceReport(text: string) {
  let report: {
    format: string
    geometry: {
      source?: { units_confirmed?: boolean }
      summary?: { bbox_mm?: { size?: number[] }; solid_count?: number }
      topology?: { face_count?: number; shell_count?: number; free_face_count?: number; surface_counts?: Record<string, number> }
      assembly?: { usage_count?: number }
      warnings?: string[]
      truncated?: string[]
    }
    native?: { warnings?: string[]; bodies?: { name: string; features: { name: string }[] }[] }
    viewWarning?: string
  }
  try { report = JSON.parse(text) }
  catch { return null }
  if (!report?.geometry || !['STEP', 'CATPart'].includes(report.format)) return null
  const { geometry, native, viewWarning } = report
  const size = geometry.summary?.bbox_mm?.size
  const topology = geometry.topology
  const bodies = report.format === 'CATPart' && Array.isArray(native?.bodies) ? native.bodies.map(body => ({
    name: nativeLabel(body?.name),
    features: Array.isArray(body?.features) ? body.features.map(feature => nativeLabel(feature?.name)) : [],
  })) : []
  const surfaces = Object.entries(topology?.surface_counts ?? {}).filter(([, count]) => Number.isInteger(count) && count > 0)
  const usage = geometry.assembly?.usage_count
  const warnings = [viewWarning, geometry.warnings, native?.warnings].flat().filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  )
  return {
    format: report.format,
    size: geometry.source?.units_confirmed === true && Array.isArray(size) && size.length === 3 && size.every(Number.isFinite)
      ? size : undefined,
    solids: geometry.summary?.solid_count, faces: geometry.topology?.face_count,
    bodies: bodies.length ? bodies : undefined,
    step: report.format === 'STEP' && (surfaces.length || Number.isInteger(topology?.shell_count) || Number.isInteger(usage))
      ? { surfaces, shells: topology?.shell_count, freeFaces: topology?.free_face_count, usage } : undefined,
    truncated: !!geometry.truncated?.length, warnings: [...new Set(warnings)],
    viewWarning: typeof viewWarning === 'string' && viewWarning.length > 0,
  }
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap {
    /** CAD models published and analyses finished in this Turn. */
    cadResults: readonly TurnResult[]
  }
}

interface Call {
  readonly action: string
  readonly run?: string
  readonly attachmentIndex?: number
  readonly crop?: CropSource & { region: number[] }
  readonly stepPath?: string
}
interface CadResultsState {
  readonly turn: number
  readonly calls: ReadonlyMap<string, Call>
  readonly results: readonly TurnResult[]
}

/** The action and run of one CAD tool call, or null for other tools and unreadable arguments. */
function cadCall(name: string, raw: string): Call | null {
  if (!/(^|__)cad_part$/.test(name)) return null
  let args: unknown
  try { args = JSON.parse(raw) }
  catch { return null /* arguments the tool itself rejected */ }
  if (typeof args !== 'object' || args === null || !('action' in args) || typeof args.action !== 'string') return null
  if (args.action === 'reference_file' && 'attachmentIndex' in args && typeof args.attachmentIndex === 'number')
    return { action: args.action, attachmentIndex: args.attachmentIndex }
  if (args.action === 'reference_image') {
    if (!('imageSource' in args) || (args.imageSource !== 'current' && args.imageSource !== 'previous' && args.imageSource !== 'confirmed')
      || !('imageIndex' in args) || typeof args.imageIndex !== 'number' || !Number.isSafeInteger(args.imageIndex) || args.imageIndex < 1
      || !('region' in args) || !Array.isArray(args.region) || args.region.length !== 4 || !args.region.every(Number.isFinite)) return null
    return { action: args.action, crop: { source: args.imageSource, index: args.imageIndex, region: args.region } }
  }
  if (args.action === 'candidate_views') {
    if (!('viewSet' in args) || args.viewSet !== 'detail' || !('stepPath' in args) || typeof args.stepPath !== 'string'
      || !('camera' in args) || typeof args.camera !== 'string' || ('run' in args && typeof args.run !== 'string')) return null
    return { action: args.action, stepPath: args.stepPath, ...('run' in args && typeof args.run === 'string' && { run: args.run }) }
  }
  return { action: args.action, ...('run' in args && typeof args.run === 'string' ? { run: args.run } : {}) }
}

/** Only the matching tool result can identify a crop or a rendered model view. */
function detailSource(call: Call, text: string): DetailSource | null {
  let data: {
    imageSource?: string
    imageIndex?: number
    region?: number[]
    viewSet?: string
    views?: { order?: string; layout?: string[] }
    camera?: { height?: number; viewAngle?: number }
    run?: string
    revision?: string
    stepPath?: string
  }
  try { data = JSON.parse(text) }
  catch { return null }
  if (call.crop) {
    const { source, index, region } = call.crop
    return data?.imageSource === source && data.imageIndex === index && JSON.stringify(data.region) === JSON.stringify(region)
      ? { source, index } : null
  }
  if (data?.viewSet !== 'detail' || data.views?.order !== 'single' || data.views.layout?.length !== 1
    || data.views.layout[0] !== 'detail' || data.stepPath !== call.stepPath || data.run !== call.run
    || (data.run !== undefined && data.revision !== undefined)) return null
  const version = data.run ?? data.revision
  const perspective = Number.isFinite(data.camera?.viewAngle)
  if (typeof version !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(version) || perspective === Number.isFinite(data.camera?.height)) return null
  return { source: data.run === undefined ? 'published' : 'candidate', version, perspective }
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
function add(results: readonly TurnResult[], next: CadResult): readonly TurnResult[] {
  const old = results.find(row => row.kind === next.kind)
  if (old === undefined) return [...results, next]
  if (old.request === next.request) return results
  const merged = next.kind === 'revision' && old.kind === 'revision' ? { ...next, since: old.since ?? old.request } : next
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
    if ((event.type === 'tool/call' || event.type === 'tool/result') && event.data.turn !== context.state.turn) return context.state
    if (event.type === 'tool/call') {
      const call = cadCall(event.data.name, event.data.arguments)
      return call === null ? context.state : { ...context.state, calls: new Map(context.state.calls).set(String(event.data.callId), call) }
    }
    if (event.type !== 'tool/result' || event.data.message.isError === true) return context.state
    const callId = String(event.data.message.source.callId)
    const call = context.state.calls.get(callId)
    if (call === undefined) return context.state
    const text = event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
    if (call.crop || call.stepPath) {
      const { role, content } = event.data.message
      const images = content.filter(block => block.type === 'image')
      const image = images[0]?.attachment
      if (role !== 'tool' || images.length !== 1 || image?.access !== 'inline-only') return context.state
      const origin = detailSource(call, text)
      if (!origin || context.state.results.some(row => row.kind === 'detail' && row.request === callId)) return context.state
      const detail: DetailResult = { kind: 'detail', request: callId, image, origin }
      return { ...context.state, results: [...context.state.results, detail] }
    }
    if (call.action === 'reference_file' && call.attachmentIndex !== undefined) {
      const image = event.data.message.content.find(block => block.type === 'image')?.attachment
      const reference: ReferenceResult = { kind: 'reference', request: callId, index: call.attachmentIndex, report: referenceReport(text), image }
      return { ...context.state, results: [...context.state.results, reference] }
    }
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
