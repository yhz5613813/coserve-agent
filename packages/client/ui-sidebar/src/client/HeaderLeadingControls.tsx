/** Window-chrome controls for the fully hidden sidebar (frame shell.leading seat). */
import {
  IconEditOutlineRegular, IconPanelLeftOutlineRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the frame's shell.leading slot declaration.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarRootInjected } from './contract/slots.ts'
import css from './HeaderLeadingControls.module.css'

/** Full props of the shell.leading occupant. */
export type HeaderLeadingControlsProps =
  PropsRuntime<'shell.leading'>
  & InjectFace<SidebarRootInjected>
  & PropsLocale<'sidebar'>

/**
 * Sidebar opener in the frame's window-chrome seat.
 * The frame mounts this seat for hidden sidebars and owns its placement.
 * @param props - Injected sidebar actions, the global access Hook, and the sidebar locale seat.
 * @returns the sidebar toggle.
 */
export function HeaderLeadingControls({
  toggleSidebar, useShortcuts, t,
}: HeaderLeadingControlsProps) {

  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  return (
    <div className={css.controls}>
      <Tooltip label={t('toggle.open')} shortcutKeys={shortcut?.keys} delayMs={500} side="bottom" portal>
        <button
          data-sidebar-opener
          type="button"
          className={css.iconButton}
          aria-label={t('toggle.open')}
          aria-keyshortcuts={shortcut?.aria}
          onClick={() => { toggleSidebar() }}
        >
          <IconPanelLeftOutlineRegular size={16} />
        </button>
      </Tooltip>
    </div>
  )
}

export function NewSessionButton({
  startSession, trackEntryClick, useRemoteAccess, useShortcuts, t,
}: PropsRuntime<'shell.newSession'> & InjectFace<SidebarRootInjected> & PropsLocale<'sidebar'>) {
  const canStartSession = useRemoteAccess('session/create')
  const newShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.new'))
  if (!canStartSession) return null
  return (
    <Tooltip label={t('session.new.label')} shortcutKeys={newShortcut?.keys} delayMs={500} side="bottom" portal>
      <button
        type="button"
        className={css.iconButton}
        aria-label={t('session.new.label')}
        aria-keyshortcuts={newShortcut?.aria}
        onClick={() => {
          trackEntryClick({ menu_name: 'new_session', position: 'titlebar' })
          startSession()
        }}
      >
        <IconEditOutlineRegular size={18} />
      </button>
    </Tooltip>
  )
}
