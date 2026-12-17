/**
 * The Skills page controller: what it sends to the `skillManager` Remote,
 * which answers become which upload phase, and when the list is read again.
 */
import { describe, expect, it, vi } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { SkillInstallRequest, SkillList } from '@deepseek-ai/dsh-api-remotes/client'
import { SkillManagerController } from '../src/client/controller.ts'
import { missingSkillFile, toBase64 } from '../src/client/upload.ts'

const SKILL_MD = '---\nname: pdf-tools\ndescription: Work with PDF files.\n---\nUse it.\n'
const LIST: SkillList = {
  root: '/home/user/.coserve/skills',
  skills: [{ entry: 'pdf-tools', name: 'pdf-tools', description: 'Work with PDF files.', path: '/home/user/.coserve/skills/pdf-tools/SKILL.md', valid: true, bytes: 61, files: 1 }],
}

function ok<T>(value: T) {
  return { ok: true as const, value }
}

function refused(message: string) {
  return { ok: false as const, error: new RemoteError('gateway/internal' as never, message, {} as never) }
}

/** A folder input file: Node's File has no `webkitRelativePath`, so the browser value is set here. */
function folderFile(path: string, text: string): File {
  const file = new File([text], path.split('/').at(-1) ?? path)
  Object.defineProperty(file, 'webkitRelativePath', { value: path })
  return file
}

function bench(install: (request: SkillInstallRequest) => Promise<unknown> = () => Promise.resolve(ok({ ok: true, name: 'pdf-tools', description: 'Work with PDF files.', files: 1, bytes: 61, replaced: false }))) {
  const remote = {
    listSkills: vi.fn(() => Promise.resolve(ok(LIST))),
    installSkill: vi.fn(install),
    removeSkill: vi.fn(() => Promise.resolve(ok({ ok: true, entry: 'pdf-tools' }))),
  }
  const controller = new SkillManagerController(remote as never)
  return { remote, controller, state: () => controller.state.getSnapshot() }
}

describe('SkillManagerController', () => {
  it('reads the list and keeps the last good list when a refresh fails', async () => {
    const { remote, controller, state } = bench()
    await controller.load()
    expect(state().catalog).toEqual({ status: 'ready', list: LIST })

    remote.listSkills.mockResolvedValueOnce(refused('offline') as never)
    await controller.load()
    expect(state().catalog).toEqual({ status: 'error', list: LIST })

    remote.listSkills.mockRejectedValueOnce(new Error('reset'))
    await controller.load()
    expect(state().catalog.status).toBe('error')
  })

  it('lets a later read supersede an earlier one', async () => {
    const { remote, controller, state } = bench()
    let release!: (value: unknown) => void
    remote.listSkills.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }) as never)
    const first = controller.load()
    await controller.load()
    release(ok({ root: '/stale', skills: [] }))
    await first
    expect(state().catalog.list).toEqual(LIST)
  })

  it('sends a folder with relative paths and base64 data, then rereads the list', async () => {
    const { remote, controller, state } = bench()
    await controller.addFolder([folderFile('pdf-tools/SKILL.md', SKILL_MD), folderFile('pdf-tools/scripts/run.sh', 'echo hi\n')])
    expect(remote.installSkill).toHaveBeenCalledWith({
      source: { kind: 'files', files: [{ path: 'pdf-tools/SKILL.md', data: toBase64(strToU8(SKILL_MD)) }, { path: 'pdf-tools/scripts/run.sh', data: toBase64(strToU8('echo hi\n')) }] },
    })
    expect(state().upload).toEqual({ phase: 'installed', name: 'pdf-tools', replaced: false })
    await vi.waitFor(() => { expect(remote.listSkills).toHaveBeenCalledOnce() })
  })

  it('sends an archive whole and stops a folder or archive without SKILL.md before the Host', async () => {
    const { remote, controller, state } = bench()
    const zip = zipSync({ 'pdf-tools/SKILL.md': strToU8(SKILL_MD) })
    await controller.addArchive(new File([zip], 'pdf-tools.zip'))
    expect(remote.installSkill).toHaveBeenLastCalledWith({ source: { kind: 'archive', fileName: 'pdf-tools.zip', data: toBase64(zip) } })

    await controller.addFolder([folderFile('notes/README.md', '# notes\n'), folderFile('notes/a/b.txt', 'b')])
    expect(state().upload).toEqual({ phase: 'failed', error: { code: 'NO_SKILL_MD', found: ['notes/README.md', 'notes/a/'] } })

    await controller.addArchive(new File([zipSync({ '__MACOSX/._x': strToU8('x') })], 'empty.zip'))
    expect(state().upload).toEqual({ phase: 'failed', error: { code: 'EMPTY' } })

    await controller.addArchive(new File(['not a zip'], 'broken.zip'))
    expect(state().upload).toEqual({ phase: 'failed', error: { code: 'INVALID_ARCHIVE' } })
    expect(remote.installSkill).toHaveBeenCalledOnce()
  })

  it('finds SKILL.md in an archive whose entry names use backslashes, as Windows PowerShell 5.1 writes them', async () => {
    const { remote, controller, state } = bench()
    const zip = zipSync({ 'page-added\\': new Uint8Array(), 'page-added\\SKILL.md': strToU8(SKILL_MD), 'page-added\\ref\\a.txt': strToU8('A') })
    await controller.addArchive(new File([zip], 'page-added.zip'))
    expect(remote.installSkill).toHaveBeenCalledWith({ source: { kind: 'archive', fileName: 'page-added.zip', data: toBase64(zip) } })
    expect(state().upload).toMatchObject({ phase: 'installed' })
  })

  it('asks before replacing an installed name and resends with replace on confirmation', async () => {
    const { remote, controller, state } = bench(request => Promise.resolve(ok(request.replace === true
      ? { ok: true, name: 'pdf-tools', description: 'Work with PDF files.', files: 1, bytes: 61, replaced: true }
      : { ok: false, code: 'EXISTS', message: 'skill "pdf-tools" is already installed', name: 'pdf-tools' })))
    await controller.addFolder([folderFile('SKILL.md', SKILL_MD)])
    expect(state().upload).toEqual({ phase: 'confirm', name: 'pdf-tools', files: 1, bytes: SKILL_MD.length })
    expect(remote.listSkills).not.toHaveBeenCalled()

    await controller.confirmReplace()
    expect(remote.installSkill).toHaveBeenLastCalledWith(expect.objectContaining({ replace: true }))
    expect(state().upload).toEqual({ phase: 'installed', name: 'pdf-tools', replaced: true })
  })

  it('drops a pending replacement when the user cancels', async () => {
    const { remote, controller, state } = bench(() => Promise.resolve(ok({ ok: false, code: 'EXISTS', message: 'exists', name: 'pdf-tools' })))
    await controller.addFolder([folderFile('SKILL.md', SKILL_MD)])
    controller.dismissUpload()
    await controller.confirmReplace()
    expect(state().upload).toEqual({ phase: 'idle' })
    expect(remote.installSkill).toHaveBeenCalledOnce()
  })

  it('shows Host refusals with their code and transport failures as REQUEST_FAILED', async () => {
    const { remote, controller, state } = bench(() => Promise.resolve(ok({ ok: false, code: 'INVALID_NAME', message: 'SKILL.md: invalid skill name "PDF"' })))
    await controller.addFolder([folderFile('SKILL.md', SKILL_MD)])
    expect(state().upload).toEqual({ phase: 'failed', error: { code: 'INVALID_NAME', message: 'SKILL.md: invalid skill name "PDF"' } })

    remote.installSkill.mockResolvedValueOnce(refused('body too large'))
    await controller.addFolder([folderFile('SKILL.md', SKILL_MD)])
    expect(state().upload).toEqual({ phase: 'failed', error: { code: 'REQUEST_FAILED', message: 'body too large' } })

    remote.installSkill.mockRejectedValueOnce(new Error('reset'))
    await controller.addFolder([folderFile('SKILL.md', SKILL_MD)])
    expect(state().upload).toEqual({ phase: 'failed', error: { code: 'REQUEST_FAILED' } })
  })

  it('ignores a second selection while one upload runs', async () => {
    let release!: (value: unknown) => void
    const { remote, controller } = bench(() => new Promise((resolve) => { release = resolve }))
    const first = controller.addFolder([folderFile('SKILL.md', SKILL_MD)])
    await vi.waitFor(() => { expect(remote.installSkill).toHaveBeenCalledOnce() })
    await controller.addFolder([folderFile('SKILL.md', SKILL_MD)])
    release(ok({ ok: true, name: 'pdf-tools', description: '', files: 1, bytes: 1, replaced: false }))
    await first
    expect(remote.installSkill).toHaveBeenCalledOnce()
  })

  it('removes an entry, reports a refusal, and rereads the list', async () => {
    const { remote, controller } = bench()
    expect(await controller.remove('pdf-tools')).toBeUndefined()
    expect(remote.removeSkill).toHaveBeenCalledWith('pdf-tools')

    remote.removeSkill.mockResolvedValueOnce(ok({ ok: false, code: 'NOT_FOUND', message: 'gone' }) as never)
    expect(await controller.remove('pdf-tools')).toEqual({ code: 'NOT_FOUND', message: 'gone' })

    remote.removeSkill.mockRejectedValueOnce(new Error('reset'))
    expect(await controller.remove('pdf-tools')).toEqual({ code: 'REQUEST_FAILED' })
    await vi.waitFor(() => { expect(remote.listSkills).toHaveBeenCalledTimes(3) })
  })

  it('ignores answers that settle after disposal', async () => {
    let release!: (value: unknown) => void
    const { controller, state } = bench(() => new Promise((resolve) => { release = resolve }))
    const upload = controller.addFolder([folderFile('SKILL.md', SKILL_MD)])
    await vi.waitFor(() => { expect(state().upload.phase).toBe('installing') })
    controller.dispose()
    release(ok({ ok: true, name: 'pdf-tools', description: '', files: 1, bytes: 1, replaced: false }))
    await upload
    expect(state().upload.phase).toBe('installing')
  })
})

describe('missingSkillFile', () => {
  it('accepts SKILL.md at the top or under the single top-level folder and lists what it found otherwise', () => {
    expect(missingSkillFile(['SKILL.md', 'a.txt'])).toBeUndefined()
    expect(missingSkillFile(['tool/SKILL.md', 'tool/a.txt', '__MACOSX/tool/._SKILL.md'])).toBeUndefined()
    expect(missingSkillFile(['a/SKILL.md', 'b/x.txt'])).toEqual({ found: ['a/', 'b/'] })
    expect(missingSkillFile(['tool/deep/SKILL.md'])).toEqual({ found: ['tool/deep/'] })
    expect(missingSkillFile(['.DS_Store'])).toBe('empty')
  })

  it('encodes across chunk boundaries as one base64 string', () => {
    const bytes = new Uint8Array(3 * 8192 + 5).map((_, index) => index % 251)
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'))
  })
})
