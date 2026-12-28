import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { CadController, projectForWorkspace, type CadProject } from './cad-controller.ts'
import { attachCadReference, stagePart, unstageReference, cadPartRule, choice, partSource, pinRule, cadReference, cadReferenceRule, cadReferenceSource } from './cad-reference.ts'
import { PinnedPart, CadPartReference, CadReference } from './CadReference.tsx'
import { CadDock, type PartChoiceFace } from './PartChoice.tsx'
import { PartBadge } from './PartBadge.tsx'
import { CAD_PART_SOURCE } from './cad-reference.ts'
import { constraintDraft, reviewedPrompt, type ReviewFace, type ReviewState } from './ModelReview.tsx'
import { constraintSource } from './constraint-source.ts'
import { analysisRequest, newPartAnalysisRequest, constraintHistory, clearReviewedRows, continueWithoutRows } from './constraint-review.ts'
import { partSubgroup, recentParts, recommendPart } from './part-choice.ts'
import { CadWorkspace, CadOpenButton, type CadFace } from './CadWorkspace.tsx'
import { CadResults, type CadResultFace } from './ResultCard.tsx'
import { CadSuggestions } from './Suggestions.tsx'
import { CadDrawingRoom } from './drawings.ts'
import { cadResultsDefinition } from './turn-results.ts'
import { CadViewer } from './CadViewer.tsx'
import { CAD_VIEWER_ID, cadOpenTarget, cadViewerDefinition } from './cad-viewer.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh, en, type StudioKey } from './locales.ts'
import type { StudioBridge } from './types.ts'
import { createBrowserBridge } from './browser-bridge.ts'
import { registerNativePlugins } from './native-plugins.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { castudio: StudioKey }
}

/** Attach CAD through public UI services; DSH retains the entire agent harness. */
export const inject = ['slots', 'locale', 'layout', 'theme', 'sidebarRight', 'sidebarRightTabs', 'workspaces', 'uiWorkspace', 'sessions', 'conversation', 'inputTriggers', 'uiConversation']

/** Register a CAD tab beside the original conversation, without a separate chat. */
export function apply(ctx: Context): void {
  // Desktop exposes a preload bridge; a browser reaches CAStudio through the gateway's same-origin `castudio/` mount.
  const bridge = (globalThis as typeof globalThis & { dshCAStudio?: StudioBridge }).dshCAStudio
    ?? createBrowserBridge(new URL('castudio/', document.baseURI))
  ctx.effect(() => ctx.locale.register('castudio', { zh, en, ja: en, es: en, fr: en, de: en, ru: en, pt: en }), 'castudio.locale')
  const t = ctx.locale.bind('castudio')
  registerNativePlugins(ctx, bridge)
  ctx.effect(() => ctx.inputTriggers.registerSource(cadReferenceSource), 'castudio.reference-source')
  ctx.effect(() => ctx.uiConversation.userText.register(cadReferenceRule), 'castudio.reference-rule')
  ctx.effect(() => ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
    name: 'conversation.user.text.node', key: 'cad-selection',
  }, CadReference)), 'castudio.reference-view')
  const projectOf = (id: SessionId) => projectForWorkspace(
    controller.snapshot.getSnapshot().projects, ctx.sessions.list.getSnapshot().byId[id]?.cwd,
  )
  for (const target of [true, false]) {
    const source = partSource(target, projectOf, id => controller.parts(id), async (pin) => {
      await bridge.request('/api/projects/' + encodeURIComponent(pin.projectId) + '/target', 'POST', pin)
    }, { section: t('projectParts'), empty: t('unpublished'), stale: t('stalePart'), readOnly: t('pinnedPart') })
    ctx.effect(() => ctx.inputTriggers.registerSource(source), source.name)
  }
  ctx.effect(() => ctx.uiConversation.userText.register(pinRule), 'castudio.pin-rule')
  ctx.effect(() => ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
    name: 'conversation.user.text.node', key: 'cad-reference', locale: 'castudio',
    inject: () => ({ locate(id: SessionId, pin: Omit<ReturnType<typeof choice>, 'sessionId'>) {
      if (projectOf(id)?.id !== pin.projectId) return
      openCad()
      controller.requestOpen(id, { projectId: pin.projectId, part: pin.part, partId: pin.partId, revision: pin.revision, readOnly: true })
    } }),
  }, PinnedPart)), 'castudio.pin-view')
  ctx.effect(() => ctx.uiConversation.userText.register(cadPartRule), 'castudio.part-rule')
  ctx.effect(() => ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
    name: 'conversation.user.text.node', key: 'cad-part',
  }, CadPartReference)), 'castudio.part-view')
  // Workspace titles must be unique: another project may already carry the same name.
  // Try the plain title first, then numbered suffixes; never let this block opening the project.
  const renameWorkspace = async (workspaceId: Parameters<typeof ctx.workspaces.rename>[0], desired: string): Promise<void> => {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const title = attempt === 1 ? desired : `${desired} (${attempt})`
      try { await ctx.workspaces.rename(workspaceId, title); return }
      catch (error) {
        const message = String((error as Error)?.message ?? error)
        if (!message.includes('name-conflict')) { console.warn('castudio: workspace title left unchanged', error); return }
      }
    }
    console.warn('castudio: workspace title left unchanged; every candidate name was taken')
  }
  const normalizePath = (value: string): string => value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
  const workspaceRow = (workspacePath: string) => ctx.workspaces.list.getSnapshot().items
    .find(row => normalizePath(row.path) === normalizePath(workspacePath))
  const workspaceIdle = (workspaceId: Parameters<typeof ctx.workspaces.delete>[0]): boolean => {
    const row = ctx.workspaces.list.getSnapshot().items.find(item => item.workspaceId === workspaceId)
    return row !== undefined && row.sessionIds.length === 0
  }
  /** Opening a project registers its workspace; a failed open must not leave that empty entry behind. */
  const openWorkspace = async (project: CadProject): Promise<void> => {
    const existing = workspaceRow(project.workspacePath)
    const workspace = existing ?? await ctx.workspaces.create({ path: project.workspacePath })
    try { await ctx.uiWorkspace.openWorkspace(workspace.workspaceId) }
    catch (error) {
      if (existing === undefined && workspaceIdle(workspace.workspaceId)) {
        try { await ctx.workspaces.delete(workspace.workspaceId) }
        catch { /* reopening a leftover empty entry is harmless; the failure still surfaces */ }
      }
      throw error
    }
    if (workspace.title !== project.name) await renameWorkspace(workspace.workspaceId, project.name)
  }
  /** Deleting a project drops its empty workspace too, so the sidebar keeps no dead entry. */
  const forgetWorkspace = async (project: CadProject): Promise<void> => {
    const workspace = workspaceRow(project.workspacePath)
    if (workspace === undefined || !workspaceIdle(workspace.workspaceId)) return
    try { await ctx.workspaces.delete(workspace.workspaceId) }
    catch { /* the project is gone either way; the sidebar entry can be removed from its own menu */ }
  }
  /**
   * CAD workspaces are created by this plugin, so a workspace whose project no longer exists can
   * never open again: drop that leftover. The project list is the authority, and an empty or
   * not-yet-loaded list is never evidence that every project disappeared.
   */
  const sweepOrphanWorkspaces = (): void => {
    const projects = controller.snapshot.getSnapshot().projects
    if (projects.length === 0) return
    const known = new Set(projects.map(project => project.id))
    for (const row of ctx.workspaces.list.getSnapshot().items) {
      const path = normalizePath(row.path)
      const owner = /\/\.coserve\/castudio\/projects\/([^/]+)\/workspace$/.exec(path)?.[1]
      if (row.sessionIds.length > 0 || owner === undefined || known.has(owner)) continue
      void ctx.workspaces.delete(row.workspaceId).catch(error => console.warn('castudio: stale project workspace left in place', error))
    }
  }
  const controller = new CadController(bridge, openWorkspace, forgetWorkspace)
  const initialTheme = ctx.theme.getTheme()
  controller.setTheme(initialTheme.active.colorScheme, initialTheme.preference)
  ctx.on('theme/change', theme => controller.setTheme(theme.active.colorScheme, theme.preference))
  controller.setLocale(ctx.locale.getLocale().active)
  ctx.on('locale/change', locale => controller.setLocale(locale.active))
  ctx.effect(() => () => controller.dispose(), 'castudio.controller')
  const face: CadFace = {
    loadDrawing: (id,image) => ctx.uiConversation.imageUrl(id,image),
    reviewSource: id => reviewFor(boundSession(id).ctx, id),
    chooseAppearance: preference => ctx.theme.setTheme(preference),
    hooks: { cad: controller.snapshot },
    refresh: () => { void controller.load() },
    restartService: () => { void controller.restartService() },
    createProject: async (name, mode) => {
      const created = await controller.create(name, mode)
      if (created) sweepOrphanWorkspaces()
      return created
    },
    openProject: id => controller.open(id),
    retryOpen: id => controller.retryOpen(id),
    deleteProject: async (id) => {
      const removed = await controller.remove(id)
      if (removed) sweepOrphanWorkspaces()
      return removed
    },
    dismissNotice: () => controller.dismissNotice(),
    renameProject: async (id, name) => {
      const renamed = await controller.rename(id, name)
      if (!renamed) return false
      // Keep the DSH sidebar entry in step with the project name; it is only a label.
      const project = controller.snapshot.getSnapshot().projects.find(item => item.id === id)
      if (project === undefined) return true
      const workspace = workspaceRow(project.workspacePath)
      if (workspace !== undefined && workspace.title !== name) await renameWorkspace(workspace.workspaceId, name)
      return true
    },
    dismissReference: (id, seq) => controller.dismissReference(id, seq),
    appendContext: (id, text) => {
      const binding = ctx.sessions.binding(id)
      if (binding) ctx.conversation.input.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'append' })
    },
    constraintAction: async (id, action) => {
      const binding = ctx.sessions.binding(id)
      if (!binding) return 'stale'
      const review = reviewFor(binding.ctx, id)
      const refusal = () => {
        const item = review.getSnapshot().confirmed?.find(row => row.projectId === action.projectId && row.partId === action.partId)
        if (ctx.sessions.binding(id) !== binding || projectOf(id)?.id !== action.projectId || !item
          || item.reviewId !== action.reviewId || JSON.stringify(item.rows) !== JSON.stringify(action.rows)) return 'stale' as const
        return ctx.sessions.list.getSnapshot().byId[id]?.running ? 'busy' as const : undefined
      }
      const early = refusal()
      if (early) return early
      const part = await currentConstraints(id)
      const late = refusal()
      if (late) return late
      if (!part || part.partId !== action.partId) return 'target'
      // Constraint review only handles a message whose session or draft names a part; never let an edit skip it.
      if (!part.fromDraft && !ctx.sessions.list.getSnapshot().byId[id]?.projectionValues?.cadPart) return 'target'
      const text = constraintDraft({ name: part.name, partId: action.partId }, action.rows, action.index, action.value)
      if (!text) return 'stale'
      if (ctx.conversation.input.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'append' }) !== 'applied') return 'busy'
      review.set({ ...review.getSnapshot(), enabled: true })
      return 'applied'
    },
    attachSelection: (id, projectId, selection, span) => {
      const binding = ctx.sessions.binding(id)
      const reference = cadReference(projectId, selection, { face: t('cadFace'), triangle: t('cadTriangle') })
      if (binding && reference) attachCadReference(ctx.conversation.input.for(binding.ctx), reference, span)
    },
  }
  const tabId = '@deepseek-ai/dsh-client-ui-castudio/cad'
  ctx.effect(() => ctx.sidebarRightTabs.register({ id: tabId, kind: 'cad', priority: 'builtin', title: () => t('workspace'), keepMounted: true }), 'castudio.tab')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: tabId, locale: 'castudio', inject: () => face,
  }, CadWorkspace)), 'castudio.workspace')
  // CAD files opened from DSH's file tree show in the CAD tab; only Sessions inside a CAD project claim them.
  const viewerTarget = (address: string) => cadOpenTarget(
    address, id => ctx.sessions.list.getSnapshot().byId[id]?.cwd, controller.snapshot.getSnapshot().projects,
  )
  ctx.effect(() => ctx.sidebarRightTabs.register(cadViewerDefinition(viewerTarget, () => t('workspace'))), 'castudio.viewer-tab')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: CAD_VIEWER_ID, locale: 'castudio',
    inject: () => ({
      openFile: (id: SessionId, address: string) => {
        const target = cadOpenTarget(
          address, owner => owner === id ? ctx.sessions.list.getSnapshot().byId[id]?.cwd : undefined,
          controller.snapshot.getSnapshot().projects,
        )
        if (target !== undefined) controller.requestOpen(id, target)
        return target !== undefined
      },
    }),
  }, CadViewer)), 'castudio.viewer')
  const openCad = () => { ctx.sidebarRight.openTab('cad') }
  // A new conversation may inherit a collapsed CAD tab. Offer it once at the
  // first submission, including when the composer remounts during that turn.
  const offered = new WeakSet<Context>()
  const autoOpenCad = (id: SessionId, running: boolean) => {
    const binding = ctx.sessions.binding(id)
    if (!binding || !running || offered.has(binding.ctx)) return
    offered.add(binding.ctx)
    if (binding.eventSource.getSnapshot().entries.some(({ event }) => event.type === 'turn/end')) return
    if (!ctx.sidebarRight.isExpanded() || ctx.sidebarRight.active() === undefined) openCad()
  }
  const buttonFace = () => ({ hooks: { cad: controller.snapshot }, openCad, autoOpenCad })
  ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left', id: 'cad-workspace', order: -10, locale: 'castudio', inject: buttonFace,
  }, CadOpenButton)), 'castudio.composer')
  // A finished Turn shows what it published, checked or analysed as a picture card.
  ctx.uiConversation.events.register(cadResultsDefinition)
  // The hidden frame reports drawing failures in the language the shell had when it opened.
  const drawings = new CadDrawingRoom(async (id) => {
    const url = new URL(await bridge.workspaceUrl(id))
    url.searchParams.set('locale', controller.snapshot.getSnapshot().locale)
    return url.href
  })
  ctx.effect(() => () => { drawings.dispose() }, 'castudio.drawings')
  const resultFace: CadResultFace = {
    loadDrawing: face.loadDrawing,
    hooks: { cad: controller.snapshot, drawings: drawings.state },
    requirementsAt: (id, turn, project) => {
      const entries = ctx.sessions.binding(id)?.eventSource.getSnapshot().entries
      if (!entries) return []
      const end = entries.findIndex(({ event }) => event.type === 'turn/end' && event.data.turn === turn)
      return end < 0 ? [] : constraintHistory(entries.slice(0, end), id).confirmed.filter(row => row.projectId === project)
    },
    draw: (projectId, source, dark) => { drawings.draw(projectId, source, dark) },
    redraw: (projectId, source, dark) => { drawings.retry(projectId, source, dark) },
    openResult: (sessionId, projectId, source, { part, revision, previous, snapshot }) => {
      openCad()
      controller.requestOpen(sessionId, {
        projectId, part: part.slug, ...(part.partId === undefined ? {} : { partId: part.partId }),
        ...(source.kind === 'revision'
          ? { readOnly: true, ...(revision === undefined ? {} : { revision }), ...(previous === undefined ? {} : { compare: previous }) }
          : { readOnly: true, workspace: source.kind, run: source.request,
            ...(snapshot?.run === source.request ? { sourceHash: snapshot.sourceHash } : {}) }),
      })
    },
  }
  ctx.effect(() => ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail', id: 'cad-results', order: -10, locale: 'castudio', inject: () => resultFace,
  }, CadResults)), 'castudio.results')
  ctx.effect(() => ctx.slots.inject('conversation.hero.suggestions', () => ctx.slots.register({
    name: 'conversation.hero.suggestions', id: 'cad', locale: 'castudio',
    inject: () => ({ startDraft: (id: SessionId, text: string) => {
      const binding = ctx.sessions.binding(id)
      if (binding) ctx.conversation.input.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'append' })
    } }),
  }, CadSuggestions)), 'castudio.suggestions')
  // A blank CAD Session asks which part it continues; the answer is a chip its first, logged message carries.
  const declinedParts = createSnapshotStore<{ declined: SessionId[] }>({ declined: [] })
  const partChoiceFace = (sessionId: SessionId): PartChoiceFace => ({
    hooks: { cad: controller.snapshot, partDeclined: declinedParts },
    showProjects: (id) => {
      openCad()
      if (id !== undefined) void controller.open(id)
    },
    loadParts: async (project) => {
      const [parts, shown, binding] = await Promise.all([
        controller.parts(project.id), controller.shownPart(project, sessionId),
        bridge.request('/api/projects/' + encodeURIComponent(project.id) + '/target?selection=1&client=' + encodeURIComponent(sessionId)),
      ])
      const expectedVersion = binding === null ? null : binding && typeof binding === 'object' && 'relationVersion' in binding
        ? binding.relationVersion : undefined
      if (expectedVersion !== null && typeof expectedVersion !== 'number') throw new Error(t('stalePart'))
      const recent = recentParts(Object.values(ctx.sessions.list.getSnapshot().byId), project.id)
      return { parts, recommended: recommendPart(parts, { recent, shown }), expectedVersion }
    },
    choosePart: (projectId, part, expectedVersion, readOnly) => {
      const binding = ctx.sessions.binding(sessionId)
      if (binding === undefined) return
      const input = ctx.conversation.input.for(binding.ctx)
      if (projectOf(sessionId)?.id !== projectId || !part.partId) return
      const pin = choice(sessionId, projectId, part)
      if (readOnly) { stagePart(input, pin, t('pinnedPart')); return }
      if (expectedVersion === undefined || !stagePart(input, { ...pin, expectedVersion })) return
      openCad()
      controller.requestOpen(sessionId, { projectId, part: part.slug, partId: part.partId, revision: part.currentRevision ?? null })
    },
    removeReference: (projectId, part) => {
      const binding = ctx.sessions.binding(sessionId)
      if (binding === undefined) return
      unstageReference(ctx.conversation.input.for(binding.ctx), span =>
        binding.ctx.bail(binding.ctx, 'slash/input-insert-text', { text: '', span }) === true, projectId, part)
    },
    decline: () => declinedParts.update((state) => { if (!state.declined.includes(sessionId)) state.declined.push(sessionId) }),
  })
  const boundSession = (id: SessionId) => {
    const binding = ctx.sessions.binding(id)
    if (!binding) throw new Error(`CAD review requested for unbound Session ${id}`)
    return binding
  }
  const newReview = () => createSnapshotStore<ReviewState>({ enabled: false, sheet: null })
  const reviews = new WeakMap<Context, ReturnType<typeof newReview>>()
  const reviewFor = (scope: Context, id: SessionId) => {
    const existing = reviews.get(scope)
    if (existing) return existing
    const store = newReview()
    reviews.set(scope, store)
    const events = boundSession(id).eventSource
    const sync = (initial = false) => {
      const { entries, change } = events.getSnapshot()
      if (!initial && change.kind === 'append') {
        for (const { event } of change.entries) {
          if (event.type !== 'cad/created-target') continue
          const { projectId, partId, slug } = event.data
          if (projectOf(id)?.id === projectId) controller.requestOpen(id, { projectId, partId, part: slug, revision: null })
        }
      }
      if (!initial && change.kind === 'append' && !change.entries.some(({ event }) =>
        event.type === 'user/message' || event.type === 'turn/end')) return
      const { confirmed, proposal, analyzing, images } = constraintHistory(entries, id)
      const state = store.getSnapshot()
      const sheet = proposal && proposal.revision !== state.dismissed
        ? state.sheet?.revision === proposal.revision ? state.sheet : { ...proposal, mode: 'queue' as const }
        : null
      store.set({ ...state, enabled: initial && analyzing ? true : state.enabled, sheet, confirmed,
        drawings: sheet && images.length && sheet === state.sheet ? state.drawings ?? [] : [] })
      if (sheet && images.length && sheet.revision !== state.sheet?.revision) {
        const version = sheet.revision
        void Promise.all(images.map(image => ctx.uiConversation.imageUrl(id,image).catch(() => ''))).then((urls) => {
          const latest = store.getSnapshot()
          if (latest.sheet?.revision === version) store.set({ ...latest,drawings:urls })
        })
      }
    }
    sync(true)
    scope.effect(() => events.subscribe(() => sync()))
    return store
  }
  async function currentConstraints(id: SessionId) {
    const binding = ctx.sessions.binding(id), project = projectOf(id)
    if (!binding || !project) return
    const review = reviewFor(binding.ctx, id)
    if (!review.getSnapshot().confirmed?.length) return
    const input = ctx.conversation.input.for(binding.ctx)
    const targetChip = () => input.state.getSnapshot().occurrences.find(item => item.source === CAD_PART_SOURCE)?.ref
    const chip = targetChip()
    const [bound, parts] = await Promise.all([
      chip === undefined ? bridge.request('/api/projects/' + encodeURIComponent(project.id) + '/target?selection=1&client=' + encodeURIComponent(id)) : JSON.parse(chip) as unknown,
      controller.parts(project.id),
    ])
    if (ctx.sessions.binding(id) !== binding || projectOf(id)?.id !== project.id || targetChip() !== chip) return
    const chosen = bound as { projectId?: string; partId?: string } | null
    if (!chosen?.partId || (chip !== undefined && chosen.projectId !== project.id)) return
    const part = parts.find(item => item.partId === chosen.partId)
    const confirmed = review.getSnapshot().confirmed?.find(row => row.projectId === project.id && row.partId === chosen.partId)
    if (part && confirmed) return { ...confirmed, name: part.name, fromDraft: chip !== undefined }
  }
  ctx.effect(() => ctx.inputTriggers.registerSource(constraintSource(currentConstraints)), 'castudio.constraint-source')
  ctx.on('conversation/input-modes', ({ sessionId, ctx: scope }) => {
    if (!projectOf(sessionId)) return
    const store = reviewFor(scope, sessionId)
    return {
      title: t('modeTitle'),
      options: [
        { id: 'cad:normal', label: t('normalMode') },
        { id: 'cad:constraints', label: t('constraintMode') },
      ],
      current: store.getSnapshot().enabled ? 'cad:constraints' : 'cad:normal',
      select(id) {
        store.set({ ...store.getSnapshot(), enabled: id === 'cad:constraints' })
      },
    }
  })
  // The first turn is an analysis request. Only the explicit confirmation submits reviewed dimensions.
  let confirming: Context | undefined
  ctx.on('conversation/review-prompt', (binding, attempt) => {
    const { sessionId, ctx: scope } = binding
    if (!projectOf(sessionId)) return
    if (!attempt.draftSnapshot.trim() && !attempt.attachmentIds.length) return
    const state = reviewFor(scope, sessionId).getSnapshot()
    if (!state.enabled) return
    if (confirming === scope && state.sheet) return state.sheet.clear ? clearReviewedRows : reviewedPrompt('', state.sheet.rows)
    const drawings = ctx.conversation.draftImageUrls(attempt.attachmentIds)
    reviewFor(scope, sessionId).set({ ...state, drawings })
    const targeted = ctx.conversation.input.for(scope).state.getSnapshot().occurrences.some(item => item.source === CAD_PART_SOURCE)
      || !!ctx.sessions.list.getSnapshot().byId[sessionId]?.projectionValues?.cadPart
    return attempt.draftSnapshot + '\n' + (targeted ? analysisRequest : newPartAnalysisRequest)
  })
  const reviewFace = (id: SessionId): ReviewFace => {
    const scope = boundSession(id).ctx
    const review = reviewFor(scope, id)
    return {
      hooks: { review },

      change: state => review.set(state),
      confirm(state, input) {
        const shell = ctx.conversation.input.for(scope)
        if (!state.sheet || review.getSnapshot() !== state || shell.state.getSnapshot() !== input) return
        if (input.draft || input.attachmentIds.length || ctx.sessions.list.getSnapshot().byId[id]?.running) return
        shell.setDraft(state.sheet.clear ? clearReviewedRows : state.sheet.rows.join('\n') || continueWithoutRows)
        confirming = scope
        try { shell.submit(state.sheet.mode, 'click') } finally { confirming = undefined }
      },
    }
  }
  ctx.effect(() => ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'cad-part', order: -10, locale: 'castudio', inject: (id: SessionId) => {
      const parts = partChoiceFace(id), review = reviewFace(id)
      return { ...parts, ...review, hooks: { ...parts.hooks, ...review.hooks } }
    },
  }, CadDock)), 'castudio.part-choice')
  // Session rows show and group by the part each Session's `cadPart` summary value names.
  ctx.effect(() => ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
    name: 'sidebar.session.row.trailing', id: 'cad-part', order: 0,
  }, PartBadge)), 'castudio.part-badge')
  ctx.effect(() => ctx.uiWorkspace.sessionSubgroups.register({ id: 'castudio.part', groupOf: partSubgroup }), 'castudio.part-subgroups')
  ctx.layout.selectPanel(null)
  void controller.load().then((loaded) => { if (loaded) sweepOrphanWorkspaces() })
  ctx.effect(() => ctx.workspaces.list.subscribe(sweepOrphanWorkspaces), 'castudio.workspace-sweep')
}
