import clsx from 'clsx'
import type { IconProps } from './icons/props.ts'
import { COSERVE_FACET, COSERVE_OUTLINE } from './coserve-brand.ts'
import styles from './CoServeBrand.module.css'

/** Decorative CoServe mark for the sidebar, account and settled chat turns. */
export function FishLogo({ size = 24, className }: IconProps) {
  return <svg width={size} height={size} className={clsx(styles['artwork'], className)} viewBox="0 0 24 24" aria-hidden="true">
    <path fill="currentColor" d={COSERVE_OUTLINE} />
    <path className={styles['accent']} d={COSERVE_FACET} />
  </svg>
}
