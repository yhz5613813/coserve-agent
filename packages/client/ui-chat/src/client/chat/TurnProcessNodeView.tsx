import { memo } from 'react'
import { FishLogo, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatNodeViewProps } from '../contract/slots.ts'
import { turnProcessAlwaysOpen } from '../contract/turn-process.ts'
import { formatRunDuration } from './message-chrome.ts'
import a11yCss from './accessibility.module.css'
import css from './TurnProcessNodeView.module.css'

/** The assistant's name with the settled Turn duration and process disclosure, above the Turn's content. */
export const TurnProcessNodeView = memo(function TurnProcessNodeView({
  node, turnProcess, t,
}: ChatNodeViewProps<'turn-process'>) {
  if (turnProcess === undefined) throw new Error('turn-process node requires Turn process owner state')
  const open = !turnProcess.foldable || turnProcess.open
  const turn = node.location.kind === 'turn' || node.location.kind === 'step'
    ? node.location.turn
    : undefined
  if (turn?.status !== 'closed') return null
  const canCollapse = turnProcess.foldable && turnProcess.hasContent && !turnProcessAlwaysOpen(node)
  const ending = turn.end?.data.reason
  const reason = ending?.kind
  const stopped = reason === 'aborted' || reason === 'interrupted' || reason === 'max-tokens' || reason === 'blocked'
    || (ending?.kind === 'error' && ending.error.code === 'EMPTY_RESPONSE')
  const elapsedMs = turn.start === undefined || turn.end === undefined ? undefined
    : Math.max(1000, turn.end.time - turn.start.time)
  const awaitingResult = turn.data.get('turn-tail')?.awaitingResult
  const duration = elapsedMs === undefined || stopped || reason === 'error' || awaitingResult ? undefined
    : formatRunDuration(elapsedMs, t)
  const announcement = awaitingResult ? t('message.turnProcess.waiting')
    : stopped ? t('message.stopped')
      : reason === 'error' ? t('message.turnProcess.failed')
        : t('message.turnProcess.worked')
  const label = duration === undefined ? announcement : t('message.turnProcess.took')
  return (
    <>
      <span className={a11yCss.visuallyHidden} role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
      <div className={css.header}>
        <span className={css.mark}><FishLogo size={26} /></span>
        <span className={css.name}>{t('message.assistantName')}</span>
        <button
          type="button"
          className={css.root}
          data-open={open || undefined}
          data-turn-process={node.data.turn}
          data-turn-process-messages={node.data.messageCount}
          data-turn-process-tool-calls={node.data.toolCallCount}
          data-turn-process-subagents={node.data.subagentCount}
          disabled={!canCollapse}
          aria-expanded={turnProcess.hasContent ? open : undefined}
          onClick={(event) => {
            event.currentTarget.focus()
            turnProcess.setOpen(!open)
          }}
        >
          <span className={css.label}>
            {label}
            {duration?.map((part, index) => (
              <span key={index} className={part.numeric ? css.durationNumber : undefined}>{part.text}</span>
            ))}
          </span>
          {canCollapse && <IconChevronDownOutlineRegular className={css.chevron} />}
        </button>
      </div>
    </>
  )
})
