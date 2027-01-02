import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { projectForWorkspace, type CadState } from './cad-controller.ts'
import { drawingKey, type CadDrawing, type CadDrawings, type CadNote, type CadReading } from './drawings.ts'
import type { StudioKey } from './locales.ts'
import type { CadResult, DetailResult, ReferenceResult } from './turn-results.ts'
import css from './ResultCard.module.css'
import { ReferenceReview, type EvidenceLoader } from './ReferenceReview.tsx'

/** Pictures, their requests and the way into the workbench. */
export interface CadResultFace {
  loadDrawing: import('./CadWorkspace.tsx').CadFace['loadDrawing']
  requirementsAt?(id: SessionId, turn: number, project: string): CadResult['requirements']
  hooks: { cad: HostObservable<CadState>; drawings: HostObservable<CadDrawings> }
  draw(projectId: string, source: CadResult, dark: boolean): void
  redraw(projectId: string, source: CadResult, dark: boolean): void
  /** Show the result in this Session's workbench: both versions side by side, the check list or the structural analysis. */
  openResult(sessionId: SessionId, projectId: string, source: CadResult, drawing: CadDrawing): void
}

type Translate = (key: StudioKey) => string
const CHECK_NAMES: Partial<Record<string, StudioKey>> = {
  diameter: 'checkDiameter', axis_distance: 'checkAxisDistance', axis_angle: 'checkAxisAngle', gap: 'checkGap',
  alignment: 'checkAlignment', profile: 'checkProfile', tangent: 'checkTangent', side: 'checkSide',
  surface_sample: 'checkSurfaceSample',
}
const READING_NAMES: Partial<Record<string, StudioKey>> = { stress: 'peakStress', displacement: 'peakDisplacement', safety: 'safetyFactor' }
const TITLES: Record<CadResult['kind'], StudioKey> = { revision: 'resultRevision', check: 'resultCheck', structural: 'resultStructural' }
const OPENS: Record<CadResult['kind'], StudioKey> = { revision: 'openComparison', check: 'openCheck', structural: 'openStructural' }

const number = (value: number): string => String(Number(value.toPrecision(5)))
const withUnit = (value: string, unit: string | undefined): string => unit === undefined ? value : unit === '°' ? `${value}°` : `${value} ${unit}`
const fill = (text: string, values: Record<string, string | number>): string =>
  Object.entries(values).reduce((result, [key, value]) => result.replace(`{${key}}`, String(value)), text)

/** Title and second line of one reading. */
function describe(reading: CadReading, t: Translate): { title: string; detail?: string } {
  const value = reading.to === undefined ? '' : withUnit(number(reading.to), reading.unit)
  if (reading.check === undefined) {
    const name = READING_NAMES[reading.label]
    return { title: `${name === undefined ? reading.label : t(name)} ${reading.from === undefined ? '' : `${number(reading.from)} → `}${value}` }
  }
  const { kind, target, tolerance } = reading.check
  const name = CHECK_NAMES[kind]
  return {
    title: `${name === undefined ? kind : t(name)} ${value === '' ? t('checkUnknown') : value}`,
    ...(target === undefined ? {} : { detail: `${t('checkRequired')} ${withUnit(number(target) + (tolerance === undefined ? '' : ` ± ${number(tolerance)}`), reading.unit)}` }),
  }
}

/** The sentence above the picture: its count or main value in bold, then what it refers to. */
function headline(source: CadResult, drawing: CadDrawing, t: Translate): [string, string] {
  if (source.kind === 'revision') {
    const size = drawing.size === null ? '' : `${drawing.size.map(number).join(' × ')} mm`
    if (drawing.previous === undefined) return [fill(t('firstVersion'), { part: drawing.part.name }), size]
    const edits = drawing.notes.length + drawing.loose.length
    return [
      edits > 0 ? fill(t('editCount'), { count: edits }) : drawing.changedFaces === 0 ? t('sameShape') : t('shapeChanged'),
      drawing.changedFaces ? fill(t('changedFaces'), { count: drawing.changedFaces }) : size,
    ]
  }
  const all = [...drawing.notes, ...drawing.loose]
  if (source.kind === 'check') {
    if (!drawing.snapshot?.sourceHash || drawing.snapshot.run !== source.request || !all.length) return [t('resultCheck'), t('missingSnapshot')]
    if (drawing.snapshot?.stale || drawing.snapshot?.staleInputs?.length) return [t('resultCheck'), t('stale')]
    const failed = all.filter(row => row.tone === 'fail').length, open = all.filter(row => row.tone === 'plain').length
    return [failed > 0 ? fill(t('checksFailed'), { count: failed }) : open > 0 ? fill(t('checksOpen'), { count: open }) : t('checksPassed'), fill(t('checkCount'), { count: all.length })]
  }
  const [first, ...rest] = all.map(row => describe(row, t).title)
  return [first ?? t('resultStructural'), rest.join(' · ')]
}

interface Label { note: CadNote; left: number; top: number }
/** Centres of the labels a picture has room for, in percent: beside the model, clear of the version tag. */
const ROOMS = {
  wide: [[16, 16], [84, 16], [16, 50], [84, 50], [16, 84]],
  half: [[27, 88], [73, 88], [70, 12]],
} as const

/** Give each reading the nearest free room that does not cover its own point; the rest stay in the list. */
export function placeLabels(notes: readonly CadNote[], half: boolean): { placed: Label[]; rest: CadNote[] } {
  const free: (readonly [number, number])[] = [...ROOMS[half ? 'half' : 'wide']]
  const placed: Label[] = [], rest: CadNote[] = []
  for (const note of notes) {
    const away = ([left, top]: readonly [number, number]): number => Math.hypot(left - note.x * 100, (top - note.y * 100) / 2)
    const room = free.filter(spot => away(spot) > 9).sort((a, b) => away(a) - away(b))[0]
    if (room === undefined) { rest.push(note); continue }
    free.splice(free.indexOf(room), 1)
    placed.push({ note, left: room[0], top: room[1] })
  }
  return { placed, rest }
}

function Reading({ reading, t }: { reading: CadReading; t: Translate }) {
  const { title, detail } = describe(reading, t)
  return <>
    <span className={css.reading}><i data-tone={reading.tone} style={reading.tone === 'change' && /螺栓孔|安装孔|bolt hole|mounting hole/i.test(reading.label) ? { background: '#208b97' } : undefined} aria-hidden />{title}</span>
    {detail !== undefined && <small>{detail}</small>}
  </>
}

/** One picture with its version tag, marked points and labels. */
function Picture({ drawing, index, placed, tag, current, t }: {
  drawing: CadDrawing; index: number; placed: readonly Label[]; tag?: string; current: boolean; t: Translate
}) {
  const half = drawing.images.length > 1
  return <div className={css.picture} data-half={half || undefined}>
    <img src={drawing.images[index]} alt={[drawing.part.name, tag].filter(Boolean).join(' · ')} draggable={false} />
    <svg className={css.leaders} aria-hidden>
      {placed.map(({ note, left, top }, i) => <line key={i} x1={`${left}%`} y1={`${top}%`} x2={`${note.x * 100}%`} y2={`${note.y * 100}%`} />)}
    </svg>
    {placed.map(({ note }, i) => <i key={i} className={css.point} data-tone={note.tone}
      style={{ left: `${note.x * 100}%`, top: `${note.y * 100}%` }} aria-hidden />)}
    {placed.map(({ note, left, top }, i) => <div key={i} className={css.label} style={{ left: `${left}%`, top: `${top}%` }}>
      <Reading reading={note} t={t} />
    </div>)}
    {tag !== undefined && <span className={css.tag} data-current={current || undefined}>{tag}</span>}
  </div>
}

function Card({ source, projectId, sessionId, t, useCad, useDrawings, draw, redraw, openResult, loadDrawing }: {
  source: CadResult
  projectId: string
  sessionId: SessionId
  t: Translate
} & InjectFace<CadResultFace>) {
  const root = useRef<HTMLElement>(null)
  const dark = useCad(state => state.theme === 'dark')
  const key = drawingKey(projectId, source, dark)
  const row = useDrawings(state => state.rows[key])
  const [seen, setSeen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  // Old turns draw only when the reader scrolls to them.
  useEffect(() => {
    if (root.current === null) return
    const observer = new IntersectionObserver((entries) => { if (entries.some(entry => entry.isIntersecting)) { setSeen(true); observer.disconnect() } }, { rootMargin: '300px' })
    observer.observe(root.current)
    return () => { observer.disconnect() }
  }, [])
  useEffect(() => { if (seen) draw(projectId, source, dark) }, [seen, key, draw])
  const drawing = row?.drawing
  const images = source.requirements?.find(item => item.partId === drawing?.part.partId)?.images
  const load = useMemo<EvidenceLoader>(()=>async (index)=>{
    const image=images?.[index-1]
    return image && loadDrawing?.(sessionId,image)
  },[images,loadDrawing,sessionId])
  const version = source.kind === 'revision' ? drawing?.version : undefined
  const snapshot = drawing?.snapshot
  const [lead, rest] = drawing === undefined ? ['', ''] : headline(source, drawing, t)
  const before = version === undefined || drawing?.previous === undefined || drawing.images.length < 2 ? undefined : version - 1
  const tags = version === undefined ? [] : [
    ...(before === undefined ? [] : [source.since === undefined ? fill(t('version'), { number: before }) : t('versionBefore')]),
    fill(t('version'), { number: version }),
  ]
  const listed = drawing === undefined ? [] : [...drawing.notes, ...drawing.loose]
  const priority = { fail: 0, plain: 1, pass: 2, change: 2 }
  if (source.kind === 'check') listed.sort((a, b) => priority[a.tone] - priority[b.tone])
  const checks = drawing?.checks ?? []
  const failed = checks.filter(c => c.status === 'fail')
  const unknown = checks.filter(c => c.status === 'unknown')
  const passed = checks.filter(c => c.status === 'pass')
  const references = drawing?.references ?? []
  const total = checks.length + references.length
  const measurement = (c: typeof checks[number], i: number) => <div key={c.status+i} data-result={c.status}>
    <i>{t('numericKind')}</i><span>{c.title}<small>{c.actual}</small>
      {c.evidence && <small>{fill(t('evidenceAt'), { image: c.evidence.image, x: c.evidence.x, y: c.evidence.y })}</small>}</span>
    <b>{t(({ pass: 'checkPass', fail: 'checkFail', unknown: 'checkPending' } as const)[c.status])}</b></div>
  const layouts = drawing === undefined ? []
    : drawing.images.map((_, index) => placeLabels(drawing.notes.filter(note => note.image === index), drawing.images.length > 1))
  const unplaced = drawing === undefined ? [] : [...drawing.loose, ...layouts.flatMap(item => item.rest)]
  const evidence = [...new Set(listed.flatMap(row => row.check?.evidence ?? []))]
  return <section ref={root} className={css.root} aria-label={t(TITLES[source.kind])} data-cad-result={source.kind}>
    {drawing && source.kind !== 'revision' && <p className={css.headline} title={snapshot?.sourceHash}>
      <strong>{snapshot?.sourceHash ? fill(t('snapshot'), { id: snapshot.sourceHash.slice(0, 12) }) : t('missingSnapshot')}</strong>
      {snapshot?.sourceRevision && <span>{fill(t('sourceRevision'), { id: snapshot.sourceRevision.slice(0, 8) })}</span>}
      {!snapshot?.stale && !snapshot?.staleInputs?.length && <> <span>{t('historical')}</span></>}
    </p>}
    {(failed.length > 0 || unknown.length > 0 || references.length > 0) && <div className={css.warning} role={failed.length ? 'alert' : 'status'}>
      <strong>{t(failed.length ? 'builtFailing' : unknown.length ? 'builtUnverified' : 'builtReferences')}</strong>
    </div>}
    {drawing !== undefined && <p className={css.headline}><strong>{lead}</strong>{rest !== '' && <span>{rest}</span>}</p>}
    <div className={css.card}>
      {row?.error !== undefined
        ? <div className={css.status} role="status"><span>{t('drawingFailed')} {row.error === 'timeout' ? t('connectionFailed') : row.error}</span>
          <Button size="sm" onClick={() => { redraw(projectId, source, dark) }}>{t('retry')}</Button></div>
        : <div className={css.pictures} data-loading={drawing === undefined || undefined}>
          {drawing === undefined ? <span role="status">{t('drawing')}</span>
            : drawing.images.map((_, index) => <Picture key={index} drawing={drawing} index={index} placed={layouts[index]!.placed} t={t}
              {...(tags[index] === undefined ? {} : { tag: tags[index] })} current={index === drawing.images.length - 1} />)}
        </div>}
      {listed.length > 0 && <ul className={css.list} data-unplaced={unplaced.length > 0 || undefined} data-expanded={expanded || undefined}>
        {listed.map((reading, index) => <li key={index} data-unplaced={unplaced.includes(reading) || undefined}>
          <Reading reading={reading} t={t} />
        </li>)}
      </ul>}
      {listed.length > 4 && <button className={css.more} type="button" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? t('collapseReadings') : fill(t('allReadings'), { count: listed.length })}</button>}
      {evidence.length > 0 && <details className={css.evidence}>
        <summary>{t('checkedAgainst')} · {evidence.length}</summary>
        {evidence.map(item => <p key={item}>{item}</p>)}
      </details>}
      {drawing?.orientationReview && <p className={css.warning}>{drawing.orientationReview}</p>}
      {total > 0 && <details className={css.verification} open={passed.length !== total}>
        <summary>{fill(t('summaryTotal'), { count: total })}{passed.length > 0 && passed.length < checks.length && fill(t('summaryPassed'), { count: passed.length })}{failed.length > 0 && fill(t('summaryFailed'), { count: failed.length })}{unknown.length>0 && fill(t('summaryUnknown'), { count: unknown.length })}{references.length>0 && fill(t('summaryReferences'), { count: references.length })}{checks.length>0 && passed.length === checks.length && t('summaryAllPassed')}</summary>
        <div className={css.checks}>{failed.map(measurement)}{unknown.map(measurement)}
          {references.length > 0 && <ReferenceReview key={key} items={references} load={load} views={drawing?.projections} t={t}/>}
          {passed.map(measurement)}
        </div>
      </details>}
      <footer>
        <span title={drawing?.file}>{[t(source.kind === 'revision' && drawing !== undefined && drawing.previous === undefined ? 'resultModel' : TITLES[source.kind]), drawing?.file].filter(Boolean).join(' · ')}</span>
        {drawing !== undefined && <button type="button" onClick={() => { openResult(sessionId, projectId, source, drawing) }}>
          {t(source.kind === 'revision' && drawing.previous === undefined ? 'openVersion' : OPENS[source.kind])}
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden><path d="M3 9 9 3M4.5 3H9v4.5" /></svg>
        </button>}
      </footer>
    </div>
  </section>
}

const surfaceNames = new Map<string, StudioKey>([
  ['Plane', 'surfacePlane'], ['Cylinder', 'surfaceCylinder'], ['Cone', 'surfaceCone'], ['Sphere', 'surfaceSphere'],
  ['Torus', 'surfaceTorus'], ['BezierSurface', 'surfaceBezier'], ['BSplineSurface', 'surfaceSpline'],
  ['SurfaceOfRevolution', 'surfaceRevolution'], ['SurfaceOfExtrusion', 'surfaceExtrusion'], ['OffsetSurface', 'surfaceOffset'],
])

function ReferenceCard({ source, sessionId, loadDrawing, renderFactorySlot, t }: PropsRenderFactories & {
  source: ReferenceResult; sessionId: SessionId; loadDrawing: CadResultFace['loadDrawing']; t: Translate
}) {
  const { report } = source
  const step = report?.step
  const loadImage = useMemo(() => (image: NonNullable<ReferenceResult['image']>) => loadDrawing(sessionId, image), [sessionId, loadDrawing])
  const facts = [report?.format, report?.size && t('referenceBounds') + ' ' + report.size.map(number).join(' × ') + ' mm',
    Number.isInteger(report?.solids) && t('referenceSolids') + ' ' + report?.solids,
    Number.isInteger(report?.faces) && t('referenceFaces') + ' ' + report?.faces].filter(Boolean)
  const warnings = report?.warnings.slice() ?? []
  if (!report || report.truncated) warnings.push(t('referenceIncomplete'))
  if (!source.image && !report?.viewWarning) warnings.push(t('referenceNoViews'))
  return <section className={css.root}>
    <p className={css.headline}><strong>{t('pinnedPart')} #{source.index}</strong><span>{facts.join(' · ')}</span></p>
    {source.image && <>
      {renderFactorySlot('conversation.images.content', {
        images: [{ attachment: source.image, label: t('referenceViews') }], loadImage, align: 'start',
      })}
      <span className={css.headline}>{t('referenceViews')}</span>
    </>}
    {(report?.bodies || step) && <details className={css.verification}>
      <summary>{t('referenceStructure')}</summary>
      {report?.bodies && <div className={css.checks}>
        <small>{t('referencePartial')}</small>
        {report.bodies.map((body, i) => <p key={i}>
          <strong>{t('referenceBody')} {i + 1}{body.name && ' · ' + body.name}</strong><br/>
          {body.features.map((name, j) => name || t('referenceFeature') + ' ' + (j + 1)).join(' · ')}
        </p>)}
      </div>}
      {step && <>
        <div>{[
          Number.isInteger(step.shells) && t('referenceShells') + ' ' + step.shells,
          Number.isInteger(step.freeFaces) && t('referenceFreeFaces') + ' ' + step.freeFaces,
          Number.isInteger(step.usage) && t('referenceUsage') + ' ' + step.usage,
        ].filter(Boolean).join(' · ')}</div>
        <div>{step.surfaces.map(([kind, count]) => t(surfaceNames.get(kind) ?? 'surfaceOther') + ' ' + count).join(' · ')}</div>
      </>}
    </details>}
    {warnings.length > 0 && <div className={css.warning}>
      {warnings.slice(0, 4).map((warning, i) => <div key={i}>{warning}</div>)}
      {warnings.length > 4 && <details>
        <summary>{t('referenceMoreWarnings').replace('{count}', String(warnings.length - 4))}</summary>
        {warnings.slice(4).map((warning, i) => <div key={i}>{warning}</div>)}
      </details>}
    </div>}
  </section>
}

const cropLabels = { current: 'detailCurrent', previous: 'detailPrevious', confirmed: 'detailConfirmed' } as const

function DetailGallery({ details, sessionId, loadDrawing, renderFactorySlot, t }: PropsRenderFactories & {
  details: DetailResult[]; sessionId: SessionId; loadDrawing: CadResultFace['loadDrawing']; t: Translate
}) {
  const [open, setOpen] = useState(false)
  const [limit, setLimit] = useState(6)
  const loadImage = useMemo(() => (image: DetailResult['image']) => loadDrawing(sessionId, image), [sessionId, loadDrawing])
  return <details className={css.verification} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('detailCompare')} · {details.length}</summary>
    {open && <>
      <small>{t('detailHint')}</small>
      <div className={css.detailGrid}>
        {details.slice(0, limit).map(({ request, image, origin }, i) => {
          const label = 'index' in origin
            ? t(cropLabels[origin.source]) + ' #' + origin.index
            : t(origin.source === 'candidate' ? 'detailCandidate' : 'detailPublished') + ' ' + origin.version
              + ' · ' + t(origin.perspective ? 'detailPerspective' : 'detailOrtho')
          const caption = (i + 1) + '. ' + label
          return <div key={request}>
            {renderFactorySlot('conversation.images.content', { images: [{ attachment: image, label: caption }], loadImage, align: 'start' })}
            <small>{caption}</small>
          </div>
        })}
      </div>
      {limit < details.length && <Button size="sm" onClick={() => setLimit(limit + 6)}>
        {t('detailMore').replace('{count}', String(details.length - limit))}
      </Button>}
    </>}
  </details>
}

/** CAD results of one finished Turn, below its closing reply. */
export function CadResults(props: PropsRuntime<'conversation.chat.turnTail'> & PropsLocale<'castudio'> & InjectFace<CadResultFace> & PropsRenderFactories) {
  const projects = props.useCad(state => state.projects)
  const directory = props.useSessions(state => state.byId[props.sessionId]?.cwd)
  const project = projectForWorkspace(projects, directory)
  const results = props.turn.data.get('cadResults')
  const requirements = useMemo(() => project && results?.some(r => r.kind === 'revision')
    ? props.requirementsAt?.(props.sessionId, props.turn.turn, project.id) : undefined,
  [props.sessionId, props.turn.turn, project?.id, results, props.requirementsAt])
  if (project === undefined || results === undefined || results.length === 0) return null
  const cacheScope = JSON.stringify([props.sessionId, project.id, props.turn.turn])
  // A published model card already carries its constraint verdicts, so the turn's geometry check would repeat it.
  const details = results.filter(r => r.kind === 'detail')
  const cards = results.filter(r => r.kind !== 'detail')
  const shown = cards.some(r => r.kind === 'revision') ? cards.filter(r => r.kind !== 'check') : cards
  return <>{shown.map(source => source.kind === 'reference'
    ? <ReferenceCard key={cacheScope+source.request} source={source} sessionId={props.sessionId} t={props.t}
      loadDrawing={props.loadDrawing} renderFactorySlot={props.renderFactorySlot} />
    : <Card key={cacheScope+source.kind+source.request}
    source={{ ...source, cacheScope, ...(source.kind === 'revision' && requirements?.length ? { requirements } : {}) }}
    projectId={project.id} sessionId={props.sessionId} t={props.t}
    loadDrawing={props.loadDrawing} useCad={props.useCad} useDrawings={props.useDrawings}
    draw={props.draw} redraw={props.redraw} openResult={props.openResult} />)}
    {details.length > 0 && <DetailGallery key={cacheScope} details={details} sessionId={props.sessionId}
      loadDrawing={props.loadDrawing} renderFactorySlot={props.renderFactorySlot} t={props.t} />}
  </>
}
