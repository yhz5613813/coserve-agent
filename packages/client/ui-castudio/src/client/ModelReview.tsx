import { useLayoutEffect, useRef, useState } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { CAD_PART_SOURCE } from './cad-reference.ts'
import css from './ModelReview.module.css'
import { requirementKey, conflictingDimensions, confirmedHeader, confirmedEnd, continueWithoutRows, location, type ConfirmedRows } from './constraint-review.ts'

export interface ReviewState {
  enabled: boolean
  confirmed?: ConfirmedRows[]
  drawings?: string[]
  dismissed?: number
  sheet: null | { revision: number; clear?: boolean; rows: string[]; mode: Parameters<import('@deepseek-ai/dsh-client-ui-conversation/client').SessionInput['submit']>[0] }
}

export interface ReviewFace {

  hooks: { review: HostObservable<ReviewState> }
  change(next: ReviewState): void
  confirm(state: ReviewState, input: InputState): void
}

/** Leave inline references and quotations in their original positions for DSH serialization. */
export function splitRequirements(text: string, spans: readonly { offset: number; length: number }[]) {
  const end = spans.reduce((n, span) => Math.max(n, span.offset + span.length), 0)
  const rows = [...new Set(text.slice(end).split(/[\n；;]+/).map(row => row.trim()).filter(Boolean))]
  return { prefix: text.slice(0, end), rows: rows.length ? rows : [''] }
}

/** Only the reviewed rows enter the prompt. Attachments stay with the native composer. */
export function reviewedPrompt(prefix: string, rows: string[]) {
  const values = [...new Map(rows.map(row => row.trim()).filter(rowText).map(row => [requirementKey(row),row])).values()]
  if (!values.length) return [prefix, continueWithoutRows].filter(Boolean).join('\n')
  return [prefix, confirmedHeader, ...values.map(row => '• ' + row), confirmedEnd].filter(Boolean).join('\n')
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
  return row.replace(location, '') + '【附图' + image + ' 左上起 X' + (100 * x).toFixed(1) + '% Y' + (100 * y).toFixed(1) + '%】'
}

export function regionRow(row: string, image: number, x: number, y: number, endX: number, endY: number) {
  const width = Math.abs(endX - x), height = Math.abs(endY - y)
  if (width < .02 || height < .02) return anchorRow(row, image, x, y)
  return anchorRow(row, image, Math.min(x,endX), Math.min(y,endY)).slice(0,-1)
    + ' W' + (100 * width).toFixed(1) + '% H' + (100 * height).toFixed(1) + '%】'
}

export function ModelReview(props: PropsRuntime<'conversation.input.dock'> & PropsLocale<'castudio'> & InjectFace<ReviewFace>) {
  const { input, session, t, change } = props
  const [active, setActive] = useState(0)
  const start = useRef<{ x:number; y:number; image:number; pointer:number } | null>(null)
  const [drag, setDrag] = useState<{ image:number; left:number; top:number; width:number; height:number }>()
  const state = props.useReview(value => value)
  useLayoutEffect(() => { setActive(0); start.current = null; setDrag(undefined) }, [session.sessionId, state.sheet?.revision])
  const part = props.useSessions(list => list.byId[session.sessionId]?.projectionValues?.cadPart)
  const selected = input.occurrences.some(item => item.source === CAD_PART_SOURCE)
  if (!state.enabled || (!selected && !part)) return null
  const sheet = !session.blank && !session.running && !input.draft && !input.attachmentIds.length ? state.sheet : null
  if (!sheet) return null
  const images = state.drawings ?? []
  const current = Math.min(active, sheet.rows.length - 1)
  const locked = input.phase !== 'plain'
  const empty = sheet.rows.length === 0
  const conflict = conflictingDimensions(sheet.rows)
  const update = (rows: string[]) => change({ ...state, sheet: { ...sheet, rows, clear: !rows.length } })
  return <section className={css.review} data-input-review="">
    <div className={css.bar}>
      <strong>{t('review')} · {sheet.rows.length}</strong><button type="button" disabled={locked}
        onClick={() => change({ ...state, sheet: null, dismissed: sheet.revision })}>{t('back')}</button>
    </div>
      {conflict && <p role="alert">{t('dimensionConflict')}</p>}
      {empty && <p>{t(sheet.clear ? 'clearWarning' : 'noRequirements')}</p>}
      {!!images.length && current >= 0 && <>
        <small>{t('markDrawing')} {current + 1}</small>
        <div className={css.drawings}>{images.map((url, index) => !url ? <small key={index}>附图 {index+1} 读取失败</small> : <div className={css.drawing} key={index}>
          <img src={url} alt={t('reviewImage') + ' ' + (index + 1)} draggable={false}
            onPointerDown={event => {
              if (locked || event.button !== 0 || !event.isPrimary) return
              event.currentTarget.setPointerCapture(event.pointerId)
              start.current = { image:index, pointer:event.pointerId, x:event.clientX, y:event.clientY }
            }}
            onPointerMove={event => {
              const from = start.current
              if (!from || from.pointer !== event.pointerId || from.image !== index) return
              const b = event.currentTarget.getBoundingClientRect()
              const x = Math.max(b.left, Math.min(event.clientX,b.right)), y = Math.max(b.top, Math.min(event.clientY,b.bottom))
              setDrag({image:index, left:Math.min(x,from.x)-b.left,top:Math.min(y,from.y)-b.top,width:Math.abs(x-from.x),height:Math.abs(y-from.y)})
            }}
            onLostPointerCapture={() => { start.current = null; setDrag(undefined) }}
            onPointerUp={event => {
              const from = start.current
              if (locked || !from || from.pointer !== event.pointerId || from.image !== index) return
              const b = event.currentTarget.getBoundingClientRect()
              const clamp = (n:number) => Math.max(0,Math.min(1,n))
              update(sheet.rows.map((row,i) => i === current ? regionRow(row,index+1,(from.x-b.left)/b.width,(from.y-b.top)/b.height,
                clamp((event.clientX-b.left)/b.width),clamp((event.clientY-b.top)/b.height)) : row))
            }}/>
          {drag?.image === index && <i className={css.region} style={{left:drag.left,top:drag.top,width:drag.width,height:drag.height}}/>}
          {sheet.rows.map((row, i) => {
            const pin = row.match(location)
            if (!pin || Number(pin[1]) !== index + 1) return null
            return <span key={i}>{pin[4] && <i className={css.region} style={{ left:pin[2]+'%',top:pin[3]+'%',width:pin[4]+'%',height:pin[5]+'%' }}/>}
              <button type="button" disabled={locked} aria-label={t('clearMark') + ' ' + (i + 1)}
              style={{ left: pin[2] + '%', top: pin[3] + '%' }}
              onClick={() => update(sheet.rows.map((s, j) => i === j ? s.replace(location, '') : s))}>{i + 1}</button></span>
          })}
        </div>)}</div>
      </>}
      <div className={css.rows}>{sheet.rows.map((row, i) => <div key={i}>
        <span>{i + 1}</span>
        <button type="button" className={css.kind} disabled={locked} aria-pressed={row.startsWith(reference)}
          title={t('changeKind') + ' · ' + t('reviewHint')}
          onClick={() => {
            setActive(i)
            update(sheet.rows.map((s,j) => i !== j ? s : s.startsWith(reference) ? s.slice(reference.length) : reference + s))
          }}>{row.startsWith(reference) ? t('referenceKind') : t('numericKind')}</button>
        <textarea rows={1} aria-label={t(row.startsWith(reference) ? 'relationRow' : 'row') + ' ' + (i + 1)} placeholder={t(row.startsWith(reference) ? 'relationRow' : 'row')} value={row.replace(/^【参考】/, '').replace(location, '')} disabled={locked}
          onFocus={() => setActive(i)}
          onChange={e => update(sheet.rows.map((old, j) => i === j ? (old.startsWith(reference) ? reference : '') + e.target.value.replace(/[\r\n]+/g, ' ') + (old.match(location)?.[0] ?? '') : old))}/>
        <button type="button" aria-label={t('removeRow') + ' ' + (i + 1)} disabled={locked}
          onClick={() => update(sheet.rows.filter((_, j) => i !== j))}>×</button>
      </div>)}</div>
      <div className={css.bar}>
        <button type="button" disabled={locked} onClick={() => update([...sheet.rows, ''])}>+ {t('addRow')}</button>
        {empty && !sheet.clear && !!state.confirmed?.some(c=>c.rows.length) &&
          <button type="button" disabled={locked} onClick={()=>update([])}>{t('clearAll')}</button>}
        <button type="button" className={css.confirm} disabled={locked || conflict || sheet.rows.some(row => !rowText(row))}
          onClick={() => props.confirm(state, input)}>{t(sheet.clear ? 'clearAll' : empty ? 'continueWithoutRows' : 'confirmBuild')}</button>
      </div>
  </section>
}
