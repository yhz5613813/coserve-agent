import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps } from 'react'
import { Button, Menu, IconDarkOutlineMedium, IconFollowsystemOutlineMedium, IconLightOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ThemePreference } from '@deepseek-ai/dsh-client-ui-theme/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TokenSpan } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { projectForWorkspace, type CadNotice, type CadState } from './cad-controller.ts'
import { cadThemeTokens } from './cad-theme.ts'
import { isPartSlug } from '../part-marker.ts'
import type { StudioKey } from './locales.ts'
import type { StudioServiceFailure } from './types.ts'
import css from './CadWorkspace.module.css'
import { checkParameters, ParameterReview, type ParameterCheck, type ParameterQuestion } from './ParameterReview.tsx'
import { assess, DrawingPreview, referenceLabel, type SourcePreview } from './ReferenceReview.tsx'
import type { Reference } from './reference-review.ts'

const SERVICE_REASON: Record<StudioServiceFailure, StudioKey> = {
  'unavailable': 'serviceUnavailable', 'spawn-failed': 'serviceSpawnFailed', 'data-locked': 'serviceDataLocked', 'port-in-use': 'servicePortInUse',
  'exited': 'serviceExitedReason', 'timeout': 'serviceTimeout', 'unreachable': 'serviceUnreachable', 'stopped': 'serviceStopped',
}

export interface CadFace {
  bindParameterReview?(id: SessionId, review: ParameterCheck): () => void
  loadDrawing(id: SessionId, image: import('./constraint-review.ts').DrawingAttachment): Promise<string>
  reviewSource(id: SessionId): import('@deepseek-ai/dsh-client-store').ObservableSnapshot<import('./ModelReview.tsx').ReviewState>
  chooseAppearance(preference: ThemePreference): void
  hooks: { cad: HostObservable<CadState> }
  openProject(id: string): Promise<boolean>
  createProject(name: string, mode: 'open' | 'keep'): Promise<boolean>
  renameProject(id: string, name: string): Promise<boolean>
  retryOpen(id: string): Promise<boolean>
  deleteProject(id: string): Promise<boolean>
  dismissNotice(): void
  refresh(): void
  /** Restart the CAStudio service; a failed project list reloads once it is ready. */
  restartService(): void
  acknowledgeOpen(id: SessionId, seq: number): void
  dismissReference(id: SessionId, seq: number): void
  followCreated(id: SessionId, projectId: string, partId: string, part: string, current: () => boolean): Promise<void>
  partDeleted(projectId: string, partId: string, part: string): void
  appendContext(id: SessionId, text: string): void
  /** Put a mention or an edit request for one confirmed row in the draft; refused unless its part is the edit target. */
  constraintAction(id: SessionId, action: import('./ModelReview.tsx').ConstraintAction, isCurrent: () => boolean): Promise<import('./ModelReview.tsx').ConstraintResult>
  attachSelection(id: SessionId, projectId: string, selection: unknown, span: TokenSpan): boolean
}

import { CAD_REFERENCE_SOURCE, readReference } from './cad-reference.ts'
/** Only the CAD surface is embedded; the native conversation stays its sole host. */
export function CadWorkspace(props: PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<'castudio'> & InjectFace<CadFace>) {
  const state = props.useCad(value => value)
  const directory = props.useSessions(value => value.byId[props.sessionId]?.cwd)
  const project = projectForWorkspace(state.projects, directory)
  const key = JSON.stringify([props.sessionId, project?.id, project?.workspaceUrl, state.locale, state.serviceEpoch])
  return <WorkspacePage key={key} {...props} state={state} project={project}/>
}

function WorkspacePage(props: ComponentProps<typeof CadWorkspace> & {
  state: CadState
  project: ReturnType<typeof projectForWorkspace>
}) {
  const { state, project } = props
  const busy = props.useSession(session => session.running)
  const { tab: { visible } } = props.useTabInfo()
  const review = props.reviewSource(props.sessionId)
  const { confirmed } = useSyncExternalStore(review.subscribe, review.getSnapshot)
  const [preview,setPreview]=useState<SourcePreview>()
  const frame = useRef<HTMLIFrameElement>(null)
  const previewSeq = useRef(0)
  const constraintSeq = useRef(0)
  const reviewKey = JSON.stringify(confirmed?.map(c => [c.projectId,c.partId,c.reviewId,c.rows]))
  useEffect(() => { previewSeq.current++; setPreview(undefined) }, [project?.id, props.sessionId, reviewKey])
  // The frame source whose page last reported `castudio:ready`. The report can precede the frame's `load` event,
  // so only a changed source makes the frame not ready again.
  const ready = useRef<string | undefined>(undefined)
  const sent = useRef(0)
  const retiredPages = useRef(new Set<string>())
  const page = useRef<string | undefined>(undefined)
  // Legacy workbenches identify only the frame. Once a page identifies its
  // session too, a late unscoped message must never downgrade this channel.
  const scoped = useRef(false)
  const [question, setQuestion] = useState<ParameterQuestion>()
  const supportsReview = useRef(false)
  const checking = useRef<AbortController | undefined>(undefined)
  const origin = project ? new URL(project.workspaceUrl).origin : undefined
  useLayoutEffect(() => {
    if (!project || !origin || !props.bindParameterReview) return
    const unbind = props.bindParameterReview(props.sessionId, (signal, published, checkPick) => {
      const target = frame.current?.contentWindow
      const owner = page.current
      if (!target || !owner || !supportsReview.current) return
      checking.current?.abort()
      const check = new AbortController()
      checking.current = check
      const sessionId = props.sessionId
      return checkParameters(target, origin, { sessionId, projectId: project.id, page: owner, checkPick: checkPick === true },
        AbortSignal.any([signal, check.signal]), () => frame.current?.contentWindow === target && page.current === owner,
        setQuestion, props.t, published).finally(() => { if (checking.current === check) checking.current = undefined })
    })
    return () => { checking.current?.abort(); unbind() }
  }, [props.sessionId, props.bindParameterReview, project?.id, origin, props.t])
  const [failure, setFailure] = useState<{ seq: number; error: string }>()
  const [partError, setPartError] = useState<string>()
  const creation = useRef(0)
  const target = state.editTargets?.[props.sessionId]
  const stagedPartId = !busy && target?.projectId === project?.id && target?.revision !== undefined ? target.partId : undefined
  const open = state.openRequests[props.sessionId]
  const request = open?.sessionId === props.sessionId && open.projectId === project?.id ? open : undefined
  useLayoutEffect(() => {
    setPartError(undefined)
    return () => { creation.current++ }
  }, [visible, busy, request?.seq, stagedPartId])
  useLayoutEffect(() => { constraintSeq.current++ }, [request?.seq, visible, reviewKey])
  const [menu, setMenu] = useState(false)
  const [actions, setActions] = useState(false)
  const [appearance, setAppearance] = useState(false)
  const { t, sessionId, appendContext, attachSelection, inputActions } = props
  const themes = [
    { id: 'system', label: t('themeSystem'), icon: <IconFollowsystemOutlineMedium/> },
    { id: 'light', label: t('themeLight'), icon: <IconLightOutlineMedium/> },
    { id: 'dark', label: t('themeDark'), icon: <IconDarkOutlineMedium/> },
  ] as const
  const current = themes.find(option => option.id === state.preference) ?? themes[0]
  const [editing, setEditing] = useState<'create' | 'rename' | null>(null)
  const [draft, setDraft] = useState('')
  // Project names are free-form; only the DSH sidebar title has to be unique. A default that
  // collides would create a second "新设计" nobody can tell apart, so offer the next free one.
  const suggestedName = useMemo(() => {
    const base = t('newName')
    const taken = new Set(state.projects.map(item => item.name.trim().toLowerCase()))
    if (!taken.has(base.toLowerCase())) return base
    for (let index = 2; index < 100; index += 1) if (!taken.has(`${base} ${index}`.toLowerCase())) return `${base} ${index}`
    return base
  }, [state.projects, t])
  const trimmed = draft.trim()
  // Same-name projects are allowed on purpose; this only offers to reuse the one that exists.
  const duplicate = editing === 'create' && trimmed !== ''
    ? state.projects.find(item => item.name.trim().toLowerCase() === trimmed.toLowerCase())
    : undefined
  const notice = state.notice
  // A failed or exited service explains every request failure, so it replaces the generic error.
  const service = state.service?.state === 'failed' || state.service?.state === 'exited' ? state.service : undefined
  const openExisting = (id: string, done: () => void): void => { void props.openProject(id).then((opened) => { if (opened) done() }) }
  const submitEditing = (mode: 'open' | 'keep'): void => {
    const name = trimmed || t('newName')
    const action = editing === 'rename'
      ? project === undefined ? Promise.resolve(true) : props.renameProject(project.id, name)
      : props.createProject(name, mode)
    // Keep the editor open when the service rejects the action; the notice explains why.
    void action.then((saved) => { if (saved) setEditing(null) })
  }
  // Two sessions may open the same project: give each its own CAD instance so cameras,
  // selections and workbench commands never cross between conversations.
  // `theme` only seeds the first paint; later theme changes arrive as `castudio:theme`, so it stays out of the
  // dependencies. The workbench reads `locale` once, so a language change reloads the frame.
  const source = useMemo(() => {
    const base = project?.workspaceUrl
    if (base === undefined) return undefined
    const url = new URL(base)
    url.searchParams.set('client', sessionId)
    url.searchParams.set('hostVisibility', '1')
    url.searchParams.set('theme', state.theme)
    url.searchParams.set('locale', state.locale)
    return url.href
  }, [project?.workspaceUrl, sessionId, state.locale])
  useLayoutEffect(() => {
    if (!project || !origin) return
    const receive = (event: MessageEvent): void => {
      if (event.source !== frame.current?.contentWindow || event.origin !== origin
        || event.data?.projectId !== project.id
        || (event.data.sessionId !== undefined && event.data.sessionId !== sessionId)) return
      const incoming = event.data.page
      if (scoped.current && (event.data.sessionId !== sessionId || typeof incoming !== 'string')) return
      if (event.data.type === 'castudio:ready') {
        if (incoming !== undefined && typeof incoming !== 'string') return
        if (page.current !== undefined && (incoming === undefined || retiredPages.current.has(incoming))) return
        if (page.current !== incoming || ready.current !== source) {
          checking.current?.abort()
          if (page.current !== undefined) retiredPages.current.add(page.current)
          previewSeq.current++
          setPreview(undefined)
          setFailure(undefined)
          sent.current = 0
        }
        if (typeof incoming === 'string' && event.data.sessionId === sessionId) scoped.current = true
        supportsReview.current = scoped.current && event.data.parameterReview === true
        page.current = incoming
        ready.current = source
        sendVisibility()
        sendTheme()
        sendBusy()
        sendOpen()
        return
      }
      if (incoming !== undefined && incoming !== page.current) return
      if (event.data.type === 'castudio:part-created' || event.data.type === 'castudio:part-deleted') {
        const { partId, part } = event.data
        if (!scoped.current || !isPartSlug(part) || part === 'default' || typeof partId !== 'string' || !partId) return
        if (event.data.type === 'castudio:part-deleted') {
          creation.current++
          props.partDeleted(project.id, partId, part)
          return
        }
        if (!visible || busy || stagedPartId || request?.readOnly) return
        const seq = ++creation.current
        const current = () => seq === creation.current && incoming === page.current && frame.current?.contentWindow === event.source
        setPartError(undefined)
        void props.followCreated(sessionId, project.id, partId, part, current).catch((error: unknown) => {
          if (current()) setPartError(error instanceof Error ? error.message : String(error))
        })
        return
      }
      if (event.data.type === 'castudio:part-changed') { creation.current++; checking.current?.abort(); constraintSeq.current++; previewSeq.current++; setPreview(undefined) }
      if (event.data.type === 'castudio:review-regions') {
        const seq = ++previewSeq.current
        const { partId, rows, references, views, token, open } = event.data
        const item=confirmed?.find(c=>c.projectId===project.id && c.partId===partId)
        if (!item || JSON.stringify(item.rows)!==JSON.stringify(rows) || !Array.isArray(references)) return
        const load=async (index:number)=>{
          const image=item.images?.[index-1]
          return image && props.loadDrawing(sessionId,image)
        }
        if (typeof open==='number') {
          const ref=references[open] as Reference | undefined
          if (ref?.evidence) void load(ref.evidence.image).then((url)=>{
            if(seq===previewSeq.current && url && ref.evidence && frame.current?.contentWindow===event.source)
              setPreview({ url,region:ref.evidence,title:ref.title })
          }).catch(()=>{ if(seq===previewSeq.current) setPreview(undefined) })
          return
        }
        void Promise.all(references.map(async (ref:Reference)=>{
          const result=await assess(ref,load,t,views)
          return { status:result.status,label:referenceLabel(result.status,t),message:result.message,available:!!result.source }
        })).then((results)=>{
          if(seq===previewSeq.current && frame.current?.contentWindow===event.source)
            frame.current?.contentWindow?.postMessage({ type:'castudio:reviewed',token,results },event.origin)
        })
        return
      }
      if (event.data.type === 'castudio:selection') {
        const applied = visible && event.data.selection != null &&
          attachSelection(sessionId, project.id, event.data.selection, inputActions.captureInsertion())
        event.ports[0]?.postMessage({ applied })
        return
      }
      if (!visible && ['castudio:constraint', 'castudio:draft'].includes(event.data.type)) return
      if (event.data.type === 'castudio:constraint') {
        const { partId, reviewId, rows, index, value, token } = event.data
        if (typeof partId !== 'string' || !Array.isArray(rows) || !Number.isInteger(index) || typeof value !== 'string') return
        const sender = event.source as Window
        const owner = page.current
        const seq = ++constraintSeq.current
        const isCurrent = () => frame.current?.contentWindow === sender && owner === page.current && seq === constraintSeq.current
        const action = { projectId: project.id, partId, reviewId, rows, index, value }
        const result = request?.readOnly ? Promise.resolve('target') : props.constraintAction(sessionId, action, isCurrent)
        void result.catch(() => 'failed').then((result) => {
          if (frame.current?.contentWindow === sender && owner === page.current) sender.postMessage({ type: 'castudio:constraint-result', projectId: project.id, token, result }, event.origin)
        })
      }
      if (event.data.type === 'castudio:draft' && typeof event.data.text === 'string' && event.data.text.trim())
        appendContext(sessionId, event.data.text)
      if (event.data.type === 'castudio:opened' && request && sent.current === request.seq && event.data.page === page.current
        && event.data.sessionId === sessionId && event.data.seq === request.seq && event.data.part === request.part
        && event.data.workspace === request.workspace && event.data.run === request.run && event.data.sourceHash === request.sourceHash
        && event.data.path === request.path && event.data.partId === request.partId && event.data.revision === request.revision) {
        setFailure(typeof event.data.error === 'string' ? { seq: request.seq, error: event.data.error } : undefined)
        if (event.data.closed === true && request.readOnly) props.dismissReference(sessionId, request.seq)
        else if (!request.readOnly && event.data.error == null && !event.data.closed)
          props.acknowledgeOpen(sessionId, request.seq)
      }
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [project?.id, origin, sessionId, appendContext, attachSelection, inputActions, state.theme, busy, stagedPartId, request, confirmed, visible, source, props.acknowledgeOpen, props.dismissReference, props.followCreated, props.partDeleted])
  useEffect(() => {
    if (!project || !origin) return
    const unlink = (event: Event) => {
      const { source, ref } = (event as CustomEvent).detail ?? {}
      if (source !== CAD_REFERENCE_SOURCE || typeof ref !== 'string') return
      const item = readReference(ref)
      if (item?.sessionId !== sessionId || item.projectId !== project.id || typeof item.selection.pinId !== 'string') return
      frame.current?.contentWindow?.postMessage({ type: 'castudio:unlink-pin', projectId: project.id,
        pinId: item.selection.pinId }, origin)
    }
    window.addEventListener('draft-reference-removed', unlink)
    return () => window.removeEventListener('draft-reference-removed', unlink)
  }, [project?.id, origin, sessionId])
  const sendVisibility = () => {
    if (!project || !origin || !scoped.current || ready.current !== source) return
    frame.current?.contentWindow?.postMessage({
      type: 'castudio:visibility', projectId: project.id, sessionId, page: page.current, visible,
    }, origin)
  }
  useLayoutEffect(sendVisibility, [source, visible])
  const sendTheme = () => {
    if (project && origin && frame.current) frame.current.contentWindow?.postMessage({
      type: 'castudio:theme', projectId: project.id, theme: state.theme, tokens: cadThemeTokens(frame.current),
    }, origin)
  }
  // Whether this Session's agent turn is running, so the workbench can reflect the conversation's activity.
  const sendBusy = () => {
    if (project && origin && frame.current) frame.current.contentWindow?.postMessage({ type: 'castudio:busy', projectId: project.id, sessionId, busy, ...(stagedPartId && { stagedPartId }), constraints: confirmed?.filter(item => item.projectId === project.id).map(({ projectId,partId,rows,reviewId })=>({ projectId,partId,rows,reviewId })) ?? [] }, origin)
  }
  // A file or part DSH asked for: sent as soon as the frame is ready, and replayed on `castudio:ready` when it was not yet.
  const sendOpen = () => {
    if (!project || !origin || !frame.current || !request || sent.current === request.seq) return
    sent.current = request.seq
    frame.current.contentWindow?.postMessage({ type: 'castudio:open', ...request, page: page.current }, origin)
  }
  useEffect(() => { if (ready.current === source) sendOpen() }, [project?.id, origin, request?.seq])
  useEffect(sendTheme, [project?.id, origin, state.theme])
  useEffect(sendBusy, [project?.id, origin, busy, stagedPartId, reviewKey, sessionId])
  const noticeText = (value: CadNotice): string => value.kind === 'created'
    ? t('createdNotice').replace('{name}', value.projectName)
    : `${t('openFailedNotice').replace('{name}', value.projectName)} ${value.message ?? ''}`.trim()
  return <section className={css.workspace} aria-label={t('workspace')}>
    {question && <ParameterReview question={question} t={t}/>}
    {preview && <DrawingPreview source={preview} close={()=>setPreview(undefined)} t={t}/>}
    <div className={css.toolbar}>
      {editing !== null ? <div className={css.rename}>
        <input autoFocus value={draft} maxLength={80} aria-label={editing === 'create' ? t('newProject') : t('rename')}
          placeholder={editing === 'create' ? t('newName') : undefined}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submitEditing('open')
            if (event.key === 'Escape') setEditing(null)
          }}/>
        {editing === 'create' ? <>
          <Button size="sm" disabled={state.pending} onClick={() => submitEditing('open')}>{t('createAndOpen')}</Button>
          <Button size="sm" disabled={state.pending} onClick={() => submitEditing('keep')}>{t('createOnly')}</Button>
        </> : <Button size="sm" disabled={state.pending} onClick={() => submitEditing('open')}>{t('saveName')}</Button>}
        <Button size="sm" disabled={state.pending} onClick={() => setEditing(null)}>{t('cancelRename')}</Button>
      </div> : <>
        <Menu open={menu} onClose={() => setMenu(false)} portal compact selectedId={project?.id}
          items={state.projects.map(item => ({ id: item.id, label: item.name }))}
          onSelect={(id) => { setMenu(false); setEditing(null); void props.openProject(id) }}
          anchor={<Button className={css.project} size="sm" disabled={state.pending} aria-label={t('projects')} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>{project?.name ?? t('pickProject')}</Button>} />
        <Button size="sm" disabled={state.pending} title={t('newProject')} aria-label={t('newProject')}
          onClick={() => { setDraft(suggestedName); setEditing('create') }}>{project ? '+' : t('newProject')}</Button>
        <Menu open={actions} onClose={() => setActions(false)} portal compact
          items={[...(project ? [{ id: 'rename', label: t('rename') }] : []), { id: 'refresh', label: t('refresh') }]}
          onSelect={(id) => {
            setActions(false)
            if (id === 'refresh') props.refresh()
            else if (project) { setDraft(project.name); setEditing('rename') }
          }}
          anchor={<Button size="sm" disabled={state.pending} aria-label={t('moreActions')} title={t('moreActions')}
            aria-haspopup="menu" aria-expanded={actions} onClick={() => setActions(!actions)}>…</Button>} />
        <div className={css.appearance}>
          <Menu open={appearance} onClose={() => setAppearance(false)} portal compact selectedId={current.id}
            items={[...themes]} onSelect={(id) => {
              setAppearance(false)
              const option = themes.find(item => item.id === id)
              if (option) props.chooseAppearance(option.id)
            }}
            anchor={<Button size="sm" aria-label={t('themeMenu')} title={t('themeMenu') + ' · ' + current.label}
              aria-haspopup="menu" aria-expanded={appearance} onClick={() => setAppearance(!appearance)}>{current.icon}</Button>}/>
        </div>
      </>}
    </div>
    {request?.readOnly && !request.compare && failure?.seq !== request.seq && <div className={css.preview} role="status">
      <span>{t('readPreview')}</span>
      <span>{request.part}{request.revision && ' · ' + request.revision.slice(0, 8)}</span>
    </div>}
    {duplicate && <div className={css.hint} role="status">
      <span>{t('nameTaken').replace('{name}', duplicate.name)}</span>
      <Button size="sm" onClick={() => openExisting(duplicate.id, () => setEditing(null))}>{t('openExisting')}</Button>
    </div>}
    {notice && <div className={css.notice} role="status" data-notice={notice.kind}>
      <span className={css.noticeText}>{noticeText(notice)}</span>
      <span className={css.noticeActions}>
        {notice.kind === 'created' && <Button size="sm" disabled={state.pending}
          onClick={() => openExisting(notice.projectId, props.dismissNotice)}>{t('openProject')}</Button>}
        {notice.kind === 'open-failed' && <Button size="sm" disabled={state.pending}
          onClick={() => { void props.retryOpen(notice.projectId) }}>{t('retry')}</Button>}
        <Button size="sm" disabled={state.pending}
          onClick={() => { void props.deleteProject(notice.projectId) }}>{t('deleteProject')}</Button>
        <Button size="sm" disabled={state.pending} onClick={props.dismissNotice}>{t('dismiss')}</Button>
      </span>
    </div>}
    {service !== undefined ? <div className={css.notice} role="alert" data-service={service.state}>
      <span className={css.noticeText} title={service.detail}>
        {t(service.state === 'exited' ? 'serviceExited' : 'serviceFailed')} {t(SERVICE_REASON[service.reason])}
      </span>
      <span className={css.noticeActions}>
        <Button size="sm" disabled={state.pending} onClick={props.restartService}>{t('serviceRestart')}</Button>
      </span>
    </div> : state.error && <div className={css.notice} role="alert">
      {state.error.kind === 'connection' ? t('connectionFailed') : t('operationFailed')} {state.error.message}
    </div>}
    {partError && <div className={css.notice} role="alert"><span className={css.noticeText}>{partError}</span></div>}
    {failure && failure.seq === request?.seq && <div className={css.notice} role="alert"><span className={css.noticeText}>{failure.error}</span>
      {request.readOnly && <Button size="sm" onClick={() => props.dismissReference(sessionId, request.seq)}>{t('dismiss')}</Button>}
    </div>}
    {project ? <iframe ref={frame} className={css.frame} title={t('workspace')} src={source} onLoad={() => sendTheme()} />
      : <div className={css.empty} role="status">{state.pending ? t('loading') : t('pickProjectHint')}</div>}
  </section>
}

/**
 * Offer the workbench on the first active turn of a CAD conversation.
 */
export function CadOpenButton(props: PropsRuntime<'conversation.input.left'> & PropsLocale<'castudio'> & InjectFace<{ hooks: { cad: HostObservable<CadState> }; openCad(): void; autoOpenCad(id: SessionId, running: boolean): void }>) {
  const projects = props.useCad(value => value.projects)
  const directory = props.useSessions(value => value.byId[props.sessionId]?.cwd)
  const project = projectForWorkspace(projects, directory)
  const running = props.useSession(session => session.running)
  useEffect(() => { if (project) props.autoOpenCad(props.sessionId, running) }, [project?.id, props.sessionId, running, props.autoOpenCad])
  return <button type="button" className={css.open} aria-label={props.t('workspace')} title={props.t('workspace')} onClick={props.openCad}>
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
      <path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10"/>
    </svg><span>{props.t('workspace')}</span>
  </button>
}
