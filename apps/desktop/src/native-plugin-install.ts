/** Local native provider installation. Only the owned desktop window can open the picker. */
import { app, dialog, type BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import { open } from 'node:fs/promises'
import { basename } from 'node:path'
import type { CAStudioService } from './castudio-service.ts'

type Target = NonNullable<ReturnType<NonNullable<CAStudioService['nativeInstaller']>>>
type Result = { state: 'available' | 'unavailable' | 'cancelled' | 'installed' | 'updated' | 'busy' | 'exists' | 'invalid' | 'failed'; id?: string; version?: string }
type Update = { state: 'update'; id: string; version: string; previousVersion: string }
const zipLimit = 16 * 1024 * 1024

// Pass the inspected buffer again after approval. No path from the renderer or
// file in the plugin can select the executable, helper or destination.
function runInstaller(target: Target, bytes: Buffer, action: '--inspect'): Promise<Result | Update>
function runInstaller(target: Target, bytes: Buffer, action: '--install' | '--update', previousVersion?: string): Promise<Result>
async function runInstaller(target: Target, bytes: Buffer, action: string, previousVersion?: string): Promise<Result | Update> {
  const args = ['-I', '-B', target.script, action, target.dataDirectory]
  if (previousVersion) args.push(previousVersion)
  const { SystemRoot, WINDIR, TMP, TEMP } = process.env
  const result = await new Promise<string>((resolve, reject) => {
    const child = execFile(target.python, args, {
      // Publication moves the old folder before promoting the new one. Never interrupt that transaction.
      windowsHide: true, encoding: 'utf8', env: { SystemRoot, WINDIR, TMP, TEMP }, maxBuffer: 8192, timeout: action === '--inspect' ? 30000 : 0,
    }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin?.on('error', reject)
    child.stdin?.end(bytes)
  })
  const { state, id, version, previousVersion: previous } = JSON.parse(result) as Record<string, unknown>
  if (state === 'invalid' || state === 'failed' || state === 'busy') return { state }
  if (typeof id !== 'string' || typeof version !== 'string') return { state: 'failed' }
  if (action === '--inspect' && state === 'update' && typeof previous === 'string' && previous) {
    return { state, id, version, previousVersion: previous }
  }
  if (state === 'exists' || (action === '--inspect' && state === 'available')
    || (action === '--install' && state === 'installed') || (action === '--update' && state === 'updated')) {
    return { state, id, version }
  }
  return { state: 'failed' }
}

const active = new WeakSet<BrowserWindow>()

/**
 * Offer a local archive only for this desktop's running Studio. Installation
 * requires a second, native confirmation of the manifest and trust decision.
 * @param owner - Verified application window.
 * @param service - Studio process owned by this desktop.
 * @param action - Availability query or an explicit install request.
 * @param current - Revalidates the invoking main frame after asynchronous dialogs.
 * @returns A status and optional plugin identity without local paths or raw subprocess output.
 */
export async function installNativePlugin(
  owner: BrowserWindow, service: CAStudioService, action: unknown, current: () => boolean,
): Promise<Result> {
  const target = service.nativeInstaller?.()
  if (!target) return { state: 'unavailable' }
  if (action === 'available') return { state: 'available' }
  if (action !== 'install') return { state: 'invalid' }
  if (active.has(owner)) return { state: 'cancelled' }
  active.add(owner)
  const valid = () => !owner.isDestroyed() && current() && service.nativeInstaller?.() === target
  try {
    const zh = app.getLocale().toLowerCase().startsWith('zh')
    const title = zh ? '从本机安装 CAD 插件' : 'Install a CAD plugin from this computer'
    const pick = await dialog.showOpenDialog(owner, { title, properties: ['openFile'], filters: [{ name: 'ZIP', extensions: ['zip'] }] })
    if (pick.canceled || pick.filePaths.length !== 1 || !valid()) return { state: 'cancelled' }
    const filename = pick.filePaths[0] as string
    const file = await open(filename, 'r')
    let bytes: Buffer
    try {
      const stat = await file.stat()
      if (!stat.isFile() || !stat.size || stat.size > zipLimit) return { state: 'invalid' }
      bytes = Buffer.alloc(stat.size)
      const { bytesRead } = await file.read(bytes, 0, stat.size, 0)
      if (bytesRead !== stat.size) return { state: 'invalid' }
    } finally {
      await file.close()
    }
    const preview = await runInstaller(target, bytes, '--inspect')
    if (preview.state !== 'available' && preview.state !== 'update') return preview
    if (!valid()) return { state: 'cancelled' }
    const updating = preview.state === 'update'
    const detail = updating
      ? (zh ? '插件可在本机运行代码。仅更新你信任的插件。旧版将备份，更新后需重新启用。'
        : 'Plugins can run local code. Only update plugins you trust. We’ll back up the old version. Re-enable after updating.')
      : (zh ? '打开设置或使用插件时，它可以在本机运行代码。仅安装你信任的插件。安装后默认停用。'
        : 'Opening settings or using this plugin can run code on this computer. Install only plugins you trust. The plugin starts disabled.')
    const decision = await dialog.showMessageBox(owner, {
      type: 'warning', title: updating ? (zh ? '更新 CAD 插件' : 'Update CAD plugin') : title,
      message: preview.id + '  ' + (updating ? preview.previousVersion + ' → ' : '') + preview.version,
      detail: basename(filename) + '\n\n' + detail,
      buttons: zh ? ['取消', updating ? '信任并更新' : '信任并安装'] : ['Cancel', updating ? 'Trust and update' : 'Trust and install'],
      defaultId: 0, cancelId: 0, noLink: true,
    })
    if (decision.response !== 1 || !valid()) return { state: 'cancelled' }
    return updating ? await runInstaller(target, bytes, '--update', preview.previousVersion)
      : await runInstaller(target, bytes, '--install')
  } catch {
    return { state: 'failed' }
  } finally {
    active.delete(owner)
  }
}
