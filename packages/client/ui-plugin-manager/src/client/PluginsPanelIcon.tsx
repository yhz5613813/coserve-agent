/** Icon for the Plugins section of Settings. */

import type { ReactNode } from 'react'
import { IconPluginPinwheelOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'

/**
 * Render the plugin glyph at the size the settings navigation asks for.
 * @param props - the settings navigation's icon share: the requested edge and whether the panel is selected.
 * @returns the icon element.
 */
export function PluginsPanelIcon({ size }: PropsRuntime<'settings.section.icon'>): ReactNode {
  return <IconPluginPinwheelOutlineRegular size={size} />
}
