/** Discover installed workbench providers without loading their code in the renderer. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { NativeInstallMenu, NativeInstallNotice, NativePlugin, type NativeInstallNoticeFace, type NativePluginFace } from './NativePlugin.tsx'
import type { StudioBridge } from './types.ts'

const keys = z.enum([
  'title', 'description', 'active', 'inactive', 'current', 'saved', 'path', 'browse', 'detect', 'test',
  'enable', 'save', 'disable', 'loading', 'failed', 'last', 'invalid', 'guide', 'usage', 'choose',
  'instance', 'session', 'pathHint',
])
const label = z.string().min(1)
const copy = z.record(z.enum([...keys.options, 'locate', 'locateHint', 'feature', 'sketch']), label)
  .or(z.record(keys, label).transform(base => ({ ...base, locate:'', locateHint:'', feature:'', sketch:'' })))

const provider = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  version: label,
  settings: z.object({
    kind: z.literal('local-application'),
    executable: z.string().regex(/^[^\\/:*?"<>|\x00-\x1f]+\.exe$/i),
    locales: z.object({ zh: copy, en: copy }),
  }),
})

/** Each installed provider owns a distinct dictionary in the locale registry. */
export type NativeNamespace = `castudio-native-${string}`

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { [name: NativeNamespace]: keyof z.infer<typeof copy> }
}

/**
 * Discover provider metadata on startup, after recovery and after a desktop ZIP install.
 * The desktop owns selection and confirmation. Only opening a detail page starts detection.
 * @param ctx - CAD client scope owning the registrations.
 * @param bridge - Desktop or same-origin workbench transport.
 */
export function registerNativePlugins(ctx: Context, bridge: Pick<StudioBridge, 'request' | 'service'>): void {
  ctx.effect(() => ctx.slots.inject('plugins.item', () => {
    let generation = 0
    let probe = 0
    const disposers = new Map<string, () => void>()
    const installNative = bridge.service?.installNativePlugin?.bind(bridge.service)
    let menu: (() => void) | undefined
    let notice: (() => void) | undefined
    let installing = false
    let disposed = false
    async function install() {
      if (!installNative || !menu || installing) return
      installing = true
      notice?.()
      let state: NativeInstallNoticeFace['state']
      try {
        const result = await installNative('install')
        if (disposed) return
        state = result.state
        if (state === 'installed' || state === 'updated' || state === 'exists') {
          const registered = await discover(state === 'updated' ? result : undefined)
          if (state !== 'exists' && !registered) state = 'refreshFailed'
          else if (!result.id || !registered?.has(result.id)) state = state === 'exists' ? 'occupied' : 'unrecognized'
        }
      } catch {
        state = 'failed'
      } finally {
        installing = false
      }
      if (disposed) return
      if (state === 'unavailable') {
        menu?.()
        menu = undefined
      }
      const dismiss = ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'castudio.install-result', locale: 'castudio',
        inject: (): NativeInstallNoticeFace => ({ state, dismiss: () => dismiss() }),
      }, NativeInstallNotice)))
      notice = dismiss
    }
    function refresh() {
      void discover()
      if (!installNative) return
      const current = ++probe
      menu?.()
      menu = undefined
      void installNative('available').then(({ state }) => {
        if (disposed || current !== probe || state !== 'available') return
        menu = ctx.effect(() => ctx.slots.inject('plugins.add.primary', () => ctx.slots.register({
          name: 'plugins.add.primary', locale: 'castudio',
          inject: () => ({ install: () => { if (current === probe) void install() } }),
        }, NativeInstallMenu)))
      }, () => { /* A disconnected desktop cannot offer a local chooser. */ })
    }
    function discover(updated?: { id?: string; version?: string }) {
      const current = ++generation
      // Retire the old settings even if fetching the new descriptor fails.
      if (updated?.id) {
        disposers.get(updated.id)?.()
        disposers.delete(updated.id)
      }
      return bridge.request('/api/native-plugins').then((value) => {
        if (current !== generation) return
        for (const dispose of disposers.values()) dispose()
        disposers.clear()
        for (const row of z.array(z.unknown()).parse(value)) {
          const parsed = provider.safeParse(row)
          if (!parsed.success) {
            console.warn('castudio: unsupported native plugin settings', parsed.error.issues)
            continue
          }
          const { id, version, settings: { executable, locales: { zh, en } } } = parsed.data
          if (id === updated?.id && version !== updated.version) continue
          const locale: NativeNamespace = `castudio-native-${id}`
          const t = ctx.locale.bind(locale)
          const dispose = ctx.effect(function* () {
            yield ctx.locale.register(locale, { zh, en, ja: en, es: en, fr: en, de: en, ru: en, pt: en })
            yield ctx.slots.register({
              name: 'plugins.item', id: locale, order: 50, locale, label: () => t('title'),
              inject: (): NativePluginFace => ({
                executable, version,
                request: (action, input) => bridge.request(
                  `/api/native-plugins/${id}/${action}?locale=${encodeURIComponent(ctx.locale.getLocale().active)}`,
                  'POST', input ?? {},
                ),
              }),
            }, NativePlugin)
          }, locale)
          disposers.set(id, dispose)
        }
        return disposers
      }).catch((error) => {
        if (current === generation) console.warn('castudio: could not load native plugin settings', error)
      })
    }
    const unwatch = bridge.service?.onStatus((status) => {
      if (status.state === 'ready') refresh()
      else {
        probe++
        menu?.()
        menu = undefined
      }
    })
    // Desktop subscribes the window on its first status request. A newer
    // status event wins over the initial reply, even without CadController.
    if (installNative && bridge.service) {
      void bridge.service.status().then((status) => {
        if (!disposed && !probe && status.state === 'ready') refresh()
      }, () => {
        if (!disposed && !probe) refresh()
      })
    } else refresh()
    return () => {
      disposed = true
      menu?.()
      notice?.()
      generation++
      unwatch?.()
      for (const dispose of disposers.values()) dispose()
    }
  }), 'castudio.native-plugins')
}
