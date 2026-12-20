import clsx from 'clsx'
import type { IconProps } from './icons/props.ts'
import { FishLogo } from './FishLogo.tsx'
import styles from './CoServeBrand.module.css'

/** Omit the symbol when the host already supplies it separately. */
export interface BrandWordmarkProps extends IconProps { includeMark?: boolean | undefined }

/** CoServe AI lettering on the same 24-unit grid as the compact mark. */
export function BrandWordmark({ size = 24, className, includeMark = true }: BrandWordmarkProps) {
  const width = includeMark ? 144 : 114
  return <svg width={size * width / 24} height={size} className={clsx(styles['artwork'], className)}
    viewBox={`${includeMark ? 0 : 30} 0 ${width} 24`} aria-hidden="true">
    {includeMark && <FishLogo />}
    <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinejoin="round">
      <path d="M42.5 7a7 7 0 1 0 0 10" />
      <circle cx="51" cy="14" r="5" />
      <path d="M69.5 7.2C67 3.6 59.8 4.4 59.8 8.4c0 4.7 10.2 2.2 10.2 7 0 4.3-7.7 5-10.8 1.2" />
      <path d="M82.6 17.2A5.2 5.2 0 1 1 83.4 14h-10" />
      <path d="M87 8.8V19m0-5.2c0-3 1.8-5 5.3-5M94 9l4.5 10 4.5-10" />
      <path d="M114.6 17.2a5.2 5.2 0 1 1 .8-3.2h-10" />
    </g>
    <path className={styles['accent']} fillRule="evenodd" d="M122 19 127.5 5h3L136 19h-3l-1.2-3.3h-5.6L125 19Zm5.1-5.8h3.8L129 8ZM138 5h2.8v14H138Z" />
  </svg>
}
