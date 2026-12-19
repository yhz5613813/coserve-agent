import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ConfirmedRows } from './constraint-review.ts'
import { constraintDraft, rowText } from './ModelReview.tsx'

type Target = ConfirmedRows & { name: string }
interface Mention { sessionId: SessionId; projectId: string; partId: string; reviewId?: string; row: string }

export function constraintSource(current: (id: SessionId) => Promise<Target | undefined>): InputTriggerSource {
  const name = 'castudio-constraint'
  const clipboardText = (ref: string) => '@约束「' + rowText(JSON.parse(ref).row) + '」'
  return {
    name, trigger: '@', order: -9, showGroupTitle: false,
    async candidates({ sessionId }, { query, signal, quoted }) {
      if (quoted) return []
      const part = await current(sessionId)
      signal.throwIfAborted()
      if (!part) return []
      const { projectId, partId, reviewId } = part
      return part.rows.flatMap(row => {
        const label = rowText(row)
        const description = (row.startsWith('【参考】') ? '参考' : '数值') + ' · ' + part.name
        if (!label || !('约束 ' + label + ' ' + description).toLowerCase().includes(query.toLowerCase())) return []
        return [{ name: label, section: '已确认约束', description, value: JSON.stringify({ sessionId, projectId, partId, reviewId, row }) }]
      })
    },
    onPick({ candidate, session }) {
      const ref = candidate.value
      if (!ref || JSON.parse(ref).sessionId !== session.sessionId) return
      return { insert: { source: name, ref, label: '约束 · ' + candidate.name, clipboardText: clipboardText(ref) } }
    },
    codec: {
      clipboardText,
      async serialize(ref, signal, session) {
        const pin: Mention = JSON.parse(ref)
        const part = session?.sessionId === pin.sessionId && session ? await current(session.sessionId) : undefined
        signal.throwIfAborted()
        if (part && part.projectId === pin.projectId && part.partId === pin.partId && part.reviewId === pin.reviewId) {
          const text = constraintDraft(part, part.rows, part.rows.indexOf(pin.row))
          if (text) return text
        }
        throw new Error('修改目标或约束已更新，请重新 @ 引用约束')
      },
    },
  }
}
