/**
 * Skills page, browser half: the **Skills** entry of the sidebar and the page
 * it opens in the main column. The page adds a skill from a chosen folder or
 * ZIP archive and lists, opens, and removes the user skills through the
 * `skillManager` Remote while the current Peer may list them.
 */
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only: the ctx.remoteAccess Context merge.
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
// Type-only: the ctx.remote Context merge and the forwarded `skill-manager/changed` key face.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-skill-manager/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import { SkillManagerController } from './controller.ts'
import { SkillManagerPage, type SkillManagerInjected } from './SkillManagerPage.tsx'
import { SkillsPanelIcon } from './SkillsPanelIcon.tsx'
import { de, en, es, fr, ja, NS, pt, ru, zh, type SkillManagerLocaleKey } from './locales.ts'

export type { SkillManagerInjected, SkillManagerPageProps } from './SkillManagerPage.tsx'
export type { SkillManagerLocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Skills page copy. */
    skillManager: SkillManagerLocaleKey
  }
}

/** The id shared by the sidebar entry and the main panel it opens. */
const PANEL_ID = 'skills' as MainPanelId

/** Services for the sidebar registration, the Remote methods and access, and opening a file in the selected Session. */
export const inject = ['slots', 'locale', 'remote', 'remote.skillManager', 'remoteAccess', 'layout', 'uiSession', 'sessions', 'sidebarRight']

/**
 * Contribute the Skills entry to the sidebar with the page it opens while the
 * current Peer may list skills, and keep the list current on Host changes.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-skill-manager: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.remoteAccess.whenAccess('skillManager/listSkills', function* () {
    const controller = new SkillManagerController(ctx.remote.skillManager)
    yield () => { controller.dispose() }
    void controller.load()
    // Another browser, or this page in another window, may have changed the user skill folder.
    yield ctx.remote.$on('skill-manager/changed', () => { void controller.load() })
    yield ctx.on('connection/reset', () => { void controller.load() })
    const current = ctx.uiSession.adapter.current
    const sessionSelected = {
      getSnapshot: () => current.getSnapshot().key !== undefined,
      subscribe: (listener: () => void) => current.subscribe(listener),
    }
    const face: SkillManagerInjected = {
      hooks: { skills: controller.state, sessionSelected },
      onRetry: () => { void controller.load() },
      onAddFolder: (files) => { void controller.addFolder(files) },
      onAddArchive: (file) => { void controller.addArchive(file) },
      onConfirmReplace: () => { void controller.confirmReplace() },
      onDismissUpload: () => { controller.dismissUpload() },
      onRemove: entry => controller.remove(entry),
      // The right Sidebar belongs to the selected Session's view, so the file opens there after leaving this page.
      onOpenSkill: (path) => {
        const sessionId = current.getSnapshot().key as SessionId | undefined
        if (sessionId === undefined) return
        ctx.layout.selectPanel(null)
        ctx.sidebarRight.openResource(fileAddressFor(sessionId, ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd, path))
      },
    }
    yield ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => face }, SkillManagerPage))
    yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: 0,
      label: () => t('panel'),
      locale: NS,
    }, SkillsPanelIcon))
  })
}
