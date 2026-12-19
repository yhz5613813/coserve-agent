import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { StudioKey } from './locales.ts'
import css from './Suggestions.module.css'

const SUGGESTIONS: readonly (readonly [StudioKey, StudioKey])[] = [
  ['suggestDesign', 'suggestDesignPrompt'], ['suggestDrawing', 'suggestDrawingPrompt'],
  ['suggestEdit', 'suggestEditPrompt'], ['suggestAnalysis', 'suggestAnalysisPrompt'],
]

/** Starts of a CAD request under the blank composer; each fills in an opening the user completes, and sends nothing. */
export function CadSuggestions({ t, sessionId, startDraft }: PropsRuntime<'conversation.hero.suggestions'> & PropsLocale<'castudio'> & InjectFace<{ startDraft: (id: SessionId, text: string) => void }>) {
  return <div className={css.choices}>{SUGGESTIONS.map(([label, prompt]) => <button key={label} type="button" className={css.suggestion} onClick={() => { startDraft(sessionId, t(prompt)) }}>{t(label)}</button>)}</div>
}
