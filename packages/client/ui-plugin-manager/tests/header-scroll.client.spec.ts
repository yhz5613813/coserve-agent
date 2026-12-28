// @vitest-environment jsdom
/** Plugin navigation shares the settings scroller. */
import { expect, it, vi } from 'vitest'
import { revealPluginHeader } from '../src/client/header-scroll.ts'

it('reveals a newly mounted header in Settings without moving keyboard focus', () => {
  const header = document.createElement('header')
  const scroll = vi.fn()
  header.scrollIntoView = scroll
  const focus = vi.spyOn(header, 'focus')
  revealPluginHeader(header)
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: 'start', inline: 'nearest' })
  expect(focus).not.toHaveBeenCalled()
  revealPluginHeader(null)
  expect(scroll).toHaveBeenCalledTimes(1)
})
