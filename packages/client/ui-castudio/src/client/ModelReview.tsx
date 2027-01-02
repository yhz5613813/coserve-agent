import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { InputState, SessionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { CAD_PART_SOURCE } from './cad-reference.ts'
import css from './ModelReview.module.css'
import { clearReviewedRows, requirementKey, conflictingDimensions, confirmedHeader, confirmedEnd, continueWithoutRows, location, type ConfirmedRows } from './constraint-review.ts'

export interface ReviewState {
  enabled: boolean
  confirmed?: ConfirmedRows[]
  drawings?: (string | undefined)[]
  dismissed?: number
  sheet: null | { revision: number; clear?: boolean; rows: string[]; previousRows?: string[]; mode: Parameters<SessionInput['submit']>[0] }
}

export interface ReviewFace {

  hooks: { review: HostObservable<ReviewState> }
  change(next: ReviewState): void
  confirm(state: ReviewState, input: InputState): void
}

/** Only the reviewed rows enter the prompt. Attachments stay with the native composer. */
export function reviewedPrompt(prefix: string, rows: string[]) {
  const values = [...new Map(rows.map(row => row.trim()).filter(rowText).map(row => [requirementKey(row),row])).values()]
  if (!values.length) return [prefix, continueWithoutRows].filter(Boolean).join('\n')
  return [prefix, confirmedHeader, ...values.map(row => '• ' + row), confirmedEnd].filter(Boolean).join('\n')
}

/** Only the synchronous review of this click may bypass constraint analysis. */
export function createSheetSubmission() {
  let submitting: SessionInput | undefined
  return {
    isConfirmation: (shell: SessionInput) => submitting === shell,
    submit(shell: SessionInput, input: InputState, sheet: NonNullable<ReviewState['sheet']>) {
      if (shell.state.getSnapshot() !== input || input.phase !== 'plain' || input.draft
        || input.occurrences.length || input.attachmentIds.length) return
      const text = sheet.clear ? clearReviewedRows : reviewedPrompt('', sheet.rows)
      shell.setDraft(text)
      const revision = input.draftRev + 1
      const ownsDraft = (state: InputState) => state.draftRev === revision && state.draft === text
        && !state.occurrences.length && !state.attachmentIds.length
      if (!ownsDraft(shell.state.getSnapshot())) return
      submitting = shell
      try {
        shell.submit(sheet.mode, 'click')
      } finally {
        submitting = undefined
        // Success consumes the draft. A hold or failure leaves our exact revision editable.
        const finish = () => {
          const state = shell.state.getSnapshot()
          if (state.phase === 'sending') return
          unsubscribe()
          if (state.phase === 'plain' && ownsDraft(state)) shell.setDraft('')
        }
        const unsubscribe = shell.state.subscribe(finish)
        finish()
      }
    },
  }
}

/** Edit requested from the CAD inspector. */
export interface ConstraintAction { projectId: string; partId: string; reviewId?: string; rows: string[]; index: number; value: string }
export type ConstraintResult = 'applied' | 'stale' | 'busy' | 'target'

/**
 * Draft text for one confirmed row: a mention, or an edit request that still goes through analysis and confirmation.
 * Drawing marks are left out because an image attached to the new message would renumber them.
 */
export function constraintDraft(part: { name: string; partId: string }, rows: string[], index: number, value?: string): string | undefined {
  const row = rows[index]
  if (row === undefined || !rowText(row)) return
  if (value === undefined) return '@约束「' + rowText(row) + '」（零件「' + part.name + '」）'
  const text = value.replace(/[\r\n]+/g, ' ').replaceAll(reference, '').replace(location, '').trim()
  if (value === '') {
    const kept = rows.filter((_,i)=>i!==index).map(item=>'- '+item.replace(location,''))
    return ['删除零件「'+part.name+'」（'+part.partId+'）的约束：'+rowText(row),
      kept.length ? '仅保留下列约束，重新核对：' : '删除后无剩余项。请展示空清单，等待明确清空。', ...kept].join('\n')
  }
  if (!text || text === rowText(row)) return
  const next = rows.map((old, i) => (old.startsWith(reference) ? reference : '') + (i === index ? text : rowText(old)))
  return ['修改零件「' + part.name + '」（' + part.partId + '）的一条已确认约束：', '原：' + rowText(row), '改为：' + text,
    '其余约束不变。若当前修改目标不是该零件，只说明情况。待确认约束须列出修改后的完整清单：', ...next.map(item => '- ' + item)].join('\n')
}

const reference = '【参考】'
export function rowText(row: string) {
  return row.replace(/^【参考】/, '').replace(location, '').trim()
}

/** Store the callout with the editable row so removing a requirement also removes its marker. */
export function anchorRow(row: string, image: number, x: number, y: number) {
  return `${row.replace(location, '')}【附图${image} 左上起 X${(100 * x).toFixed(1)}% Y${(100 * y).toFixed(1)}%】`
}

export function regionRow(row: string, image: number, x: number, y: number, endX: number, endY: number) {
  const width = Math.abs(endX - x), height = Math.abs(endY - y)
  if (width < .02 || height < .02) return anchorRow(row, image, x, y)
  return anchorRow(row, image, Math.min(x,endX), Math.min(y,endY)).slice(0,-1)
    + ' W' + (100 * width).toFixed(1) + '% H' + (100 * height).toFixed(1) + '%】'
}

// Only pair unambiguous edits. Repeated subjects without a distinct dimension stay separate.
function reviewChanges(rows: string[], previous: string[]) {
  const removed = new Set(previous.keys())
  const unchanged = new Set<number>()
  const modified = new Map<number, string>()
  rows.forEach((row, i) => {
    const match = previous.findIndex((old, j) => removed.has(j) && old === row)
    if (match < 0) return
    removed.delete(match)
    unchanged.add(i)
  })
  const key = (row: string) => {
    const text = rowText(row)
    const dimension = text.replace(/\s+(?:[<>≤≥=]+\s*)?[+-]?\d+(?:\.\d+)?(?:\s*(?:mm|cm|°))?(?:\s*±.*)?$/, '')
    return dimension !== text ? dimension : text.split('·')[0]!.trim()
  }
  const keys = rows.map((row, i) => unchanged.has(i) ? '' : key(row))
  keys.forEach((value, i) => {
    if (!value || keys.indexOf(value) !== keys.lastIndexOf(value)) return
    const matches = [...removed].filter(j => key(previous[j]!) === value)
    if (matches.length !== 1) return
    const j = matches[0]!
    modified.set(i, previous[j]!)
    removed.delete(j)
  })
  return { unchanged, modified, removed: [...removed].map(j => previous[j]!) }
}

export function ModelReview(props: PropsRuntime<'conversation.input.dock'> & PropsLocale<'castudio'> & InjectFace<ReviewFace>) {
  const { input, session, t, change } = props
  const [active, setActive] = useState<number>()
  const [expanded, setExpanded] = useState(false)
  const activePin = useRef<HTMLButtonElement>(null)
  const start = useRef<{ x:number; y:number; image:number; pointer:number } | null>(null)
  const [drag, setDrag] = useState<{ image:number; left:number; top:number; width:number; height:number }>()
  const state = props.useReview(value => value)
  useLayoutEffect(() => { setActive(undefined); setExpanded(false); start.current = null; setDrag(undefined) }, [session.sessionId, state.sheet?.revision])
  const part = props.useSessions(list => list.byId[session.sessionId]?.projectionValues?.cadPart)
  const selected = input.occurrences.some(item => item.source === CAD_PART_SOURCE)
  const sheet = state.enabled && (selected || part) && !session.blank && !session.running && !input.draft && !input.attachmentIds.length ? state.sheet : null
  const changes = sheet?.previousRows?.length && (sheet.rows.length || sheet.clear) ? reviewChanges(sheet.rows, sheet.previousRows) : undefined
  const visible = (i: number) => expanded || !changes?.unchanged.has(i)
  const current = active !== undefined && sheet?.rows[active] !== undefined && visible(active) ? active : sheet?.rows.findIndex((_, i) => visible(i)) ?? -1
  const image = sheet?.rows[current]?.match(location)?.[1]
  useEffect(() => {
    activePin.current?.scrollIntoView?.({ block: 'nearest', inline: 'center' })
  }, [current, image, state.drawings, sheet?.revision])
  if (!sheet) return null
  const images = state.drawings ?? []
  const locked = input.phase !== 'plain'
  const empty = sheet.rows.length === 0
  const conflict = conflictingDimensions(sheet.rows)
  const update = (rows: string[]) => {
    // Keep the editor mounted if typing restores the previous value.
    if (rows.length === sheet.rows.length && rows[current] !== sheet.rows[current] && sheet.previousRows?.includes(rows[current]!)) setExpanded(true)
    change({ ...state, sheet: { ...sheet, rows, clear: !rows.length } })
  }
  return <section className={css.review} data-input-review="">
    <div className={css.bar}>
      <strong>{t('review')} · {sheet.rows.length}</strong><button type="button" disabled={locked}
        onClick={() => { change({ ...state, sheet: null, dismissed: sheet.revision }) }}>{t('back')}</button>
    </div>
    {conflict && <p role="alert">{t('dimensionConflict')}</p>}
    {empty && <p>{t(sheet.clear ? 'clearWarning' : 'noRequirements')}</p>}
    {!!images.length && current >= 0 && <>
      <small>{t('markDrawing')} {current + 1}{image && ' · ' + t('reviewImage') + ' ' + image}</small>
      <div className={css.drawings}>{images.map((url, index) => url === undefined ? null : !url ? <small key={index}>{t('drawingImageFailed').replace('{image}', String(index + 1))}</small> : <div className={css.drawing} key={index}>
        <img src={url} alt={`${t('reviewImage')} ${index + 1}`} draggable={false}
          onPointerDown={(event) => {
            if (locked || event.button !== 0 || !event.isPrimary) return
            event.currentTarget.setPointerCapture(event.pointerId)
            start.current = { image:index, pointer:event.pointerId, x:event.clientX, y:event.clientY }
          }}
          onPointerMove={(event) => {
            const from = start.current
            if (!from || from.pointer !== event.pointerId || from.image !== index) return
            const b = event.currentTarget.getBoundingClientRect()
            const x = Math.max(b.left, Math.min(event.clientX,b.right)), y = Math.max(b.top, Math.min(event.clientY,b.bottom))
            setDrag({
              image:index, left:Math.min(x,from.x)-b.left,top:Math.min(y,from.y)-b.top,width:Math.abs(x-from.x),height:Math.abs(y-from.y),
            })
          }}
          onLostPointerCapture={() => { start.current = null; setDrag(undefined) }}
          onPointerUp={(event) => {
            const from = start.current
            if (locked || !from || from.pointer !== event.pointerId || from.image !== index) return
            const b = event.currentTarget.getBoundingClientRect()
            const clamp = (n:number) => Math.max(0,Math.min(1,n))
            update(sheet.rows.map((row,i) => i === current ? regionRow(row,index+1,(from.x-b.left)/b.width,(from.y-b.top)/b.height,
              clamp((event.clientX-b.left)/b.width),clamp((event.clientY-b.top)/b.height)) : row))
          }}/>
        {drag?.image === index && <i className={css.region} style={{ left:drag.left,top:drag.top,width:drag.width,height:drag.height }}/>}
        {sheet.rows.map((row, i) => {
          const pin = row.match(location)
          if (!visible(i) || !pin || Number(pin[1]) !== index + 1 || !pin[2] || !pin[3]) return null
          const position = { left: pin[2] + '%', top: pin[3] + '%' }
          return <span key={i} data-current={i === current}>{pin[4] && pin[5] &&
            <i className={css.region} style={{ ...position, width: pin[4] + '%', height: pin[5] + '%' }}/>}
          <button type="button" ref={i === current ? activePin : null} disabled={locked} aria-label={`${t('clearMark')} ${i + 1}`}
            style={position}
            onClick={() => { update(sheet.rows.map((s, j) => i === j ? s.replace(location, '') : s)) }}>{i + 1}</button></span>
        })}
      </div>)}</div>
    </>}
    {!!changes?.unchanged.size && <button type="button" aria-expanded={expanded}
      onClick={() => { setActive(current >= 0 ? current : undefined); setExpanded(!expanded) }}>
      {t(expanded ? 'hideUnchanged' : 'showUnchanged').replace('{count}', String(changes.unchanged.size))}
    </button>}
    <div className={css.rows}>
    {changes?.removed.map((row, i) => <p key={i}>{t('removedRow')} · <del>{row}</del></p>)}
    {sheet.rows.map((row, i) => visible(i) && <div key={i}>
      {changes && !changes.unchanged.has(i) && <small className={css.delta}>{changes.modified.has(i)
        ? <>{t('modifiedRow')} · <del>{changes.modified.get(i)}</del></> : t('addedRow')}</small>}
      <span>{i + 1}</span>
      <button type="button" className={css.kind} disabled={locked} aria-pressed={row.startsWith(reference)}
        title={t('changeKind') + ' · ' + t('reviewHint')}
        onClick={() => {
          setActive(i)
          update(sheet.rows.map((s,j) => i !== j ? s : s.startsWith(reference) ? s.slice(reference.length) : reference + s))
        }}>{row.startsWith(reference) ? t('referenceKind') : t('requiredKind')}</button>
      <textarea rows={1} aria-label={`${t(row.startsWith(reference) ? 'relationRow' : 'row')} ${i + 1}`} placeholder={t(row.startsWith(reference) ? 'relationRow' : 'row')} value={row.replace(/^【参考】/, '').replace(location, '')} disabled={locked}
        onFocus={() => { setActive(i) }}
        onChange={(e) => { update(sheet.rows.map((old, j) => i === j ? (old.startsWith(reference) ? reference : '') + e.target.value.replace(/[\r\n]+/g, ' ') + (old.match(location)?.[0] ?? '') : old)) }}/>
      <button type="button" aria-label={`${t('removeRow')} ${i + 1}`} disabled={locked}
        onClick={() => { setActive(current > i ? current - 1 : current); update(sheet.rows.filter((_, j) => i !== j)) }}>×</button>
    </div>)}</div>
    <div className={css.bar}>
      <button type="button" disabled={locked} onClick={() => { setActive(sheet.rows.length); update([...sheet.rows, '']) }}>+ {t('addRow')}</button>
      {empty && !sheet.clear && !!sheet.previousRows?.length &&
          <button type="button" disabled={locked} onClick={()=> { update([]) }}>{t('clearAll')}</button>}
      <button type="button" className={css.confirm} disabled={locked || conflict || sheet.rows.some(row => !rowText(row))}
        onClick={() => { props.confirm(state, input) }}>{t(sheet.clear ? 'clearAll' : empty ? 'continueWithoutRows' : 'confirmBuild')}</button>
    </div>
  </section>
}
