// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HeroField } from '../src/client/hero-field/HeroField.tsx'
import { attachHeroField } from '../src/client/hero-field/field.ts'

vi.mock('../src/client/hero-field/field.ts', () => ({ attachHeroField: vi.fn() }))

const attach = vi.mocked(attachHeroField)

afterEach(() => {
  cleanup()
  attach.mockReset()
})

describe('hero dot field frame layer', () => {
  it('attaches the field to a marked canvas before its content and releases it on unmount', () => {
    const field = { dispose: vi.fn() }
    attach.mockReturnValueOnce(field)
    const view = render(<HeroField hero><p>content</p></HeroField>)
    const canvas = view.container.querySelector('canvas')
    expect(canvas?.hasAttribute('data-hero-field')).toBe(true)
    expect(canvas?.getAttribute('aria-hidden')).toBe('true')
    expect(canvas?.nextElementSibling?.textContent).toBe('content')
    expect(attach).toHaveBeenCalledExactlyOnceWith(canvas)
    view.rerender(<HeroField hero><p>updated</p></HeroField>)
    expect(attach).toHaveBeenCalledOnce()
    view.unmount()
    expect(field.dispose).toHaveBeenCalledOnce()
  })

  it('wraps its content without a canvas outside the home', () => {
    const view = render(<HeroField hero={false}><p>content</p></HeroField>)
    expect(view.container.querySelector('canvas')).toBeNull()
    expect(view.container.textContent).toBe('content')
    expect(attach).not.toHaveBeenCalled()
  })
})
