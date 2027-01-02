import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { LocalPublication } from './cad-reference.ts'
import type { StudioKey } from './locales.ts'
import css from './CadWorkspace.module.css'

export type ParameterCheck = (signal: AbortSignal, published?: (receipt: LocalPublication) => void, checkPick?: boolean) => Promise<boolean> | undefined
type Translate = (key: StudioKey) => string
export interface ParameterQuestion {
  details: string
  saving: boolean
  table: boolean
  quote?: () => void
  apply: () => void
  cancel: () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPublication(value: unknown): value is LocalPublication {
  return isRecord(value) && typeof value.partId === 'string' && typeof value.to === 'string'
    && Array.isArray(value.from) && value.from.every((id: unknown) => id === null || typeof id === 'string')
}

/** The response port belongs to one send attempt, including its optional rebuild. */
export function checkParameters(
  frame: Window, origin: string, scope: { sessionId: string; projectId: string; page: string; checkPick?: boolean },
  signal: AbortSignal, current: () => boolean, show: (value?: ParameterQuestion) => void, t: Translate,
  published?: (receipt: LocalPublication) => void,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel()
    let question: ParameterQuestion | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const finish = (accepted: boolean, error?: string, quote = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (!accepted && !question?.saving) port1.postMessage(quote ? 'quote' : 'cancel')
      port1.close()
      if (question) show()
      if (error) reject(new Error(error))
      else resolve(accepted)
    }
    const cancel = () => { finish(false) }
    const timeout = () => { finish(false, t('parametersLost')) }
    signal.addEventListener('abort', cancel, { once: true })
    port1.onmessageerror = timeout
    port1.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (settled || !current()) {
        cancel()
        return
      }
      if (!isRecord(data)) {
        finish(false, t('parametersHeld'))
        return
      }
      if (data.state === 'pick' && scope.checkPick && !question && typeof data.details === 'string') {
        clearTimeout(timer)
        question = { details: data.details, table: false, saving: false, cancel,
          quote: () => {
            if (!current() || settled) return cancel()
            finish(false, undefined, true)
          },
          apply: () => {
            if (!current() || settled) return cancel()
            question = undefined
            show()
            timer = setTimeout(timeout, 5000)
            port1.postMessage('omit')
          },
        }
        show(question)
        return
      }
      if ((!question && data.state === 'clean') || (data.state === 'applied' && question?.saving)) {
        if (data.publication !== undefined) {
          if (!isPublication(data.publication)) {
            finish(false, t('parametersHeld'))
            return
          }
          published?.(data.publication)
        }
        finish(true)
        return
      }
      if (data.state !== 'dirty' || question || typeof data.details !== 'string'
        || (data.kind !== 'slider' && data.kind !== 'table')) {
        finish(false, t('parametersHeld'))
        return
      }
      clearTimeout(timer)
      const apply = () => {
        if (!question || question.saving || settled) return
        if (!current()) {
          cancel()
          return
        }
        question = { ...question, saving: true }
        show(question)
        // Allow the ten-minute build plus time to publish its revision.
        timer = setTimeout(timeout, 11 * 60_000)
        port1.postMessage('apply')
      }
      question = { details: data.details, saving: false, table: data.kind === 'table', apply, cancel }
      show(question)
    }
    timer = setTimeout(timeout, 5000)
    try {
      frame.postMessage({ type: 'castudio:check-parameters', ...scope }, origin, [port2])
    } catch {
      port2.close()
      timeout()
    }
  })
}

/** Keep the decision accessible even when the CAD tab is collapsed. */
export function ParameterReview({ question, t }: { question: ParameterQuestion; t: Translate }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = ref.current
    if (!node || typeof node.showModal !== 'function') return
    node.showModal()
    return () => { node.close() }
  }, [])
  const title = t(question.quote ? 'unquotedPick' : 'pendingParameters')
  return createPortal(<dialog ref={ref} className={css.parameterReview} aria-label={title}
    onCancel={(event) => { event.preventDefault(); question.cancel() }}>
    <strong>{title}</strong>
    <p>{t(question.quote ? 'reviewPick' : question.table ? 'saveParameters' : 'reviewParameters')}</p>
    <div>{question.details}</div>
    <footer>
      <button type="button" onClick={question.cancel}>{t('returnToEdit')}</button>
      <button type="button" disabled={question.saving} onClick={question.apply}>{t(question.quote ? 'omitPick' : question.saving ? 'applyingParameters' : 'applySend')}</button>
      {question.quote && <button type="button" onClick={question.quote}>{t('quoteDraft')}</button>}
    </footer>
  </dialog>, document.body)
}
