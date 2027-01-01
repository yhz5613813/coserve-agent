/**
 * Model-facing `cad_workbench` tool for the live CAStudio CAD workbench. The
 * tool lists the workbenches whose viewport pages are currently reporting
 * (`GET /api/dsh/viewports`), resolves the target project, resolves part names
 * against the freshly reported mesh list, and dispatches the matching
 * whitelist command (`POST /api/projects/:id/viewport/command`) or reads the
 * viewport state (`GET /api/projects/:id/viewport/state`). Every command may
 * carry `partSlug`, sent as the command's `part`, and every result names the
 * part the viewer shows. It only ever talks
 * to the loopback CAStudio service and changes view state; the only file it
 * can produce is the viewport PNG the service itself writes for `snapshot`.
 *
 * The origin resolves exactly like `@deepseek-ai/dsh-castudio-context`
 * (config `url`, then `COSERVE_CASTUDIO_URL`, then the loopback default) and
 * the wire helpers are imported from that package rather than duplicated.
 *
 * @module @deepseek-ai/dsh-tool-castudio
 */

import { setTimeout as delay } from 'node:timers/promises'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-settings'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  caStudioFetch,
  readTarget,
  cadScopes,
  describeCadFace,
  describeRegion,
  parseCAStudioViewportState,
  parseCAStudioViewports,
  resolveCAStudioOrigin,
} from '@deepseek-ai/dsh-castudio-context'
import type {
  CAStudioConnectedViewport,
  CAStudioViewportMesh,
  CAStudioViewportState,
} from '@deepseek-ai/dsh-castudio-context'

import { confirmedCheck, measurableRow } from './confirmed.ts'
import { isDeepStrictEqual } from 'node:util'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-castudio'

/** The tool registry this plugin contributes to. */
export const inject = ['tools']

type RepairReview = { revision: string; checks: { title: string; status: string; actual: string }[] }

// This object lives only as long as the selected target's current user turn.
// A build spends one attempt before dispatch. Notebook edits share one attempt
// until the cell batch runs or publishes, with a separate cap on cell writes.
class RepairBudget {
  used = 0
  stop = ''
  private failures?: Set<number>
  private measured = new Set<number>()
  private run: string | undefined
  private cells = 0
  private executed = false
  constructor(readonly limit: number, readonly notebook: boolean) {}

  review(review: RepairReview) {
    const failed = new Set<number>()
    const problems: string[] = []
    let regression = false
    review.checks.forEach((check, i) => {
      if (check.status === 'fail') {
        failed.add(i)
        problems.push(JSON.stringify([check.title, check.actual]))
        if (this.failures && !this.failures.has(i)) regression = true
      }
      if (this.measured.has(i) && check.status === 'unknown') regression = true
      if (check.status !== 'unknown') this.measured.add(i)
    })
    this.stop = regression ? '出现新失败或失去测量依据' : !failed.size ? '无可自动修正的失败项'
      : this.failures && failed.size >= this.failures.size ? '失败项未减少'
        : this.used >= this.limit ? '修复预算已用尽' : ''
    this.failures = failed
    this.run = undefined
    this.cells = 0
    this.executed = false
    const instruction = this.stop ? this.stop + '。停止修改，报告验收结果和遗留项。'
      : '继续自动修复，仅修正以下实测不满足项（约束、实测）：' + problems.join('、') +
        '。读取最新源码，保持已通过项、数据来源和公差不变，按原工作流构建、检查、发布并复核。不得改写清单、改换目标或绕过确认。缺依据先停下询问。'
    return { limit: this.limit, used: this.used, remaining: this.limit - this.used, next: this.stop ? 'stop' : 'repair', instruction }
  }

  reserve(action: string, run?: string) {
    if (this.stop) throw new Error(this.stop + '，停止修改。')
    if (this.notebook !== ['edit_cell','insert_cell','run_cells','publish_parametric'].includes(action))
      throw new Error('修复必须沿用原建模方式。')
    if (action === 'publish') {
      if (!run || run !== this.run) throw new Error('只能发布本轮修复候选。')
      this.run = undefined
      return
    }
    if (action === 'publish_parametric') {
      if (!this.cells || !this.executed) throw new Error('先修改并运行本轮参数单元。')
      this.cells = 0
      return
    }
    if (action === 'run_cells') {
      if (!this.cells || this.executed) throw new Error('不得重复运行同一批单元。')
      this.executed = true
      return
    }
    if (action === 'build' || !this.cells || this.executed) {
      if (this.used >= this.limit) throw new Error('修复预算已用尽，停止修改。')
      this.used++
      this.run = undefined
      this.cells = 0
      this.executed = false
    }
    if (this.notebook && ++this.cells > 8) throw new Error('单轮修复最多编辑 8 个单元。')
  }

  built(id: string) { this.run = id }
}

/** CAStudio service scheduling bounds. Invalid values fail plugin load. */
export interface Config {
  /** Service origin such as `http://127.0.0.1:4317`. Omit to read `COSERVE_CASTUDIO_URL`, then the default loopback origin. */
  url?: string
  /** Per-request timeout in milliseconds for workbench listing and state reads. */
  stateTimeoutMs?: number
  /** Per-request timeout in milliseconds for viewport commands; the service answers within 10 seconds. */
  commandTimeoutMs?: number
  /** Extra attempts per confirmed modeling turn, 0–5. Defaults to two. */
  repairBudget?: number
}

/** Schemastery validation for {@link Config}. */
export const Config: z<Config> = z.object({
  url: z.string(),
  stateTimeoutMs: z.number(),
  commandTimeoutMs: z.number(),
  repairBudget: z.number(),
})

/** Default bound for listing and reading viewport state. */
const DEFAULT_STATE_TIMEOUT_MS = 3_000

/** Default bound for one viewport command; above the service's own 10-second answer window. */
const DEFAULT_COMMAND_TIMEOUT_MS = 12_000

/** Cold marimo startup and full graph runs can exceed a viewport command. */
const DEFAULT_NOTEBOOK_TIMEOUT_MS = 180_000

/** Delivery compression alone may take five minutes before the server hashes the archive. */
const DEFAULT_OPTIMIZATION_TIMEOUT_MS = 330_000

/** Cap on part rows inside one state result so a large model cannot flood the context. */
const MAX_PART_ROWS = 200

/** Cap on part candidates named in resolution errors. */
const MAX_PART_CANDIDATES = 20

type Action = 'state' | 'snapshot' | 'fit' | 'select' | 'select_face' | 'visible' | 'options' | 'workspace' | 'open' | 'panel'

const ACTIONS = ['state', 'snapshot', 'fit', 'select', 'select_face', 'visible', 'options', 'workspace', 'open', 'panel'] as const

/** Fields each action accepts; anything else is rejected before any request. */
const ACTION_FIELDS: Record<Action, ReadonlySet<string>> = {
  state: new Set(['action', 'project', 'partSlug']),
  snapshot: new Set(['action', 'project', 'partSlug']),
  fit: new Set(['action', 'project', 'partSlug', 'view']),
  select: new Set(['action', 'project', 'partSlug', 'part']),
  select_face: new Set(['action', 'project', 'partSlug', 'part', 'face']),
  visible: new Set(['action', 'project', 'partSlug', 'part', 'visible']),
  options: new Set(['action', 'project', 'partSlug', 'options']),
  workspace: new Set(['action', 'project', 'partSlug', 'workspace']),
  open: new Set(['action', 'project', 'partSlug', 'path']),
  panel: new Set(['action', 'project', 'partSlug', 'panel', 'state']),
}

/** Fields each action requires beyond `action` itself. */
const ACTION_REQUIRED: Record<Action, readonly string[]> = {
  state: [],
  snapshot: [],
  fit: [],
  select: ['part'],
  select_face: ['part', 'face'],
  visible: ['part', 'visible'],
  options: ['options'],
  workspace: ['workspace'],
  open: ['path'],
  panel: ['panel', 'state'],
}

/** Short human titles for pending cards, keyed by action. */
const ACTION_TITLES: Record<Action, string> = {
  state: 'read state',
  snapshot: 'snapshot',
  fit: 'fit view',
  select: 'select part',
  select_face: 'select face',
  visible: 'set visibility',
  options: 'display options',
  workspace: 'switch workspace',
  open: 'open file',
  panel: 'panel',
}

/** Plain-language workbench tab names, mirroring the context reading. */
const WORKSPACE_LABELS: Record<CAStudioViewportState['workspace'], string> = {
  model: 'model preview',
  parametric: 'parametric modeling',
  structural: 'structural simulation',
  thermal: 'thermal simulation',
}

const MODEL_STATUS_LABELS: Record<CAStudioViewportState['model']['status'], string> = {
  empty: 'no model loaded',
  loading: 'loading',
  ready: 'loaded',
  error: 'failed to load',
}

/** Reject scheduling bounds that cannot represent their contracts. */
function validateConfig(config: { stateTimeoutMs?: number; commandTimeoutMs?: number }): {
  stateTimeoutMs: number
  commandTimeoutMs: number
} {
  const stateTimeoutMs = config.stateTimeoutMs ?? DEFAULT_STATE_TIMEOUT_MS
  const commandTimeoutMs = config.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  if (!Number.isSafeInteger(stateTimeoutMs) || stateTimeoutMs <= 0) {
    throw new TypeError(`tool-castudio: stateTimeoutMs must be a positive safe integer, got ${String(config.stateTimeoutMs)}`)
  }
  if (!Number.isSafeInteger(commandTimeoutMs) || commandTimeoutMs <= 0) {
    throw new TypeError(`tool-castudio: commandTimeoutMs must be a positive safe integer, got ${String(config.commandTimeoutMs)}`)
  }
  return { stateTimeoutMs, commandTimeoutMs }
}

/** Re-throw caller cancellation; wrap every other transport failure in a model-facing message. */
function transportError(origin: string, error: unknown, signal: AbortSignal): Error {
  if (signal.aborted) return error instanceof Error ? error : new Error(String(error))
  const detail = error instanceof Error ? error.message : String(error)
  return new Error(`cad_workbench: cannot reach the CAStudio service at ${origin} (${detail})`)
}

/** List the connected workbenches, or throw a model-facing failure. */
async function listWorkbenches(
  origin: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<CAStudioConnectedViewport[]> {
  let response: Response
  try {
    response = await caStudioFetch(origin, '/api/dsh/viewports', { timeoutMs, signal })
  } catch (error) {
    throw transportError(origin, error, signal)
  }
  if (!response.ok) {
    throw new Error(`cad_workbench: the CAStudio service answered HTTP ${response.status} while listing CAD workbenches`)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    if (signal.aborted) throw error
    throw new Error('cad_workbench: the CAStudio workbench list is not valid JSON')
  }
  const viewports = parseCAStudioViewports(body)
  if (viewports === undefined) {
    throw new Error('cad_workbench: the CAStudio workbench list has an unexpected shape')
  }
  return viewports
}

/** One row of `GET /api/projects/:id/viewport/state`. */
interface ViewportReport {
  connected: boolean
  ageMs: number | null
  state: CAStudioViewportState | null
}

/** Read one workbench's live viewport state, or throw a model-facing failure. */
async function readViewportState(
  origin: string,
  viewport: CAStudioConnectedViewport,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ViewportReport> {
  let response: Response
  try {
    response = await caStudioFetch(origin, `/api/projects/${viewport.id}/viewport/state?client=${encodeURIComponent(viewport.client)}`, { timeoutMs, signal })
  } catch (error) {
    throw transportError(origin, error, signal)
  }
  if (!response.ok) {
    throw new Error(
      `cad_workbench: workbench "${viewport.name}" (id ${viewport.id}) is not reporting state (HTTP ${response.status}); `
      + 'ask the user to keep the CAD workbench tab open',
    )
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    if (signal.aborted) throw error
    throw new Error(`cad_workbench: the viewport state of workbench "${viewport.name}" is not valid JSON`)
  }
  if (typeof body !== 'object' || body === null) {
    throw new Error(`cad_workbench: the viewport state of workbench "${viewport.name}" has an unexpected shape`)
  }
  const raw = body as Record<string, unknown>
  if (typeof raw.connected !== 'boolean') {
    throw new Error(`cad_workbench: the viewport state of workbench "${viewport.name}" has an unexpected shape`)
  }
  let state: CAStudioViewportState | null = null
  if (raw.state !== null) {
    const parsed = parseCAStudioViewportState(raw.state)
    if (parsed === undefined) {
      throw new Error(`cad_workbench: the viewport state of workbench "${viewport.name}" has an unexpected shape`)
    }
    state = parsed
  }
  return {
    connected: raw.connected,
    ageMs: typeof raw.ageMs === 'number' ? raw.ageMs : null,
    state,
  }
}

/** The `snapshot` payload a command response carries and the canonical output repeats. */
interface SnapshotInfo {
  path: string
  absolutePath: string
  width: number
  height: number
  bytes: number
}

/** Canonical output shapes, mirroring `output.schema` for typed render/execute code. */
interface ProjectInfo {
  id: string
  name: string
}

interface ProjectedModel {
  path: string | null
  demo: boolean
  status: string
  error?: string
}

interface ProjectedPart {
  id: string
  name: string
  visible: boolean
}

interface ProjectedSelection {
  face?: string
  meshId: string
  name: string
}

interface ProjectedOptions {
  edges: boolean
  grid: boolean
  ortho: boolean
  section: number
  explode: number
  mode: string
}

interface ProjectedCamera {
  position: number[]
  target: number[]
  projection: string
}

interface ProjectedState {
  workspace: string
  model: ProjectedModel
  parts: ProjectedPart[]
  totalParts: number
  hiddenParts: number
  selection: ProjectedSelection | null
  options: ProjectedOptions
  camera: ProjectedCamera | null
}

/** The CAD part (`default` or a `parts/<slug>/` folder) the viewer shows. */
interface PartInfo {
  slug: string
  name: string
}

interface ToolOutput {
  project: ProjectInfo
  part: PartInfo
  action: string
  state?: ProjectedState
  snapshot?: SnapshotInfo
}

/** Parse and validate the optional snapshot block of a command response. */
function parseSnapshot(body: unknown): SnapshotInfo | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const raw = body as Record<string, unknown>
  if (typeof raw.path !== 'string' || typeof raw.absolutePath !== 'string'
    || typeof raw.width !== 'number' || typeof raw.height !== 'number'
    || typeof raw.bytes !== 'number') return undefined
  return {
    path: raw.path,
    absolutePath: raw.absolutePath,
    width: raw.width,
    height: raw.height,
    bytes: raw.bytes,
  }
}

/** Dispatch one whitelist command and return the service's response body. */
async function postCommand(
  origin: string,
  viewport: CAStudioConnectedViewport,
  command: Record<string, unknown>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ state: CAStudioViewportState | null; snapshot?: SnapshotInfo }> {
  let response: Response
  try {
    response = await caStudioFetch(origin, `/api/projects/${viewport.id}/viewport/command?client=${encodeURIComponent(viewport.client)}`, {
      method: 'POST',
      body: command,
      timeoutMs,
      signal,
    })
  } catch (error) {
    throw transportError(origin, error, signal)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    if (signal.aborted) throw error
    body = undefined
  }
  if (!response.ok) {
    const detail = typeof body === 'object' && body !== null
      && typeof (body as Record<string, unknown>).error === 'string'
      ? ` ${String((body as Record<string, unknown>).error)}`
      : ''
    const mismatch = response.status === 409 && typeof command.part === 'string' && command.action !== 'open'
      ? ` If the viewer shows a different part than "${command.part}", call action "open" with partSlug "${command.part}" to switch to it, or read the part it shows with action "state".`
      : ''
    throw new Error(`cad_workbench: the CAD workbench rejected the command (HTTP ${response.status}).${detail}${mismatch}`)
  }
  if (typeof body !== 'object' || body === null) {
    throw new Error('cad_workbench: the CAD workbench command response has an unexpected shape')
  }
  const raw = body as Record<string, unknown>
  let state: CAStudioViewportState | null = null
  if (raw.state !== undefined && raw.state !== null) {
    const parsed = parseCAStudioViewportState(raw.state)
    if (parsed === undefined) {
      throw new Error('cad_workbench: the CAD workbench command response has an unexpected shape')
    }
    state = parsed
  }
  const snapshot = raw.snapshot === undefined ? undefined : parseSnapshot(raw.snapshot)
  if (raw.snapshot !== undefined && snapshot === undefined) {
    throw new Error('cad_workbench: the CAD workbench snapshot payload has an unexpected shape')
  }
  return { state, ...(snapshot === undefined ? {} : { snapshot }) }
}

/** Pick the target workbench: explicit id, the only connected one, or a clear choice error. */
function selectWorkbench(
  viewports: readonly CAStudioConnectedViewport[],
  project: string | undefined,
): CAStudioConnectedViewport {
  if (project !== undefined) {
    const found = viewports.find(viewport => viewport.id === project)
    if (found !== undefined) return found
    const connected = viewports.map(viewport => `"${viewport.name}" (id ${viewport.id})`).join(', ') || 'none'
    throw new Error(
      `cad_workbench: no connected CAD workbench has id "${project}". Connected workbenches: ${connected}. `
      + 'Omit "project" when only one workbench is open.',
    )
  }
  if (viewports.length === 0) {
    throw new Error(
      'cad_workbench: no CAD workbench is open. Ask the user to open the CAD workbench tab in CAStudio, then retry.',
    )
  }
  if (viewports.length > 1) {
    const choices = viewports.map(viewport => `"${viewport.name}" (id ${viewport.id})`).join(', ')
    throw new Error(`cad_workbench: ${viewports.length} CAD workbenches are open; pass "project" to choose one: ${choices}.`)
  }
  return viewports[0] as CAStudioConnectedViewport
}

/** Format one part candidate for error messages. */
function partLabel(mesh: CAStudioViewportMesh): string {
  const name = typeof mesh.name === 'string' && mesh.name.length > 0 ? `"${mesh.name}"` : 'unnamed part'
  return `${name} (id ${typeof mesh.id === 'string' ? mesh.id : '?'})`
}

/** Bounded candidate list for resolution errors. */
function candidateList(meshes: readonly CAStudioViewportMesh[]): string {
  const valid = meshes.filter(mesh => typeof mesh.id === 'string' && mesh.id.length > 0)
  if (valid.length === 0) return 'none'
  const shown = valid.slice(0, MAX_PART_CANDIDATES).map(partLabel).join(', ')
  const rest = valid.length - Math.min(valid.length, MAX_PART_CANDIDATES)
  return rest > 0 ? `${shown}, …and ${rest} more` : shown
}

/**
 * Resolve a `part` argument to a mesh id: an exact id wins, then an exact
 * name; ambiguous or unknown names fail with the candidate list.
 */
function resolvePart(meshes: readonly CAStudioViewportMesh[], part: string): string {
  const byId = meshes.find(mesh => mesh.id === part)
  if (byId !== undefined && typeof byId.id === 'string') return byId.id
  const named = meshes.filter(mesh => mesh.name === part)
  const [firstNamed] = named
  if (named.length === 1 && firstNamed !== undefined && typeof firstNamed.id === 'string') return firstNamed.id
  if (named.length > 1) {
    throw new Error(
      `cad_workbench: part name "${part}" matches ${named.length} parts; pass a part id instead: ${candidateList(named)}.`,
    )
  }
  throw new Error(
    `cad_workbench: no part has id or exact name "${part}". Available parts: ${candidateList(meshes)}.`,
  )
}

/** The part a reported state shows; a page that predates parts shows the project root, part `default`. */
function shownPart(state: CAStudioViewportState): PartInfo {
  return state.part === undefined ? { slug: 'default', name: 'default' } : { slug: state.part.slug, name: state.part.name }
}

/** Project one reported state into the bounded canonical output shape. */
function projectState(state: CAStudioViewportState): ProjectedState {
  const meshes = state.meshes.filter(
    (mesh): mesh is CAStudioViewportMesh & { id: string; name: string } =>
      typeof mesh.id === 'string' && typeof mesh.name === 'string',
  )
  const hidden = meshes.filter(mesh => mesh.visible === false).length
  const face = [describeCadFace(state.selection?.cadFace), describeRegion(state.selection?.regionContext)].filter(Boolean).join(' · ')
  const selection = state.selection
  const options = state.options
  const camera = state.camera
  const model: ProjectedModel = {
    path: typeof state.model.path === 'string' ? state.model.path : null,
    demo: state.model.demo === true,
    status: state.model.status,
    ...(typeof state.model.error === 'string' ? { error: state.model.error } : {}),
  }
  return {
    workspace: state.workspace,
    model,
    parts: meshes.slice(0, MAX_PART_ROWS).map(mesh => ({
      id: mesh.id,
      name: mesh.name,
      visible: mesh.visible === true,
    })),
    totalParts: state.meshes.length,
    hiddenParts: hidden,
    selection: selection === null || typeof selection !== 'object'
      ? null
      : {
        meshId: typeof selection.meshId === 'string' ? selection.meshId : '',
        name: typeof selection.name === 'string' ? selection.name : '',
        ...(face ? { face } : {}),
      },
    options: {
      edges: options.edges === true,
      grid: options.grid === true,
      ortho: options.ortho === true,
      section: typeof options.section === 'number' ? options.section : 100,
      explode: typeof options.explode === 'number' ? options.explode : 0,
      mode: options.mode === 'face' ? 'face' : 'component',
    },
    camera: camera === null || typeof camera !== 'object'
      ? null
      : {
        position: Array.isArray(camera.position) ? [...camera.position] : [0, 0, 0],
        target: Array.isArray(camera.target) ? [...camera.target] : [0, 0, 0],
        projection: camera.projection === 'orthographic' ? 'orthographic' : 'perspective',
      },
  }
}

/**
 * One line per reported part (at most `MAX_PART_ROWS`) so the model can name a part to `select`, `select_face`
 * or `visible`; a `state` read is the only result that lists them.
 */
function renderPartRows(state: ProjectedState): string[] {
  const rows = state.parts.map(part => `  - ${part.name.length > 0 ? `"${part.name}"` : 'unnamed part'} (id ${part.id})${part.visible ? '' : ' [hidden]'}`)
  const omitted = state.totalParts - state.parts.length
  return omitted > 0 ? [...rows, `  - …and ${omitted} more`] : rows
}

/** Render the model-facing text for one canonical result. */
function renderText(
  action: Action,
  project: ProjectInfo,
  part: PartInfo,
  state: ProjectedState | undefined,
  snapshot: SnapshotInfo | undefined,
): string {
  const header = `CAD workbench "${project.name}" (id ${project.id}), part "${part.name}" (${part.slug})`
  if (action === 'snapshot' && snapshot !== undefined) {
    return `${header}: viewport snapshot saved.\n`
      + `File: ${snapshot.absolutePath} (workspace-relative path: ${snapshot.path}; ${snapshot.width}×${snapshot.height}, ${snapshot.bytes} bytes).\n`
      + 'Open it with the read_image tool to actually see the image.'
  }
  if (state === undefined) {
    return `${header}: ${ACTION_TITLES[action]} applied; the workbench did not report a new state.`
  }
  const subject = state.model.demo ? 'demonstration geometry' : state.model.path ?? 'no model file'
  const status = MODEL_STATUS_LABELS[state.model.status as CAStudioViewportState['model']['status']]
    ?? state.model.status
  const selection = state.selection
  const selectionText = selection === null || (selection.name === '' && selection.meshId === '')
    ? 'nothing selected'
    : selection.name === '' ? `part id ${selection.meshId}` : `"${selection.name}" (${selection.meshId})`
  const lines = [
    `Model: ${subject} — ${status}`,
    `Meshes: ${state.totalParts} total, ${state.hiddenParts} hidden`,
    ...(action === 'state' ? renderPartRows(state) : []),
    `Selection: ${[selectionText, selection?.face].filter(Boolean).join(' · ')}`,
    `Options: ortho ${state.options.ortho ? 'on' : 'off'}, section ${state.options.section}%, explode ${state.options.explode}, mode ${state.options.mode}`,
  ]
  if (state.camera !== null) {
    lines.push(`Camera: position [${state.camera.position.join(', ')}], target [${state.camera.target.join(', ')}], ${state.camera.projection}`)
  }
  const tab = WORKSPACE_LABELS[state.workspace as CAStudioViewportState['workspace']] ?? state.workspace
  const prefix = action === 'state' ? `${header} — tab: ${tab}\nCurrent state:` : `${header}: ${ACTION_TITLES[action]} applied.`
  return `${prefix}\n${lines.join('\n')}`
}

/** Display-option fields the `options` action accepts. */
interface OptionsInput {
  edges?: boolean
  grid?: boolean
  ortho?: boolean
  section?: number
  explode?: number
  mode?: 'component' | 'face'
}

/** Build the whitelist command body for one validated action. */
function buildCommand(
  action: Action,
  args: {
    view?: 'iso' | 'top' | 'front' | 'right'
    part?: string
    face?: number
    visible?: boolean
    options?: OptionsInput
    workspace?: CAStudioViewportState['workspace']
    path?: string
    panel?: 'viewer' | 'editor' | 'files' | 'properties'
    state?: 'expand' | 'collapse'
  },
  meshId: string | undefined,
): Record<string, unknown> {
  switch (action) {
    case 'open': return { action: 'open', path: args.path }
    case 'panel': return { action: 'panel', panel: args.panel, state: args.state }
    case 'snapshot': return { action: 'snapshot' }
    case 'fit': return args.view === undefined ? { action: 'fit' } : { action: 'fit', view: args.view }
    case 'select': return { action: 'select', meshId: meshId ?? null }
    case 'select_face': return { action: 'select_face', meshId, face: args.face }
    case 'visible': return { action: 'visible', meshId, visible: args.visible }
    case 'options': return { action: 'options', options: args.options }
    case 'workspace': return { action: 'workspace', workspace: args.workspace }
    default: throw new Error(`cad_workbench: action "${action}" does not dispatch a command`)
  }
}

/**
 * Register the `cad_workbench` tool for the lifetime of `ctx`.
 * @param ctx - plugin context; the registration is disposed with it.
 * @param config - service origin and the two request timeout bounds.
 * @returns when the tool is registered.
 * @throws when the service origin or a timeout is invalid.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const limit = config.repairBudget ?? Number(process.env.COSERVE_CAD_REPAIR_BUDGET ?? 2)
  if (!Number.isInteger(limit) || limit < 0 || limit > 5) throw new TypeError('repairBudget must be an integer from 0 to 5')
  const repairs = new WeakMap<object, RepairBudget>()
  const writing = new WeakSet<object>()
  const origin = resolveCAStudioOrigin(config.url)
  const { stateTimeoutMs, commandTimeoutMs } = validateConfig(config)

  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session
    // A prepared project remains restricted even on the first offline turn.
    if (session && !cadScopes.has(session) && session.header.cwd) {
      for (const folder of ['.coserve', '.agents', '.claude']) {
        const skill = join(session.header.cwd, folder, 'skills', 'castudio', 'SKILL.md')
        try {
          if (!(await stat(skill)).isFile()) continue
          cadScopes.set(session, { project: '', target: null })
          break
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    }
    if (session && exec.name === 'ask_user_question') {
      const scope = cadScopes.get(session)
      if (scope) delete scope.repairPrompt
    }
    if (session && cadScopes.has(session) && exec.name === 'read_image') {
      const route = session.requestHeader()?.config ?? exec.agent?.options
      if (!ctx.get('llm') || !route?.provider || !route.model) return { kind: 'deny', reason: 'No active CAD vision route.' }
    }
    if (session && cadScopes.has(session) && !['cad_part', 'cad_workbench', 'read', 'read_image', 'grep', 'glob', 'ask_user_question', 'skill', 'todo_write'].includes(exec.name))
      return { kind: 'deny', reason: 'CAD writes and commands require cad_part and the session’s selected part.' }
    return next()
  })
  ctx.tools.register(defineTool({
    name: 'cad_part',
    description: 'Without a target use create with name to ask the user to create and bind a new independent part. Never use create to edit an existing part. Otherwise operate only on the selected CAD target. Check files. Build with complete candidate and exact saved expectedSource. For a new root Python entry supply source and omit expectedSource. Ask before choosing among multiple entries. Poll status, inspect the candidate STEP, then publish with run and primaryModel for multiple STEPs. Never confirm overwrites. Poll inspection with run. Reuse sourceHash for checks. Face numbers belong only to that STEP digest. See castudio skill for editor, simulation and assembly actions.',
    parameters: {
      action: { type: 'string', required: true, enum: [
        'create', 'files', 'build', 'status', 'publish', 'parametric', 'template', 'start', 'cells', 'edit_cell', 'insert_cell', 'run_cells',
        'publish_parametric', 'inspect', 'inspection', 'features', 'reference', 'assembly', 'assembly_history', 'save_assembly', 'restore_assembly', 'relations',
        'thermal_schema', 'thermal_inspect', 'thermal_inspection', 'thermal_surface', 'thermal_resolve', 'thermal_validate',
        'thermal', 'thermal_start', 'thermal_status', 'thermal_cancel', 'thermal_publish',
        'structural', 'structural_inspect', 'structural_start', 'structural_status', 'structural_cancel',
        'optimization_driver', 'optimization_list', 'optimization_start', 'optimization_status', 'optimization_cancel',
        'optimization_resume', 'optimization_delivery', 'optimization_deliveries',
      ] },
      source: { type: 'string', description: 'Python entry for build or target-relative STEP/STL for simulation.' },
      reference: { type: 'string', description: 'For action reference only. Exact @ partId from this turn. Returns published paths and features at its recorded revision. Add stepPath to measure that STEP.' },
      primaryModel: { type: 'string', description: 'Exact relative STEP artifact path from build status.' },
      inspectionRun: { type: 'string', description: 'For publish after local checks, use the inspection id for this exact build STEP. Every submitted check must pass. With a confirmed list it must check every length and angle row. Omit for unchecked drafts only.' },
      template: { type: 'string', enum: ['blank', 'plate', 'cylinder'] },
      after: { type: 'string' }, name: { type: 'string' }, etag: { type: 'string' },
      restoreRevision: { type: 'string', description: 'For restore_assembly only. Target snapshot ID from assembly_history. Read assembly for the current etag. Restores only assembly.json.' },
      payload: { type: 'string', description: 'JSON for simulation, optimization_start, save_assembly or relations. Use relations without payload to read, register only confirmed independent offsets with explicit tolerance, retaining existing entries: {version,anchors,offsets}. Each anchor is {name,point:[x,y,z],direction:[dx,dy,dz]} for first STEP ray hit, or {name,component,partId,revision,path,point:[x,y,z]} for an assembly instance id and local point. Each offset is {a,b,axis,mm,tolerance,evidence,toleranceSource}: B minus A on x/y/z, in mm. Use only user-confirmed measurements and datums. Never derive offsets from visual references. Merge evidence for the same offset across views. Never invent tolerance.' },
      stepPath: { type: 'string', description: 'For a build candidate provide run plus its STEP artifact path. Omit run for a workspace STEP.' }, sourceHash: { type: 'string' },
      checks: { type: 'string', description: 'JSON array (max 128) of {kind,a,b,target,tolerance,evidence,toleranceSource}. Use exact STEP face numbers. radius(a), diameter(a) for cylinders/spheres, plane_distance for parallel planes, axis_distance, axis_angle (deg), gap (minimum), alignment (signed bbox centre b-a on axis x/y/z). Ray checks add origin,direction (xyz): profile(a) measures distance, normal_angle(a) measures outward angle to supplied normal xyz (deg), tangent(a,b) compares normals at shared hit. section omits a,b,target; supply depths (all ordered entry/exit distances in mm from exterior origin) and one shared tolerance. With an active confirmed list, supply target and requirement (exact numeric row), omit annotation, tolerance and toleranceSource; a row without ± must equal its nominal value. Checks without target only measure. Check bore_candidate, sweep_deg, location and axis before choosing a hole. Ambiguous geometry needs clarification. Outside list mode only, for user-confirmed dimensions include annotation verbatim instead of target (Ø/R/linear mm or °, optional ± or signed upper/lower); unsupported labels stay unknown. Include feature, drawing region, view, station and datum in evidence. Never read values from position references or invent tolerances.' },
      expectedSource: { type: 'string' }, candidate: { type: 'string', description: 'For new parametric Python models expose independently adjustable driving dimensions as named numeric literals in a # ---- params: Dimensions ---- block, used directly by geometry. Add inline # ui: slider(min, max, step=..., unit="mm", label="...") with actual safe bounds and appropriate units. Without defensible bounds use a numeric field (plain literal in params). Preserve existing controls. Never expose derived dimensions or invent constraints.' },
      parameterEdit: { type: 'string', description: 'For build instead of candidate: JSON {revision,line,name,from,to} from the selected region. Use the feature line, a verified unshared direct input and exact expectedSource. Changes this parameter for the entire operation, never one instance of an array. Inspect before publishing.' },
      run: { type: 'string', description: 'Run or inspection id. For optimization_start use the baseline thermal run id. For optimization status, cancellation, resume and deliveries use the task id.' },
      cell: { type: 'string', description: 'For edit_cell use the id from cells. Edits and inserts save without executing. Call run_cells once after all edits.' }, engine: { type: 'string', enum: ['cadflow', 'gmsh'] },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.result }],
    },
    execute: async (args, exec) => {
      const session = exec.agent?.session
      const scope = session && cadScopes.get(session)
      if (args.action === 'reference') {
        const matches = scope?.references?.filter(r => r.partId === args.reference) ?? []
        const pin = matches[0]
        if (pin && !pin.revision) throw new Error('Unpublished reference: no geometry to read. Do not retry.' + (scope?.canCreate ? ' Use create with name for independent modeling.' : ''))
        if (!scope || !pin?.revision || matches.some(r => r.revision !== pin.revision || r.part !== pin.part))
          throw new Error('Mention one published revision of this part in the current message.')
        const query = new URLSearchParams({ partId: pin.partId, revision: pin.revision })
        if (args.stepPath) query.set('path', args.stepPath)
        const route = '/api/projects/' + encodeURIComponent(scope.project) + '/parts/' + encodeURIComponent(pin.part) + '/reference?' + query
        const response = await caStudioFetch(origin, route, { signal: exec.signal, timeoutMs: args.stepPath ? 125_000 : stateTimeoutMs })
        const result = await response.text()
        if (!response.ok) throw new Error(result)
        return { result }
      }
      if (args.reference !== undefined) throw new Error('References are read only. Use action reference.')
      if (args.action === 'create') {
        if (!session || !exec.agent || !scope?.project || !scope.canCreate || scope.target
          || (scope.reviewing && !scope.creationAnalysisId))
          throw new Error('Cannot create here. Keep the current target and respect read-only mode.')
        const label = args.name?.trim()
        if (!label || label.length > 60 || /[\p{Cc}\p{Cf}<>]/u.test(label)) throw new Error('Provide a short plain part name.')
        const questions = ctx.get('userQuestions')
        if (!questions) throw new Error('No confirmation UI. Ask the user to create a part in the CAD workbench.')
        // Reserve the prompt synchronously. Parallel calls and retries must not prompt twice.
        scope.canCreate = false
        // The card follows the interface language the user picked (Settings > General); the result stays Chinese for the model.
        const locale = ctx.get('settings')?.describe().find(item => item.ns === 'locale')?.value
        const preference = typeof locale === 'object' && locale !== null && 'preference' in locale ? locale.preference : undefined
        const english = typeof preference === 'string' && !/^zh/i.test(preference)
        const approve = english ? 'Create and continue' : '创建并继续'
        const result = await questions.ask({
          agent: exec.agent, signal: exec.signal,
          questions: [{ id: 'cad-create', header: english ? 'New part' : '新建零件',
            question: english
              ? 'Create "' + label + '" as the modeling target? Existing parts stay unchanged.'
              : '新建「' + label + '」作为本次建模目标？已有零件保持不变。',
            options: [{ label: approve }, { label: english ? 'Keep read-only' : '保持只读' }],
          }],
        })
        const answer = result.answers.find(item => item.id === 'cad-create')
        if (!answer || answer.custom || answer.selected.length !== 1 || answer.selected[0] !== approve)
          return { result: '未获创建许可。保持只读，本轮不再询问。' }
        exec.signal.throwIfAborted()
        if (cadScopes.get(session) !== scope || scope.target) throw new Error('CAD context changed during confirmation.')
        const sessionId = String(session.id)
        const path = '/api/projects/' + encodeURIComponent(scope.project) + '/target/new'
        const response = await caStudioFetch(origin, path, {
          method: 'POST', body: { sessionId, name: label }, signal: exec.signal, timeoutMs: commandTimeoutMs,
        })
        if (!response.ok) throw new Error(await response.text())
        const created = await response.json() as { partId?: string }
        const target = await readTarget(origin, scope.project, sessionId, exec.signal, stateTimeoutMs)
        if (!target || target.partId !== created.partId || target.name !== label || target.revision !== null || target.dirty
          || cadScopes.get(session) !== scope) throw new Error('CAD target changed. Check the workbench before continuing.')
        scope.target = target
        const review = scope.creationAnalysisId ? { sessionId, analysisId: scope.creationAnalysisId } : undefined
        session.append('cad/created-target', { projectId: scope.project, partId: target.partId, slug: target.slug, name: target.name, ...(review && { review }) })
        return { result: JSON.stringify({ created: true, target, ...(review && { next: '仅分析，等待用户确认约束' }) }) }
      }
      if (!session || !scope?.target) throw new Error(scope?.canCreate
        ? 'No write target. For new modeling use cad_part create with name to request confirmation.'
        : 'Select a CAD write target first.')
      const target = scope.target
      const binding = await caStudioFetch(origin, '/api/projects/' + encodeURIComponent(scope.project) + '/target?client=' + encodeURIComponent(String(session.id)), {
        signal: exec.signal, timeoutMs: stateTimeoutMs,
      })
      if (!binding.ok) throw new Error('CAD target unavailable or replaced. Select the part again.')
      const live: unknown = await binding.json()
      if (!live || typeof live !== 'object' || !('id' in live) || live.id !== target.id
        || !('partId' in live) || live.partId !== target.partId || !('revision' in live) || live.revision !== target.revision
        || !('dirty' in live) || typeof live.dirty !== 'boolean')
        throw new Error('CAD target changed. Review before continuing.')
      if (live.dirty) {
        const windows = 'draftWindows' in live && Array.isArray(live.draftWindows) ? live.draftWindows.join(', ') : ''
        throw new Error('Unsaved CAD draft. Review before continuing.' + (windows ? ' Windows: ' + windows : ''))
      }
      const baseline = { partId: target.partId, baseRevision: target.revision }
      const version = 'relationVersion' in live ? live.relationVersion : undefined
      const plans = (live as { relations?: Record<string,{ offsets: unknown[]; anchors: unknown[] }> }).relations
      const withdrawn = (item:unknown) => scope.withdrawn?.includes((item as { toleranceSource:string }).toleranceSource)
      const publishMode = ['publish','publish_parametric'].includes(args.action) ? 'step'
        : ['save_assembly','restore_assembly'].includes(args.action) ? 'assembly' : undefined
      if (publishMode && plans?.[publishMode]?.offsets.some(withdrawn))
        throw new Error('旧偏移已撤销。请先通过 relations 同步最新确认清单，再发布。')
      const relationPin = version === undefined ? undefined : { sessionId: String(session.id), version }
      let base = '/api/projects/' + encodeURIComponent(target.id) + '/'
      let route: string
      let body: object | undefined
      const runId = () => {
        if (!args.run || !/^[a-zA-Z0-9_-]+$/.test(args.run)) throw new Error('Invalid CAD run')
        return args.run
      }
      const settings = () => {
        const data = JSON.parse(args.payload ?? '{}')
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a JSON object')
        return data
      }
      switch (args.action) {
        case 'files': route = 'files'; break
        case 'relations': {
          if (version === undefined) throw new Error('This service does not support relationship checks.')
          if (!args.payload) return { result: JSON.stringify({ version, ...('relations' in live ? live.relations as object : {}) }) }
          const plan = settings()
          if (plan.version !== version) throw new Error('Read the latest relations and retain existing constraints.')
          if (scope.confirmed) {
            const mode = plan.mode === 'assembly' || plan.anchors[0]?.component !== undefined ? 'assembly' : 'step'
            const prior = plans?.[mode]
            if (!plan.offsets?.length && plan.mode!==mode) throw new Error('请显式指定需清空的 mode。')
            const previous = prior?.offsets ?? []
            const removed = previous.filter(a => !plan.offsets.some((b: unknown) => isDeepStrictEqual(a,b)))
            if (removed.some(a => !withdrawn(a)))
              throw new Error('只能移除已在当前零件确认撤销的偏移，请先核对清单。')
            if (removed.length && !plan.changeReason) plan.changeReason = '已确认清单移除或替换对应要求'
            if (prior && prior.anchors.some(a => !plan.anchors.some((b: unknown) => isDeepStrictEqual(a,b))
              && plan.offsets.some((r: { a:string;b:string }) => [r.a,r.b].includes((a as { name:string }).name))))
              throw new Error('请保留仍在使用的基准。')
            plan.offsets = plan.offsets.map((entry: Record<string, unknown>) =>
              previous.some(old => isDeepStrictEqual(old,entry)) ? entry : confirmedCheck(entry, scope.confirmed ?? [], true))
          }
          route = 'relations'
          body = {
            ...baseline, sessionId: String(session.id), version, changeReason: plan.changeReason,
            relations: { anchors: plan.anchors, offsets: plan.offsets }, mode: plan.mode,
          }
          break
        }
        case 'features':
          if (!target.revision) throw new Error('No published revision. Read the current source.')
          route = 'publications/' + encodeURIComponent(target.revision) + '/features'
          break
        case 'inspect':
          if (!args.stepPath || /^parts[\\/]/i.test(args.stepPath)) throw new Error('Choose a STEP inside the selected part.')
          route = 'cad-inspections'
          const checks = JSON.parse(args.checks ?? '[]')
          const rows = scope.reviewing ? [] : scope.confirmed
          body = { source: { path: args.stepPath, build: args.run }, expected_source_hash: args.sourceHash,
            checks: rows ? checks.map((c: Record<string, unknown>) => confirmedCheck(c, rows)) : checks }
          break
        case 'inspection':
          if (!args.run || !/^[a-f0-9-]{36}$/i.test(args.run)) throw new Error('Invalid inspection id')
          route = 'cad-inspections/' + args.run
          break
        case 'build': {
          const parameterEdit = args.parameterEdit === undefined ? undefined : JSON.parse(args.parameterEdit)
          if (args.parameterEdit !== undefined) {
            if (!target.revision || !target.primarySource || parameterEdit?.revision !== target.revision || args.candidate !== undefined)
              throw new Error('Use a current published feature and omit candidate for a parameter edit.')
          } else if (!args.candidate?.trim()) throw new Error('Provide the complete candidate source.')
          let source = target.primarySource
          let creating = false
          if (!source) {
            if (target.revision) throw new Error('Published entry unavailable. Review the selected part.')
            const files = await caStudioFetch(origin, base + 'files', { signal: exec.signal, timeoutMs: stateTimeoutMs })
            if (!files.ok) throw new Error(await files.text())
            const paths = (await files.json() as { path: string }[]).map(file => file.path).filter(path => /^[^/\\]+\.py$/i.test(path))
            if (paths.length > 1 && !paths.includes(args.source ?? '')) throw new Error('Ask the user which entry to use: ' + paths.join(', '))
            creating = !paths.length
            source = args.source ?? paths[0]
            if (!source || (creating && (/^[.]|[\\/:]|[ _-]v\d+\.py$/i.test(source) || !/\.py$/i.test(source))))
              throw new Error('Provide a simple new root Python filename in source.')
            if (!creating && !paths.includes(source)) throw new Error('Use the existing entry: ' + paths.join(', '))
          }
          if (args.source && source !== args.source) throw new Error('Use the published entry: ' + source)
          let hash = null
          if (creating) {
            if (args.expectedSource !== undefined) throw new Error('New entry requires omitted expectedSource.')
          } else {
            if (args.expectedSource === undefined) throw new Error('Read ' + source + ' and provide its exact expectedSource.')
            const parameters = await caStudioFetch(origin, base + 'parameters?source=' + encodeURIComponent(source), {
              signal: exec.signal, timeoutMs: stateTimeoutMs,
            })
            if (!parameters.ok) throw new Error(await parameters.text())
            hash = (await parameters.json()).hash
          }
          route = 'builds'
          body = {
            ...baseline, expectedParameters: hash, source,
            expectedSource: args.expectedSource ?? null, candidate: args.candidate, parameterEdit, engine: args.engine,
          }
          break
        }
        case 'publish':
        case 'status':
          route = 'builds/' + runId()
          if (args.action === 'publish') {
            if (args.primaryModel !== undefined
              && (!/\.(step|stp)$/i.test(args.primaryModel) || /[\\:]|(^|\/)\.{0,2}(\/|$)/.test(args.primaryModel)))
              throw new Error('Use a relative STEP artifact path.')
            route += '/publish'
            body = { ...baseline, primaryModel: args.primaryModel, relationPin, inspectionRun: args.inspectionRun }
          }
          break
        case 'template':
          if (!args.template) throw new Error('Choose a template.')
          route = 'parametric/template'
          body = { template: args.template }
          break
        case 'start': route = 'parametric/start'; body = {}; break
        case 'insert_cell':
          if (!args.candidate) throw new Error('Provide cell code in candidate.')
          route = 'parametric/agent/cells/insert'
          body = { after: args.after ?? 'end', name: args.name, code: args.candidate, run: false }
          break
        case 'run_cells': route = 'parametric/agent/cells/run'; body = {}; break
        case 'parametric': route = 'parametric'; break
        case 'cells': route = 'parametric/agent/cells'; break
        case 'edit_cell':
          if (!args.cell || !args.candidate) throw new Error('Cell and candidate required')
          route = 'parametric/agent/cells/edit'
          body = { cell: args.cell, code: args.candidate, run: false }
          break
        case 'publish_parametric':
          route = 'parametric/publish'
          body = { ...baseline, requestId: String(exec.callId), relationPin }
          break
        case 'assembly': route = 'assembly'; break
        case 'assembly_history': route = 'history'; break
        case 'restore_assembly':
          if (!args.etag || !args.restoreRevision) throw new Error('Read assembly and provide etag and restoreRevision.')
          route = 'assembly'
          body = { ...baseline, etag: args.etag, restoreRevision: args.restoreRevision, relationPin, references: [] }
          break
        case 'save_assembly':
          if (!args.etag || !args.payload) throw new Error('Read assembly first and provide etag and payload.')
          route = 'assembly'
          body = { ...baseline, etag: args.etag, assembly: settings(), relationPin, references: scope.references ?? [] }
          break
        case 'thermal_schema': base = '/api/'; route = 'thermal/schema'; break
        case 'thermal':
        case 'structural': route = args.action; break
        case 'thermal_inspect':
        case 'thermal_start':
        case 'structural_inspect':
        case 'structural_start': {
          const { source } = args
          if (!source || /[\\:]|(^|\/)\.{0,2}(\/|$)|^parts\//i.test(source)) throw new Error('Use a model path inside the selected part.')
          const data = settings()
          if (args.action === 'thermal_inspect' || args.action === 'thermal_start') {
            route = args.action === 'thermal_inspect' ? 'thermal/inspections' : 'thermal'
            body = {
              source, units: data.units, expectedHash: data.expectedHash, config: data.config,
              inspectionId: data.inspectionId, surfaceHash: data.surfaceHash,
            }
          } else {
            route = args.action === 'structural_inspect' ? 'structural/inspect' : 'structural'
            body = { source, analysis: 'solid_static', case: data.case }
          }
          break
        }
        case 'thermal_inspection': route = 'thermal/inspections/' + runId(); break
        case 'thermal_surface': route = 'thermal/inspections/' + runId() + '/surface'; break
        case 'thermal_resolve':
        case 'thermal_validate': {
          const data = settings()
          route = 'thermal/inspections/' + runId() + (args.action === 'thermal_resolve' ? '/resolve' : '/validate')
          body = args.action === 'thermal_resolve' ? { selection: data.selection, surfaceHash: data.surfaceHash } : { config: data.config }
          break
        }
        case 'thermal_status': route = 'thermal/' + runId(); break
        case 'thermal_cancel': route = 'thermal/' + runId() + '/cancel'; body = {}; break
        case 'thermal_publish': route = 'thermal/' + runId() + '/publish'; body = {}; break
        case 'structural_status': route = 'structural/' + runId(); break
        case 'structural_cancel': route = 'structural/' + runId() + '/cancel'; body = {}; break
        case 'optimization_driver': base = '/api/'; route = 'optimizations/driver'; break
        case 'optimization_list': route = 'optimizations'; break
        case 'optimization_start':
          route = 'optimizations'
          body = { baselineRunId: runId(), policy: settings() }
          break
        case 'optimization_status': route = 'optimizations/' + runId(); break
        case 'optimization_cancel': route = 'optimizations/' + runId() + '/cancel'; body = {}; break
        case 'optimization_resume': route = 'optimizations/' + runId() + '/resume'; body = {}; break
        case 'optimization_delivery':
        case 'optimization_deliveries':
          route = 'optimizations/' + runId() + '/deliveries'
          if (args.action === 'optimization_delivery') body = {}
          break
        default: throw new Error('Unsupported CAD operation')
      }
      if (scope.reviewing && body && args.action !== 'inspect')
        throw new Error('约束分析阶段仅可读取和检查模型。请等待用户确认数值或参考关系后再修改。')
      const notebook = route === 'parametric/start' || route.startsWith('parametric/agent/cells')
      const reviewRows = publishMode === 'step' && scope.confirmed?.length ? [...scope.confirmed] : undefined
      const timeoutMs = config.commandTimeoutMs ?? (notebook || reviewRows ? DEFAULT_NOTEBOOK_TIMEOUT_MS
        : args.action === 'optimization_delivery' || args.action === 'optimization_start'
          ? DEFAULT_OPTIMIZATION_TIMEOUT_MS : commandTimeoutMs)
      const deadline = Date.now() + timeoutMs
      const request = async (path: string, payload?: unknown) => {
        const response = await caStudioFetch(origin, base + path, {
          method: path === 'assembly' && payload ? 'PUT' : payload ? 'POST' : 'GET',
          body: payload, signal: exec.signal, timeoutMs: Math.max(1, deadline - Date.now()),
        })
        const text = await response.text()
        if (!response.ok) throw new Error(text)
        return text
      }
      // Every confirmed length or angle gets a verdict at publication: the gated inspection must quote each such row.
      const measurable = args.action === 'publish' && reviewRows ? reviewRows.filter(measurableRow) : []
      if (measurable.length) {
        const job = args.inspectionRun && /^[a-f0-9-]{36}$/i.test(args.inspectionRun)
          ? JSON.parse(await request('cad-inspections/' + args.inspectionRun)) as { result?: { features?: { checks?: { request: { evidence?: unknown } }[] } } }
          : undefined
        const quoted = new Set((job?.result?.features?.checks ?? []).map(check => check.request.evidence))
        const missing = measurable.filter(row => !quoted.has(row))
        if (missing.length) throw new Error('发布前每条确认的尺寸行都要检查。以下行还没有检查：' + JSON.stringify(missing)
          + '。对每行用 cad_part inspect 提交一项检查（requirement 逐字引用该行，target 取该行数值），全部通过后用该检查的 inspectionRun 发布。')
      }
      const guarded = !!scope.confirmed?.length && ['build','publish','template','edit_cell','insert_cell','run_cells','publish_parametric'].includes(args.action)
      const budget = repairs.get(scope)
      if (guarded) {
        if (cadScopes.get(session) !== scope || scope.target !== target || writing.has(scope))
          throw new Error('目标已变化或正在修改，请读取最新状态。')
        if (budget) {
          if (args.action === 'template') throw new Error('修复期间不得替换模板。')
          budget.reserve(args.action, args.run)
          delete scope.repairPrompt
        }
        writing.add(scope)
      }
      try {
        const result = await request(route, body)
        if (budget && args.action === 'build') budget.built(JSON.parse(result).id)
        if (reviewRows) {
          // A successful write is never retried because measurement or polling failed.
          const cycle = budget ?? new RepairBudget(limit, args.action === 'publish_parametric')
          repairs.set(scope, cycle)
          cycle.stop = '发布后复核未完成'
          const publication = JSON.parse(result)
          let pending = args.action === 'publish_parametric' && publication.state === 'running'
          let failed = false
          try {
            while (pending) {
              if (Date.now() >= deadline) throw new Error('发布尚未结束')
              await delay(750, undefined, { signal: exec.signal })
              const { job } = JSON.parse(await request('parametric'))
              if (!job || job.id !== publication.id) throw new Error('发布任务已变化')
              if (job.state === 'running') continue
              if (job.state !== 'succeeded') {
                failed = true
                throw new Error(job.error || '参数化发布未成功')
              }
              publication.state = job.state
              publication.revision = job.revision
              pending = false
            }
            const review = JSON.parse(await request('constraint-review', {
              requestId: args.action === 'publish' ? args.run : String(exec.callId), partId: target.partId, rows: reviewRows,
            }))
            if (!review?.revision || typeof review.accepted !== 'boolean' || !Array.isArray(review.checks)
              || !Array.isArray(review.references) || review.checks.length + review.references.length !== reviewRows.length
              || (publication.revision && publication.revision !== review.revision)
              || (review.accepted && (review.references.length || review.checks.some((c: { status: string }) => c.status !== 'pass'))))
              throw new Error('复核结果不完整')
            const refreshed = await readTarget(origin, scope.project, String(session.id), exec.signal, stateTimeoutMs)
            if (cadScopes.get(session) !== scope || !refreshed || refreshed.partId !== target.partId ||
              refreshed.id !== target.id || refreshed.revision !== review.revision || refreshed.dirty)
              throw new Error('复核后目标已变化')
            scope.target = refreshed
            const repair = cycle.review(review)
            if (repair.next === 'repair') scope.repairPrompt = repair.instruction
            return { result: JSON.stringify({ repair, constraintReview: review, ...publication }) }
          } catch (error) {
            exec.signal.throwIfAborted()
            if (failed) throw error
            return { result: JSON.stringify({ constraintReview: { accepted: false, conclusion: pending
              ? '先查发布状态，复核未完成，勿重复发布' : '已发布，复核未完成，勿重复发布', reason: (error as Error).message }, ...publication }) }
          }
        }
        // HTTP readiness precedes kernel readiness. Poll status only, never replay a write.
        if (args.action === 'start') {
          for (;;) {
            const status = JSON.parse(await request('parametric'))
            if (status.kernel?.state === 'failed') throw new Error(status.kernel.error || 'Notebook kernel failed')
            if (status.kernel?.state !== 'starting') break
            if (Date.now() >= deadline) throw new Error('Notebook kernel still starting. Check parametric before retrying.')
            await delay(Math.min(500, deadline - Date.now()), undefined, { signal: exec.signal })
          }
        }
        return { result }
      } finally {
        if (guarded) writing.delete(scope)
      }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'cad_workbench',
    description:
      'Inspect and operate the live CAD workbench the user has open in CAStudio. '
      + 'Actions: state (read the viewport state), snapshot (save a PNG of the viewport), '
      + 'fit (frame the model from iso/top/front/right), select and select_face (pick a part by id or exact name, '
      + 'or a CAD face), visible (show or hide a part), options (edges, grid, ortho, section, explode, selection mode), '
      + 'workspace (switch the model/parametric/structural/thermal tab), '
      + 'open (open a model file in the viewer, optionally switching to another part), '
      + 'and panel (expand or collapse the viewer, editor, files, or properties panel). '
      + 'A CAD project holds parts: part "default" is the workspace root and every other part lives in parts/{slug}/. '
      + 'Pass "partSlug" (from the "Project / Part" line of the CAStudio context) so a command only runs while the viewer shows that part; '
      + 'the service refuses it when the viewer shows a different part. Every result names the part the viewer shows. '
      + 'It only inspects and operates the view; geometry, colour and material edits go through the '
      + 'parametric code API described in the castudio skill. '
      + 'When several workbenches are open, pass "project" with the workbench id from the CAStudio context.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: [...ACTIONS],
        description: 'What to do with the workbench.',
      },
      project: {
        type: 'string',
        description: 'Workbench project id. Required when several workbenches are open; defaults to the only connected one.',
      },
      view: {
        type: 'string',
        enum: ['iso', 'top', 'front', 'right'],
        description: 'fit only: camera direction to frame the model from.',
      },
      partSlug: {
        type: 'string',
        description:
          'CAD part slug: "default" or a lowercase hyphenated slug of a folder under parts/. '
          + 'open: the part to switch to. Any other command action: the part you expect the viewer to show; '
          + 'the command is refused when the viewer shows another part. state ignores it and reports the part shown.',
      },
      path: {
        type: 'string',
        description: 'open only: model file path relative to the target part\'s workspace (the workspace root for part "default", parts/{slug}/ otherwise).',
      },
      panel: {
        type: 'string',
        enum: ['viewer', 'editor', 'files', 'properties'],
        description: 'panel action only: the workbench panel to expand or collapse.',
      },
      state: {
        type: 'string',
        enum: ['expand', 'collapse'],
        description: 'panel action only: expand or collapse the panel.',
      },
      part: {
        type: 'string',
        description: 'select, select_face, and visible: a mesh (viewport object) id or an exact mesh name from the reported state. It is not a CAD part; use partSlug for that.',
      },
      face: {
        type: 'integer',
        description: 'select_face only: non-negative CAD face index on the part.',
      },
      visible: {
        type: 'boolean',
        description: 'visible action only: true to show the part, false to hide it.',
      },
      options: {
        type: 'object',
        additionalProperties: false,
        description: 'options action only: any subset of display options to change.',
        properties: {
          edges: { type: 'boolean', description: 'Show mesh edges.' },
          grid: { type: 'boolean', description: 'Show the ground grid.' },
          ortho: { type: 'boolean', description: 'Orthographic instead of perspective projection.' },
          section: { type: 'number', description: 'Section plane percentage, 0-100 (100 = off).' },
          explode: { type: 'number', description: 'Exploded-view amount, 0-180 (0 = off).' },
          mode: { type: 'string', enum: ['component', 'face'], description: 'Selection mode: whole component or single CAD face.' },
        },
      },
      workspace: {
        type: 'string',
        enum: ['model', 'parametric', 'structural', 'thermal'],
        description: 'workspace action only: the workbench tab to switch to.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          project: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              id: { type: 'string', required: true },
              name: { type: 'string', required: true },
            },
          },
          part: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              slug: { type: 'string', required: true },
              name: { type: 'string', required: true },
            },
          },
          action: { type: 'string', required: true },
          state: {
            type: 'object',
            additionalProperties: false,
            properties: {
              workspace: { type: 'string', required: true },
              model: {
                type: 'object',
                additionalProperties: false,
                required: true,
                properties: {
                  path: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                  demo: { type: 'boolean', required: true },
                  status: { type: 'string', required: true },
                  error: { type: 'string' },
                },
              },
              parts: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string', required: true },
                    name: { type: 'string', required: true },
                    visible: { type: 'boolean', required: true },
                  },
                },
              },
              totalParts: { type: 'integer', required: true },
              hiddenParts: { type: 'integer', required: true },
              selection: {
                oneOf: [
                  {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      meshId: { type: 'string', required: true },
                      face: { type: 'string' },
                      name: { type: 'string', required: true },
                    },
                  },
                  { type: 'null' },
                ],
                required: true,
              },
              options: {
                type: 'object',
                additionalProperties: false,
                required: true,
                properties: {
                  edges: { type: 'boolean', required: true },
                  grid: { type: 'boolean', required: true },
                  ortho: { type: 'boolean', required: true },
                  section: { type: 'number', required: true },
                  explode: { type: 'number', required: true },
                  mode: { type: 'string', required: true },
                },
              },
              camera: {
                oneOf: [
                  {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      position: { type: 'array', required: true, items: { type: 'number' } },
                      target: { type: 'array', required: true, items: { type: 'number' } },
                      projection: { type: 'string', required: true },
                    },
                  },
                  { type: 'null' },
                ],
                required: true,
              },
            },
          },
          snapshot: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              absolutePath: { type: 'string', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
              bytes: { type: 'integer', required: true },
            },
          },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: renderText(args.action, value.project, value.part, value.state, value.snapshot),
      }],
      presentationMeta: (_args, value) => ({ project: value.project, part: value.part, action: value.action }),
    },
    execute: async (args, exec) => {
      const action = args.action
      const allowed = ACTION_FIELDS[action]
      for (const key of Object.keys(args)) {
        if (!allowed.has(key)) {
          throw new Error(`cad_workbench: "${key}" does not apply to action "${action}"`)
        }
      }
      for (const required of ACTION_REQUIRED[action]) {
        if (args[required as keyof typeof args] === undefined) {
          throw new Error(`cad_workbench: action "${action}" requires "${required}"`)
        }
      }
      if (action === 'select_face'
        && (typeof args.face !== 'number' || !Number.isInteger(args.face) || args.face < 0)) {
        throw new Error('cad_workbench: "face" must be a non-negative integer')
      }
      if (action === 'options' && args.options !== undefined
        && Object.keys(args.options).length === 0) {
        throw new Error('cad_workbench: "options" must set at least one display option')
      }

      // A project may be open in several sessions at once; this tool only ever
      // drives the CAD instance owned by the session that asked for it.
      const owner = exec.agent === undefined ? undefined : String(exec.agent.session.id)
      const listed = await listWorkbenches(origin, stateTimeoutMs, exec.signal)
      const viewports = owner === undefined
        ? listed
        : listed.filter((viewport) => {
          const scope = exec.agent && cadScopes.get(exec.agent.session)
          return scope ? viewport.client === owner && viewport.id === scope.project : viewport.client === owner || viewport.client === 'main'
        })
      if (viewports.length === 0 && args.project === undefined) {
        throw new Error(
          'cad_workbench: no CAD workbench is open. Ask the user to open the CAD workbench tab in CAStudio, then retry.',
        )
      }
      const viewport = selectWorkbench(viewports, args.project)

      if (action === 'state') {
        const report = await readViewportState(origin, viewport, stateTimeoutMs, exec.signal)
        if (!report.connected || report.state === null) {
          throw new Error(
            `cad_workbench: workbench "${viewport.name}" (id ${viewport.id}) is not responding; `
            + 'ask the user to keep the CAD workbench tab open',
          )
        }
        const output: ToolOutput = {
          project: { id: viewport.id, name: viewport.name },
          part: shownPart(report.state),
          action,
          state: projectState(report.state),
        }
        return output
      }

      let meshId: string | undefined
      if (action === 'select' || action === 'select_face' || action === 'visible') {
        const report = await readViewportState(origin, viewport, stateTimeoutMs, exec.signal)
        if (!report.connected || report.state === null) {
          throw new Error(
            `cad_workbench: workbench "${viewport.name}" (id ${viewport.id}) is not responding; `
            + 'ask the user to keep the CAD workbench tab open',
          )
        }
        meshId = resolvePart(report.state.meshes, args.part as string)
      }

      const command = { ...buildCommand(action, args, meshId), ...(args.partSlug === undefined ? {} : { part: args.partSlug }) }
      const result = await postCommand(origin, viewport, command, commandTimeoutMs, exec.signal)
      const output: ToolOutput = {
        project: { id: viewport.id, name: viewport.name },
        part: shownPart(result.state ?? viewport.state),
        action,
        ...(result.state === null ? {} : { state: projectState(result.state) }),
        ...(result.snapshot === undefined ? {} : { snapshot: result.snapshot }),
      }
      return output
    },
    presentCall: args => ({
      card: 'generic',
      title: `CAD workbench: ${ACTION_TITLES[args.action]}`,
      kind: 'other',
      rawInput: args,
    }),
    presentResult: (args, result) => ({
      card: 'generic',
      title: `CAD workbench: ${ACTION_TITLES[args.action]}`,
      content: result.content,
    }),
  }))
}
