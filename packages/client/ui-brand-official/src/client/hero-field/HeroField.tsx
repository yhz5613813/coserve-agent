/** Home frame layer: a pointer-reactive dot field painted below the Conversation content. */
import { useCallback, useRef, type ReactNode } from 'react'
import type { HeroFrameOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { attachHeroField, type HeroFieldHandle } from './field.ts'
import css from './HeroField.module.css'

/** Frame owner state and the wrapped content. */
export type HeroFieldProps = HeroFrameOwnerProps & { children: ReactNode }

/**
 * Wrap the Conversation scroll body; while the home is shown, paint the dot field canvas below its content.
 * @param props - the home state and the wrapped scroll body.
 * @returns a layout-neutral frame around the children.
 */
export function HeroField({ hero, children }: HeroFieldProps) {
  const field = useRef<HeroFieldHandle | undefined>(undefined)
  const canvasRef = useCallback((canvas: HTMLCanvasElement | null) => {
    field.current?.dispose()
    field.current = canvas === null ? undefined : attachHeroField(canvas)
  }, [])
  return (
    <div className={css.layer}>
      {hero && <canvas ref={canvasRef} className={css.canvas} data-hero-field="" aria-hidden="true" />}
      {children}
    </div>
  )
}
