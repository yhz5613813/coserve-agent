// @vitest-environment jsdom
/** The shipped Web composition disables entry-customization: a page whose Peer may not list plugin bundles still boots, and no More menu rows register. */
import { expect } from 'vitest'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'

const withoutPluginManager = createClientTest({ roster: webApp }, { access: action => action !== 'pluginManager/listBundles' })

withoutPluginManager('boots the shipped Web client without the Plugins page navigation or More menu rows', async ({ start }) => {
  const c = await start()
  expect(c.ctx.get('pluginNavigation')).toBeUndefined()
  expect(c.ctx.slots.entries('sidebar.panellist.actions')).toEqual([])
}, 60_000)
