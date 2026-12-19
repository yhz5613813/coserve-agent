import { useEffect, useId, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button, IconCheckOutlineRegular, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { projectForWorkspace, type CadPart, type CadPartFlag, type CadProject, type CadState } from './cad-controller.ts'
import { CAD_PART_SOURCE } from './cad-reference.ts'
import { readPartReference } from '../part-marker.ts'
import { relativeTime } from './part-choice.ts'
import type { StudioKey } from './locales.ts'
import { ModelReview, type ReviewFace } from './ModelReview.tsx'
import css from './PartChoice.module.css'

/** The parts a new conversation may continue, with the one the card preselects. */
export interface PartOffer { parts: CadPart[]; recommended: string | undefined; expectedVersion?: number | null }

/** Per-Session face of the part choice card. Parts are created only in the CAD workbench, never here. */
export interface PartChoiceFace {
  hooks: { cad: HostObservable<CadState>; partDeclined: HostObservable<{ declined: readonly SessionId[] }> }
  /** List the project's parts and recommend one. */
  loadParts(project: CadProject): Promise<PartOffer>
  /** Attach the part chip to the draft and show the part in the CAD tab. */
  choosePart(projectId: string, part: CadPart, expectedVersion?: number | null, readOnly?: boolean): void
  /** Start this Session without a part. */
  decline(): void
}

const FLAG_LABELS: Record<CadPartFlag, StudioKey> = { published: 'partFlagPublished', structural: 'partFlagStructural', thermal: 'partFlagThermal' }

export function CadDock(props: PropsRuntime<'conversation.input.dock'> & PropsLocale<'castudio'> & InjectFace<PartChoiceFace> & InjectFace<ReviewFace>) {
  return <div className={css.dock}><PartChoice {...props}/><ModelReview {...props}/></div>
}

/** Ask a blank CAD Session whether it continues an existing part; the choice becomes a logged chip of its first message. */
export function PartChoice(props: PropsRuntime<'conversation.input.dock'> & PropsLocale<'castudio'> & InjectFace<PartChoiceFace>) {
  const { session, input, t } = props
  const sessionId = session.sessionId
  const projects = props.useCad(state => state.projects)
  const locale = props.useCad(state => state.locale)
  const directory = props.useSessions(list => list.byId[sessionId]?.cwd)
  const project = projectForWorkspace(projects, directory)
  const declined = props.usePartDeclined(state => state.declined.includes(sessionId))
  const chosen = input.occurrences.find(item => item.source === CAD_PART_SOURCE)
  const active = props.useSessions(list => list.byId[sessionId]?.projectionValues?.cadPart)
  const running = props.useSessions(list => list.byId[sessionId]?.running)
  const [expanded, setExpanded] = useState<SessionId>()
  const initial = session.blank && !declined && !chosen
  const asking = project !== undefined && (initial || expanded === sessionId)
  const locked = running || input.phase !== 'plain'
  const [offer, setOffer] = useState<PartOffer | undefined>(undefined)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [query, setQuery] = useState('')
  const titleId = useId()

  useEffect(() => {
    if (!asking) return
    let current = true
    setOffer(undefined); setFailure(undefined); setSelected(undefined); setQuery('')
    props.loadParts(project).then(
      (next) => { if (current) setOffer(next) },
      (error: unknown) => { if (current) setFailure(`${t('partLoadFailed')} ${error instanceof Error ? error.message : String(error)}`) },
    )
    return () => { current = false }
  }, [asking, sessionId, project?.id, props.loadParts])

  if (!project) return null
  if (!asking) {
    const control = <div className={css.controls}>
      <button type="button" disabled={locked} title={t('editTarget') + ' · ' + t('addReference')} onClick={() => setExpanded(sessionId)}>
        <span>{chosen?.label ?? active?.name ?? t('partNoInherit')}</span>
        <IconChevronDownOutlineRegular size={12} />
      </button>
    </div>
    return props.workspaceActions ? createPortal(control, props.workspaceActions) : control
  }
  if (offer === undefined && failure === undefined) return null
  if (offer?.parts.length === 0) return null
  const target = chosen ? readPartReference(chosen.ref)?.part : active?.slug
  const refs = new Set(input.occurrences.flatMap(item => {
    const ref = item.source === 'castudio-reference' && readPartReference(item.ref)
    return ref && ref.projectId === project.id ? [ref.part] : []
  }))
  const preferred = offer?.parts.some(item => item.slug === target) ? target : offer?.recommended
  const term = query.trim().toLowerCase()
  const parts = offer === undefined ? [] : offer.parts.toSorted(
    (left, right) => Number(right.slug === preferred) - Number(left.slug === preferred),
  ).filter(item => item.name.toLowerCase().includes(term) || item.slug.toLowerCase().includes(term))
  const pick = selected ?? preferred
  const part = parts.find(item => item.slug === pick)
  const now = Date.now()

  return <section className={css.root} aria-labelledby={titleId}>
    <div className={css.body}>
      <div className={css.head}>
        <div className={css.title} id={titleId}>{t('partChoiceTitle')}</div>
        <Button size="sm" onClick={() => initial ? props.decline() : setExpanded(undefined)}>{initial ? t('partNoInherit') : t('dismiss')}</Button>
      </div>
      {(offer?.parts.length ?? 0) > 5 && <input className={css.search} type="search" placeholder={t('searchParts')} aria-label={t('searchParts')}
        value={query} onChange={event => setQuery(event.target.value)} />}
      {term && !parts.length && <div className={css.hint}>{t('noMatchingParts')}</div>}
      {failure !== undefined && <div className={css.failure} role="alert">{failure}</div>}
      {parts.length > 0 && <div className={css.list}>
        {parts.map((item) => {
          const status = item.flags.length > 0 ? item.flags.map(flag => t(FLAG_LABELS[flag])).join(' · ') : t('partNoStatus')
          const added = refs.has(item.slug)
          const info = [item.name, status, item.updatedAt !== undefined && relativeTime(item.updatedAt, now, locale)].filter(Boolean).join(' · ')
          return <div key={item.slug} className={css.option} data-selected={item.slug === pick}>
            <label title={info}>
            <input type="radio" name={titleId} checked={item.slug === pick} disabled={locked} onChange={() => setSelected(item.slug)} />
            <span className={css.name}>{item.name}</span>
            {item.slug === preferred && <span className={css.meta}>{item.slug === target ? t('currentTarget') : t('partRecommended')}</span>}
            </label>
            {item.partId && <button type="button" className={css.reference} disabled={locked || added}
              aria-label={(added ? t('referenceAdded') : t('addReference')) + ' · ' + item.name}
              onClick={() => props.choosePart(project.id, item, undefined, true)}>
              {added ? <IconCheckOutlineRegular size={14}/> : '+'} {added ? t('referenceAdded') : t('pinnedPart')}
            </button>}
          </div>
        })}
      </div>}
      <div className={css.actions}>
        <span className={css.hint}>{t('partChoiceHint')}</span>
        {chosen && chosen.offset !== 0 && <span role="alert">{t('removeTarget')}</span>}
        {!!offer && <Button variant="outline" size="sm" disabled={locked || !part || !!chosen && chosen.offset !== 0} onClick={() => {
          if (!part) return
          props.choosePart(project.id, part, offer?.expectedVersion)
          setExpanded(undefined)
        }}>{t('partContinue')}</Button>}
      </div>
    </div>
  </section>
}
