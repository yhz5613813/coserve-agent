import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { StudioBridge, StudioServiceStatus } from './types.ts'
import { isPartSlug } from '../part-marker.ts'

/** A CAD project is an ordinary DSH filesystem workspace. */
export interface CadProject { id: string; name: string; workspacePath: string; workspaceUrl: string }
/** A transport that never answered is unreachable; anything else was answered with a rejection. */
export type CadErrorKind = 'connection' | 'operation'
/** The last failed project action, with its kind and the service's message. */
export interface CadError { kind: CadErrorKind; message: string }
/**
 * What the last project action left behind: a created project waiting to be opened,
 * or a created project whose workspace could not be opened. Both stay recoverable.
 */
export interface CadNotice { kind: 'created' | 'open-failed'; projectId: string; projectName: string; message?: string }
/**
 * What the workbench opens: a file, a part, or a file of a part. `path` is relative to the part workspace. `part` is
 * `default` or the slug of a `parts/<slug>/` part; a file opened from the file tree omits it for the default part, and
 * a chosen part without a model file omits `path`.
 */
export interface CadOpenTarget {
  projectId: string
  path?: string
  part?: string
  partId?: string
  revision?: string | null
  readOnly?: boolean
  /** With `readOnly`: an earlier revision shown beside `revision`. */
  compare?: string
  /** Open only the analysis whose run and source match this card. */
  workspace?: 'check' | 'structural'
  run?: string
  sourceHash?: string
}
/**
 * A pending open or an active read-only preview in one Session's CAD frame;
 * `seq` increases with every request so the frame can tell a new one from one it already sent.
 */
export interface CadOpenRequest extends CadOpenTarget { seq: number; sessionId: SessionId }
/**
 * `theme` is the host color scheme and `locale` the active DSH locale id the embedded workbench starts with.
 * `editTargets` tracks composer selections across frame acknowledgements. A draft pins its revision, including null for new parts.
 * `service` is the desktop-managed CAStudio status, null in a browser or before the first report.
 */
export interface CadState { projects: CadProject[]; pending: boolean; error: CadError | null; notice: CadNotice | null; theme: 'light' | 'dark'; preference: 'system' | 'light' | 'dark'; locale: string; openRequests: Partial<Record<SessionId, CadOpenRequest>>; editTargets?: Partial<Record<SessionId, CadOpenTarget>>; partsEpoch?: number; service: StudioServiceStatus | null; serviceEpoch: number }

/** Part status a parts row reports; each flag is present when the row's field of that name is set. */
export type CadPartFlag = 'published' | 'structural' | 'thermal'
/**
 * One part of a CAD project, as `GET /api/projects/:rootId/parts` lists it. `slug` is `default` for the
 * project root, otherwise the folder name under `parts/`; `updatedAt` is epoch milliseconds when reported.
 */
export interface CadPart {
  id: string
  slug: string
  name: string
  partId?: string
  currentRevision?: string
  updatedAt?: number
  flags: readonly CadPartFlag[]
}

const PART_FLAGS: readonly CadPartFlag[] = ['published', 'structural', 'thermal']
/**
 * Normalize project and workspace paths consistently when opening, matching and removing entries.
 * @param value - an absolute workspace path.
 * @returns a key ignoring case only on drive-letter and UNC paths.
 */
export const normalizePath = (value: string): string => {
  const path = value.replaceAll('\\', '/').replace(/\/+$/, '')
  return /^[a-z]:\//i.test(path) || path.startsWith('//') ? path.toLowerCase() : path
}

/**
 * Match the canonical Windows path without depending on Node in the renderer.
 * @param projects - the known CAD projects.
 * @param directory - the workspace directory of the current session, if any.
 * @returns the project whose workspace is that directory, or undefined.
 */
export function projectForWorkspace(projects: readonly CadProject[], directory: string | undefined): CadProject | undefined {
  return directory ? projects.find(project => normalizePath(project.workspacePath) === normalizePath(directory)) : undefined
}

/**
 * Validate one parts response; the status fields are optional and only their presence is read.
 * @param response - JSON body of the parts listing.
 * @returns the parts in service order.
 * @throws when the body is not a list of parts.
 */
export function parseParts(response: unknown): CadPart[] {
  if (!Array.isArray(response)) throw new Error('Invalid CAD part response')
  return response.map((row: unknown) => {
    if (typeof row !== 'object' || row === null || !('id' in row) || !('slug' in row) || !('name' in row)
      || typeof row.id !== 'string' || typeof row.slug !== 'string' || typeof row.name !== 'string') throw new Error('Invalid CAD part response')
    const fields = new Map(Object.entries(row))
    const updatedAt = typeof fields.get('updatedAt') === 'string' ? Date.parse(String(fields.get('updatedAt'))) : Number.NaN
    const flags = PART_FLAGS.filter((flag) => {
      const value = fields.get(flag)
      return value !== undefined && value !== null && value !== false && value !== ''
    })
    const partId = fields.get('partId'), currentRevision = fields.get('currentRevision')
    return { id: row.id, slug: row.slug, name: row.name, ...(Number.isFinite(updatedAt) && { updatedAt }), flags,
      ...(typeof partId === 'string' && { partId }), ...(typeof currentRevision === 'string' && { currentRevision }) }
  })
}

/**
 * The service rejecting a request is an operation failure; an unanswered request is a connection failure.
 * @param error - the value a failed request threw.
 * @returns `connection` when no answer arrived, otherwise `operation`.
 */
export function cadErrorKind(error: unknown): CadErrorKind {
  const message = String((error as Error)?.message ?? error)
  return /fetch failed|failed to fetch|networkerror|econnrefused|econnreset|etimedout|socket hang up/i.test(message) ? 'connection' : 'operation'
}

/**
 * Own project discovery and lifecycle only. Conversation, models and execution remain with DSH.
 *
 * Creating a project and showing it are two separate steps: the project always exists after a
 * successful create, while opening its workspace can fail on its own and stays retryable.
 */
export class CadController {
  private openSequence = 0
  /** Projects, the last error or notice, theme, locale and the pending open requests. */
  readonly snapshot = createSnapshotStore<CadState>({ projects: [], pending: false, error: null, notice: null, theme: 'light', preference: 'system', locale: 'en', openRequests: {}, service: null, serviceEpoch: 0 })
  private disposed = false
  /** The service has been ready before, so its next `ready` follows a restart. */
  private wasReady = false
  /** The last project load failed; the service becoming ready loads again. */
  private loadFailed = false
  private readonly unwatchService: () => void
  constructor(
    private readonly bridge: StudioBridge,
    /** Register the project's DSH workspace and navigate to it. */
    private readonly openWorkspace: (project: CadProject) => Promise<void>,
    /** Drop the empty DSH workspace a deleted project would otherwise leave in the sidebar. */
    private readonly forgetWorkspace: (project: CadProject) => Promise<void> = async () => {},
  ) {
    const service = bridge.service
    this.unwatchService = service?.onStatus(status => this.serviceStatus(status)) ?? (() => {})
    void service?.status().then(status => { if (!this.snapshot.getSnapshot().service) this.serviceStatus(status) }, (error: unknown) => console.warn('castudio: service status unavailable', error))
  }

  private serviceStatus(status: StudioServiceStatus): void {
    if (this.disposed) return
    // A restarted service has lost the embedded page's connections, so a new epoch remounts the workspace frame.
    const restarted = status.state === 'ready' && this.wasReady && this.snapshot.getSnapshot().service?.state !== 'ready'
    this.snapshot.update((state) => { state.service = status; if (restarted) state.serviceEpoch += 1 })
    if (status.state === 'ready') this.wasReady = true
    if (status.state === 'ready' && this.loadFailed) void this.load()
  }

  private async projects(): Promise<void> {
    const response = await this.bridge.request('/api/dsh/projects')
    if (!Array.isArray(response) || !response.every(project => project && typeof project.id === 'string'
      && typeof project.name === 'string' && typeof project.workspacePath === 'string')) throw new Error('Invalid CAD project response')
    const projects = await Promise.all(response.map(async (project) => {
      const url = new URL(await this.bridge.workspaceUrl(project.id))
      url.searchParams.set('harness', 'dsh')
      return {
        id: project.id as string, name: project.name as string,
        workspacePath: project.workspacePath as string, workspaceUrl: url.href,
      }
    }))
    if (!this.disposed) this.snapshot.update((state) => { state.projects = projects })
  }

  private notice(notice: CadNotice | null): void {
    if (!this.disposed) this.snapshot.update((state) => { state.notice = notice })
  }

  /** Resolves to whether the action completed, so the editor can stay open on a rejected name. */
  private async run(action: () => Promise<void>): Promise<boolean> {
    if (this.disposed || this.snapshot.getSnapshot().pending) return false
    this.snapshot.update((state) => { state.pending = true; state.error = null })
    try { await action(); return !this.disposed }
    catch (error) {
      if (!this.disposed) {
        const message = String((error as Error)?.message ?? error)
        this.snapshot.update((state) => { state.error = { kind: cadErrorKind(error), message } })
      }
      return false
    }
    finally { if (!this.disposed) this.snapshot.update((state) => { state.pending = false }) }
  }

  /**
   * Load the project list from the service.
   * @returns whether the load succeeded.
   */
  async load(): Promise<boolean> {
    const loaded = await this.run(() => this.projects())
    this.loadFailed = !loaded
    return loaded
  }

  /** Restart the desktop-managed service; its `ready` status reloads a failed project list. Without one, load again. */
  async restartService(): Promise<void> {
    const service = this.bridge.service
    if (service === undefined) { await this.load(); return }
    try { await service.restart() }
    catch (error) {
      if (!this.disposed) {
        this.snapshot.update((state) => {
          state.error = { kind: cadErrorKind(error), message: String((error as Error)?.message ?? error) }
        })
      }
    }
  }

  private async openProject(id: string): Promise<void> {
    const project = this.snapshot.getSnapshot().projects.find(item => item.id === id)
    if (!project) throw new Error('CAD project not found')
    await this.bridge.request(`/api/dsh/projects/${encodeURIComponent(id)}/prepare`, 'POST')
    if (!this.disposed) await this.openWorkspace(project)
  }

  /**
   * Prepare a project's workspace and open it in a new session.
   * @param id - the project to open.
   * @returns whether the project opened.
   */
  async open(id: string): Promise<boolean> { return this.run(() => this.openProject(id)) }

  /**
   * Create a project, optionally opening it.
   * `keep` leaves the current conversation alone: the project appears in the project menu.
   * `open` switches to a new session for the project. A failed open is reported as a notice and
   * never discards the project or masks the failure as a lost connection.
   * @param name - the new project's name.
   * @param mode - `open` to switch to the project, `keep` to leave the current session.
   * @returns whether the project was created.
   */
  async create(name: string, mode: 'open' | 'keep' = 'open'): Promise<boolean> {
    this.notice(null)
    return this.run(async () => {
      const created = await this.bridge.request('/api/projects', 'POST', { name }) as { id: string }
      await this.projects()
      const project = this.snapshot.getSnapshot().projects.find(item => item.id === created.id)
      if (!project) throw new Error('CAD project not found after creation')
      if (mode === 'keep') { this.notice({ kind: 'created', projectId: project.id, projectName: project.name }); return }
      await this.openCreated(project)
    })
  }

  /** Open a just-created project; a workspace failure becomes a recovery notice, not a dead end. */
  private async openCreated(project: CadProject): Promise<void> {
    this.notice(null)
    try { await this.openProject(project.id) }
    catch (error) {
      if (this.disposed) return
      this.snapshot.update((state) => {
        state.error = null
        state.notice = { kind: 'open-failed', projectId: project.id, projectName: project.name, message: String((error as Error)?.message ?? error) }
      })
    }
  }

  /**
   * Open a created project again after its workspace failed to open.
   * @param id - the project named by the `open-failed` notice.
   * @returns whether the request ran without an error.
   */
  async retryOpen(id: string): Promise<boolean> {
    return this.run(async () => {
      const project = this.snapshot.getSnapshot().projects.find(item => item.id === id)
      if (!project) throw new Error('CAD project not found')
      await this.openCreated(project)
    })
  }

  /**
   * Deleting a project also removes the empty workspace registered for it.
   * @param id - the project to delete.
   * @returns whether the project was deleted.
   */
  async remove(id: string): Promise<boolean> {
    return this.run(async () => {
      const project = this.snapshot.getSnapshot().projects.find(item => item.id === id)
      if (!project) throw new Error('CAD project not found')
      await this.bridge.request(`/api/projects/${encodeURIComponent(id)}`, 'DELETE')
      await this.forgetWorkspace(project)
      await this.projects()
      this.notice(null)
    })
  }

  /**
   * Rename a project.
   * @param id - the project to rename.
   * @param name - the new name.
   * @returns whether the project was renamed.
   */
  async rename(id: string, name: string): Promise<boolean> {
    return this.run(async () => {
      await this.bridge.request(`/api/projects/${encodeURIComponent(id)}`, 'PATCH', { name })
      await this.projects()
    })
  }

  /**
   * Ask one Session's CAD frame to show a file; the frame sends it once it is ready.
   * @param sessionId - the Session whose CAD tab shows the file.
   * @param target - project, part and part-relative path of the file.
   */
  requestOpen(sessionId: SessionId, target: CadOpenTarget): void {
    const seq = ++this.openSequence
    this.snapshot.update((state) => { state.openRequests[sessionId] = { ...target, sessionId, seq } })
  }

  /**
   * Consume a successful one-shot open. A preview stays active until its matching close.
   * @param sessionId - owner of the frame that acknowledged the request.
   * @param seq - sequence echoed by that frame.
   */
  acknowledgeOpen(sessionId: SessionId, seq: number): void {
    this.snapshot.update(state => {
      const current = state.openRequests[sessionId]
      if (current?.seq === seq && !current.readOnly) delete state.openRequests[sessionId]
    })
  }

  /** Follow the composer independently of temporary file and read-only previews. */
  syncTarget(sessionId: SessionId, target: CadOpenTarget | undefined, cause: 'restore' | 'select' = 'restore'): void {
    const previous = this.snapshot.getSnapshot().editTargets?.[sessionId]
    if (!target) {
      if (!previous) return
      this.snapshot.update(state => {
        if (state.editTargets) delete state.editTargets[sessionId]
        const current = state.openRequests[sessionId]
        if (current && !current.readOnly && !current.path) delete state.openRequests[sessionId]
      })
      return
    }
    const samePart = previous?.projectId === target.projectId && previous.part === target.part
    if (samePart) {
      if (target.partId === undefined && previous.partId) target = { ...target, partId: previous.partId }
      if (cause === 'restore' && previous.partId === target.partId && previous.revision === target.revision) return
    }
    const selected = target
    this.snapshot.update(state => {
      state.editTargets ??= {}
      state.editTargets[sessionId] = selected
      const current = state.openRequests[sessionId]
      // Committing a draft or finishing a turn can update the target while a
      // historical result is open or the same part is already active. Only an explicit choice reopens it.
      if (cause === 'restore' && ((samePart && previous.partId === selected.partId)
        || (current?.projectId === selected.projectId && (current.readOnly || (!previous && current.path))))) return
      state.openRequests[sessionId] = { ...selected, sessionId, seq: ++this.openSequence }
    })
  }

  /** Retire only requests for this identity. A replacement can reuse its slug. */
  partDeleted(projectId: string, partId: string, part: string): void {
    const matches = (target?: CadOpenTarget) => target?.projectId === projectId && target.partId === partId && target.part === part
    this.snapshot.update(state => {
      state.partsEpoch = (state.partsEpoch ?? 0) + 1
      const targets = state.editTargets
      if (targets) for (const id of Object.keys(targets) as SessionId[]) {
        if (matches(targets[id])) delete targets[id]
      }
      for (const id of Object.keys(state.openRequests) as SessionId[]) {
        const request = state.openRequests[id]
        if (!matches(request)) continue
        const target = targets?.[id]
        if (request?.readOnly && target?.projectId === projectId) state.openRequests[id] = { ...target, sessionId: id, seq: ++this.openSequence }
        else delete state.openRequests[id]
      }
    })
  }

  /** Forget a dismissed reference without clearing a newer request or another session's preview. */
  dismissReference(sessionId: SessionId, seq: number): void {
    this.snapshot.update((state) => {
      const { [sessionId]: current, ...remaining } = state.openRequests
      if (!current?.readOnly || current.seq !== seq) return
      const target = state.editTargets?.[sessionId]
      if (target?.projectId === current.projectId) state.openRequests[sessionId] = { ...target, sessionId, seq: ++this.openSequence }
      else state.openRequests = remaining
    })
  }

  /** Read the binding even when the bound part has since been deleted. */
  async selection(projectId: string, sessionId: SessionId, stale: string) {
    const binding = await this.bridge.request('/api/projects/' + encodeURIComponent(projectId) + '/target?selection=1&client=' + encodeURIComponent(sessionId))
    if (binding === null) return { expectedVersion: null, partId: undefined }
    if (!binding || typeof binding !== 'object' || !('partId' in binding) || typeof binding.partId !== 'string' || !binding.partId
      || !('relationVersion' in binding) || typeof binding.relationVersion !== 'number'
      || !Number.isSafeInteger(binding.relationVersion) || binding.relationVersion < 0) throw new Error(stale)
    return { expectedVersion: binding.relationVersion, partId: binding.partId }
  }

  /** Recheck the workbench notification against the project before offering the new part to the draft. */
  async createdPart(projectId: string, sessionId: SessionId, partId: string, slug: string, stale: string) {
    const [parts, binding] = await Promise.all([this.parts(projectId), this.selection(projectId, sessionId, stale)])
    const part = parts.find(item => item.partId === partId && item.slug === slug)
    if (!part || part.slug === 'default') throw new Error(stale)
    return { part, expectedVersion: binding.expectedVersion }
  }

  /** Create without binding. Only sending the edit chip may change the session binding. */
  async createPart(projectId: string, name: string, duplicate: string, stale: string) {
    const parts = await this.parts(projectId)
    if (parts.some(item => item.name.toLowerCase() === name.toLowerCase())) throw new Error(duplicate)
    const response = await this.bridge.request('/api/projects/' + encodeURIComponent(projectId) + '/parts', 'POST', { name, fresh: true })
    const [part] = parseParts([response])
    if (!part?.partId || part.name !== name || !isPartSlug(part.slug) || part.slug === 'default' || parts.some(item => item.partId === part.partId)) throw new Error(stale)
    return { ...part, partId: part.partId }
  }

  /**
   * List one project's parts.
   * @param projectId - root project id.
   * @returns the parts in service order.
   */
  async parts(projectId: string): Promise<CadPart[]> {
    return parseParts(await this.bridge.request(`/api/projects/${encodeURIComponent(projectId)}/parts`))
  }

  /**
   * The part shown by this session's live CAD workbench.
   * @param project - root project whose workbenches count.
   * @returns the part slug, or undefined when no live workbench of the project reports one.
   */
  async shownPart(project: CadProject, sessionId: SessionId): Promise<string | undefined> {
    const rows = await this.bridge.request('/api/dsh/viewports')
    if (!Array.isArray(rows)) return undefined
    const root = normalizePath(project.workspacePath)
    for (const row of rows) {
      if (typeof row !== 'object' || row === null || row.client !== sessionId || typeof row.workspacePath !== 'string') continue
      const path = normalizePath(row.workspacePath)
      if (path !== root && !path.startsWith(`${root}/parts/`)) continue
      const slug: unknown = row.state?.part?.slug
      if (typeof slug === 'string') return slug
    }
    return undefined
  }


  /** Clear the notice left by the last project action. */
  dismissNotice(): void { this.notice(null) }
  /**
   * Set the colour theme the workbench frame follows.
   * @param theme - the theme to show.
   */
  setTheme(theme: 'light' | 'dark', preference: CadState['preference'] = theme): void {
    this.snapshot.update((state) => { state.theme = theme; state.preference = preference })
  }
  /**
   * Set the language the workbench frame follows.
   * @param locale - the language id to show.
   */
  setLocale(locale: string): void { this.snapshot.update((state) => { state.locale = locale }) }
  /** Stop watching the service; later results are dropped. */
  dispose(): void { this.disposed = true; this.unwatchService() }
}
