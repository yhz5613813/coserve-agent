// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { PinnedPart } from '../src/client/CadReference.tsx'
import { zh } from '../src/client/locales.ts'

it('opens only the revision shown on the read-only part card in its original session', () => {
  const locate = vi.fn()
  const pin = { projectId: 'root', part: 'plate', partId: 'original', name: 'PLATE', folder: 'parts/plate/', revision: '12345678-abcd' }
  const props = { sessionId: 's', interactive: true, node: { data: pin }, locate, t: (key: keyof typeof zh) => zh[key] }
  const view = render(<PinnedPart {...props as unknown as ComponentProps<typeof PinnedPart>} />)
  fireEvent.click(view.getByRole('button', { name: /只读参考.*12345678.*@PLATE.*查看引用版本/ }))
  expect(locate).toHaveBeenCalledWith('s', pin)
  view.rerender(<PinnedPart {...props as unknown as ComponentProps<typeof PinnedPart>}
    interactive={false} node={{ ...props.node, data: { ...pin, revision: null } } as ComponentProps<typeof PinnedPart>['node']} />)
  fireEvent.click(view.getByRole('button', { name: /未发布/ }))
  expect(locate).toHaveBeenCalledTimes(1)
  view.unmount()
})
