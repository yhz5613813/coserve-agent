// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { resolveSlotLabel, type PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '../src/client/index.ts'
import { NativeInstallMenu, NativeInstallNotice, NativePlugin, type NativePluginFace } from '../src/client/NativePlugin.tsx'
import { en, zh } from '../src/client/locales.ts'
import { registerNativePlugins } from '../src/client/native-plugins.ts'
import type { StudioService, StudioServiceStatus } from '../src/client/types.ts'

afterEach(cleanup)
// The external provider is installed separately. Exercise the public descriptor contract.
const labels = Object.fromEntries([
  'active', 'inactive', 'current', 'saved', 'path', 'browse', 'detect', 'test', 'enable', 'save',
  'disable', 'loading', 'failed', 'last', 'invalid', 'guide', 'usage', 'choose', 'instance', 'session',
  'pathHint', 'locate', 'feature', 'sketch',
].map(key => [key, key]))
const settings = {
  kind: 'local-application',
  executable: 'CNEXT.exe',
  locales: {
    en: { ...labels, title: 'CATIA Use', description: 'Use a local installation', locateHint: 'Select a face' },
    zh: { ...labels, title: '使用 CATIA', description: '使用本地安装', enable: '验证并启用',
      detect: '重新检测', locate: '定位所选几何', locateHint: '选择一个面', feature: '特征', sketch: '草图' },
  },
}
const provider = { id: 'coserve-catia', version: '1.60.0-rc.12', enabled: false, settings }

async function setup(request: (path: string) => Promise<unknown>, service?: StudioService) {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('en')
  ctx.provide('locale', locale)
  const slots = ctx.get('slots') as SlotRegistry
  const remove = slots.register({
    name: 'root', children: {
      'plugins.item': { kind: 'list', scope: 'root' }, 'plugins.add.primary': { kind: 'single', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
    },
  }, ({ renderSlot }: PropsRenderSlots<'plugins.item'>) => renderSlot('plugins.item', { view: 'summary' }))
  const fiber = ctx.plugin({
    inject: ['slots', 'locale'],
    apply(scope: Context) {
      scope.effect(() => locale.register('castudio', { zh, en, ja: en, es: en, fr: en, de: en, ru: en, pt: en }))
      registerNativePlugins(scope, { request, ...(service && { service }) })
    },
  })
  await fiber.await()
  return { slots, locale, remove, fiber }
}

it('keeps the Plugins list empty and sends no probe when no native provider is installed', async () => {
  const request = vi.fn().mockResolvedValue([])
  const { slots, fiber } = await setup(request)
  expect(request.mock.calls).toEqual([['/api/native-plugins']])
  expect(slots.entries('plugins.item')).toHaveLength(0)
  expect(slots.entries('plugins.add.primary')).toHaveLength(0)
  await fiber.dispose()
})

function desktop(installNativePlugin?: NonNullable<StudioService['installNativePlugin']>): StudioService {
  return { status: async () => ({ state: 'ready' }), restart: vi.fn(), onStatus: () => () => {}, ...(installNativePlugin && { installNativePlugin }) }
}

it('subscribes its own window before requesting status and waits for Studio readiness', async () => {
  const probe = vi.fn().mockResolvedValue({ state: 'available' })
  let notify!: (status: StudioServiceStatus) => void
  const status = vi.fn(async () => {
    expect(notify).toBeTypeOf('function')
    return { state: 'starting' as const }
  })
  const { slots, fiber } = await setup(async () => [], {
    ...desktop(probe), status, onStatus(listener) { notify = listener; return () => {} },
  })
  expect(status).toHaveBeenCalledOnce()
  expect(probe).not.toHaveBeenCalled()
  notify({ state: 'ready' })
  await waitFor(() => expect(slots.entries('plugins.add.primary')).toHaveLength(1))
  expect(probe.mock.calls).toEqual([['available']])
  await fiber.dispose()
})

it('keeps the ZIP menu hidden on older, unsupported and disconnected hosts', async () => {
  for (const service of [desktop(), desktop(async () => ({ state: 'unavailable' })), desktop(async () => { throw Error('offline') })]) {
    const { slots, fiber } = await setup(async () => [], service)
    expect(slots.entries('plugins.add.primary')).toHaveLength(0)
    await fiber.dispose()
  }
})

it('dismisses the menu before the host chooser, refreshes only metadata and leaves the provider disabled', async () => {
  const pending = Promise.withResolvers<{ state: 'installed'; id: string; version: string }>()
  const host = vi.fn<NonNullable<StudioService['installNativePlugin']>>()
    .mockResolvedValueOnce({ state: 'available' }).mockReturnValueOnce(pending.promise)
  const request = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([provider])
  const { slots, locale, fiber } = await setup(request, desktop(host))
  const action = slots.entries('plugins.add.primary')[0]!
  const onDismiss = vi.fn()
  const t = locale.bind('castudio')
  const props = { ...action.inject!(), t, onDismiss } as ComponentProps<typeof NativeInstallMenu>
  const menu = render(<NativeInstallMenu {...props}/>)
  const plus = menu.getByRole('button', { name: en.installZip })
  expect(plus.textContent).toBe('')
  expect(plus.querySelector('svg')).not.toBeNull()
  menu.rerender(<NativeInstallMenu {...props} disabled/>)
  fireEvent.click(plus)
  expect(host.mock.calls).toEqual([['available']])
  locale.setLocale('zh')
  menu.rerender(<NativeInstallMenu {...props}/>)
  fireEvent.click(menu.getByRole('button', { name: zh.installZip }))
  props.install()
  expect(host.mock.calls).toEqual([['available'], ['install']])
  expect(onDismiss.mock.invocationCallOrder[0]!).toBeLessThan(host.mock.invocationCallOrder[1]!)
  menu.unmount()
  pending.resolve({ state: 'installed', id: provider.id, version: provider.version })
  await waitFor(() => expect(slots.entries('plugins.item')).toHaveLength(1))
  const entry = slots.entries('plugins.item')[0]!
  render(<NativePlugin {...{ ...entry.inject!(), t: locale.bind(entry.locale!), view: 'summary' } as ComponentProps<typeof NativePlugin>}/>)
  const result = slots.entries('shell.overlay')[0]!
  const toast = render(<NativeInstallNotice {...{ ...result.inject!(), t } as ComponentProps<typeof NativeInstallNotice>}/>)
  expect(toast.getByText(zh.zipInstalled)).toBeTruthy()
  expect(request.mock.calls).toEqual([['/api/native-plugins'], ['/api/native-plugins']])
  await fiber.dispose()
  expect(slots.entries('shell.overlay')).toHaveLength(0)
  expect(slots.entries('plugins.add.primary')).toHaveLength(0)
})

it('retires the previous settings immediately and detects again only when the new version is opened', async () => {
  const refresh = Promise.withResolvers<unknown>()
  const request = vi.fn().mockResolvedValueOnce([{ ...provider, version: '1.60.0-rc.11' }])
    .mockResolvedValueOnce(enabled).mockReturnValueOnce(refresh.promise).mockResolvedValueOnce(disabled)
  const host = desktop(async action => action === 'available' ? { state: 'available' }
    : { state: 'updated', id: provider.id, version: '1.60.0-rc.12' })
  const { slots, locale, fiber } = await setup(request, host)
  const props = () => {
    const entry = slots.entries('plugins.item')[0]!
    return { ...entry.inject!(), t: locale.bind(entry.locale!), view: 'page' } as ComponentProps<typeof NativePlugin>
  }
  const page = render(<NativePlugin {...props()}/>)
  await page.findByText('Connected')
  const face = slots.entries('plugins.add.primary')[0]!.inject!() as { install: () => void }
  face.install()
  await waitFor(() => expect(slots.entries('plugins.item')).toHaveLength(0))
  refresh.resolve([{ ...provider, version: '1.60.0-rc.12' }])
  await waitFor(() => expect(slots.entries('shell.overlay')).toHaveLength(1))
  expect(request).toHaveBeenCalledTimes(3)
  expect(slots.entries('plugins.add.primary')).toHaveLength(1)
  const notice = slots.entries('shell.overlay')[0]!
  const toast = render(<NativeInstallNotice {...{ ...notice.inject!(), t: locale.bind('castudio') } as ComponentProps<typeof NativeInstallNotice>}/>)
  expect(toast.getByText(en.zipUpdated)).toBeTruthy()
  page.rerender(<NativePlugin {...props()}/>)
  expect(page.queryByText('Connected')).toBeNull()
  await page.findByText('Start CATIA')
  await fiber.dispose()
})

it.each([
  ['updated', null, zh.zipRefreshFailed],
  ['updated', [{ ...provider, version: '1.0.0' }], zh.zipUnrecognized],
  ['installed', [], zh.zipUnrecognized],
  ['installed', null, zh.zipRefreshFailed],
  ['installed', [{ ...provider, id: 'other' }], zh.zipUnrecognized],
  ['installed', [{ ...provider, settings: {} }], zh.zipUnrecognized],
  ['exists', [], zh.zipOccupied],
  ['exists', [provider], zh.zipExists],
] as const)('checks the refreshed descriptor before reporting %s and never loads provider code', async (state, rows, message) => {
  const refresh = Promise.withResolvers<unknown>()
  const request = vi.fn().mockResolvedValueOnce([]).mockReturnValueOnce(refresh.promise)
  const host = desktop(async action => action === 'available' ? { state: 'available' } : { state, id: provider.id, version: provider.version })
  const { slots, locale, fiber } = await setup(request, host)
  locale.setLocale('zh')
  const face = slots.entries('plugins.add.primary')[0]!.inject!() as { install: () => void }
  face.install()
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  expect(slots.entries('shell.overlay')).toHaveLength(0)
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    if (rows === null) refresh.reject(Error('offline'))
    else refresh.resolve(rows)
    await waitFor(() => expect(slots.entries('shell.overlay')).toHaveLength(1))
    const entry = slots.entries('shell.overlay')[0]!
    const props = { ...entry.inject!(), t: locale.bind('castudio') } as ComponentProps<typeof NativeInstallNotice>
    const toast = render(<NativeInstallNotice {...props}/>)
    expect(toast.getByText(message)).toBeTruthy()
    expect(request.mock.calls).toEqual([['/api/native-plugins'], ['/api/native-plugins']])
  } finally {
    warning.mockRestore()
    await fiber.dispose()
  }
})

it.each([
  ['cancelled', en.zipCancelled], ['invalid', en.zipInvalid],
  ['busy', en.zipBusy],
  ['unavailable', en.zipUnavailable], ['failed', en.zipFailed], ['rejected', en.zipFailed],
] as const)('reports %s without probing a provider or refreshing the list', async (state, message) => {
  const host = desktop(async (action) => {
    if (action === 'available') return { state: 'available' }
    if (state === 'rejected') throw Error('untrusted host diagnostic')
    return { state }
  })
  const request = vi.fn().mockResolvedValue([])
  const { slots, locale, fiber } = await setup(request, host)
  const action = slots.entries('plugins.add.primary')[0]!
  const menu = render(<NativeInstallMenu {...{ ...action.inject!(), t: locale.bind('castudio'), onDismiss: vi.fn() } as ComponentProps<typeof NativeInstallMenu>}/>)
  fireEvent.click(menu.getByRole('button', { name: en.installZip }))
  await waitFor(() => expect(slots.entries('shell.overlay')).toHaveLength(1))
  const result = slots.entries('shell.overlay')[0]!
  const props = { ...result.inject!(), t: locale.bind('castudio') } as ComponentProps<typeof NativeInstallNotice>
  const toast = render(<NativeInstallNotice {...props}/>)
  expect(toast.getByText(message)).toBeTruthy()
  expect(request.mock.calls).toEqual([['/api/native-plugins']])
  props.dismiss()
  expect(slots.entries('shell.overlay')).toHaveLength(0)
  await fiber.dispose()
})

it('uses the installed descriptor for the label, summary and localized settings actions', async () => {
  const request = vi.fn().mockResolvedValueOnce([provider]).mockResolvedValueOnce(disabled).mockResolvedValueOnce(enabled)
  const { slots, locale, fiber } = await setup(request)
  const entry = slots.entries('plugins.item')[0]!
  expect(entry.options.id).toBe('castudio-native-' + provider.id)
  expect(resolveSlotLabel(entry.options.label)).toBe('CATIA Use')
  const t = locale.bind(entry.locale!)
  const props = { ...entry.inject!(), t, view: 'summary' } as ComponentProps<typeof NativePlugin>
  const page = render(<NativePlugin {...props}/>)
  expect(page.getByText(settings.locales.en.description)).toBeTruthy()
  expect(request.mock.calls).toEqual([['/api/native-plugins']])
  locale.setLocale('zh')
  page.rerender(<NativePlugin {...props} view="page"/>)
  await page.findByText('Start CATIA')
  expect(request).toHaveBeenLastCalledWith('/api/native-plugins/coserve-catia/detect?locale=zh', 'POST', {})
  fireEvent.click(page.getByText('验证并启用'))
  await page.findByText('Connected')
  expect(request).toHaveBeenLastCalledWith('/api/native-plugins/coserve-catia/enable?locale=zh', 'POST', b33)
  await fiber.dispose()
  expect(slots.entries('plugins.item')).toHaveLength(0)
})

it('locates only on click and clears previous geometry during requests, on failure and on other actions', async () => {
  const pending = Promise.withResolvers<unknown>()
  const result = { message:'Part · partial history', feature:'通孔', sketch:'孔位',
    parameters:[
      { name:'安装板\\孔组\\直径', value:'8 mm', scope:'同组孔共用' },
      { name:'Layout\\Net_001', label:'Crown', value:'9mm', scope:'间接关联，经支点 Rail.8 (X)' },
    ] }
  const request = vi.fn().mockResolvedValueOnce([{ ...provider, id:'other', enabled:true }])
    .mockResolvedValueOnce({ ...enabled, canLocate:true }).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ message:'在 CATIA 零件中选中一个孔壁、面、边或特征，再点定位。' }).mockResolvedValueOnce(result)
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(result).mockResolvedValueOnce(enabled)
  const { slots, locale, fiber } = await setup(request)
  locale.setLocale('zh')
  const entry = slots.entries('plugins.item')[0]!
  const props = { ...entry.inject!(), t:locale.bind(entry.locale!), view:'page' } as ComponentProps<typeof NativePlugin>
  const page = render(<NativePlugin {...props}/>)
  const button = await page.findByRole('button', { name:'定位所选几何' }) as HTMLButtonElement
  expect(page.getByText(settings.locales.zh.locateHint)).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
  fireEvent.click(button)
  expect(request).toHaveBeenLastCalledWith('/api/native-plugins/other/locate?locale=zh', 'POST', {})
  expect(button.disabled).toBe(true)
  pending.resolve(result)
  await page.findByText(result.message)
  for (const text of ['特征 · 通孔', '草图 · 孔位', '安装板\\孔组\\直径', '8 mm', '同组孔共用']) expect(page.getByText(text)).toBeTruthy()
  const caption = page.getByText('Crown')
  expect(caption.nextElementSibling).toBe(page.getByText('9mm'))
  expect(caption.nextElementSibling?.nextElementSibling).toBe(page.getByText('Layout\\Net_001'))
  fireEvent.click(button)
  expect(page.queryByText('8 mm')).toBeNull()
  await page.findByText('在 CATIA 零件中选中一个孔壁、面、边或特征，再点定位。')
  expect(page.getAllByText(/再点定位/)).toHaveLength(1)
  fireEvent.click(button)
  await page.findByText('8 mm')
  fireEvent.click(button)
  await page.findByRole('alert')
  expect(page.queryByText(result.message)).toBeNull()
  fireEvent.click(button)
  await page.findByText('8 mm')
  fireEvent.click(page.getByText('重新检测'))
  await page.findByText('Connected')
  expect(page.queryByText('8 mm')).toBeNull()
  expect(page.queryByText('定位所选几何')).toBeNull()
  await fiber.dispose()
})

it('offers location immediately after enabling and lets the user retry a busy provider', async () => {
  const busy = { enabled:true, selected:b33, state:'busy', message:'CATIA is exporting or checking the connection. Try again shortly.' }
  const request = vi.fn().mockResolvedValueOnce(disabled).mockResolvedValueOnce({ ...enabled, canLocate:true })
    .mockResolvedValueOnce(busy).mockResolvedValueOnce(busy)
    .mockResolvedValueOnce({ message:'No independent driving dimension could be verified.', feature:'Rib', sketch:'', parameters:[] })
    .mockResolvedValueOnce(disabled)
  const page = show(request)
  await page.findByText('Start CATIA')
  expect(page.queryByText('locate')).toBeNull()
  fireEvent.click(page.getByText('enable'))
  const button = await page.findByText('locate')
  expect(request.mock.calls).toEqual([['detect',undefined],['enable',b33]])
  fireEvent.click(page.getByText('detect'))
  await page.findByText(busy.message)
  expect(page.queryByText('locateHint')).toBeNull()
  fireEvent.click(button)
  await waitFor(()=>expect((button as HTMLButtonElement).disabled).toBe(false))
  expect(page.getAllByText(busy.message)).toHaveLength(1)
  expect(page.queryByText('locateHint')).toBeNull()
  fireEvent.click(button)
  await page.findByText('feature · Rib')
  expect(page.queryByText(busy.message)).toBeNull()
  expect(page.queryByText(/sketch/)).toBeNull()
  fireEvent.click(page.getByText('disable'))
  await page.findByText('Start CATIA')
  expect(page.queryByText('locate')).toBeNull()
  expect(page.queryByText('feature · Rib')).toBeNull()
})

it('keeps older descriptors usable without location labels', async () => {
  const legacy = structuredClone(provider)
  for (const dict of Object.values(legacy.settings.locales) as Record<string,string>[]) {
    delete dict.locate
    delete dict.locateHint
    delete dict.feature
    delete dict.sketch
  }
  const request = vi.fn().mockResolvedValueOnce([legacy]).mockResolvedValueOnce({ ...enabled, canLocate:true })
  const { slots, locale, fiber } = await setup(request)
  const entry = slots.entries('plugins.item')[0]!
  const props = { ...entry.inject!(), t:locale.bind(entry.locale!), view:'page' } as ComponentProps<typeof NativePlugin>
  const page = render(<NativePlugin {...props}/>)
  await page.findByText('Connected')
  expect(page.queryByText(/locate/i)).toBeNull()
  await fiber.dispose()
})

it('ignores invalid descriptors and accepts another application without changing the renderer', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const request = vi.fn().mockResolvedValue([
    { ...provider, id: '../projects' }, { ...provider, settings: {} },
    { ...provider, id: 'other', settings: { ...settings, executable: 'Studio.exe' } },
  ])
  const { slots, fiber } = await setup(request)
  const entries = slots.entries('plugins.item')
  expect(entries.map(entry => entry.options.id)).toEqual(['castudio-native-other'])
  expect(entries[0]!.inject!().executable).toBe('Studio.exe')
  expect(warning).toHaveBeenCalledTimes(2)
  warning.mockRestore()
  await fiber.dispose()
})

it('rediscovers settings after service recovery and drops stale slots on restart', async () => {
  let notify!: (status: StudioServiceStatus) => void
  const unsubscribe = vi.fn()
  const late = Promise.withResolvers<unknown>()
  const request = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValueOnce([provider]).mockResolvedValueOnce([])
  const { slots, fiber } = await setup(request, {
    status: vi.fn(), restart: vi.fn(), onStatus(callback) { notify = callback; return unsubscribe },
  })
  notify({ state: 'ready' })
  await waitFor(() => expect(slots.entries('plugins.item')).toHaveLength(1))
  late.resolve([])
  await late.promise
  expect(slots.entries('plugins.item')).toHaveLength(1)
  notify({ state: 'ready' })
  await waitFor(() => expect(slots.entries('plugins.item')).toHaveLength(0))
  await fiber.dispose()
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('ignores a stale capability probe on restart and a late installation after disposal', async () => {
  const probe = Promise.withResolvers<{ state: 'available' }>()
  const install = Promise.withResolvers<{ state: 'installed' }>()
  let notify!: (status: StudioServiceStatus) => void
  const host = vi.fn<NonNullable<StudioService['installNativePlugin']>>()
    .mockReturnValueOnce(probe.promise).mockResolvedValueOnce({ state: 'available' }).mockReturnValueOnce(install.promise)
  const request = vi.fn().mockResolvedValue([])
  const { slots, fiber } = await setup(request, {
    ...desktop(host), onStatus(listener) { notify = listener; return () => {} },
  })
  notify({ state: 'starting' })
  probe.resolve({ state: 'available' })
  await probe.promise
  expect(slots.entries('plugins.add.primary')).toHaveLength(0)
  notify({ state: 'ready' })
  await waitFor(() => expect(slots.entries('plugins.add.primary')).toHaveLength(1))
  const face = slots.entries('plugins.add.primary')[0]!.inject!() as { install: () => void }
  face.install()
  expect(host.mock.calls).toEqual([['available'], ['available'], ['install']])
  await fiber.dispose()
  install.resolve({ state: 'installed' })
  await install.promise
  expect(request).toHaveBeenCalledTimes(2)
  expect(slots.entries('shell.overlay')).toHaveLength(0)
})

it('discards discovery results when the Plugins slot has gone away', async () => {
  const pending = Promise.withResolvers<unknown>()
  const { slots, remove, fiber } = await setup(() => pending.promise)
  remove()
  pending.resolve([provider])
  await pending.promise
  expect(slots.entries('plugins.item')).toHaveLength(0)
  await fiber.dispose()
})
const b33 = { path:'D:\\B33\\CNEXT.exe', environment:'CATIA_P3.V5-6R2023.B33', directory:'C:\\ProgramData\\DassaultSystemes\\CATEnv_R33x64' }
const installation = { ...b33, version:'B33', source:'COM' }
const disabled = { enabled:false, state:'installed', message:'Start CATIA', candidates:[installation] }
const enabled = { enabled:true, state:'connected', message:'Connected', selected:b33, active:installation }

function show(request: NativePluginFace['request'], view: 'page' | 'summary' = 'page') {
  const props = { view, request, executable: settings.executable, t: (key: string) => key } as ComponentProps<typeof NativePlugin>
  return render(<NativePlugin {...props}/>)
}

it('keeps the list passive and detects versions on entry without enabling',async()=>{
  const request = vi.fn(async()=>({ ...disabled,canLocate:true }))
  const summary = show(request,'summary')
  expect(summary.getByText('description')).toBeTruthy()
  expect(request).not.toHaveBeenCalled()
  summary.unmount()
  const page = show(request)
  await page.findByText('Start CATIA')
  expect(request.mock.calls).toEqual([['detect',undefined]])
  expect(page.queryByText('locate')).toBeNull()
  expect(page.getByText(/CATEnv_R33x64/)).toBeTruthy()
  expect((page.getByLabelText('path') as HTMLInputElement).value).toBe(b33.path)
})

it('opens one read-only locator on click before enablement without sending the typed path',async()=>{
  const showPathsLabel = 'Find signed installations'
  const request = vi.fn().mockResolvedValueOnce({ ...disabled,showPathsLabel })
    .mockResolvedValueOnce({ message:'Check PowerShell' }).mockRejectedValueOnce(new Error('removed'))
  const page = show(request)
  const play = await page.findByRole('button',{ name:showPathsLabel })
  const path = 'D:\\Apps & Tools\\cnext.EXE'
  fireEvent.change(page.getByLabelText('path'),{ target:{ value:path } })
  fireEvent.click(play)
  await page.findByText('Check PowerShell')
  expect(request.mock.calls).toEqual([['detect',undefined],['show-paths',undefined]])
  expect((page.getByLabelText('path') as HTMLInputElement).value).toBe(path)
  fireEvent.click(play)
  await page.findByRole('alert')
  expect(page.queryByText('Check PowerShell')).toBeNull()
  expect(page.getByText('inactive')).toBeTruthy()
})

it('requires a choice for ambiguous discovery and keeps the saved environment when enabled',async()=>{
  const other={ ...installation,environment:'Alternate' }
  const request=vi.fn().mockResolvedValueOnce({ ...disabled,candidates:[other,installation] })
    .mockResolvedValueOnce({ ...disabled,enabled:true,selected:b33,candidates:[other,installation] })
    .mockResolvedValueOnce(enabled)
  const page=show(request)
  await page.findByText('Start CATIA')
  expect((page.getByLabelText('path') as HTMLInputElement).value).toBe('')
  fireEvent.click(page.getByText('detect'))
  await page.findByText('active')
  fireEvent.click(page.getByText('test'))
  await page.findByText('Connected')
  expect(request).toHaveBeenLastCalledWith('test',b33)
})

it('keeps discovered versions and the chosen draft across probes until detection returns an empty list',async()=>{
  const b34 = { path:'E:\\B34\\CNEXT.exe',environment:'CATIA_B34',directory:'E:\\CATEnv' }
  const request = vi.fn()
    .mockResolvedValueOnce({ ...disabled,active:installation,candidates:[installation,{ ...b34,version:'B34' }] })
    .mockResolvedValueOnce({ enabled:false,state:'wrong-instance',message:'Wrong instance',active:installation,candidates:[] })
    .mockResolvedValueOnce({ enabled:false,state:'not-installed',message:'No installations',candidates:[] })
  const page = show(request)
  fireEvent.click(await page.findByRole('radio',{ name:/B34/ }))
  fireEvent.click(page.getByText('test'))
  await page.findByText('Wrong instance')
  expect(request.mock.calls).toEqual([['detect',undefined],['test',b34]])
  expect(page.getAllByRole('radio')).toHaveLength(2)
  expect((page.getByRole('radio',{ name:/B34/ }) as HTMLInputElement).checked).toBe(true)
  expect(page.getByText(/current · B33/)).toBeTruthy()
  expect(page.getByText('inactive')).toBeTruthy()
  expect((page.getByLabelText('path') as HTMLInputElement).value).toBe(b34.path)
  fireEvent.click(page.getByText('detect'))
  await page.findByText('No installations')
  expect(page.queryByRole('radiogroup')).toBeNull()
  expect((page.getByLabelText('path') as HTMLInputElement).value).toBe(b34.path)
})

it('retains environment arguments for the chosen version and clears them on manual selection',async()=>{
  const request = vi.fn().mockResolvedValueOnce(disabled).mockResolvedValueOnce(enabled)
    .mockResolvedValueOnce({ path:'E:\\B34\\CNEXT.exe' }).mockResolvedValueOnce({ ...enabled,state:'wrong-instance',message:'Wrong instance' })
    .mockResolvedValueOnce({ ...disabled,state:'disabled',message:'Disabled' })
  const page = show(request)
  await page.findByText('Start CATIA')
  fireEvent.click(page.getByText('enable'))
  await page.findByText('Connected')
  expect(request).toHaveBeenLastCalledWith('enable',b33)
  fireEvent.click(page.getByText('browse'))
  await waitFor(()=>expect((page.getByLabelText('path') as HTMLInputElement).value).toBe('E:\\B34\\CNEXT.exe'))
  fireEvent.change(page.getByLabelText('path'),{ target:{ value:'C:\\B31\\CNEXT.exe' } })
  fireEvent.click(page.getByText('test'))
  await page.findByText('Wrong instance')
  expect(request).toHaveBeenLastCalledWith('test',{ path:'C:\\B31\\CNEXT.exe',environment:'',directory:'' })
  expect(page.getByText(/saved · D:/)).toBeTruthy()
  fireEvent.click(page.getByText('disable'))
  await page.findByText('Disabled')
  expect(page.queryByText('disable')).toBeNull()
})

it('keeps the path editable when the workbench cannot be reached',async()=>{
  const request = vi.fn().mockRejectedValue(new Error('offline'))
  const page = show(request)
  await page.findByRole('alert')
  expect((page.getByLabelText('path') as HTMLInputElement).disabled).toBe(false)
  fireEvent.change(page.getByLabelText('path'),{ target:{ value:'C:\\CNEXT.exe -env foo' } })
  fireEvent.click(page.getByText('test'))
  expect(page.getByRole('alert').textContent).toBe('invalid')
  expect(request).toHaveBeenCalledTimes(1)
})

it('prefers the active process with no environment to a COM registration sharing its executable',async()=>{
  const active = { path:b33.path,version:'B33',environment:'',directory:'' }
  const request = vi.fn().mockResolvedValue({ ...disabled,state:'connected',active,message:'Connected' })
  const page = show(request)
  await page.findByText('Connected')
  fireEvent.click(page.getByText('enable'))
  await waitFor(()=>expect(request).toHaveBeenLastCalledWith('enable',{ path:b33.path,environment:'',directory:'' }))
})
