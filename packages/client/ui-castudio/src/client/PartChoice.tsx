import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button, Menu, IconCheckOutlineRegular, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { projectForWorkspace, type CadPart, type CadPartFlag, type CadProject, type CadState } from './cad-controller.ts'
import { CAD_PART_SOURCE, draftTarget } from './cad-reference.ts'
import { readPartReference } from '../part-marker.ts'
import { DEFAULT_PART, relativeTime } from './part-choice.ts'
import type { StudioKey } from './locales.ts'
import { ModelReview, type ReviewFace } from './ModelReview.tsx'
import css from './PartChoice.module.css'

/** The parts a new conversation may continue, with the one the card preselects. */
export interface PartOffer { parts: CadPart[]; recommended: string | undefined; expectedVersion?: number | null; boundId?: string }

/** Per-session choices stage a draft target independently of read-only references. */
export interface PartChoiceFace {
  hooks: { cad: HostObservable<CadState>; partDeclined: HostObservable<{ declined: readonly SessionId[] }> }
  /** Follow draft edits, undo and restored session targets without binding them. */
  syncTarget(projectId: string, draft: string | undefined, committed: string | undefined): void | (() => void)
  /** Open the workbench and optionally switch to an existing project. */
  showProjects(id?: string): void
  /** List the project's parts and recommend one. */
  loadParts(project: CadProject): Promise<PartOffer>
  /** Attach the part chip to the draft and show the part in the CAD tab. */
  choosePart(projectId: string, part: CadPart, expectedVersion?: number | null, readOnly?: boolean): boolean
  createPart(projectId: string, name: string, expectedVersion: number | null, current: () => boolean): Promise<void>
  /** Remove the read-only reference chip of one part from the draft. */
  removeReference(projectId: string, part: string): void
  /** Dismiss the initial prompt without changing the draft. */
  decline(): void
}

function PartIcon() {
  return <svg aria-hidden="true" width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
        <path d="m10 2 7 4v8l-7 4-7-4V6zM3 6l7 4 7-4m-7 4v8"/>
      </svg>
}

function hasPart(item: CadPart) {
  return item.slug !== DEFAULT_PART || !!item.currentRevision || item.flags.includes('published')
}

const FLAG_LABELS: Record<CadPartFlag, StudioKey> = { published: 'partFlagPublished', structural: 'partFlagStructural', thermal: 'partFlagThermal' }

export function CadDock(props: PropsRuntime<'conversation.input.dock'> & PropsLocale<'castudio'> & InjectFace<PartChoiceFace> & InjectFace<ReviewFace>) {
  const { session, input, t, workspaceActions } = props
  const review = props.useReview(value => value)
  const projects = props.useCad(state => state.projects)
  const cwd = props.useSessions(list => list.byId[session.sessionId]?.cwd)
  const project = projectForWorkspace(projects, cwd)
  const [picking, setPicking] = useState(false)
  const [phase, setPhase] = useState<'closed' | 'open' | 'closing'>('closed')
  const open = phase === 'open'
  const close = () => setPhase(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'closed' : 'closing')
  useEffect(() => {
    if (phase !== 'closing') return
    const timer = window.setTimeout(() => setPhase('closed'), 130)
    return () => window.clearTimeout(timer)
  }, [phase])
  const locked = session.running || input.phase !== 'plain' || !!review.sheet
  useEffect(() => { setPhase('closed'); setPicking(false) }, [session.sessionId, project?.id, locked])
  const mode = <><div className={css.mode}>
    <Menu portal compact open={phase !== 'closed'} onClose={close} listClassName={css.modeList}
      {...(phase === 'closing' && { exiting: 'dismiss' as const })}
      selectedId={review.enabled ? 'constraints' : 'normal'}
      items={[
        { id: 'normal', label: t('normalMode') },
        { id: 'constraints', label: project ? t('constraintMode') : <span>{t('constraintMode')}<span className={css.modeHint}>{t('chooseProject')}</span></span> },
      ]}
      onSelect={id => {
        close()
        if (locked) return
        if (!project && id === 'constraints') {
          setPhase('closed')
          if (projects.length) setPicking(true)
          else props.showProjects()
          return
        }
        if (project) props.change({ ...review, enabled: id === 'constraints' })
      }}
      anchor={<button type="button" aria-haspopup="menu" aria-expanded={open} disabled={locked}
        title={t(review.sheet ? 'modeReview' : locked ? 'modeBusy' : !project ? 'normalHint' : review.enabled ? 'constraintHint' : 'normalHint')}
        onClick={() => open ? close() : setPhase('open')}>
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M8.8 5.5 5 12m10 0-3.8-6.5M7 15h6"/>
          <circle cx="10" cy="3.5" r="2.3"/><circle cx="4" cy="15" r="2.5"/><circle cx="16" cy="15" r="2.5"/>
        </svg>
        {t(review.enabled ? 'constraintMode' : 'normalMode')}
        <IconChevronDownOutlineRegular size={12}/>
      </button>}/>
  </div>
  {!project && <div className={css.mode}>
    <Menu portal compact open={picking} onClose={() => setPicking(false)} listClassName={css.modeList}
      items={[...projects.map(item => ({ id: 'project:' + item.id, label: item.name })), { id: 'workbench', label: t('workspace') }]}
      onSelect={id => {
        setPicking(false)
        if (!locked) props.showProjects(id === 'workbench' ? undefined : id.slice('project:'.length))
      }}
      anchor={<button type="button" disabled={locked} aria-expanded={picking} aria-haspopup="menu"
        aria-label={t('partNone') + ' · ' + t('chooseProject')} title={t('pickProjectHint')} onClick={() => projects.length ? setPicking(!picking) : props.showProjects()}>
        <PartIcon/><span>{t('partNone')}<span className={css.projectHint}> · {t('chooseProject')}</span></span><IconChevronDownOutlineRegular size={12}/>
      </button>}/>
  </div>}</>
  return <div className={css.dock}>
    {workspaceActions ? createPortal(mode, workspaceActions) : mode}
    <PartChoice {...props}/><ModelReview {...props}/>
  </div>
}

/** The edit choice becomes a logged chip when the user sends the draft. */
export function PartChoice(props: PropsRuntime<'conversation.input.dock'> & PropsLocale<'castudio'> & InjectFace<PartChoiceFace>) {
  const { session, input, t } = props
  const sessionId = session.sessionId
  const projects = props.useCad(state => state.projects)
  const locale = props.useCad(state => state.locale)
  const partsEpoch = props.useCad(state => state.partsEpoch)
  const directory = props.useSessions(list => list.byId[sessionId]?.cwd)
  const project = projectForWorkspace(projects, directory)
  const declined = props.usePartDeclined(state => state.declined.includes(sessionId))
  const chosen = input.occurrences.find(item => item.source === CAD_PART_SOURCE)
  const projected = props.useSessions(list => list.byId[sessionId]?.projectionValues?.cadPart)
  const marker = projected?.projectId === project?.id ? projected : undefined
  const bound = props.useCad(state => state.editTargets?.[sessionId])
  // A fork inherits its parent's messages, but not the parent's write binding.
  const active = marker && bound?.projectId === marker.projectId && bound.part === marker.slug ? marker : undefined
  const [expanded, setExpanded] = useState<SessionId>()
  const locked = session.running || input.phase !== 'plain'
  const initial = session.blank && !declined && !chosen && !active && !input.occurrences.some(item => item.source === 'castudio-reference')
  const asking = project !== undefined && !locked && (initial || expanded === sessionId)
  useLayoutEffect(() => {
    if (project && !locked) return props.syncTarget(project.id, chosen?.ref, marker?.slug)
  }, [project?.id, locked, chosen?.ref, marker?.slug, props.syncTarget, sessionId])
  const [offer, setOffer] = useState<PartOffer | undefined>(undefined)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<'editExisting' | 'newPart' | 'pinnedPart'>('editExisting')
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const [actionError, setActionError] = useState<string>()
  const titleId = useId()
  const prompted = useRef(new Set<string>())
  const key = JSON.stringify([sessionId, project?.id])

  useEffect(() => {
    if (!asking) return
    let current = true
    setOffer(undefined); setFailure(undefined); setSelected(undefined); setQuery('')
    props.loadParts(project).then(
      (next) => {
        if (!current) return
        // Do not recommend a blank root ahead of actual parts.
        const existing = next.parts.find(hasPart)
        const recommended = next.parts.find(item => item.slug === next.recommended)
        setOffer(existing && (!recommended || !hasPart(recommended)) ? { ...next, recommended: existing.slug } : next)
        if (!initial || !existing || prompted.current.has(key)) return
        prompted.current.add(key)
        setExpanded(sessionId)
      },
      (error: unknown) => { if (current) setFailure(`${t('partLoadFailed')} ${error instanceof Error ? error.message : String(error)}`) },
    )
    return () => { current = false }
  }, [asking, sessionId, project?.id, props.loadParts, partsEpoch])

  const panel = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const visible = expanded === sessionId && !!project && !locked
  useEffect(() => {
    if (!visible) {
      setMode('editExisting'); setName(''); setActionError(undefined); setCreating(false)
    }
  }, [visible])
  const close = () => {
    setExpanded(undefined)
    trigger.current?.focus()
  }
  useLayoutEffect(() => {
    const node = panel.current
    const button = trigger.current
    if (!visible || !node?.showPopover || !button) return
    // React 18 does not forward native popover toggle events.
    node.popover = 'auto'
    button.popoverTargetElement = node
    const sync = () => {
      if (!node.matches(':popover-open')) setExpanded(undefined)
    }
    node.addEventListener('toggle', sync)
    node.showPopover()
    return () => {
      node.removeEventListener('toggle', sync)
      button.popoverTargetElement = null
    }
  }, [visible])
  useEffect(() => { setExpanded(undefined) }, [sessionId, project?.id, locked, chosen?.ref])

  if (!project) return null
  const anchorName = '--part-' + titleId.replace(/[^a-z0-9_-]/gi, '')
  const draft = chosen && draftTarget(chosen.ref, sessionId, project.id)
  const target = chosen ? draft?.part : active?.slug
  const targetId = chosen ? draft?.partId : offer?.boundId
  const matching = offer?.parts.find(item => item.slug === target && !!targetId && item.partId === targetId)
  const stale = !!offer && !!(chosen || active) && !matching
  const changed = draft && matching && draft.revision !== (matching.currentRevision ?? null)
  const refs = new Map<string, string | undefined>()
  for (const item of input.occurrences) {
    if (item.source !== 'castudio-reference') continue
    const ref = readPartReference(item.ref)
    if (ref?.projectId === project.id) refs.set(ref.part, JSON.parse(item.ref).partId)
  }
  const preferred = stale ? undefined : target ?? offer?.recommended
  const term = query.trim().toLowerCase()
  const parts = offer === undefined ? [] : offer.parts.toSorted(
    (left, right) => Number(right.slug === preferred) - Number(left.slug === preferred),
  ).filter(item => item.name.toLowerCase().includes(term) || item.slug.toLowerCase().includes(term))
  // A recommendation changes ordering, never consent to edit one of several parts.
  const initialPick = stale ? undefined : target ?? (offer?.parts.length === 1 && !refs.size ? preferred : undefined)
  const pick = mode === 'editExisting' ? selected ?? initialPick : undefined
  const part = parts.find(item => item.slug === pick)
  const now = Date.now()

  const blocked = input.occurrences.filter(item => item.source === CAD_PART_SOURCE).length > 1
  const trimmed = name.trim()
  const duplicate = !!trimmed && offer?.parts.some(item => item.name.toLowerCase() === trimmed.toLowerCase())
  const create = () => {
    if (!trimmed || duplicate || blocked || creating || offer?.expectedVersion === undefined) return
    const owner = panel.current
    const current = () => !!owner && owner === panel.current
    setCreating(true); setActionError(undefined)
    void props.createPart(project.id, trimmed, offer.expectedVersion, current).then(() => {
      if (current()) close()
    }, (error: unknown) => {
      if (current()) { setCreating(false); setActionError(error instanceof Error ? error.message : String(error)) }
    })
  }
  const content = visible && <div className={css.body}>
      <div className={css.head}>
        <div className={css.title} id={titleId}>{t('partChoiceTitle')}</div>
        <Button size="sm" onClick={() => { if (initial) props.decline(); close() }}>{t('dismiss')}</Button>
      </div>
      <div className={css.modes} role="group" aria-label={t('partChoiceTitle')}>
        {(['editExisting', 'newPart', 'pinnedPart'] as const).map(value =>
          <button type="button" key={value} aria-pressed={mode === value} disabled={creating}
            onClick={() => { setMode(value); setQuery(''); setActionError(undefined) }}>{t(value)}</button>)}
      </div>
      <div className={css.hint}>{t(mode === 'newPart' ? 'createPartHint' : mode === 'pinnedPart' ? 'referenceHint' : 'partChoiceHint')}</div>
      {mode !== 'newPart' && (offer?.parts.length ?? 0) > 5 && <input className={css.search} type="search" placeholder={t('searchParts')} aria-label={t('searchParts')}
        value={query} onChange={event => setQuery(event.target.value)} />}
      {!failure && !offer && <div className={css.hint}>{t('loading')}</div>}
      {mode !== 'newPart' && offer?.parts.length === 0 && <div className={css.hint}>{t('noMatchingParts')}</div>}
      {term && !parts.length && <div className={css.hint}>{t('noMatchingParts')}</div>}
      {failure !== undefined && <div className={css.failure} role="alert">{failure}</div>}
      {actionError && <div className={css.failure} role="alert">{actionError}</div>}
      {mode !== 'pinnedPart' && blocked && <div role="alert">{t('removeTarget')}</div>}
      {mode === 'editExisting' && stale && <div className={css.failure} role="alert">{t('stalePart')}</div>}
      {mode === 'editExisting' && changed && <div className={css.failure} role="alert">{t('staleRevision')}</div>}
      {mode === 'newPart' && offer && <>
        <input className={css.search} aria-label={t('partName')} placeholder={t('partName')} value={name} maxLength={60}
          disabled={creating} onChange={event => { setName(event.target.value); setActionError(undefined) }}
          onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); create() } }}/>
        {duplicate && <div className={css.failure} role="alert">{t('duplicatePart')}</div>}
        <div className={css.actions}><Button size="sm" disabled={creating || !trimmed || duplicate || blocked || offer.expectedVersion === undefined}
          onClick={create}>{t('createForEdit')}</Button></div>
      </>}
      {mode !== 'newPart' && parts.length > 0 && <div className={css.list}>
        {parts.map((item) => {
          const status = item.flags.length > 0 ? item.flags.map(flag => t(FLAG_LABELS[flag])).join(' · ') : t('partNoStatus')
          const added = refs.has(item.slug)
          const replaced = added && refs.get(item.slug) !== item.partId
          const info = [item.name, status, item.updatedAt !== undefined && relativeTime(item.updatedAt, now, locale)].filter(Boolean).join(' · ')
          return <div key={item.slug} className={css.option} data-selected={item.slug === pick}>
            {mode === 'editExisting' ? <label title={info}>
            <input type="radio" name={titleId} checked={item.slug === pick && !added} disabled={locked || !item.partId || added} onChange={() => setSelected(item.slug)} />
            <span className={css.name}>{item.name}</span>
            {(added || item.slug === preferred) && <span className={css.meta}>{added ? t('pinnedPart') : item.slug === target ? t('currentTarget') : t('partRecommended')}</span>}
            </label> : <button type="button" className={css.reference} disabled={locked || !item.partId || (!added && item.slug === target && !stale)} aria-pressed={added}
              aria-label={(added ? t('removeReference') : t('addReference')) + ' · ' + item.name} title={added ? t('removeReference') : t('addReference')}
              onClick={() => {
                if (added) props.removeReference(project.id, item.slug)
                else if (!props.choosePart(project.id, item, undefined, true)) setActionError(t('stalePart'))
              }}>
              <span className={css.name}>{item.name}</span>
              {replaced ? t('removeStale') : added ? <><IconCheckOutlineRegular size={14}/>{t('referenceAdded')}</> : item.slug === target && !stale ? t('currentTarget') : <>+ {t('addReference')}</>}
            </button>}
          </div>
        })}
      </div>}
      {mode === 'pinnedPart' && <details className={css.hint}><summary>{t('referenceFiles')}</summary>{t('referenceFileHint')}</details>}
      {mode === 'editExisting' && <div className={css.actions}>
        {!!offer && <Button variant="outline" size="sm" disabled={locked || !part?.partId || refs.has(part.slug) || blocked} onClick={() => {
          if (!part || refs.has(part.slug)) return
          if (props.choosePart(project.id, part, offer.expectedVersion)) close()
          else setActionError(t('stalePart'))
        }}>{t(changed && part === matching ? 'useLatestRevision' : 'partContinue')}</Button>}
      </div>}
    </div>
  const label = chosen?.label ?? active?.name ?? t('partNone')
  const control = <div className={css.controls}>
    <button type="button" ref={trigger} style={{ anchorName }} aria-haspopup="dialog" aria-expanded={visible}
      disabled={locked} aria-label={t('editTarget') + ' · ' + label} title={t('editTarget') + ' · ' + t('addReference')}
      onClick={event => { event.preventDefault(); visible ? close() : setExpanded(sessionId) }}>
      <PartIcon/>
      <span key={label}>{label}</span>
      <IconChevronDownOutlineRegular size={12} />
    </button>
    {visible && <section ref={panel} role="dialog" className={css.root} aria-labelledby={titleId}
      style={{ positionAnchor: anchorName }}>
      {content}
    </section>}
  </div>
  return props.workspaceActions ? createPortal(control, props.workspaceActions) : control
}
