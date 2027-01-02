/** Desktop chooser and confirmation with an isolated Studio data directory. */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import type { CAStudioService } from '../src/castudio-service.ts'

const picker = vi.hoisted(() => ({
  getLocale: vi.fn(() => 'zh-CN'),
  showOpenDialog: vi.fn(),
  showMessageBox: vi.fn(),
}))
vi.mock('electron', () => ({ dialog: picker, app: { getLocale: picker.getLocale } }))
const { installNativePlugin } = await import('../src/native-plugin-install.ts')

const owner = { isDestroyed: () => false } as BrowserWindow
const folders: string[] = []
const archive = process.env.STUDIO_TEST_NATIVE_ZIP
const previousArchive = process.env.STUDIO_TEST_PREVIOUS_NATIVE_ZIP
const python = process.env.STUDIO_TEST_PYTHON
function setup() {
  const dataDirectory = mkdtempSync(join(tmpdir(), 'studio-install-'))
  folders.push(dataDirectory)
  const target = { python: python ?? 'unused', script: resolve(import.meta.dirname, '../../../castudio/scripts/install_native_plugin.py'), dataDirectory }
  const service = { nativeInstaller: () => target } as CAStudioService
  const call = (action: unknown) => installNativePlugin(owner, service, action, () => true)
  return { dataDirectory, call, service }
}
afterEach(() => {
  vi.resetAllMocks()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

it('does not accept renderer-provided paths or offer installation for an unmanaged service', async () => {
  const { call } = setup()
  expect(await call('available')).toEqual({ state: 'available' })
  expect(await call({ path: 'foreign.zip' })).toEqual({ state: 'invalid' })
  expect(await installNativePlugin(owner, {} as CAStudioService, 'install', () => true)).toEqual({ state: 'unavailable' })
  expect(picker.showOpenDialog).not.toHaveBeenCalled()
})

it('owns one chooser at a time and never asks for trust after cancellation', async () => {
  const { call } = setup()
  picker.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
  const first = call('install')
  expect(await call('install')).toEqual({ state: 'cancelled' })
  expect(await first).toEqual({ state: 'cancelled' })
  expect(picker.showOpenDialog).toHaveBeenCalledTimes(1)
  expect(picker.showMessageBox).not.toHaveBeenCalled()
})

it.runIf(archive && python)('checks the real ZIP, defaults to cancel and installs exactly the approved bytes once', async () => {
  const { call, dataDirectory, service } = setup()
  const selected = join(dataDirectory, 'plugin.zip')
  const root = join(dataDirectory, 'native-plugins')
  picker.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })
  writeFileSync(selected, 'invalid')
  expect(await call('install')).toEqual({ state: 'invalid' })
  expect(picker.showMessageBox).not.toHaveBeenCalled()
  copyFileSync(archive!, selected)
  picker.showMessageBox.mockResolvedValueOnce({ response: 0 })
  expect(await call('install')).toEqual({ state: 'cancelled' })
  expect(picker.showMessageBox).toHaveBeenCalledWith(owner, expect.objectContaining({
    message: expect.stringContaining('coserve-catia'), defaultId: 0, cancelId: 0,
  }))
  expect(existsSync(root)).toBe(false)
  let valid = true
  picker.showMessageBox.mockImplementationOnce(() => { valid = false; return { response: 1 } })
  expect(await installNativePlugin(owner, service, 'install', () => valid)).toEqual({ state: 'cancelled' })
  expect(existsSync(root)).toBe(false)
  picker.showMessageBox.mockImplementationOnce(() => { writeFileSync(selected, 'replaced'); return { response: 1 } })
  const result = await call('install')
  expect(result).toMatchObject({ state: 'installed', id: 'coserve-catia' })
  const dir = join(root, 'coserve-catia')
  expect(JSON.parse(readFileSync(join(dir, 'provider.json'), 'utf8')).version).toBe(result.version)
  expect(existsSync(join(dir, 'config.json'))).toBe(false)
  expect(existsSync(join(dir, 'install.mjs'))).toBe(false)
  copyFileSync(archive!, selected)
  picker.showMessageBox.mockResolvedValueOnce({ response: 1 })
  expect(await call('install')).toMatchObject({ state: 'exists' })
})

it.runIf(archive && previousArchive && python)('confirms the version change and updates only the inspected ZIP, keeping old settings in backup', async () => {
  const { call, dataDirectory } = setup()
  const selected = join(dataDirectory, 'plugin.zip')
  const root = join(dataDirectory, 'native-plugins')
  picker.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })
  copyFileSync(previousArchive!, selected)
  picker.showMessageBox.mockResolvedValueOnce({ response: 1 })
  const old = await call('install')
  expect(old.state).toBe('installed')
  const dir = join(root, old.id!)
  const version = () => JSON.parse(readFileSync(join(dir, 'provider.json'), 'utf8')).version
  writeFileSync(join(dir, 'config.json'), '{"enabled":true}')
  copyFileSync(archive!, selected)
  picker.showMessageBox.mockResolvedValueOnce({ response: 0 })
  expect(await call('install')).toEqual({ state: 'cancelled' })
  expect(version()).toBe(old.version)
  expect(readdirSync(root)).toEqual([old.id])
  const marker = join(root, '.running-' + old.id + '.test')
  writeFileSync(marker, '')
  picker.showMessageBox.mockResolvedValueOnce({ response: 1 })
  expect(await call('install')).toMatchObject({ state: 'busy' })
  expect(version()).toBe(old.version)
  rmSync(marker)
  picker.getLocale.mockReturnValueOnce('en-US')
  picker.showMessageBox.mockImplementationOnce(() => { writeFileSync(selected, 'replaced'); return { response: 1 } })
  const result = await call('install')
  expect(result).toMatchObject({ state: 'updated', id: old.id })
  expect(version()).toBe(result.version)
  const message = old.id + '  ' + old.version + ' → ' + result.version
  expect(picker.showMessageBox).toHaveBeenNthCalledWith(2, owner, expect.objectContaining({
    message, buttons: ['取消', '信任并更新'], defaultId: 0, cancelId: 0, detail: expect.stringMatching(/本机.*仅更新你信任的插件.*备份.*重新启用/),
  }))
  expect(picker.showMessageBox).toHaveBeenLastCalledWith(owner, expect.objectContaining({
    message, buttons: ['Cancel', 'Trust and update'], defaultId: 0, cancelId: 0,
  }))
  expect(existsSync(join(dir, 'config.json'))).toBe(false)
  const backup = readdirSync(root).find(name => name.startsWith('.backup-'))!
  expect(readFileSync(join(root, backup, 'config.json'), 'utf8')).toBe('{"enabled":true}')
  picker.showMessageBox.mockClear()
  for (const zip of [archive!, previousArchive!]) {
    copyFileSync(zip, selected)
    expect(await call('install')).toMatchObject({ state: 'exists' })
    expect(version()).toBe(result.version)
  }
  expect(picker.showMessageBox).not.toHaveBeenCalled()
})
