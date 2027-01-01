import type { ChatViewSlotProps } from '../contract/slots.ts'

/**
 * Show the structural markers of a CAD constraint list in the reader's language. The model writes them in Chinese in every
 * language because the workbench parses them; the message text itself keeps them, and the Chinese dictionary reproduces them.
 * @param text - Markdown of a constraint proposal or a confirmed list.
 * @param t - Chat locale seat.
 * @returns The text with the heading, the empty-list line, the reference tag and drawing regions in the reader's language.
 */
export function localizeConstraintMarkers(text: string, t: ChatViewSlotProps['t']): string {
  return text.replace(/^(#{1,4}\s*)待确认约束/gm, (_, heading: string) => heading + t('message.constraintHeading'))
    .replace(/^(\s*(?:[-*•]\s*)?)无新增约束$/gm, (_, lead: string) => lead + t('message.constraintNone'))
    .replaceAll('【参考】', t('message.constraintReference'))
    .replace(/【附图(\d+) 左上起 ([^】]*)】/g, (_, image: string, box: string) => t('message.constraintRegion', { image, box }))
}
