/** Navigation within Settings shares the section scroller with the previous plugin view. */

/**
 * Reveal a newly mounted view without resetting the scroll position on inventory or form updates.
 * @param header - the list, More or detail header, or null on detachment.
 */
export function revealPluginHeader(header: HTMLElement | null): void {
  header?.scrollIntoView?.({ block: 'start', inline: 'nearest' })
}
