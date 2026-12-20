import { ReferenceChip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { UserTextNodeProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from './cad-reference.ts'
import css from './CadReference.module.css'

export function PinnedPart({ node, interactive, sessionId, locate, t }: UserTextNodeProps<'cad-reference'> & PropsLocale<'castudio'> & {
  locate(id: UserTextNodeProps<'cad-reference'>['sessionId'], pin: UserTextNodeProps<'cad-reference'>['node']['data']): void
}) {
  const pin = node.data
  return <button type="button" className={css.pin} disabled={!interactive} onClick={() => locate(sessionId, pin)}
    title={pin.folder + ' · ' + (pin.revision ?? t('unpublished'))}>
    <span className={css.caption}>{t('pinnedPart')} · {pin.revision ? t('revisionId') + ' ' + pin.revision.slice(0, 8) : t('unpublished')}</span>
    <span className={css.partName}>@{pin.name}</span>
    {interactive && <span className={css.open}>{t('openRevision')} ↗</span>}
  </button>
}

/** Render a sent CAD selection using the native file-reference treatment. */
export function CadReference({ node }: UserTextNodeProps<'cad-selection'>) {
  return <span className={css.reference}><ReferenceChip appearance="file" label={node.data.label} title={`${node.data.label}\n${node.data.file}`} /></span>
}

/** Render the part a sent message continues using the native folder-reference treatment. */
export function CadPartReference({ node }: UserTextNodeProps<'cad-part'>) {
  return <span className={css.reference}><ReferenceChip appearance="folder" label={node.data.name} title={`${node.data.name}\n${node.data.folder}`} /></span>
}
