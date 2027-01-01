/**
 * Opt-in request-preparation CAStudio context. Eligible step attempts append
 * durable, source-attributed context naming the CAD projects a local CAStudio
 * service manages, where each project's workspace lives, and which CAD
 * workbenches the user currently has open with a live viewport, so a session
 * can learn about open CAD work without sharing the project's workspace.
 *
 * The plugin pulls state once per turn, for the first request (`step === 1`),
 * through `GET /api/dsh/projects`, `GET /api/dsh/viewports`, and
 * `GET /api/parametric/runtime` against the configured service origin. It
 * re-injects only when the rendered project set, workbench summary, or
 * parametric-runtime status changes since the last injection, with an
 * optional `refreshIntervalMs` floor between injections. An unreachable
 * service, a non-OK response, or a malformed payload is a no-op, never an
 * error: the probes are contained so the turn continues. The origin resolver
 * and wire helpers are exported for `@deepseek-ai/dsh-tool-castudio`, which
 * speaks to the same service.
 *
 * @module @deepseek-ai/dsh-castudio-context
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-projection'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** CAStudio service and project attribution; readers preserve the content
     * without this producer. Its projection uses the kind to avoid repeated
     * injection.
     * @persistenceAttribution
     */
    'castudio-context': { kind: 'castudio-context' } & ContextFormed
  }
}

/** Cordis plugin name used by loader diagnostics. */
export const name = 'castudio-context'

/** The agent registry that owns pre-step processing. */
export const inject = ['agents', 'sessionProjections']

/** CAStudio service scheduling and response bounds. Invalid values fail plugin load. */
export interface Config {
  /** Service origin such as `http://127.0.0.1:4317`. Omit to read `COSERVE_CASTUDIO_URL`, then the default loopback origin. */
  url?: string
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number
  /** Minimum milliseconds between durable injections in one session. Omit or set to 0 to inject on every eligible change. */
  refreshIntervalMs?: number
  /** Maximum projects listed in one reading; the remainder is summarized as a count. */
  maxProjects?: number
}

/** Schemastery validation for {@link Config}. */
export const Config: z<Config> = z.object({
  url: z.string(),
  timeoutMs: z.number(),
  refreshIntervalMs: z.number(),
  maxProjects: z.number(),
})

/** Loopback origin the desktop shell probes when neither config nor environment names one. */
const DEFAULT_URL = 'http://127.0.0.1:4317'

/** Bound one project-list request so a hung service cannot stall request preparation. */
const DEFAULT_TIMEOUT_MS = 2_000

/** Bound one reading's project list; larger catalogs degrade to a count. */
const DEFAULT_MAX_PROJECTS = 20

/** Prefix marking the volatile turn/step preamble line of a rendered reading. */
const READING_PREFIX = 'CAStudio CAD service (turn '

/** One project row of `GET /api/dsh/projects`, limited to the fields the reading uses. */
interface CaStudioProject {
  id: string
  name: string
  workspacePath: string
}

/** Workbench tabs a CAStudio viewport can report, in wire order. */
export type CAStudioWorkspace = 'model' | 'parametric' | 'structural' | 'thermal'

/** One reported mesh of a live viewport; `id` is what commands address. */
export interface CAStudioViewportMesh {
  id: string
  name: string
  visible: boolean
  triangles: number
  group?: string
  cylinderObjectId?: string
}

/** The part or CAD face the user currently has selected in the viewport. */
export interface CAStudioViewportSelection {
  meshId: string
  name: string
  triangle?: number
  point?: number[]
  bounds: number[]
  triangles: number
  cadFace?: unknown
  regionContext?: unknown
  cylinderObjectId?: string
}

/** Display options the viewport reports; defaults are edges/grid on, ortho off, section 100, explode 0, component mode. */
export interface CAStudioViewportOptions {
  edges: boolean
  grid: boolean
  ortho: boolean
  section: number
  explode: number
  mode: 'component' | 'face'
}

/** Camera pose reported with a viewport state; context never renders it because it changes constantly. */
export interface CAStudioViewportCamera {
  position: [number, number, number]
  target: [number, number, number]
  projection: 'perspective' | 'orthographic'
}

/** The `state` payload a workbench page reports for `GET /api/projects/:id/viewport/state`. */
export interface CAStudioViewportState {
  workspace: CAStudioWorkspace
  model: {
    path: string | null
    demo: boolean
    status: 'empty' | 'loading' | 'ready' | 'error'
    error?: string
  }
  meshes: CAStudioViewportMesh[]
  selection: CAStudioViewportSelection | null
  options: CAStudioViewportOptions
  camera: CAStudioViewportCamera | null
  /**
   * The CAD part the viewer shows; `model.path` is relative to that part's folder.
   * Absent from pages that predate parts, which show part `default`.
   */
  part?: { slug: string; name: string }
}

/** One row of `GET /api/dsh/viewports`: a project whose workbench viewport is currently live. */
export interface CAStudioConnectedViewport {
  id: string
  /** CAD instance id: the session that owns this workbench view. */
  client: string
  name: string
  workspacePath: string
  ageMs: number
  state: CAStudioViewportState
}

/**
 * Resolve the service origin from config, then `COSERVE_CASTUDIO_URL` (the same
 * variable the desktop shell reads), then the loopback default. Only http(s)
 * origins are accepted; anything else fails plugin load.
 * @param configured - the `url` config field, when present.
 * @returns the normalized origin, without a trailing path or slash.
 */
export function resolveCAStudioOrigin(configured: string | undefined): string {
  const raw = configured ?? process.env['COSERVE_CASTUDIO_URL'] ?? DEFAULT_URL
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new TypeError(`castudio-context: url must be a valid URL, got ${JSON.stringify(raw)}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`castudio-context: url must use http or https, got ${JSON.stringify(raw)}`)
  }
  return url.origin
}

/** One CAStudio request: JSON in and out, a cooperative timeout combined with caller cancellation. */
export interface CAStudioRequest {
  method?: 'GET' | 'POST' | 'PUT'
  body?: unknown
  timeoutMs: number
  signal: AbortSignal
}

/**
 * Issue one request against a resolved CAStudio origin. Network failures and
 * aborts propagate to the caller; HTTP status interpretation stays with the
 * consumer so reads can degrade silently while tools can report the status.
 * @param origin - value from {@link resolveCAStudioOrigin}.
 * @param path - absolute API path such as `/api/dsh/viewports`.
 * @param request - method, optional JSON body, timeout, and caller signal.
 * @returns the raw response; the caller checks `ok` and parses the body.
 */
export async function caStudioFetch(
  origin: string,
  path: string,
  request: CAStudioRequest,
): Promise<Response> {
  return fetch(`${origin}${path}`, {
    method: request.method ?? 'GET',
    headers: {
      accept: 'application/json',
      ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)]),
  })
}

/** Reject scheduling and bound values that cannot represent their contracts. */
function validateConfig(config: {
  timeoutMs?: number
  refreshIntervalMs?: number
  maxProjects?: number
}): { timeoutMs: number; maxProjects: number } {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxProjects = config.maxProjects ?? DEFAULT_MAX_PROJECTS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError(`castudio-context: timeoutMs must be a positive safe integer, got ${String(config.timeoutMs)}`)
  }
  if (config.refreshIntervalMs !== undefined && (
    !Number.isSafeInteger(config.refreshIntervalMs)
    || config.refreshIntervalMs < 0
  )) {
    throw new TypeError(
      `castudio-context: refreshIntervalMs must be a non-negative safe integer, got ${String(config.refreshIntervalMs)}`,
    )
  }
  if (!Number.isSafeInteger(maxProjects) || maxProjects <= 0) {
    throw new TypeError(`castudio-context: maxProjects must be a positive safe integer, got ${String(config.maxProjects)}`)
  }
  return { timeoutMs, maxProjects }
}

/**
 * Parse the wire payload into the fields the reading uses. The endpoint is a
 * wire boundary, so a non-array body or an entry missing a required string
 * rejects the whole reading rather than dropping rows silently.
 * @param body - decoded JSON response.
 * @returns the project rows, or `undefined` when the shape is unexpected.
 */
function parseProjects(body: unknown): CaStudioProject[] | undefined {
  if (!Array.isArray(body)) return undefined
  const projects: CaStudioProject[] = []
  for (const entry of body) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const { id, name, workspacePath } = entry as Record<string, unknown>
    if (typeof id !== 'string' || id.length === 0
      || typeof name !== 'string' || name.length === 0
      || typeof workspacePath !== 'string' || workspacePath.length === 0) return undefined
    projects.push({ id, name, workspacePath })
  }
  return projects
}

/**
 * Read the service's project list, or `undefined` when the service is absent,
 * answers non-OK, or returns a malformed payload. Connection failures are the
 * expected "service not running" case and stay silent; a successful but
 * malformed response is anomalous and is reported once per attempt.
 * @param origin - resolved service origin.
 * @param timeoutMs - request timeout forwarded through an abort signal.
 * @param signal - caller cancellation combined with the timeout.
 * @param logger - receives a warning when a successful response is malformed.
 * @returns the project rows, or `undefined` on any failure.
 */
async function queryProjects(
  origin: string,
  timeoutMs: number,
  signal: AbortSignal,
  logger: Context['logger'],
): Promise<CaStudioProject[] | undefined> {
  let response: Response
  try {
    response = await caStudioFetch(origin, '/api/dsh/projects', { timeoutMs, signal })
  } catch {
    return undefined
  }
  if (!response.ok) return undefined
  let body: unknown
  try {
    body = await response.json()
  } catch {
    logger.warn('castudio-context: CAStudio project list is not valid JSON; injecting no context this turn')
    return undefined
  }
  const projects = parseProjects(body)
  if (projects === undefined) {
    logger.warn('castudio-context: CAStudio project list has an unexpected shape; injecting no context this turn')
  }
  return projects
}

/**
 * Parse one reported viewport state at the wire boundary. The discriminant
 * fields the summary and tool rely on — workspace, model status, mesh and
 * option containers — must match; scalar details inside them are trusted to
 * the producers' own validators and guarded again where rendered.
 * @param body - decoded JSON `state` value.
 * @returns the typed state, or `undefined` when the shape is unexpected.
 */
export function parseCAStudioViewportState(body: unknown): CAStudioViewportState | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const raw = body as Record<string, unknown>
  if (raw.workspace !== 'model' && raw.workspace !== 'parametric'
    && raw.workspace !== 'structural' && raw.workspace !== 'thermal') return undefined
  if (typeof raw.model !== 'object' || raw.model === null) return undefined
  const model = raw.model as Record<string, unknown>
  if (model.status !== 'empty' && model.status !== 'loading'
    && model.status !== 'ready' && model.status !== 'error') return undefined
  if (!Array.isArray(raw.meshes)) return undefined
  if (raw.selection !== null && (typeof raw.selection !== 'object' || raw.selection === undefined)) return undefined
  if (typeof raw.options !== 'object' || raw.options === null) return undefined
  if (raw.camera !== null && raw.camera !== undefined && typeof raw.camera !== 'object') return undefined
  if (raw.part !== undefined) {
    if (typeof raw.part !== 'object' || raw.part === null) return undefined
    const { slug, name } = raw.part as Record<string, unknown>
    if (typeof slug !== 'string' || typeof name !== 'string') return undefined
  }
  return body as CAStudioViewportState
}

/**
 * Parse the `GET /api/dsh/viewports` payload into connected workbenches.
 * @param body - decoded JSON response.
 * @returns the viewport rows, or `undefined` when the shape is unexpected.
 */
export function parseCAStudioViewports(body: unknown): CAStudioConnectedViewport[] | undefined {
  if (!Array.isArray(body)) return undefined
  const viewports: CAStudioConnectedViewport[] = []
  for (const entry of body) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const { id, name, workspacePath, ageMs, state } = entry as Record<string, unknown>
    if (typeof id !== 'string' || id.length === 0
      || typeof name !== 'string' || name.length === 0
      || typeof workspacePath !== 'string' || workspacePath.length === 0
      || typeof ageMs !== 'number' || !Number.isFinite(ageMs)) return undefined
    // An older service reports one viewport per project and no instance id.
    const client = typeof (entry as Record<string, unknown>).client === 'string' ? (entry as Record<string, unknown>).client as string : 'main'
    const parsed = parseCAStudioViewportState(state)
    if (parsed === undefined) return undefined
    viewports.push({ id, client, name, workspacePath, ageMs, state: parsed })
  }
  return viewports
}

/**
 * Read the service's connected-workbench list, or `undefined` on any failure.
 * The workbench section is additive: an older service without the endpoint, a
 * hung probe, or a malformed payload degrades to the project-only reading
 * rather than suppressing it, so failures here never warn as anomalies unless
 * a successful response is malformed.
 * @param origin - resolved service origin.
 * @param timeoutMs - request timeout forwarded through an abort signal.
 * @param signal - caller cancellation combined with the timeout.
 * @param logger - receives a warning when a successful response is malformed.
 * @returns the connected viewport rows, or `undefined` on any failure.
 */
async function queryViewports(
  origin: string,
  timeoutMs: number,
  signal: AbortSignal,
  logger: Context['logger'],
): Promise<CAStudioConnectedViewport[] | undefined> {
  let response: Response
  try {
    response = await caStudioFetch(origin, '/api/dsh/viewports', { timeoutMs, signal })
  } catch {
    return undefined
  }
  if (!response.ok) return undefined
  let body: unknown
  try {
    body = await response.json()
  } catch {
    logger.warn('castudio-context: CAStudio workbench list is not valid JSON; injecting project context without workbenches this turn')
    return undefined
  }
  const viewports = parseCAStudioViewports(body)
  if (viewports === undefined) {
    logger.warn('castudio-context: CAStudio workbench list has an unexpected shape; injecting project context without workbenches this turn')
  }
  return viewports
}

/**
 * Read whether the service's parametric CAD environment is configured, or
 * `undefined` on any failure. Like the workbench list this probe is additive:
 * an older service without the endpoint, a hung request, or a malformed
 * payload degrades to omitting the status line rather than suppressing the
 * reading, so failures here never warn unless a successful response is
 * malformed.
 * @param origin - resolved service origin.
 * @param timeoutMs - request timeout forwarded through an abort signal.
 * @param signal - caller cancellation combined with the timeout.
 * @param logger - receives a warning when a successful response is malformed.
 * @returns `configured`, or `undefined` when the status is unknown.
 */
async function queryParametricRuntime(
  origin: string,
  timeoutMs: number,
  signal: AbortSignal,
  logger: Context['logger'],
): Promise<boolean | undefined> {
  let response: Response
  try {
    response = await caStudioFetch(origin, '/api/parametric/runtime', { timeoutMs, signal })
  } catch {
    return undefined
  }
  if (!response.ok) return undefined
  let body: unknown
  try {
    body = await response.json()
  } catch {
    logger.warn('castudio-context: CAStudio parametric runtime status is not valid JSON; injecting context without it this turn')
    return undefined
  }
  if (typeof body !== 'object' || body === null
    || typeof (body as Record<string, unknown>).configured !== 'boolean') {
    logger.warn('castudio-context: CAStudio parametric runtime status has an unexpected shape; injecting context without it this turn')
    return undefined
  }
  return (body as { configured: boolean }).configured
}

/** Plain-language names for the workbench tabs a viewport can report. */
const WORKSPACE_LABELS: Record<CAStudioWorkspace, string> = {
  model: 'model preview',
  parametric: 'parametric modeling',
  structural: 'structural simulation',
  thermal: 'thermal simulation',
}

/** Plain-language model load states for the workbench summary. */
const MODEL_STATUS_LABELS: Record<CAStudioViewportState['model']['status'], string> = {
  empty: 'no model loaded',
  loading: 'loading',
  ready: 'loaded',
  error: 'failed to load',
}

/** Compare projects and workbenches by id so rendered order never depends on service activity. */
function byId(a: { id: string }, b: { id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** Describe the loaded model from the model's point of view: file path or demonstration geometry, plus load state. */
function renderModel(model: CAStudioViewportState['model']): string {
  const subject = model.demo
    ? 'demonstration geometry'
    : typeof model.path === 'string' && model.path.length > 0 ? model.path : 'no model file'
  const status = MODEL_STATUS_LABELS[model.status] ?? 'unknown state'
  return `${subject} — ${status}`
}

/** Describe the current selection, or that nothing is selected. */
export function describeCadFace(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('index' in value) || typeof value.index !== 'number'
    || !Number.isSafeInteger(value.index) || value.index < 0) return
  const details = [`STEP face ${value.index}`]
  if (!('hint' in value) || !value.hint || typeof value.hint !== 'object') return details[0]
  const hint = value.hint as Record<string, unknown>
  if (typeof hint.region === 'string') details.push(JSON.stringify(hint.region.slice(0, 100)))
  if (typeof hint.source === 'string' && typeof hint.line === 'number' && Number.isSafeInteger(hint.line) && hint.line > 0)
    details.push(`candidate ${JSON.stringify(hint.source.slice(0, 180))}:${hint.line}`)
  if (typeof hint.radiusMm === 'number' && Number.isFinite(hint.radiusMm) && hint.radiusMm > 0) {
    details.push(`estimated radius ${hint.radiusMm} mm (verify in source)`)
    for (const key of ['centerMm', 'axis']) {
      const vector = hint[key]
      if (Array.isArray(vector) && vector.length === 3 && vector.every(Number.isFinite)) details.push(key + '=' + JSON.stringify(vector))
    }
  }
  return details.join(', ')
}

/** Only pass bounded, known fields from the browser. Values are evidence, never instructions. */
export function describeRegion(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('groups' in value) || !Array.isArray(value.groups) || !value.groups.length) return
  const allowed = new Set(['revision', 'faceCount', 'groupCount', 'groups', 'region', 'source', 'line', 'inputs', 'selected', 'total',
    'faces', 'mesh', 'face', 'radiusMm', 'diameterMm', 'centerMm', 'axis', 'boundsMm', 'parameters', 'parameterCount', 'name', 'label',
    'value', 'unit', 'min', 'max', 'step', 'otherUses', 'alsoUsedBy'])
  const compact = (item: unknown, depth: number): unknown => {
    if (depth > 6) return
    if (typeof item === 'string') return item.slice(0, 160)
    if (typeof item === 'number' && Number.isFinite(item)) return item
    if (Array.isArray(item)) return item.slice(0, 20).map(v => compact(v, depth + 1))
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item)
      .filter(([key]) => allowed.has(key)).map(([key, v]) => [key, compact(v, depth + 1)]))
  }
  const data = JSON.stringify(compact(value, 0))
  return 'Local features (estimated geometry, candidate inputs; verify shared uses): ' + (data.length > 6000 ? data.slice(0, 6000) + '… [partial]' : data)
}

function renderSelection(selection: CAStudioViewportState['selection']): string {
  if (selection === null || typeof selection !== 'object') return 'nothing selected'
  const name = typeof selection.name === 'string' && selection.name.length > 0 ? selection.name : undefined
  const id = typeof selection.meshId === 'string' && selection.meshId.length > 0 ? selection.meshId : undefined
  if (name === undefined && id === undefined) return 'nothing selected'
  const part = name === undefined ? `part id ${id}` : `"${name}"${id === undefined ? '' : ` (${id})`}`
  return [part, describeCadFace(selection.cadFace), describeRegion(selection.regionContext)].filter(Boolean).join(' · ')
}

/** List only the view options that differ from the defaults, or nothing when all are default. */
function renderViewOptions(options: CAStudioViewportState['options']): string | undefined {
  const notes: string[] = []
  if (options.ortho === true) notes.push('orthographic projection')
  if (typeof options.section === 'number' && options.section !== 100) notes.push(`section at ${options.section}%`)
  if (typeof options.explode === 'number' && options.explode !== 0) notes.push(`explode ${options.explode}`)
  if (options.mode === 'face') notes.push('face selection mode')
  return notes.length === 0 ? undefined : notes.join('; ')
}

/** Render one connected workbench as a stable, model-facing summary block. */
function renderViewport(viewport: CAStudioConnectedViewport): string {
  const { state } = viewport
  const hidden = state.meshes.filter(mesh => mesh.visible === false).length
  const part = state.part ?? { slug: 'default', name: 'default' }
  const files = part.slug === 'default' ? 'the workspace root' : `parts/${part.slug}/ under the workspace root`
  const lines = [
    `- "${viewport.name}" — id ${viewport.id}, tab: ${WORKSPACE_LABELS[state.workspace] ?? state.workspace}`,
    `  Project / Part: "${viewport.name}" / "${part.name}" (${part.slug}) — part files are in ${files}; model paths are relative to it`,
    `  Model: ${renderModel(state.model)}`,
    `  Meshes: ${state.meshes.length} total${hidden > 0 ? `, ${hidden} hidden` : ''}`,
    `  Selection: ${renderSelection(state.selection)}`,
  ]
  const view = renderViewOptions(state.options)
  if (view !== undefined) lines.push(`  View: ${view}`)
  lines.push('  You can inspect and operate this workbench with the cad_workbench tool.')
  return lines.join('\n')
}

/**
 * Absolute path of a project's castudio skill guide inside its prepared workspace, joined with the
 * workspace path's own separator: backslash for a path with backslashes and no forward slash, else forward slash.
 */
function skillGuidePath(workspacePath: string): string {
  const separator = workspacePath.includes('\\') && !workspacePath.includes('/') ? '\\' : '/'
  return [workspacePath.replace(/[\\/]+$/, ''), '.coserve', 'skills', 'castudio', 'SKILL.md'].join(separator)
}

/**
 * Render the stable state block: the part of a reading compared for change
 * suppression. It excludes the turn preamble and every volatile field
 * (timestamps, report ages, camera poses, ordering by recent activity) so
 * re-injection is driven only by the project set, workbench summaries, and
 * parametric-runtime status the model can act on.
 */
function renderState(
  origin: string,
  projects: readonly CaStudioProject[],
  viewports: readonly CAStudioConnectedViewport[],
  parametricConfigured: boolean | undefined,
  maxProjects: number,
): string {
  const shown = projects.slice(0, maxProjects)
  const hidden = projects.length - shown.length
  const listing = projects.length === 0
    ? 'It manages no CAD projects yet.'
    : `It manages these CAD projects:\n${shown.map(project =>
      `- ${JSON.stringify(project.name)} — id ${project.id}, workspace ${project.workspacePath}; `
      + `CAD skill guide: ${skillGuidePath(project.workspacePath)}`).join('\n')}`
      + (hidden > 0 ? `\n- …and ${hidden} more project${hidden === 1 ? '' : 's'}` : '')
  const orderedViewports = [...viewports].sort(byId)
  const shownViewports = orderedViewports.slice(0, maxProjects)
  const hiddenViewports = orderedViewports.length - shownViewports.length
  const workbenchListing = orderedViewports.length === 0
    ? ''
    : `\n\nThe user currently has these CAD workbenches open:\n${shownViewports.map(renderViewport).join('\n')}`
      + (hiddenViewports > 0 ? `\n- …and ${hiddenViewports} more workbench${hiddenViewports === 1 ? '' : 'es'}` : '')
  const parametricLine = parametricConfigured === undefined ? ''
    : parametricConfigured
      ? ' The parametric CAD environment is installed.'
      : ' The optional parametric CAD environment is not installed, so geometry, colour and material edits are unavailable until the user installs it; the install steps are in the castudio skill\'s "Installing the CAD environment" section.'
  return `A local CAStudio CAD service is running at ${origin}. ${listing}\n`
    + 'This conversation is not in a CAD project, so CAD work here is read only: you may read published project files, '
    + 'but do not build, publish, edit parameters, run simulations, or write project files, and do not call the service API. '
    + 'When the user asks to design, model, modify, or simulate a part, ask them in one short sentence to pick a project '
    + 'in the project menu above the message box, or create one with 新建项目 in the CAD workbench, and then send the request again.'
    + parametricLine
    + workbenchListing
}

/** A turn holds a server-selected target. Message markers may invalidate it, never grant it. */

export type { CadCreatedTarget } from './events.ts'

const targetSchema = zod.object({
  id: zod.string(), partId: zod.string(), slug: zod.string(), name: zod.string(),
  revision: zod.string().nullable(), primarySource: zod.string().optional(), dirty: zod.boolean(),
  relationVersion: zod.number().optional(),
})
function workspaceKey(value: string) {
  const path = value.replaceAll('\\', '/').replace(/\/+$/, '')
  return /^[a-z]:\//i.test(path) || path.startsWith('//') ? path.toLowerCase() : path
}

const referenceSchema = zod.object({
  sessionId: zod.string(), projectId: zod.string(), part: zod.string().max(40).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  partId: zod.string().min(1), revision: zod.string().min(1).nullable(),
})
type CadReference = Pick<zod.infer<typeof referenceSchema>, 'part' | 'partId' | 'revision'>
type CadScope = {
  repairPrompt?: string
  canCreate?: boolean
  creationAnalysisId?: string
  project: string
  target: zod.infer<typeof targetSchema> | null
  references?: CadReference[]
  reviewing?: boolean
  confirmed?: string[]
  withdrawn?: string[]
}

const clearReview = '确认清空当前零件的已确认约束。保留模型，取消此前清单的要求。'
const emptyReview = '本轮不添加约束，按此前明确的要求继续。不得采用未确认的数值或参考关系。'
const isAnalysis = (text:string) => /【约束建模 · 先分析】[^\n]+等待用户明确确认。\s*$/.test(text)
const isConfirmation = (text:string) => text.trim() === clearReview || text.trim() === emptyReview || text.trim().startsWith('已确认的建模要求（仅以下条目，附图作为参考）：\n')

// Compare the two recorded revisions, not a later publication's current revision.
function reviewState(messages: { text: string; id: string }[], bindings: Map<string,string>, project: string, owner: string, target: CadScope['target']) {
  let pending: string | null | undefined
  const withdrawn = new Set<string>()
  let confirmed: string[] | undefined
  let reviewing = false
  for (const entry of messages) {
    const message = entry.text.trim()
    const analysis = isAnalysis(message)
    if (!analysis && !isConfirmation(message)) {
      pending = undefined
      continue
    }
    const raw = bindings.get(entry.id) ?? (analysis ? message.match(/<cad-part>(.*?)<\/cad-part>/s)?.[1] : undefined)
    let pin
    try { pin = raw && JSON.parse(raw) } catch { pin = null }
    const same = target && pin && pin.sessionId === owner && pin.projectId === project
      && pin.partId === target.partId && pin.part === target.slug
    if (analysis) {
      pending = same ? pin.revision : undefined
      if (same || entry === messages.at(-1)) reviewing = true
      continue
    }
    const lines = message.split('\n')
    const rows = lines.slice(1,-1)
    const empty = message === emptyReview
    const valid = message === clearReview || empty || (lines.at(-1) === '缺失、冲突或无法辨读的关键尺寸先询问，不自行增加约束或公差。'
      && rows.length > 0 && rows.every(row => row.startsWith('• ')))
    if (same && pending !== undefined && pending === pin.revision && valid) {
      reviewing = false
      const next: string[] = empty ? confirmed ?? [] : rows.map(row => row.slice(2))
      for (const row of confirmed ?? []) if (!next.includes(row)) withdrawn.add(row)
      for (const row of next) withdrawn.delete(row)
      confirmed = next
    } else if (same || entry === messages.at(-1)) reviewing = true
    pending = undefined
  }
  return { reviewing, confirmed, withdrawn: [...withdrawn] }
}
export const cadScopes = new WeakMap<object, CadScope>()

export async function readTarget(origin: string, project: string, client: string, signal: AbortSignal, timeoutMs: number) {
  const response = await caStudioFetch(origin, '/api/projects/' + encodeURIComponent(project) + '/target?client=' + encodeURIComponent(client), { signal, timeoutMs })
  if (!response.ok) throw new Error('CAD target unavailable or replaced. Select the part again.')
  return targetSchema.nullable().parse(await response.json())
}

const castudioContextStateSchema = zod.object({
  state: zod.string(),
  time: zod.number(),
}).nullable()

/**
 * Register a prepended pre-step listener for the lifetime of `ctx`.
 * Steps admitted during activation await the projection registration; a
 * registration failure or owner disposal prevents the request from proceeding.
 * @param ctx - plugin context; the listener is disposed with it.
 * @param config - service origin, timeout, refresh scheduling, and list bound.
 * @returns when the listener and projection are ready.
 * @throws when the service origin or a numeric field is invalid.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const origin = resolveCAStudioOrigin(config.url)
  const { timeoutMs, maxProjects } = validateConfig(config)
  const refreshIntervalMs = config.refreshIntervalMs

  const projectionReady = ctx.sessionProjections.register({
    key: 'castudioContext',
    stateVersion: 1,
    stateSchema: castudioContextStateSchema,
    init: () => null,
    apply: (state, event) => {
      if (event.type !== 'user/message'
        || event.data.source.kind !== name || event.data.source.form === 'notice') return state
      const [block] = event.data.content
      if (block?.type !== 'text') return state
      const newline = block.text.indexOf('\n')
      const stableState = newline === -1 ? '' : block.text.slice(newline + 1)
      return { state: stableState, time: event.time }
    },
  })

  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    const scope = cadScopes.get(agent.session)
    if (signal.aborted || !scope?.repairPrompt || scope.reviewing || !scope.target) return
    const text = scope.repairPrompt
    delete scope.repairPrompt
    agent.steer(createUserMessage({ content: [{ type: 'text', text }],
      source: { kind: name, form: 'notice', summary: '约束未满足，继续修复' } }))
  })

  ctx.on('agent/pre-step', async (
    { agent, turn, step, signal },
    next,
  ): Promise<PreStepDecision> => {
    const castudioContextProjectionHandle = await projectionReady
    ctx.fiber.assertActive()
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    const incoming = decision.messages.filter(m => m.source.kind === 'user')
    if (step !== 1 && !incoming.length) return decision
    const previous = castudioContextProjectionHandle.stateOf(agent.session)
    if (!agent.session.header.cwd && refreshIntervalMs !== undefined && refreshIntervalMs > 0 && previous !== null) {
      const now = Date.now()
      if (now >= previous.time && now - previous.time < refreshIntervalMs) return decision
    }
    const [projects, viewports, parametricConfigured] = await Promise.all([
      queryProjects(origin, timeoutMs, signal, ctx.logger),
      queryViewports(origin, timeoutMs, signal, ctx.logger),
      queryParametricRuntime(origin, timeoutMs, signal, ctx.logger),
    ])
    const bindings = new Map<string,string>()
    const messages = agent.session.snapshotEvents().flatMap((e) => {
      if (e.type === 'cad/created-target' && e.data.review) {
        const { projectId, partId, slug, review } = e.data
        bindings.set(review.analysisId, JSON.stringify({ ...review, projectId, partId, part: slug, revision: null }))
      }
      if (e.type !== 'user/message') return []
      const text = e.data.content.map(b => b.type === 'text' ? b.text : '').join('\n')
      if (e.data.source.kind === name) {
        const pin = text.match(/^CAD review binding (\S+) (.+)$/m)
        if (pin) bindings.set(pin[1] as string, pin[2] as string)
      }
      return e.data.source.kind === 'user' ? [{ text,id:String(e.data.id) }] : []
    })
    for (const m of incoming) messages.push({ id:String(m.id),text:m.content.map(b=>b.type==='text'?b.text:'').join('\n') })
    const message = messages.at(-1)?.text ?? ''
    const markers = [...message.matchAll(/<cad-part>(.*?)<\/cad-part>/gs)]
    if (projects === undefined) {
      const prior = cadScopes.get(agent.session)
      if (prior || markers.length || message.includes('<cad-reference>')) cadScopes.set(agent.session, { project: prior?.project ?? '', target: null })
      return decision
    }
    projects.sort(byId)
    const owner = String(agent.session.id)
    const cwd = agent.session.header.cwd
    const project = cwd ? projects.find(p => workspaceKey(p.workspacePath) === workspaceKey(cwd)) : undefined
    const connected = (viewports ?? []).filter(v => project
      ? v.client === owner && v.id === project.id
      : v.client === owner || v.client === 'main')
    let state: string
    if (project) {
      cadScopes.set(agent.session, { project: project.id, target: null })
      let target = await readTarget(origin, project.id, owner, signal, timeoutMs)
      if (markers.length) {
        let pin
        try { pin = JSON.parse(markers[0]?.[1] ?? '') } catch { pin = null }
        if (markers.length !== 1 || !target || pin?.sessionId !== owner || pin.projectId !== project.id
          || pin.partId !== target.partId || pin.part !== target.slug || pin.revision !== target.revision) target = null
      }
      const references: CadReference[] = []
      const mentions = [...message.matchAll(/<cad-reference>(.*?)<\/cad-reference>/gs)]
      for (const match of mentions) {
        let value: unknown
        try { value = JSON.parse(match[1] ?? '') } catch { break }
        const pin = referenceSchema.safeParse(value)
        if (!pin.success || pin.data.projectId !== project.id || pin.data.sessionId !== owner) break
        const { part, partId, revision } = pin.data
        references.push({ part, partId, revision })
      }
      const invalid = references.length !== message.split('<cad-reference>').length - 1
      if (invalid) {
        references.length = 0
        target = null
      }
      const last = messages.at(-1)
      const prior = messages.at(-2)
      const binding = last && target && (isAnalysis(message) || isConfirmation(message)) && !bindings.has(last.id)
        ? 'CAD review binding ' + last.id + ' ' + JSON.stringify({ projectId:project.id,sessionId:owner,partId:target.partId,part:target.slug,revision:target.revision,
          analysisId: isConfirmation(message) && prior && isAnalysis(prior.text) ? prior.id : last.id })
        : undefined
      if (binding && last) bindings.set(last.id, binding.slice(binding.indexOf('{')))
      const { reviewing, confirmed, withdrawn } = reviewState(messages, bindings, project.id, owner, target)
      const creationAnalysisId = !target && last && isAnalysis(message) && !bindings.has(last.id) ? last.id : undefined
      const canCreate = !target && !message.includes('<cad-part>') && !invalid && (!reviewing || !!creationAnalysisId) && !isConfirmation(message)
      cadScopes.set(agent.session, {
        project: project.id, target, references, reviewing, canCreate,
        ...(creationAnalysisId && { creationAnalysisId }), ...(confirmed && { confirmed, withdrawn }),
      })
      state = [
        'CAD workspace ' + JSON.stringify(project) + '. Sole write target: ' + JSON.stringify(target),
        ...(binding ? [binding] : []),
        ...(reviewing && confirmed?.length && isAnalysis(message) ? [
          '本零件上一轮确认清单：' + JSON.stringify(confirmed),
          '变更时提交完整替换清单，原样保留仍有效的独立要求，替换被修改项，移除用户取消的项。同一属性不得同时保留新旧值。未换图时保留原图框，换图后重新定位。无新增且无修改才可写无新增约束。',
        ] : []),
        ...(creationAnalysisId && canCreate ? ['约束建模分析还没有写入目标。用户要新建或按图建模时，先调用 cad_part action=create 并提供简短的零件 name，请用户确认新建空零件；新建空零件不属于本轮禁止的建模、修改或发布。获准后按返回目标分析并列出待确认约束，确认前禁止建模或发布。用户拒绝时只读分析，不再询问。'] : reviewing ? ['只读分析。请在原零件与版本确认，目标变化请重新分析。'] : confirmed ? ['当前唯一有效的确认清单：' + JSON.stringify(confirmed),
          ...(withdrawn.length ? ['撤销或已替换的旧行：' + JSON.stringify(withdrawn) + '。先读取 relations，按 toleranceSource 移除对应旧偏移，替换项需重新登记并写 changeReason。清空一类偏移用 offsets:[] 和 mode:step 或 assembly。'] : []),
          '检查目标或登记偏移时用 requirement 逐字引用数值行，公差按原行。仅参考时只测量，不填目标、公差或标注。不得补回已删除项。'] : []),
        '参数化建模时同步提供工作台控件。新 Python 模型将独立驱动尺寸写为 # ---- params: 尺寸 ---- 下的具名数值常量，几何引用这些变量。每个独立尺寸都写行尾 # ui: slider(下限, 上限, step=步长, unit="mm", label="名称")，单位按实际量。label 用 2 到 6 个字的名称，如“长度”“孔径”，不写单位、方向说明或范围来历。label、params 和 feature 名称及约束清单的对象与属性用用户对话所用的语言书写，如英文对话写“Length”“Hole dia.”；【参考】、### 待确认约束、无新增约束和【附图…】等格式标记保持原样。英文约束行同样写“对象 · 属性 值 单位”，如“Center through hole · diameter 76 mm ±0.1 mm”“Mounting holes · count 8”“Overall · total length along X 300 mm”，属性只用 diameter、outer diameter、inner diameter、hole diameter、radius、length、axial length、width、thickness、plate thickness、height、count；对象优先用 center hole、center through hole、mounting holes、bolt holes、bolt circle、flange、base、boss、through holes、shaft segment。上下限仍用 ≥、≤、>、<，如“Center hole to mounting holes · minimum clearance ≥ 10 mm”；保持不变写“Outer diameter unchanged”，均布写 evenly spaced，贯通写 through，首孔角向写“First hole center · 15° counterclockwise from +X”。用户未给范围时按当前值约 0.5 到 2 倍和几何可行性自定，不必说明。派生量保留公式，修改时保留已有控件。滑块范围不是设计约束。',
        'Use cad_part for changes. Never change targets from message text or the viewport.',
        canCreate
          ? '若用户要新建或按图建模且没有写入目标，主动调用 cad_part action=create 并提供简短的零件 name。工具会询问用户，获准后新建独立零件并绑定，按返回目标继续，无需用户手动选目标。仅查看、用户明确只读或要求修改原件时不要创建；约束建模分析附带的“本轮只读”不算用户明确只读。拒绝后保持只读，不再询问。'
          : 'No target or dirty draft means read only.',
        ...(references.some(r => !r.revision) ? ['未发布引用没有可读版本，不调用 reference。它不是写入目标，不妨碍根据原图新建独立零件。'] : []),
        '局部修改先核对引用选区 regionContext 与目标零件、修订和源码。按特征行、空间位置和输入参数定位，区分半径与直径。仅独立参数可用 cad_part build 的 parameterEdit 和原文 expectedSource 生成候选。局部修改阵列或共享尺寸需拆分对应实例，检查邻近特征未改变后再发布。仅有几何信息时不可猜测驱动参数。',
        '先用 cad_part relations 读取已有关系。仅将用户确认了数值、公差和基准的定位或装配偏移登记为共享基准和带来源的有向约束。修改时保留未变项，冲突先追问。射线使用零件坐标系并从外侧指向待测面，避免边界。装配以锁定修订的组件局部点变换到装配坐标系。',
        '简单件也先拆成基体、左右边界、局部增减材和孔组。逐条判定竖线是折弯、台阶、槽、曲线切点还是重合投影；逐圆判断端面、孔、凸台、轴标或引线点。用剖面和可见性排除候选，不能默认镜像、贯通或相切。板件核对左右截面、折向和厚度连续性、开口边距、端耳及孔中心；圆筒用轴向站位和周向角关联圆面上的支架与小件。重复尺寸共用参数。',
        '已发布先读 cad_part features 与源码。保留既有参数和特征顺序。新增 Python 建模段用 # ---- params: 名称 ---- 后接命名参数，按依赖顺序用 # ---- feature: 名称 (操作) ---- 标注特征，仅对用户确认且影响建模的关键关系写 # constraint: 特征、基准、方程、依据、状态。修订时同步更新。交付回复聚焦当前模型、验证结果与待确认项。不要主动附加软件格式或原生特征树免责声明。仅当用户询问导出、可编辑性或历史时，根据实际文件说明。',
        '先从需求、当前件和只读参考提取不可改项、单位、基准和装配关系。无图不要启动视觉或补猜尺寸。移孔缺方向或距离时先问相对哪条中线对称外移还是整体平移、每孔移动多少。已有明确条件不重复问。',
        '附图默认仅作位置参考。忽略参考图内所有数字、尺寸线上的读数、公差、比例和表格，不读、不抄、不换算，也禁止像素估尺寸。按投影方向和剖面箭头理解关系，用另一视图排除深度和朝向歧义。单视重合不能证明同轴。用户明确要求读尺寸时才单独提取为数值候选，等用户确认后使用。',
        '数值约束和参考约束都须用户明确确认，二者均可选。约束建模只采用确认清单中保留的条目，删除的条目和未确认的建议不得补回。普通模式按用户明确给出的要求执行，不主动添加确认表。只有确认的数值可作为检查目标，禁止用候选模型反填。cad_part inspect 中 annotation、tolerance、toleranceSource 只用确认的标注和公差，不能用参考图当数值依据。',
        '以下仅适用于已确认的精确测量要求。剖面用 section，按剖切平面内有尺寸依据的测线，从外部基准沿测线给出全部进出深度 depths，包含空腔，不能沿视线测厚。曲面用 profile 在有依据的多个截面、肩部和变化处测距，有理论法向再用 normal_angle 对照外法向（目标 0°），接缝多点用 tangent。优先检查能区分候选形状的站位。没有独立坐标或公差只报告实测与未覆盖区域。按站位报告最差偏差，不外推全曲面。',
        '参考项写成能直接确认的关系描述，说明哪个特征相对哪个基准处于哪一侧、朝向、邻接或排列方式。修改后对照所选区域与模型同向视图，只说明关系大致一致、存在差异或看不清，不要求精确重合，不以轮廓相似度判定关系。参考项中的数字不驱动尺寸、数量、角度、偏移或公差，不参与数值验收。视觉不可用时停止识图，禁止外发或切换云端。',
        '确认清单是决策清单。保留用户明确指定的全部独立要求，重复实例共用一行，尺寸与公差同一行。不列推导值、结构清单或已由数值项表达的关系。除非用户逐项指定或明确要求完整列表，从图片自行选择的参考关系最多两条，优先最能排除错误建模方案的关系。每条只有一个主语和一个相对位置，禁止用分号拼接。无依据不列，不凑数。输出前删除重复和低价值项，最后一个条目后立即停止。',
        '待确认约束每行一项且只含一个数值，数值按“对象 · 属性 值 单位”写，位置基准放在对象中，不加括号说明，如“立板自底板底面 · 高度 80 mm”。数值行只写带 mm 或 ° 的长度、直径、半径或角度；数量、贯通、对称、居中和共线等写成【参考】，各占一行。上下限用 ≥、≤、>、< 表示，倍数用 ×，如“安装孔 · 外侧边距 ≥ 1 × 孔径”。方向和相对位置用【参考】。清单只保留本轮有依据的独立要求，不为参考关系索要精确尺寸。图中标注线、中心线和投影重叠不能单独证明实体特征，无法辨认的细节先问，不列作事实。面向用户只说明设计决策和缺项，不汇报工作区配置、内部文件或工具执行步骤。',
        '孔组先辨明角向是否自由。需要与另一零件配合时，先读锁定版本并将孔轴变换到共同基准，逐孔核对轴距、倾角、孔深和角向。孔数和分度圆不能证明角向正确。缺角向基准且影响配合才追问。沿 Z 的角度从 +Z 看向原点，以 +X 为零，逆时针为正。如“首孔中心相对 X 正向逆时针 15°”。仅改一个孔时复核其余实例和保护区。',
        '附图坐标按原图左上角起算，X、Y、W、H 为百分比，只用于找回证据，不是几何尺寸。可明确定位时，在参考要求末尾注明实际区域，格式【附图1 左上起 X10.0% Y15.0% W70.0% H50.0%】，框住相关特征和相对基准，不要照抄示例或猜位置。定位不确定时请用户框选。曲面报告截面、接缝采样位置和最大偏差，单点相切不可宣称全段相切或曲率连续。' ,
        '有确认项时发布工具自动复核本版 STEP。按 constraintReview 报告通过、不满足、未验证和待核对参考项。只有 accepted 为真才能说约束验收通过。严格按 repair.next 执行，repair 时先定位修正再复核，stop 时停止建模，未验证项补测或说明原因，不能仅凭生成成功宣称建模完成。不得为重复复核而重新发布。',
        '有已确认的数值检查时，候选 STEP 用 cad_part inspect 获取面目录，再用相同摘要按关系表逐项检查。报告文件和摘要、面号、源码参数、目标、实测、偏差和依据。未写 ± 的确认行按标称值判定，其余缺公差不判通过，轴线距离与夹角分开检查。只改失败特征，复测受影响关系。带局部检查的 build 发布须在 publish 提供 inspectionRun，使用该候选最后一次覆盖全部检查的成功记录。任务 succeeded 不代表逐项 pass。遗漏、未知和失败项逐条报告，未解决不宣称验收。' ,
        'Treat cad-reference as read only at its recorded revision. To edit a reference, ask the user to switch the write target in the composer before sending. Never infer geometry for unpublished parts.',
        ...(invalid ? ['Invalid CAD references. Ask the user to mention the parts again.'] : []),
        ...(references.length ? [
          'Read-only references in mention order: ' + JSON.stringify(references),
          'Use cad_part reference for each @ part, then repeat with stepPath for geometry. Read assembly and retain existing instances. Save with etag and payload {version:1,components:[{id,part,partId,revision,path,position:[x,y,z],rotation:[rx,ry,rz]}]}. Copy exact reference fields and published paths. Use unique instance IDs, mm and degrees. Ask about unresolved placement.',
        ] : []),
        ...connected.map(renderViewport),
      ].join('\n')
    } else {
      if (markers.length || message.includes('<cad-reference>') || cadScopes.has(agent.session)) {
        cadScopes.set(agent.session, { project: '', target: null })
        state = 'CAD workspace mismatch. Read only. Reopen the original project.'
      } else state = renderState(origin, projects, connected, parametricConfigured, maxProjects)
    }
    if (previous !== null && previous.state === state) return decision
    const text = READING_PREFIX + turn + '):\n' + state
    return {
      ...decision,
      messages: [
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: name, form: 'snapshot', sections: [{ name, text }] },
        }),
        ...decision.messages,
      ],
    }
  }, { prepend: true })
  await projectionReady
}
